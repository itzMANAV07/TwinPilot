"""Two-phase Monte Carlo scenario runner, tie-band selector, counterfactual, and deltas."""

from __future__ import annotations

import time
from itertools import combinations
from math import factorial
from typing import TYPE_CHECKING, Callable

import numpy as np

from backend.config import (
    CANDIDATE_GRID_SIZE_FULL,
    CHIP_PASS_MIN,
    CHIP_WARN_MIN,
    DEFAULT_MASTER_SEED,
    RECOMMENDATION_OUTPUT_TOLERANCE_PCT,
    RECOMMENDATION_PRESS_RISK_TARGET,
    MAX_VERIFIED_FINALISTS,
    MINUTES_PER_HOUR,
    MS_PER_SECOND,
    N_RUNS_FINAL,
    N_RUNS_SCREENING,
    PLANNER_BUDGET_S,
    PCT_SCALE,
    SNAPSHOT_CLEAN_R_SCORE,
    STALE_TICKS,
    TIE_BREAK_COST_DECIMALS,
)
from backend.forecast_calibration import load_interval_offsets
from backend.plans.candidates import (
    build_baseline_spec,
    build_candidate_specs,
    normalised_schedule_change_from_baseline,
    normalised_schedule_distance,
    schedule_key,
)
from backend.plans.gate import evaluate_safety_gate
from backend.schemas import (
    BranchResult,
    Counterfactual,
    Deltas,
    GateResult,
    KPIBand,
    KPIDelta,
    RunResponse,
    RiskAttribution,
    ScenarioSpec,
    SensorHealth,
    SimResult,
    TrustChip,
    TrustResult,
    TwinSnapshot,
)
from backend.sim.montecarlo import run_branches_batch
from backend.sim.order_context import resolve_order_target_units
from backend.trust.chips import evaluate_d_chip, evaluate_e_chip
from backend.trust.envelope import ValidatedEnvelope, get_default_envelope
from backend.trust.gates import evaluate_hard_gates
from backend.trust.overall import assemble_trust_result, evaluate_trust

if TYPE_CHECKING:
    from backend.twin.state import TwinState

ProgressCallback = Callable[[str, int, int, list[BranchResult]], None]

EvaluatedCandidate = tuple[ScenarioSpec, SimResult, GateResult]


def _attach_risk_attributions(
    branch: BranchResult,
    baseline: BranchResult,
    screened: list[EvaluatedCandidate],
    screening_runs: int,
) -> BranchResult:
    """Add exact discrete Shapley values when every required grid coalition exists."""
    axes = (
        ("Maintenance timing", "shift_hours"),
        ("Production speed", "speed_multiplier"),
        ("Batch timing", "batch_offset_hours"),
    )
    base = baseline.scenario
    target = branch.scenario
    active = [(label, field) for label, field in axes if getattr(base, field) != getattr(target, field)]
    if not active:
        return branch.model_copy(update={"risk_attributions": []})

    risk_by_key = {
        schedule_key(candidate_spec): result.kpis.breakdown_probability.value
        for candidate_spec, result, _ in screened
    }
    base_key = schedule_key(base)
    risk_by_key.setdefault(base_key, baseline.sim_result.kpis.breakdown_probability.value)

    coalition_risk: dict[frozenset[str], float] = {}
    feature_names = [field for _, field in active]
    for size in range(len(feature_names) + 1):
        for subset_tuple in combinations(feature_names, size):
            subset = frozenset(subset_tuple)
            values = {field: getattr(target if field in subset else base, field) for _, field in axes}
            key = (round(float(values["shift_hours"]), 6), round(float(values["speed_multiplier"]), 6), round(float(values["batch_offset_hours"]), 6))
            risk = risk_by_key.get(key)
            if risk is None:
                return branch.model_copy(update={"risk_attributions": []})
            coalition_risk[subset] = float(risk)

    n = len(feature_names)
    contributions: list[RiskAttribution] = []
    for label, field in active:
        value = 0.0
        others = [name for name in feature_names if name != field]
        for size in range(len(others) + 1):
            for subset_tuple in combinations(others, size):
                subset = frozenset(subset_tuple)
                weight = factorial(size) * factorial(n - size - 1) / factorial(n)
                value += weight * (
                    coalition_risk[subset | {field}] - coalition_risk[subset]
                )
        contributions.append(
            RiskAttribution(
                driver=label,
                contribution=float(value),
                screening_runs=screening_runs,
            )
        )
    return branch.model_copy(update={"risk_attributions": contributions})


class OrderDuePassedError(ValueError):
    """Raised when snapshot.order_due_tick is not strictly after snapshot.tick."""

    def __init__(self, snapshot_tick: int, order_due_tick: int) -> None:
        self.code = "order_due_passed"
        self.snapshot_tick = int(snapshot_tick)
        self.order_due_tick = int(order_due_tick)
        self.message = (
            f"Order due tick ({self.order_due_tick}) is not after snapshot tick "
            f"({self.snapshot_tick}); roll the order cycle forward or trigger "
            "rush_order before planning."
        )
        super().__init__(self.message)


