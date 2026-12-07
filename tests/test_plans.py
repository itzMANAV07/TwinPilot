"""Verification and calibration tests for Step 5 planner: gate, grid, runner, counterfactual."""

from __future__ import annotations

import re
from typing import Any

import pytest

from backend.config import (
    ASSET_PRS1,
    CANDIDATE_BATCH_OFFSETS_HOURS,
    CANDIDATE_SHIFT_HOURS,
    CANDIDATE_SPEED_MULTIPLIERS,
    CHIP_PASS_MIN,
    DEFAULT_MASTER_SEED,
    N_RUNS_FINAL,
    RUSH_ORDER_DELTA_PCT,
)
from backend.plans.candidates import build_candidate_specs, schedule_key
from backend.plans.gate import evaluate_safety_gate
from backend.plans.runner import (
    compute_counterfactual_delta,
    run_scenario,
    select_recommended_candidate,
)
from backend.schemas import (
    KPIBand,
    ProbabilityKPI,
    RunResponse,
    ScenarioSpec,
    SimKPIs,
    SimResult,
)
from backend.sim.montecarlo import create_pool, shutdown_pool
from backend.trust.chips import evaluate_e_chip
from backend.twin.parameters import make_default_snapshot


@pytest.fixture(scope="module", autouse=True)
def _warm_pool():
    """Keep persistent Monte Carlo worker pool warm for planner tests."""
    create_pool(warm=True)
    yield
    shutdown_pool()


def _synthetic_sim_result(
    *,
    scenario_id: str,
    on_time: float,
    on_time_ci: tuple[float, float] | None = None,
    breakdown: float,
    breakdown_ci: tuple[float, float] | None = None,
    cost_p50: float = 20000.0,
    units_p50: float = 520.0,
) -> SimResult:
    ot_ci = on_time_ci or (max(0.0, on_time - 0.08), min(1.0, on_time + 0.08))
    bd_ci = breakdown_ci or (max(0.0, breakdown - 0.04), min(1.0, breakdown + 0.08))
    return SimResult(
        scenario_id=scenario_id,
        snapshot_tick=1440,
        seed_set_id="seed_42_n50",
        path_used="simpy",
        n_runs=N_RUNS_FINAL,
        horizon_hours=72.0,
        kpis=SimKPIs(
            units_completed=KPIBand(p10=min(500.0, units_p50), p50=units_p50, p90=max(540.0, units_p50)),
            on_time_probability=ProbabilityKPI(
                value=on_time, wilson_low=ot_ci[0], wilson_high=ot_ci[1]
            ),
            energy_cost=KPIBand(p10=cost_p50 * 0.95, p50=cost_p50, p90=cost_p50 * 1.05),
            energy_kwh=KPIBand(p10=1800.0, p50=2000.0, p90=2200.0),
            breakdown_probability=ProbabilityKPI(
                value=breakdown, wilson_low=bd_ci[0], wilson_high=bd_ci[1]
            ),
            unplanned_downtime_hours=KPIBand(p10=0.0, p50=0.0, p90=6.0),
        ),
        wall_time_ms=10.0,
        consistency_passed=True,
    )


def _rush_operator_spec() -> ScenarioSpec:
    return ScenarioSpec(
        scenario_id="rush_op",
        decision_type="combined",
        asset_id=ASSET_PRS1,
        shift_hours=36.0,
        speed_multiplier=1.15,
        batch_offset_hours=0.0,
        order_quantity_delta_pct=RUSH_ORDER_DELTA_PCT,
        horizon_hours=72.0,
        source_text="Delay Press maintenance 36 hours and run 15% faster for the rush order",
    )


def _strip_wall_times(resp: RunResponse) -> dict[str, Any]:
    """Serialize RunResponse while zeroing wall_time_ms for structural determinism assertions."""
    data = resp.model_dump(mode="python")

    def _zero(obj: Any) -> Any:
        if isinstance(obj, dict):
            return {
                k: (0.0 if k == "wall_time_ms" else _zero(v))
                for k, v in obj.items()
            }
        if isinstance(obj, list):
            return [_zero(x) for x in obj]
        return obj

    return _zero(data)


