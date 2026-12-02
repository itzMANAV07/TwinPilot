"""Overall trust aggregation, renormalized index, outcome spread, and backend policy."""

from __future__ import annotations

from typing import TYPE_CHECKING

import numpy as np

from backend.config import HEURISTIC_INDEX_WEIGHTS, OUTCOME_SPREAD_EPS, PCT_SCALE
from backend.schemas import (
    ChipName,
    ChipStatus,
    GateResult,
    KPIBand,
    OverallTrustStatus,
    ScenarioSpec,
    SensorHealth,
    SimResult,
    TrustChip,
    TrustPolicyDecision,
    TrustResult,
    TrustResultLabel,
)
from backend.trust.chips import evaluate_d_chip, evaluate_e_chip, evaluate_r_chip
from backend.trust.envelope import ValidatedEnvelope
from backend.trust.gates import evaluate_hard_gates
from backend.trust.sensor_health import evaluate_sensor_health

if TYPE_CHECKING:
    from backend.twin.state import TwinState

_STATUS_RANK: dict[ChipStatus, int] = {
    "n/a": -1,
    "Pass": 0,
    "Warn": 1,
    "Block": 2,
}


def compute_renormalized_weights(chips: list[TrustChip]) -> dict[ChipName, float]:
    """Renormalize heuristic index weights across active (non-n/a) trust chips."""
    active = [
        c
        for c in chips
        if c.active and c.status != "n/a" and c.score is not None
    ]
    total_w = sum(HEURISTIC_INDEX_WEIGHTS[c.name] for c in active)
    if total_w <= 0.0:
        return {}
    return {
        c.name: float(HEURISTIC_INDEX_WEIGHTS[c.name] / total_w)
        for c in active
    }


def compute_heuristic_index(chips: list[TrustChip]) -> float:
    """Compute weighted heuristic index in [0, 100] over active chips."""
    weights = compute_renormalized_weights(chips)
    if not weights:
        return 0.0
    score_map = {
        c.name: float(c.score)
        for c in chips
        if c.active and c.status != "n/a" and c.score is not None
    }
    raw = PCT_SCALE * sum(weights[name] * score_map[name] for name in weights)
    return float(np.clip(raw, 0.0, PCT_SCALE))


def _band_spread(band: KPIBand) -> float:
    """Compute (P90 - P10) / P50, guarding against near-zero P50."""
    if abs(band.p50) <= OUTCOME_SPREAD_EPS:
        return 0.0
    return float((band.p90 - band.p10) / band.p50)


def compute_outcome_spread(sim_result: SimResult | None) -> dict[str, float]:
    """Compute (P90 - P10) / P50 outcome spread per KPI band, independent of R/E/D."""
    if sim_result is None:
        return {}
    kpis = sim_result.kpis
    return {
        "units_completed": _band_spread(kpis.units_completed),
        "energy_cost": _band_spread(kpis.energy_cost),
        "energy_kwh": _band_spread(kpis.energy_kwh),
        "unplanned_downtime_hours": _band_spread(kpis.unplanned_downtime_hours),
    }


def determine_overall_status(
    gates: GateResult, chips: list[TrustChip]
) -> OverallTrustStatus:
    """Apply worst-active-chip rule, forcing Block on any hard gate failure."""
    if not gates.passed or gates.status == "red":
        return "Block"
    active = [c for c in chips if c.active and c.status != "n/a"]
    if not active:
        return "Block"
    worst = max(active, key=lambda c: _STATUS_RANK[c.status])
    if worst.status == "Block":
        return "Block"
    if worst.status == "Warn":
        return "Warn"
    return "Pass"