def compute_kpi_delta(target: SimResult, reference: SimResult) -> KPIDelta:
    """Compute signed KPI differences (target - reference) in pure code."""
    tk = target.kpis
    rk = reference.kpis
    return KPIDelta(
        units_completed_p50_delta=float(tk.units_completed.p50 - rk.units_completed.p50),
        on_time_probability_delta=float(
            tk.on_time_probability.value - rk.on_time_probability.value
        ),
        energy_cost_p50_delta=float(tk.energy_cost.p50 - rk.energy_cost.p50),
        energy_kwh_p50_delta=float(tk.energy_kwh.p50 - rk.energy_kwh.p50),
        breakdown_probability_delta=float(
            tk.breakdown_probability.value - rk.breakdown_probability.value
        ),
        unplanned_downtime_hours_p50_delta=float(
            tk.unplanned_downtime_hours.p50 - rk.unplanned_downtime_hours.p50
        ),
    )


def compute_counterfactual_delta(response: RunResponse) -> KPIDelta | None:
    """Compute code-computed KPI differences counterfactual vs operator when available."""
    cf = response.counterfactual
    if cf is None or not cf.available or cf.sim_result is None:
        return None
    return compute_kpi_delta(cf.sim_result, response.operator_plan.sim_result)


def select_recommended_candidate(
    candidates: list[EvaluatedCandidate],
    *,
    operator_candidate: EvaluatedCandidate | None = None,
) -> EvaluatedCandidate:
    """Maximize safe output, then target 14% press risk among near-top plans."""
    if not candidates:
        if operator_candidate is None:
            raise ValueError("Candidate list cannot be empty.")

    # The operator plan was already verified at the same final run count as the
    # finalists. Include it in the recommendation decision, replacing any grid
    # result for the same schedule so a user's exact plan cannot be overlooked.
    by_schedule = {schedule_key(item[0]): item for item in candidates}
    if operator_candidate is not None:
        by_schedule[schedule_key(operator_candidate[0])] = operator_candidate
    candidates = list(by_schedule.values())

    passing = [item for item in candidates if item[2].passed]
    if passing:
        # First maximize median output subject to every hard safety gate. Within
        # a 1% output band, use the available risk budget toward the 14% target
        # while remaining below the hard 15% breakdown limit.
        max_units = max(item[1].kpis.units_completed.p50 for item in passing)
        if max_units > 0.0:
            max_loss = max_units * RECOMMENDATION_OUTPUT_TOLERANCE_PCT
            near_max_output = [
                item
                for item in passing
                if item[1].kpis.units_completed.p50 >= max_units - max_loss
            ]
            return min(
                near_max_output,
                key=lambda item: (
                    abs(
                        item[1].kpis.breakdown_probability.value
                        - RECOMMENDATION_PRESS_RISK_TARGET
                    ),
                    -item[1].kpis.units_completed.p50,
                    -item[1].kpis.on_time_probability.value,
                    round(item[1].kpis.energy_cost.p50, TIE_BREAK_COST_DECIMALS),
                    normalised_schedule_change_from_baseline(item[0]),
                    item[0].scenario_id,
                ),
            )

        # With no output, retain the safer existing tie-breaks instead of
        # deliberately choosing a riskier idle plan to reach the target.
        return min(
            passing,
            key=lambda item: (
                -item[1].kpis.on_time_probability.value,
                item[1].kpis.breakdown_probability.value,
                round(item[1].kpis.energy_cost.p50, TIE_BREAK_COST_DECIMALS),
                normalised_schedule_change_from_baseline(item[0]),
                item[0].scenario_id,
            ),
        )

    # If every option is blocked, show the least risky blocked option so the
    # recommendation never treats a safety violation as a production tradeoff.
    return min(
        candidates,
        key=lambda item: (
            sum(1 for rule in item[2].rules_checked if rule.blocking and not rule.passed),
            item[1].kpis.breakdown_probability.value,
            -item[1].kpis.units_completed.p50,
            round(item[1].kpis.energy_cost.p50, TIE_BREAK_COST_DECIMALS),
            item[0].scenario_id,
        ),
    )