def _collect_all_floats(obj: Any) -> list[float]:
    """Flatten every numeric value recursively from a RunResponse dictionary."""
    out: list[float] = []
    if isinstance(obj, bool):
        return out
    if isinstance(obj, (int, float)):
        out.append(float(obj))
    elif isinstance(obj, dict):
        for v in obj.values():
            out.extend(_collect_all_floats(v))
    elif isinstance(obj, list):
        for v in obj:
            out.extend(_collect_all_floats(v))
    return out


@pytest.mark.verification
def test_safety_gate_rules_warning_and_borderline() -> None:
    """Gate blocks 1.3 speed, passes mild plan, warns only on SLA red, and flags borderline breakdown."""
    # 1. Speed 1.3 with delayed maintenance -> blocked by steady-state temperature (>90 C)
    spec_13 = ScenarioSpec(
        scenario_id="g_13",
        decision_type="combined",
        asset_id=ASSET_PRS1,
        shift_hours=36.0,
        speed_multiplier=1.30,
        batch_offset_hours=0.0,
    )
    sim_high_bd = _synthetic_sim_result(
        scenario_id="g_13", on_time=0.95, breakdown=0.22, breakdown_ci=(0.12, 0.35)
    )
    gate_13 = evaluate_safety_gate(spec_13, sim_high_bd)
    assert not gate_13.passed
    assert gate_13.status == "red"
    assert any("prs1_steady_state_temp" in v for v in gate_13.violations)
    assert any("breakdown_risk" in v for v in gate_13.violations)

    # 2. Mild plan passes with green gate
    spec_mild = ScenarioSpec(
        scenario_id="g_mild",
        decision_type="speed_change",
        asset_id=ASSET_PRS1,
        shift_hours=0.0,
        speed_multiplier=1.05,
        batch_offset_hours=0.0,
    )
    sim_mild = _synthetic_sim_result(
        scenario_id="g_mild",
        on_time=0.94,
        on_time_ci=(0.84, 0.98),
        breakdown=0.04,
        breakdown_ci=(0.01, 0.13),
    )
    gate_mild = evaluate_safety_gate(spec_mild, sim_mild)
    assert gate_mild.passed
    assert gate_mild.status == "green"
    assert not gate_mild.violations
    assert not gate_mild.borderline_rules

    # 3. SLA red (<0.70) is warning only (does NOT block)
    sim_sla_red = _synthetic_sim_result(
        scenario_id="g_mild",
        on_time=0.40,
        on_time_ci=(0.28, 0.54),
        breakdown=0.06,
        breakdown_ci=(0.02, 0.14),
    )
    gate_sla_red = evaluate_safety_gate(spec_mild, sim_sla_red)
    assert gate_sla_red.passed
    assert gate_sla_red.status == "amber"
    sla_rule = next(r for r in gate_sla_red.rules_checked if r.rule_id == "sla_on_time")
    assert not sla_rule.passed
    assert not sla_rule.blocking

    # 4. Breakdown probability 0.14 with Wilson interval straddling 0.15 -> borderline, NOT blocked
    sim_borderline = _synthetic_sim_result(
        scenario_id="g_mild",
        on_time=0.92,
        on_time_ci=(0.81, 0.97),
        breakdown=0.14,
        breakdown_ci=(0.07, 0.26),
    )
    gate_border = evaluate_safety_gate(spec_mild, sim_borderline)
    assert gate_border.passed
    assert gate_border.status == "amber"
    assert "breakdown_risk" in gate_border.borderline_rules
    bd_rule = next(r for r in gate_border.rules_checked if r.rule_id == "breakdown_risk")
    assert bd_rule.passed
    assert bd_rule.borderline


@pytest.mark.verification
def test_candidate_grid_has_18_points_inside_validated_envelope() -> None:
    """Grid generates exact 3x3x2 = 18 candidates, all Pass inside data/envelope.npz."""
    base = _rush_operator_spec()
    specs = build_candidate_specs(base)
    assert len(specs) == 18

    coords = {
        (s.shift_hours, s.speed_multiplier, s.batch_offset_hours) for s in specs
    }
    expected_coords = {
        (sh, sp, ba)
        for sh in CANDIDATE_SHIFT_HOURS
        for sp in CANDIDATE_SPEED_MULTIPLIERS
        for ba in CANDIDATE_BATCH_OFFSETS_HOURS
    }
    assert coords == expected_coords

    for s in specs:
        e_chip = evaluate_e_chip(s, ambient_offset_c=0.0)
        assert e_chip.status == "Pass"
        assert e_chip.score is not None and e_chip.score >= CHIP_PASS_MIN