def determine_trust_policy(
    status: OverallTrustStatus,
    gates: GateResult,
    chips: list[TrustChip],
    sensor_health: SensorHealth,
) -> tuple[TrustResultLabel, TrustPolicyDecision, str]:
    """Map overall trust status to label, backend policy decision, and action guidance."""
    if status == "Pass":
        return (
            "Normal",
            TrustPolicyDecision.ALLOW,
            "All hard gates and active trust chips passed; approval allowed if safety gate passes.",
        )

    chip_by_name = {c.name: c for c in chips}
    if status == "Warn":
        warn_msgs = [
            f"{c.name}: {c.reason}"
            for c in chips
            if c.active and c.status == "Warn"
        ]
        summary = "; ".join(warn_msgs) if warn_msgs else "One or more chips in Warn range."
        return (
            "Caution",
            TrustPolicyDecision.ALLOW_WITH_ACKNOWLEDGEMENT,
            f"Caution: {summary}. Approval requires acknowledged_warnings=true.",
        )

    next_steps: list[str] = []
    if not gates.passed:
        next_steps.append(
            f"Hard gate failure ({'; '.join(gates.violations)}): resolve input/simulation consistency or stale telemetry issues before proceeding."
        )
    if not sensor_health.healthy:
        next_steps.append(
            "Sensor fault or stale telemetry detected: inspect sensors/telemetry stream and clear the fault before recalibrating or approving."
        )
    else:
        r_chip = chip_by_name.get("R")
        if r_chip is not None and r_chip.active and r_chip.status == "Block":
            next_steps.append(
                "Residual health R is Block: recalibrate the twin or check PRS1/CNC1 sensors first."
            )

    e_chip = chip_by_name.get("E")
    if e_chip is not None and e_chip.active and e_chip.status == "Block":
        next_steps.append(
            "Envelope coverage E is Block: use the Recommended plan from the validated candidate grid as the nearest validated option."
        )

    d_chip = chip_by_name.get("D")
    if d_chip is not None and d_chip.active and d_chip.status == "Block":
        next_steps.append(
            "Surrogate agreement D is Block: disable surrogate screening and verify finalists directly in full SimPy."
        )

    if not next_steps:
        next_steps.append("Trust status is Block; resolve failing checks before approval.")

    return (
        "UNVERIFIED, advisory only",
        TrustPolicyDecision.REFUSE,
        " ".join(next_steps),
    )


def assemble_trust_result(
    *,
    gates: GateResult,
    chips: list[TrustChip],
    sensor_health: SensorHealth,
    sim_result: SimResult | None = None,
) -> TrustResult:
    """Assemble TrustResult from evaluated gates, chips, sensor health, and SimResult."""
    status = determine_overall_status(gates, chips)
    index_val = compute_heuristic_index(chips)
    spread = compute_outcome_spread(sim_result)
    label, decision, policy_reason = determine_trust_policy(
        status, gates, chips, sensor_health
    )
    return TrustResult(
        gates=gates,
        chips=chips,
        status=status,
        result_label=label,
        index=index_val,
        index_label="heuristic index, not calibrated",
        outcome_spread=spread,
        policy_decision=decision,
        policy_reason=policy_reason,
        sensor_health=sensor_health,
    )


def evaluate_trust(
    state: TwinState,
    scenario: ScenarioSpec,
    sim_result: SimResult | None = None,
    *,
    surrogate_rel_err: float | None = None,
    envelope: ValidatedEnvelope | None = None,
    current_tick: int | None = None,
) -> TrustResult:
    """Run full Step 1 (gates + sensor health), Step 2 (R, E, D), and Step 3 (overall)."""
    snap = state.snapshot()
    health = evaluate_sensor_health(state, current_tick=current_tick)
    gates = evaluate_hard_gates(
        scenario,
        snap,
        sim_result,
        sensor_health=health,
        current_tick=current_tick,
    )
    r_chip, _, _ = evaluate_r_chip(
        state, sensor_health=health, current_tick=current_tick
    )
    e_chip = evaluate_e_chip(
        scenario, snap.ambient_offset_c, envelope=envelope
    )
    d_chip = evaluate_d_chip(surrogate_rel_err)

    return assemble_trust_result(
        gates=gates,
        chips=[r_chip, e_chip, d_chip],
        sensor_health=health,
        sim_result=sim_result,
    )