def select_alternatives(
    candidates: list[EvaluatedCandidate],
) -> tuple[EvaluatedCandidate, EvaluatedCandidate, EvaluatedCandidate]:
    """Select (Max Throughput, Min Energy, Balanced Safe) from gate-passing candidates."""
    if not candidates:
        raise ValueError("Candidate list cannot be empty.")

    passing = [item for item in candidates if item[2].passed]
    pool = passing if passing else candidates

    max_throughput = max(
        pool,
        key=lambda item: (
            item[1].kpis.on_time_probability.value,
            item[1].kpis.units_completed.p50,
            -item[1].kpis.energy_cost.p50,
            -item[1].kpis.breakdown_probability.value,
        ),
    )
    min_energy = min(
        pool,
        key=lambda item: (
            round(item[1].kpis.energy_cost.p50, TIE_BREAK_COST_DECIMALS),
            round(item[1].kpis.energy_kwh.p50, TIE_BREAK_COST_DECIMALS),
            -item[1].kpis.on_time_probability.value,
            item[0].scenario_id,
        ),
    )

    # Balanced Safe: smallest normalised Euclidean distance to ideal point (max ot, min cost, min bd)
    ots = np.array([item[1].kpis.on_time_probability.value for item in pool], dtype=np.float64)
    costs = np.array([item[1].kpis.energy_cost.p50 for item in pool], dtype=np.float64)
    bds = np.array([item[1].kpis.breakdown_probability.value for item in pool], dtype=np.float64)

    ideal = np.array([float(np.max(ots)), float(np.min(costs)), float(np.min(bds))], dtype=np.float64)
    nadir = np.array([float(np.min(ots)), float(np.max(costs)), float(np.max(bds))], dtype=np.float64)
    spans = np.where(np.abs(nadir - ideal) > 1e-12, np.abs(nadir - ideal), 1.0)

    def _ideal_distance(idx: int) -> tuple[float, float, float, str]:
        vec = np.array([ots[idx], costs[idx], bds[idx]], dtype=np.float64)
        dist = float(np.linalg.norm((vec - ideal) / spans))
        return (
            dist,
            -ots[idx],
            costs[idx],
            pool[idx][0].scenario_id,
        )

    best_bal_idx = min(range(len(pool)), key=_ideal_distance)
    balanced_safe = pool[best_bal_idx]
    return max_throughput, min_energy, balanced_safe


def rank_counterfactual_candidates(
    candidates: list[EvaluatedCandidate],
    operator_spec: ScenarioSpec,
    operator_gate: GateResult,
) -> list[EvaluatedCandidate]:
    """Rank gate-passing candidates closest in schedule space to the operator plan."""
    passing = [item for item in candidates if item[2].passed]
    op_key = schedule_key(operator_spec)
    if not operator_gate.passed:
        passing = [item for item in passing if schedule_key(item[0]) != op_key]
    return sorted(
        passing,
        key=lambda item: (
            normalised_schedule_distance(item[0], operator_spec),
            item[1].kpis.breakdown_probability.value,
            item[1].kpis.energy_cost.p50,
            item[0].scenario_id,
        ),
    )


def _evaluate_branch_trust(
    snapshot: TwinSnapshot,
    branch_spec: ScenarioSpec,
    sim_result: SimResult,
    *,
    state: TwinState | None = None,
    sensor_health: SensorHealth | None = None,
    trust_r_chip: TrustChip | None = None,
    surrogate_rel_err: float | None = None,
    envelope: ValidatedEnvelope | None = None,
) -> TrustResult:
    """Evaluate branch TrustResult using live TwinState if provided, else TwinSnapshot."""
    if state is not None and sensor_health is None and trust_r_chip is None:
        return evaluate_trust(
            state,
            branch_spec,
            sim_result,
            surrogate_rel_err=surrogate_rel_err,
            envelope=envelope,
        )

    stale_ticks = max(0, int(snapshot.tick) - int(snapshot.last_telemetry_tick))
    is_stale = stale_ticks > STALE_TICKS
    health = (
        sensor_health
        if sensor_health is not None
        else SensorHealth(
            healthy=not (snapshot.sensor_fault_active or is_stale),
            stale_ticks=stale_ticks,
            is_stale=is_stale,
            stuck=False,
            missing_frames=False,
            out_of_range=False,
            spike_detected=snapshot.sensor_fault_active,
            fault_tags=["snapshot_sensor_fault"] if snapshot.sensor_fault_active else [],
            reasons=(
                ["Snapshot indicates healthy telemetry stream."]
                if not (snapshot.sensor_fault_active or is_stale)
                else ["Snapshot indicates stale or faulted telemetry."]
            ),
            checked_at_tick=snapshot.tick,
        )
    )
    gates = evaluate_hard_gates(branch_spec, snapshot, sim_result, sensor_health=health)

    if trust_r_chip is not None:
        r_chip = trust_r_chip
    elif not health.healthy:
        r_chip = TrustChip(
            name="R",
            label="Residual health",
            status="Block",
            score=0.0,
            reason=(
                f"sensor fault suspected (stale={is_stale}, fault={snapshot.sensor_fault_active}); "
                f"R=0.00 < {CHIP_WARN_MIN:.2f} (Block)"
            ),
            active=True,
        )
    elif snapshot.drift_active:
        r_chip = TrustChip(
            name="R",
            label="Residual health",
            status="Block",
            score=0.0,
            reason=f"R=0.00 < {CHIP_WARN_MIN:.2f} (Block; drift_active=True on snapshot)",
            active=True,
        )
    else:
        r_chip = TrustChip(
            name="R",
            label="Residual health",
            status="Pass",
            score=SNAPSHOT_CLEAN_R_SCORE,
            reason=(
                f"R={SNAPSHOT_CLEAN_R_SCORE:.2f} >= {CHIP_PASS_MIN:.2f} "
                f"(Pass; snapshot baseline mismatch)"
            ),
            active=True,
        )

    e_chip = evaluate_e_chip(
        branch_spec, snapshot.ambient_offset_c, envelope=envelope
    )
    d_chip = evaluate_d_chip(surrogate_rel_err)
    return assemble_trust_result(
        gates=gates,
        chips=[r_chip, e_chip, d_chip],
        sensor_health=health,
        sim_result=sim_result,
    )