@pytest.mark.verification
def test_recommendation_prefers_units_then_on_time_when_units_tie() -> None:
    """Safe-plan output leads; on-time probability decides only equal-output choices."""
    spec_a = ScenarioSpec(
        scenario_id="cand_a",
        decision_type="combined",
        asset_id=ASSET_PRS1,
        shift_hours=0.0,
        speed_multiplier=1.15,
        batch_offset_hours=0.0,
    )
    spec_b = spec_a.model_copy(update={"scenario_id": "cand_b", "batch_offset_hours": 6.0})

    sim_a_90 = _synthetic_sim_result(
        scenario_id="cand_a", on_time=0.90, breakdown=0.06, cost_p50=22000.0, units_p50=450.0
    )
    sim_b_88_cheap = _synthetic_sim_result(
        scenario_id="cand_b", on_time=0.88, breakdown=0.06, cost_p50=20500.0, units_p50=450.0
    )
    cands_tied = [
        (spec_a, sim_a_90, evaluate_safety_gate(spec_a, sim_a_90)),
        (spec_b, sim_b_88_cheap, evaluate_safety_gate(spec_b, sim_b_88_cheap)),
    ]
    winner_tied = select_recommended_candidate(cands_tied)
    assert winner_tied[0].scenario_id == "cand_a"

    # Higher output wins even when its full-order chance is materially lower.
    sim_b_85_cheap = _synthetic_sim_result(
        scenario_id="cand_b", on_time=0.50, breakdown=0.06, cost_p50=20500.0, units_p50=470.0
    )
    cands_more_output = [
        (spec_a, sim_a_90, evaluate_safety_gate(spec_a, sim_a_90)),
        (spec_b, sim_b_85_cheap, evaluate_safety_gate(spec_b, sim_b_85_cheap)),
    ]
    winner_more_output = select_recommended_candidate(cands_more_output)
    assert winner_more_output[0].scenario_id == "cand_b"


@pytest.mark.verification
def test_zero_deadline_probability_tie_prefers_more_units_before_energy() -> None:
    """When every candidate misses the deadline, avoid recommending a slower energy-only plan."""
    high_output = ScenarioSpec(
        scenario_id="high_output",
        decision_type="speed_change",
        asset_id=ASSET_PRS1,
        speed_multiplier=1.15,
    )
    low_output = high_output.model_copy(
        update={"scenario_id": "low_output", "speed_multiplier": 0.9}
    )
    high_output_result = _synthetic_sim_result(
        scenario_id="high_output",
        on_time=0.0,
        breakdown=0.08,
        cost_p50=23000,
        units_p50=596,
    )
    low_output_result = _synthetic_sim_result(
        scenario_id="low_output",
        on_time=0.0,
        breakdown=0.08,
        cost_p50=20000,
        units_p50=540,
    )
    winner = select_recommended_candidate(
        [
            (high_output, high_output_result, evaluate_safety_gate(high_output, high_output_result)),
            (low_output, low_output_result, evaluate_safety_gate(low_output, low_output_result)),
        ]
    )
    assert winner[0].scenario_id == "high_output"


@pytest.mark.verification
def test_recommendation_includes_the_exact_operator_plan_in_safe_ties() -> None:
    """A safe requested plan with stronger visible outcomes must remain recommendable."""
    preset = ScenarioSpec(
        scenario_id="preset_36h",
        decision_type="combined",
        asset_id=ASSET_PRS1,
        shift_hours=36.0,
        speed_multiplier=1.0,
        batch_offset_hours=0.0,
    )
    operator = preset.model_copy(
        update={"scenario_id": "operator_48h", "shift_hours": 48.0}
    )
    preset_result = _synthetic_sim_result(
        scenario_id="preset_36h",
        on_time=0.0,
        breakdown=0.10,
        cost_p50=18_429.0,
        units_p50=442.0,
    )
    operator_result = _synthetic_sim_result(
        scenario_id="operator_48h",
        on_time=0.0,
        breakdown=0.12,
        cost_p50=18_144.0,
        units_p50=470.0,
    )
    preset_candidate = (
        preset,
        preset_result,
        evaluate_safety_gate(preset, preset_result),
    )
    operator_candidate = (
        operator,
        operator_result,
        evaluate_safety_gate(operator, operator_result),
    )
    assert preset_candidate[2].passed
    assert operator_candidate[2].passed

    winner = select_recommended_candidate(
        [preset_candidate], operator_candidate=operator_candidate
    )

    assert winner[0].scenario_id == "operator_48h"