def _run_batch_timed(
    snapshot: TwinSnapshot,
    branch_specs: list[tuple[ScenarioSpec, int]],
    *,
    base_seed: int,
    use_pool: bool,
    progress_cb: ProgressCallback | None = None,
    progress_phase: str | None = None,
    progress_offset: int = 0,
    progress_total: int = 0,
    partial_branches: list[BranchResult] | None = None,
) -> list[SimResult]:
    """Execute SimPy Monte Carlo batch and populate positive per-branch wall_time_ms."""
    if not branch_specs:
        return []
    t0 = time.perf_counter()
    results = run_branches_batch(
        snapshot,
        branch_specs,
        base_seed=base_seed,
        use_pool=use_pool,
        progress_cb=(
            (lambda done, _total: progress_cb(
                progress_phase or "Simulation",
                progress_offset + done,
                max(progress_total, progress_offset + _total),
                partial_branches or [],
            ))
            if progress_cb is not None
            else None
        ),
    )
    elapsed_ms = max(0.01, (time.perf_counter() - t0) * MS_PER_SECOND)
    total_runs = max(1, sum(n for _, n in branch_specs))
    timed: list[SimResult] = []
    for res in results:
        branch_ms = max(0.01, elapsed_ms * (res.n_runs / float(total_runs)))
        timed.append(res.model_copy(update={"wall_time_ms": float(branch_ms)}))
    return timed


def _make_branch(
    *,
    branch_id: str,
    label: str,
    spec: ScenarioSpec,
    sim_result: SimResult,
    snapshot: TwinSnapshot,
    is_recommended: bool,
    state: TwinState | None,
    sensor_health: SensorHealth | None,
    trust_r_chip: TrustChip | None,
    surrogate_rel_err: float | None,
    envelope: ValidatedEnvelope,
) -> BranchResult:
    """Evaluate gate + trust and construct a complete BranchResult."""
    # Present calibrated forecast ranges while retaining the Monte Carlo median.
    # The additive margins are fitted on separate PlantSim trajectories.
    offsets = load_interval_offsets()
    raw_kpis = sim_result.kpis
    calibrated_kpis = raw_kpis.model_copy(update={
        name: KPIBand(
            p10=max(0.0, getattr(raw_kpis, name).p10 - offsets[name]),
            p50=getattr(raw_kpis, name).p50,
            p90=getattr(raw_kpis, name).p90 + offsets[name],
        )
        for name in offsets
    })
    sim_result = sim_result.model_copy(update={"kpis": calibrated_kpis})
    gate_result = evaluate_safety_gate(spec, sim_result)
    trust_result = _evaluate_branch_trust(
        snapshot,
        spec,
        sim_result,
        state=state,
        sensor_health=sensor_health,
        trust_r_chip=trust_r_chip,
        surrogate_rel_err=surrogate_rel_err,
        envelope=envelope,
    )
    e_chip = next((c for c in trust_result.chips if c.name == "E"), None)
    in_env = bool(e_chip is not None and e_chip.status != "Block")
    return BranchResult(
        branch_id=branch_id,
        label=label,
        scenario=spec,
        sim_result=sim_result,
        gate_result=gate_result,
        trust_result=trust_result,
        is_recommended=is_recommended,
        is_in_envelope=in_env,
    )