@pytest.mark.verification
def test_unsafe_high_output_plan_never_beats_a_gate_passing_plan() -> None:
    """Production output cannot compensate for exceeding the hard press-risk gate."""
    safe = ScenarioSpec(
        scenario_id="safe_lower_output",
        decision_type="combined",
        asset_id=ASSET_PRS1,
        shift_hours=36.0,
    )
    unsafe = safe.model_copy(update={"scenario_id": "unsafe_high_output", "shift_hours": 48.0})
    safe_result = _synthetic_sim_result(
        scenario_id="safe_lower_output",
        on_time=0.50,
        breakdown=0.10,
        units_p50=450.0,
    )
    unsafe_result = _synthetic_sim_result(
        scenario_id="unsafe_high_output",
        on_time=0.60,
        breakdown=0.20,
        units_p50=520.0,
    )
    safe_candidate = (safe, safe_result, evaluate_safety_gate(safe, safe_result))
    unsafe_candidate = (unsafe, unsafe_result, evaluate_safety_gate(unsafe, unsafe_result))
    assert safe_candidate[2].passed
    assert not unsafe_candidate[2].passed

    winner = select_recommended_candidate([safe_candidate, unsafe_candidate])

    assert winner[0].scenario_id == "safe_lower_output"


@pytest.mark.verification
def test_more_units_wins_when_safe_even_if_full_order_chance_is_lower() -> None:
    """Among safe plans, maximize median output before optimizing other KPIs."""
    preset = ScenarioSpec(
        scenario_id="higher_chance",
        decision_type="combined",
        asset_id=ASSET_PRS1,
        shift_hours=36.0,
        speed_multiplier=1.0,
        batch_offset_hours=0.0,
    )
    operator = preset.model_copy(
        update={"scenario_id": "more_units", "shift_hours": 48.0}
    )
    preset_result = _synthetic_sim_result(
        scenario_id="higher_chance",
        on_time=0.10,
        breakdown=0.08,
        cost_p50=18_429.0,
        units_p50=452.0,
    )
    operator_result = _synthetic_sim_result(
        scenario_id="more_units",
        on_time=0.06,
        breakdown=0.10,
        cost_p50=18_095.0,
        units_p50=479.0,
    )
    preset_candidate = (
        preset,
        preset_result,
        evaluate_safety_gate(preset, preset_result),
    )
    operator_candidate = (
        operator,
        operator_result,
        evaluate_safety_gate(operator, operator_result),
    )

    winner = select_recommended_candidate(
        [preset_candidate], operator_candidate=operator_candidate
    )

    assert winner[0].scenario_id == "more_units"


@pytest.mark.verification
def test_run_scenario_determinism_and_progress_callback_order() -> None:
    """Identical seeds & snapshot produce identical RunResponse; progress_cb fires Phase A then Phase B."""
    snap = make_default_snapshot()
    op_spec = _rush_operator_spec()

    phases_1: list[str] = []
    done_1: list[int] = []

    def cb1(phase: str, done: int, total: int, _branches: list) -> None:
        phases_1.append(phase)
        done_1.append(done)

    phases_2: list[str] = []

    def cb2(phase: str, done: int, total: int, _branches: list) -> None:
        phases_2.append(phase)

    r1 = run_scenario(snap, op_spec, base_seed=DEFAULT_MASTER_SEED, progress_cb=cb1)
    r2 = run_scenario(snap, op_spec, base_seed=DEFAULT_MASTER_SEED, progress_cb=cb2)

    assert phases_1[0] == "Phase A"
    assert any(phase.startswith("Screening") for phase in phases_1)
    assert phases_1[-1] == "Phase B"
    assert phases_2[0] == "Phase A"
    assert any(phase.startswith("Screening") for phase in phases_2)
    assert phases_2[-1] == "Phase B"
    assert done_1 == sorted(done_1)
    assert done_1[0] < done_1[1]

    # Check wall_time_ms is recorded on every branch, while everything else is deterministic
    for branch in r1.branches:
        assert branch.sim_result.wall_time_ms > 0.0
    assert _strip_wall_times(r1) == _strip_wall_times(r2)
    assert r1.display_facts == r2.display_facts
    if r1.baseline.gate_result.passed and r1.recommended_plan.gate_result.passed:
        baseline_units = r1.baseline.sim_result.kpis.units_completed.p50
        recommended_units = r1.recommended_plan.sim_result.kpis.units_completed.p50
        assert recommended_units >= baseline_units * (1.0 - 0.01) - 1e-9