def _build_display_facts(
    *,
    baseline: BranchResult,
    operator: BranchResult,
    recommended: BranchResult,
    deltas: Deltas,
    counterfactual: Counterfactual | None,
    trust_summary: TrustResult,
) -> list[str]:
    """Generate deterministic code-computed facts using ONLY numbers present in RunResponse/Deltas."""
    b_k = baseline.sim_result.kpis
    o_k = operator.sim_result.kpis
    r_k = recommended.sim_result.kpis
    d_ob = deltas.operator_vs_baseline
    d_ro = deltas.recommended_vs_operator
    d_rb = deltas.recommended_vs_baseline

    facts = [
        (
            f"Baseline: on-time probability {b_k.on_time_probability.value:.2f} "
            f"(Wilson {b_k.on_time_probability.wilson_low:.2f} to {b_k.on_time_probability.wilson_high:.2f}), "
            f"breakdown probability {b_k.breakdown_probability.value:.2f}, "
            f"energy cost P50 {b_k.energy_cost.p50:.1f}, units P50 {b_k.units_completed.p50:.0f}"
        ),
        (
            f"Operator plan: on-time probability {o_k.on_time_probability.value:.2f}, "
            f"breakdown probability {o_k.breakdown_probability.value:.2f}, "
            f"energy cost P50 {o_k.energy_cost.p50:.1f}, units P50 {o_k.units_completed.p50:.0f}, "
            f"gate status {operator.gate_result.status}"
        ),
        (
            f"Recommended plan: on-time probability {r_k.on_time_probability.value:.2f}, "
            f"breakdown probability {r_k.breakdown_probability.value:.2f}, "
            f"energy cost P50 {r_k.energy_cost.p50:.1f}, units P50 {r_k.units_completed.p50:.0f}, "
            f"gate status {recommended.gate_result.status}"
        ),
        (
            f"Operator vs Baseline deltas: on-time {d_ob.on_time_probability_delta:+.2f}, "
            f"breakdown {d_ob.breakdown_probability_delta:+.2f}, "
            f"energy cost P50 {d_ob.energy_cost_p50_delta:+.1f}"
        ),
        (
            f"Recommended vs Operator deltas: on-time {d_ro.on_time_probability_delta:+.2f}, "
            f"breakdown {d_ro.breakdown_probability_delta:+.2f}, "
            f"energy cost P50 {d_ro.energy_cost_p50_delta:+.1f}"
        ),
        (
            f"Recommended vs Baseline deltas: on-time {d_rb.on_time_probability_delta:+.2f}, "
            f"breakdown {d_rb.breakdown_probability_delta:+.2f}, "
            f"energy cost P50 {d_rb.energy_cost_p50_delta:+.1f}"
        ),
        (
            f"Trust status: {trust_summary.status} ({trust_summary.result_label}), "
            f"heuristic index {trust_summary.index:.1f}, "
            f"simulation runs per branch {recommended.sim_result.n_runs}"
        ),
    ]
    if counterfactual is not None and counterfactual.available and counterfactual.sim_result is not None:
        cf_k = counterfactual.sim_result.kpis
        facts.append(
            f"Counterfactual closest gate-passing schedule: normalised distance "
            f"{counterfactual.normalised_distance:.3f}, "
            f"breakdown probability {cf_k.breakdown_probability.value:.2f}, "
            f"energy cost P50 {cf_k.energy_cost.p50:.1f}"
        )
    return facts


def _select_pareto_non_dominated_note(alternatives: list[BranchResult]) -> list[bool]:
    """Return Pareto optimality booleans over (on_time, -cost_p50, -breakdown) among alternatives."""
    objs = [
        (
            b.sim_result.kpis.on_time_probability.value,
            -b.sim_result.kpis.energy_cost.p50,
            -b.sim_result.kpis.breakdown_probability.value,
        )
        for b in alternatives
    ]
    flags: list[bool] = []
    for i, oi in enumerate(objs):
        dominated = any(
            j != i
            and all(oj[k] >= oi[k] for k in range(3))
            and any(oj[k] > oi[k] for k in range(3))
            for j, oj in enumerate(objs)
        )
        flags.append(not dominated)
    return flags


def run_scenario(
    snapshot: TwinSnapshot,
    spec: ScenarioSpec,
    base_seed: int = DEFAULT_MASTER_SEED,
    progress_cb: ProgressCallback | None = None,
    *,
    state: TwinState | None = None,
    sensor_health: SensorHealth | None = None,
    trust_r_chip: TrustChip | None = None,
    surrogate_rel_err: float | None = None,
    envelope: ValidatedEnvelope | None = None,
    budget_s: float = PLANNER_BUDGET_S,
    use_pool: bool = True,
    n_runs_final: int = N_RUNS_FINAL,
    n_runs_screening: int = N_RUNS_SCREENING,
    grid_size: int = CANDIDATE_GRID_SIZE_FULL,
    request_supported: bool = True,
    request_message: str = "",
    operator_guidance: str = "",
) -> RunResponse:
    """Run two-phase Monte Carlo comparison, safety gate, trust assessment, and counterfactual."""
    if snapshot.order_due_tick <= snapshot.tick:
        raise OrderDuePassedError(snapshot.tick, snapshot.order_due_tick)
    t_start = time.perf_counter()
    env = envelope if envelope is not None else get_default_envelope()

    baseline_spec = build_baseline_spec(spec)
    order_target_units = resolve_order_target_units(snapshot, spec)
    order_hours_available = max(
        0.0, (snapshot.order_due_tick - snapshot.tick) / float(MINUTES_PER_HOUR)
    )
    operator_spec = spec
    candidate_specs = (
        build_candidate_specs(spec, grid_size=grid_size) if request_supported else []
    )

    # Estimated total runs: 2x50 + 18x20 + up to 4x50
    est_total_runs = (
        2 * n_runs_final
        + len(candidate_specs) * n_runs_screening
        + (MAX_VERIFIED_FINALISTS * n_runs_final if request_supported else 0)
    )

    # ------------------------------------------------------------------
    # Phase A: Baseline and Operator plan at final N (50)
    # ------------------------------------------------------------------
    phase_a_sims = _run_batch_timed(
        snapshot,
        [(baseline_spec, n_runs_final), (operator_spec, n_runs_final)],
        base_seed=base_seed,
        use_pool=use_pool,
    )
    baseline_branch = _make_branch(
        branch_id="baseline",
        label="Baseline",
        spec=baseline_spec,
        sim_result=phase_a_sims[0],
        snapshot=snapshot,
        is_recommended=False,
        state=state,
        sensor_health=sensor_health,
        trust_r_chip=trust_r_chip,
        surrogate_rel_err=surrogate_rel_err,
        envelope=env,
    )
    operator_branch = _make_branch(
        branch_id="operator",
        label="Operator",
        spec=operator_spec,
        sim_result=phase_a_sims[1],
        snapshot=snapshot,
        is_recommended=False,
        state=state,
        sensor_health=sensor_health,
        trust_r_chip=trust_r_chip,
        surrogate_rel_err=surrogate_rel_err,
        envelope=env,
    )
    runs_done = 2 * n_runs_final

    if progress_cb is not None:
        progress_cb("Phase A", runs_done, est_total_runs, [baseline_branch, operator_branch])

    if not request_supported:
        # Never turn an unparsed idea into an unrelated optimisation. Compare the
        # current plan with the unscored request placeholder and recommend staying put.
        recommended_fallback = baseline_branch.model_copy(
            update={
                "branch_id": "recommended",
                "label": "Keep current plan",
                "is_recommended": True,
            }
        )
        cf_empty = Counterfactual(
            available=False,
            summary="The request was not supported, so no alternative plan was searched.",
        )
        deltas = Deltas(
            operator_vs_baseline=compute_kpi_delta(
                operator_branch.sim_result, baseline_branch.sim_result
            ),
            recommended_vs_baseline=compute_kpi_delta(
                recommended_fallback.sim_result, baseline_branch.sim_result
            ),
            recommended_vs_operator=compute_kpi_delta(
                recommended_fallback.sim_result, operator_branch.sim_result
            ),
        )
        facts = _build_display_facts(
            baseline=baseline_branch,
            operator=operator_branch,
            recommended=recommended_fallback,
            deltas=deltas,
            counterfactual=cf_empty,
            trust_summary=operator_branch.trust_result,
        )
        return RunResponse(
            scenario_id=spec.scenario_id,
            snapshot_tick=snapshot.tick,
            request_supported=False,
            request_message=request_message,
            operator_guidance=operator_guidance,
            order_target_units=order_target_units,
            order_hours_available=order_hours_available,
            baseline=baseline_branch,
            operator_plan=operator_branch,
            recommended_plan=recommended_fallback,
            alternatives=[],
            branches=[baseline_branch, operator_branch, recommended_fallback],
            deltas=deltas,
            counterfactual=cf_empty,
            display_facts=facts,
            trust_summary=operator_branch.trust_result,
            budget_exceeded=False,
            partial=False,
            degradation_applied=[],
        )

    # Check budget right after Phase A -> return partial result cleanly if exceeded
    if (time.perf_counter() - t_start) >= budget_s:
        fallback_rec = (
            baseline_branch
            if baseline_branch.gate_result.passed or not operator_branch.gate_result.passed
            else operator_branch
        )
        recommended_fallback = fallback_rec.model_copy(
            update={"branch_id": "recommended", "label": "Recommended (Partial)", "is_recommended": True}
        )
        cf_empty = Counterfactual(
            available=False,
            summary="Budget exceeded after Phase A; candidate screening skipped.",
        )
        deltas = Deltas(
            operator_vs_baseline=compute_kpi_delta(
                operator_branch.sim_result, baseline_branch.sim_result
            ),
            recommended_vs_baseline=compute_kpi_delta(
                recommended_fallback.sim_result, baseline_branch.sim_result
            ),
            recommended_vs_operator=compute_kpi_delta(
                recommended_fallback.sim_result, operator_branch.sim_result
            ),
        )
        trust_summary = operator_branch.trust_result
        facts = _build_display_facts(
            baseline=baseline_branch,
            operator=operator_branch,
            recommended=recommended_fallback,
            deltas=deltas,
            counterfactual=cf_empty,
            trust_summary=trust_summary,
        )
        return RunResponse(
            scenario_id=spec.scenario_id,
            snapshot_tick=snapshot.tick,
            request_supported=request_supported,
            request_message=request_message,
            operator_guidance=operator_guidance,
            order_target_units=order_target_units,
            order_hours_available=order_hours_available,
            baseline=baseline_branch,
            operator_plan=operator_branch,
            recommended_plan=recommended_fallback,
            alternatives=[],
            branches=[baseline_branch, operator_branch, recommended_fallback],
            deltas=deltas,
            counterfactual=cf_empty,
            display_facts=facts,
            trust_summary=trust_summary,
            budget_exceeded=True,
            partial=True,
            degradation_applied=["budget_hit_after_phase_a"],
        )

    # ------------------------------------------------------------------
    # Phase B: Screen all 18 candidates at N=20
    # ------------------------------------------------------------------
    screen_sims = _run_batch_timed(
        snapshot,
        [(c, n_runs_screening) for c in candidate_specs],
        base_seed=base_seed,
        use_pool=use_pool,
        progress_cb=progress_cb,
        progress_phase=f"Screening {len(candidate_specs)} candidates",
        progress_offset=runs_done,
        progress_total=est_total_runs,
        partial_branches=[baseline_branch, operator_branch],
    )
    runs_done += len(candidate_specs) * n_runs_screening
    screened: list[EvaluatedCandidate] = [
        (c, s, evaluate_safety_gate(c, s))
        for c, s in zip(candidate_specs, screen_sims)
    ]

    rec_cand = select_recommended_candidate(screened)
    max_tp_cand, min_en_cand, bal_cand = select_alternatives(screened)
    cf_ranked = rank_counterfactual_candidates(
        screened, operator_spec, operator_branch.gate_result
    )

    budget_exceeded = False
    degradation_applied: list[str] = []

    if (time.perf_counter() - t_start) >= budget_s:
        # Budget hit after screening: promote screening results directly with partial flag
        budget_exceeded = True
        degradation_applied.append("budget_hit_after_screening")
        verified_by_key: dict[tuple[float, float, float], tuple[ScenarioSpec, SimResult, GateResult]] = {
            schedule_key(rec_cand[0]): rec_cand,
            schedule_key(max_tp_cand[0]): max_tp_cand,
            schedule_key(min_en_cand[0]): min_en_cand,
            schedule_key(bal_cand[0]): bal_cand,
        }
        if cf_ranked:
            verified_by_key[schedule_key(cf_ranked[0][0])] = cf_ranked[0]
    else:
        # Deduplicate finalist specs before re-running at n_runs_final.
        # Fill up to MAX_VERIFIED_FINALISTS slots with top counterfactuals in one batch
        # to avoid extra pool round-trips if cf_ranked[0] fails at N=50.
        finalist_requests: list[ScenarioSpec] = []
        seen_keys: set[tuple[float, float, float]] = set()
        for cand_spec, _, _ in [rec_cand, max_tp_cand, min_en_cand, bal_cand]:
            key = schedule_key(cand_spec)
            if key not in seen_keys:
                seen_keys.add(key)
                finalist_requests.append(cand_spec)
        for cand_spec, _, _ in cf_ranked:
            key = schedule_key(cand_spec)
            if key in seen_keys:
                continue
            if len(finalist_requests) >= MAX_VERIFIED_FINALISTS and cf_ranked[0][0] != cand_spec:
                break
            seen_keys.add(key)
            finalist_requests.append(cand_spec)

        fin_sims = _run_batch_timed(
            snapshot,
            [(s, n_runs_final) for s in finalist_requests],
            base_seed=base_seed,
            use_pool=use_pool,
            progress_cb=progress_cb,
            progress_phase="Verifying finalists",
            progress_offset=runs_done,
            progress_total=est_total_runs,
            partial_branches=[baseline_branch, operator_branch],
        )
        runs_done += len(finalist_requests) * n_runs_final
        verified_by_key = {
            schedule_key(s): (s, r, evaluate_safety_gate(s, r))
            for s, r in zip(finalist_requests, fin_sims)
        }

        # Ensure Counterfactual (and Recommended) remain verified gate-passing at N=50;
        # if screening N=20 passed on the edge of 0.15 breakdown but N=50 tripped >0.15,
        # verify subsequent counterfactual candidates within remaining budget.
        for cand_spec, _, _ in cf_ranked[1:]:
            cf_ok = any(
                verified_by_key[schedule_key(cs)][2].passed
                for cs, _, _ in cf_ranked
                if schedule_key(cs) in verified_by_key
            )
            if cf_ok or (time.perf_counter() - t_start) >= budget_s:
                if not cf_ok:
                    budget_exceeded = True
                    degradation_applied.append("budget_hit_during_counterfactual_verification")
                break
            ck = schedule_key(cand_spec)
            if ck not in verified_by_key:
                extra_res = _run_batch_timed(
                    snapshot,
                    [(cand_spec, n_runs_final)],
                    base_seed=base_seed,
                    use_pool=use_pool,
                    progress_cb=progress_cb,
                    progress_phase="Verifying safe counterfactual",
                    progress_offset=runs_done,
                    progress_total=est_total_runs,
                    partial_branches=[baseline_branch, operator_branch],
                )[0]
                runs_done += n_runs_final
                verified_by_key[ck] = (
                    cand_spec,
                    extra_res,
                    evaluate_safety_gate(cand_spec, extra_res),
                )

        if (time.perf_counter() - t_start) >= budget_s and not budget_exceeded:
            budget_exceeded = True
            degradation_applied.append("budget_hit_after_phase_b")

    # Resolve verified Recommended branch (if verified finalist failed at N=50, choose best verified passing)
    # The requested schedule is compared against the baseline, so keep that
    # same verified baseline eligible for recommendation selection. Without it,
    # the planner could recommend a lower-output finalist even when doing
    # nothing is safe and delivers more.
    verified_pool = [
        *verified_by_key.values(),
        (baseline_spec, baseline_branch.sim_result, baseline_branch.gate_result),
    ]
    operator_verified: EvaluatedCandidate = (
        operator_spec,
        operator_branch.sim_result,
        operator_branch.gate_result,
    )
    rec_verified = select_recommended_candidate(
        verified_pool,
        operator_candidate=operator_verified,
    )
    rec_key = schedule_key(rec_verified[0])

    recommended_branch = _make_branch(
        branch_id="recommended",
        label="Recommended",
        spec=rec_verified[0].model_copy(update={"scenario_id": f"{spec.scenario_id}__recommended"}),
        sim_result=rec_verified[1].model_copy(
            update={"scenario_id": f"{spec.scenario_id}__recommended"}
        ),
        snapshot=snapshot,
        is_recommended=True,
        state=state,
        sensor_health=sensor_health,
        trust_r_chip=trust_r_chip,
        surrogate_rel_err=surrogate_rel_err,
        envelope=env,
    )

    alt_defs = [
        ("alt_max_throughput", "Max Throughput", max_tp_cand),
        ("alt_min_energy", "Min Energy", min_en_cand),
        ("alt_balanced_safe", "Balanced Safe", bal_cand),
    ]
    alternatives: list[BranchResult] = []
    for alt_id, alt_label, screened_item in alt_defs:
        ver_spec, ver_sim, _ = verified_by_key[schedule_key(screened_item[0])]
        alt_scen_id = f"{spec.scenario_id}__{alt_id}"
        alternatives.append(
            _make_branch(
                branch_id=alt_id,
                label=alt_label,
                spec=ver_spec.model_copy(update={"scenario_id": alt_scen_id}),
                sim_result=ver_sim.model_copy(update={"scenario_id": alt_scen_id}),
                snapshot=snapshot,
                is_recommended=(schedule_key(ver_spec) == rec_key),
                state=state,
                sensor_health=sensor_health,
                trust_r_chip=trust_r_chip,
                surrogate_rel_err=surrogate_rel_err,
                envelope=env,
            )
        )

    # Resolve Counterfactual from verified gate-passing candidates closest to operator
    cf_branch: EvaluatedCandidate | None = None
    for cand_spec, _, _ in cf_ranked:
        ck = schedule_key(cand_spec)
        if ck in verified_by_key and verified_by_key[ck][2].passed:
            cf_branch = verified_by_key[ck]
            break

    if cf_branch is not None:
        cf_spec, cf_sim, cf_gate = cf_branch
        dist = normalised_schedule_distance(cf_spec, operator_spec)
        cf_delta = compute_kpi_delta(cf_sim, operator_branch.sim_result)
        counterfactual = Counterfactual(
            available=True,
            scenario=cf_spec,
            sim_result=cf_sim,
            gate_result=cf_gate,
            normalised_distance=dist,
            summary=(
                f"Closest gate-passing alternative to Operator plan: "
                f"shift={cf_spec.shift_hours}h, speed={cf_spec.speed_multiplier}x, "
                f"batch_offset={cf_spec.batch_offset_hours}h (dist={dist:.3f}, "
                f"dOnTime={cf_delta.on_time_probability_delta:+.2f}, "
                f"dBreakdown={cf_delta.breakdown_probability_delta:+.2f}, "
                f"dCost={cf_delta.energy_cost_p50_delta:+.1f})."
            ),
        )
    else:
        counterfactual = Counterfactual(
            available=False,
            summary="No gate-passing counterfactual found within verified candidates.",
        )

    baseline_branch = _attach_risk_attributions(baseline_branch, baseline_branch, screened, n_runs_screening)
    operator_branch = _attach_risk_attributions(operator_branch, baseline_branch, screened, n_runs_screening)
    recommended_branch = _attach_risk_attributions(recommended_branch, baseline_branch, screened, n_runs_screening)
    alternatives = [
        _attach_risk_attributions(branch, baseline_branch, screened, n_runs_screening)
        for branch in alternatives
    ]

    # The hourly view uses one deterministic SimPy path per main branch. It is
    # explicitly separate from the 50-run KPIs used by safety and approval.
    all_branches = [baseline_branch, operator_branch, recommended_branch, *alternatives]
    deltas = Deltas(
        operator_vs_baseline=compute_kpi_delta(
            operator_branch.sim_result, baseline_branch.sim_result
        ),
        recommended_vs_baseline=compute_kpi_delta(
            recommended_branch.sim_result, baseline_branch.sim_result
        ),
        recommended_vs_operator=compute_kpi_delta(
            recommended_branch.sim_result, operator_branch.sim_result
        ),
    )
    trust_summary = recommended_branch.trust_result
    facts = _build_display_facts(
        baseline=baseline_branch,
        operator=operator_branch,
        recommended=recommended_branch,
        deltas=deltas,
        counterfactual=counterfactual,
        trust_summary=trust_summary,
    )

    if progress_cb is not None:
        progress_cb("Phase B", runs_done, max(runs_done, est_total_runs), all_branches)

    return RunResponse(
        scenario_id=spec.scenario_id,
        snapshot_tick=snapshot.tick,
        request_supported=request_supported,
        request_message=request_message,
        operator_guidance=operator_guidance,
        order_target_units=order_target_units,
        order_hours_available=order_hours_available,
        baseline=baseline_branch,
        operator_plan=operator_branch,
        recommended_plan=recommended_branch,
        alternatives=alternatives,
        branches=all_branches,
        deltas=deltas,
        counterfactual=counterfactual,
        display_facts=facts,
        trust_summary=trust_summary,
        budget_exceeded=budget_exceeded,
        partial=budget_exceeded,
        degradation_applied=degradation_applied,
    )