@pytest.mark.verification
def test_budget_hit_returns_partial_result_flag() -> None:
    """When budget_s is exhausted, runner sets budget_exceeded=True and partial=True."""
    snap = make_default_snapshot()
    op_spec = _rush_operator_spec()
    phases: list[str] = []

    resp = run_scenario(
        snap,
        op_spec,
        base_seed=DEFAULT_MASTER_SEED,
        progress_cb=lambda p, *_: phases.append(p),
        budget_s=0.001,
    )
    assert resp.budget_exceeded
    assert resp.partial
    assert resp.degradation_applied
    assert phases[0] == "Phase A"
    assert resp.baseline is not None
    assert resp.operator_plan is not None
    assert resp.deltas is not None


@pytest.mark.calibration
def test_calibration_rush_order_branches_gate_and_pareto() -> None:
    """Rush order returns Baseline, Operator, gate-passing Recommended, and >=2 Pareto alternatives."""
    snap = make_default_snapshot()
    op_spec = _rush_operator_spec()
    resp = run_scenario(snap, op_spec, base_seed=DEFAULT_MASTER_SEED)

    assert not resp.partial
    assert not resp.budget_exceeded
    assert resp.baseline.label == "Baseline"
    assert resp.operator_plan.label == "Operator"
    assert resp.recommended_plan.label == "Recommended"
    assert resp.recommended_plan.is_recommended
    assert resp.recommended_plan.gate_result.passed
    assert not resp.operator_plan.gate_result.passed
    assert len(resp.alternatives) == 3

    # Verify at least two of the three alternatives are Pareto-optimal (maximize on_time, min cost, min bd)
    objs = [
        (
            b.sim_result.kpis.on_time_probability.value,
            -b.sim_result.kpis.energy_cost.p50,
            -b.sim_result.kpis.breakdown_probability.value,
        )
        for b in resp.alternatives
    ]
    pareto_count = 0
    for i, oi in enumerate(objs):
        dominated = any(
            j != i
            and all(oj[k] >= oi[k] for k in range(3))
            and any(oj[k] > oi[k] for k in range(3))
            for j, oj in enumerate(objs)
        )
        if not dominated:
            pareto_count += 1
    assert pareto_count >= 2


@pytest.mark.verification
def test_counterfactual_valid_and_display_facts_grounded() -> None:
    """Counterfactual passes gate & avoids blocked operator; display_facts numbers appear in result/Deltas."""
    snap = make_default_snapshot()
    op_spec = _rush_operator_spec()
    resp = run_scenario(snap, op_spec, base_seed=DEFAULT_MASTER_SEED)

    assert not resp.operator_plan.gate_result.passed
    cf = resp.counterfactual
    assert cf is not None and cf.available
    assert cf.scenario is not None
    assert cf.gate_result is not None and cf.gate_result.passed
    assert cf.sim_result is not None
    assert schedule_key(cf.scenario) != schedule_key(op_spec)

    cf_delta = compute_counterfactual_delta(resp)
    assert cf_delta is not None

    # Every number appearing in display_facts must match a numeric value inside RunResponse or Deltas
    allowed_numbers = _collect_all_floats(resp.model_dump(mode="python"))
    number_re = re.compile(r"[+-]?\d+(?:\.\d+)?")
    for fact in resp.display_facts:
        for token in number_re.findall(fact):
            val = float(token)
            assert any(abs(val - ref) <= 0.055 for ref in allowed_numbers), (
                f"Ungrounded number {token} in display_fact: {fact!r}"
            )
