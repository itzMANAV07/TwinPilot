"""Optuna NSGA-II continuous multi-objective inverse optimizer with SimPy verification."""

from __future__ import annotations

from dataclasses import dataclass
import math
import time
from typing import TYPE_CHECKING, Literal

import numpy as np
import optuna

from backend.config import (
    ASSET_PRS1,
    BATCH_OFFSET_MAX_HOURS,
    BATCH_OFFSET_MIN_HOURS,
    BREAKDOWN_RED_MAX_PROB,
    DEFAULT_MASTER_SEED,
    MS_PER_SECOND,
    N_RUNS_FINAL,
    OPTUNA_BUDGET_S,
    OPTUNA_FINALISTS_COUNT,
    OPTUNA_OPTIMIZE_SEED,
    OPTUNA_SIMPY_TRIAL_RUNS,
    OPTUNA_TRIALS_SIMPY_FALLBACK,
    OPTUNA_TRIALS_SURROGATE,
    OPTUNA_VERIFY_RESERVE_S,
    PCT_SCALE,
    SHIFT_MAX_HOURS,
    SHIFT_MIN_HOURS,
    SPEED_MAX,
    SPEED_MIN,
    SURROGATE_BREAKDOWN_SCREEN_MARGIN,
    SURROGATE_NEAR_ZERO_TARGET_TOL,
    TEMP_LIMIT_C,
)
from backend.ml.surrogate import SurrogateEnsemble, SurrogatePrediction
from backend.plans.gate import evaluate_safety_gate
from backend.plans.runner import _evaluate_branch_trust
from backend.schemas import (
    BranchResult,
    ScenarioSpec,
    SimResult,
    TwinSnapshot,
)
from backend.sim.montecarlo import run_branches_batch
from backend.sim.physics import compute_gate_steady_state_temp_c
from backend.trust.envelope import ValidatedEnvelope, get_default_envelope

if TYPE_CHECKING:
    from backend.twin.state import TwinState

optuna.logging.set_verbosity(optuna.logging.WARNING)


@dataclass(frozen=True)
class OptimizationOutcome:
    """Internal result bundle produced by run_nsga2_optimization before API packaging."""

    finalists: list[BranchResult]
    path_used: Literal["surrogate_nsga2", "simpy_nsga2"]
    surrogate_used: bool
    n_trials_completed: int
    surrogate_rel_err: float | None
    warnings: list[str]
    wall_time_ms: float


def _constraint_vector(
    speed: float, breakdown_prob: float, *, bd_margin: float = 0.0
) -> list[float]:
    """Return Optuna <= 0 feasibility vector enforcing speed, thermal limit, and breakdown rules."""
    c_speed = max(SPEED_MIN - speed, speed - SPEED_MAX)
    t_ss_gate = compute_gate_steady_state_temp_c(speed, asset_id=ASSET_PRS1)
    c_temp = float(t_ss_gate - TEMP_LIMIT_C)
    c_bd = float(breakdown_prob - max(0.0, BREAKDOWN_RED_MAX_PROB - bd_margin))
    return [float(c_speed), c_temp, c_bd]


def _pick_three_finalists(
    trials: list[optuna.trial.FrozenTrial],
) -> list[tuple[str, str, optuna.trial.FrozenTrial]]:
    """Select (Max On-Time, Min Energy Cost, Closest to Ideal) from completed NSGA-II trials."""
    completed = [
        t
        for t in trials
        if t.state == optuna.trial.TrialState.COMPLETE and t.values is not None
    ]
    if not completed:
        raise RuntimeError("Optuna optimization completed with zero valid trials.")

    def _violation_sum(tr: optuna.trial.FrozenTrial) -> float:
        cons = tr.user_attrs.get("constraint", [0.0, 0.0, 0.0])
        return float(sum(max(0.0, float(c)) for c in cons))

    feasible = [t for t in completed if _violation_sum(t) <= 1e-12]
    pool = feasible if len(feasible) >= 1 else sorted(completed, key=_violation_sum)

    def _pick_unused(
        candidates: list[optuna.trial.FrozenTrial],
        used_numbers: set[int],
        score_fn,
    ) -> optuna.trial.FrozenTrial:
        unused = [c for c in candidates if c.number not in used_numbers]
        source = unused if unused else candidates
        return min(source, key=score_fn)

    used: set[int] = set()
    # 1. Max on-time (tie-break lower cost, lower breakdown)
    best_ot = _pick_unused(
        pool,
        used,
        lambda tr: (-float(tr.values[0]), float(tr.values[1]), float(tr.values[2]), tr.number),
    )
    used.add(best_ot.number)

    # 2. Min energy cost (tie-break higher on-time, lower breakdown)
    best_cost = _pick_unused(
        pool,
        used,
        lambda tr: (float(tr.values[1]), -float(tr.values[0]), float(tr.values[2]), tr.number),
    )
    used.add(best_cost.number)

    # 3. Closest to ideal after normalization across pool
    ots = np.array([float(t.values[0]) for t in pool], dtype=np.float64)
    costs = np.array([float(t.values[1]) for t in pool], dtype=np.float64)
    bds = np.array([float(t.values[2]) for t in pool], dtype=np.float64)

    ideal = np.array([float(np.max(ots)), float(np.min(costs)), float(np.min(bds))])
    nadir = np.array([float(np.min(ots)), float(np.max(costs)), float(np.max(bds))])
    spans = np.where(np.abs(nadir - ideal) > 1e-12, np.abs(nadir - ideal), 1.0)

    def _ideal_key(tr: optuna.trial.FrozenTrial) -> tuple[float, float, int]:
        vec = np.array(
            [float(tr.values[0]), float(tr.values[1]), float(tr.values[2])],
            dtype=np.float64,
        )
        dist = float(np.linalg.norm((vec - ideal) / spans))
        return (dist, -float(tr.values[0]), tr.number)

    best_ideal = _pick_unused(pool, used, _ideal_key)

    return [
        ("opt_max_on_time", "Max On-Time", best_ot),
        ("opt_min_cost", "Min Energy Cost", best_cost),
        ("opt_ideal", "Closest to Ideal", best_ideal),
    ]


def _compute_finalist_rel_error(
    predictions: list[SurrogatePrediction],
    sim_results: list[SimResult],
) -> float:
    """Compute mean P50 relative error between surrogate estimates and verified SimPy results."""
    rel_errs: list[float] = []
    for pred, sim_res in zip(predictions, sim_results):
        cost_true = float(sim_res.kpis.energy_cost.p50)
        if abs(cost_true) >= SURROGATE_NEAR_ZERO_TARGET_TOL:
            rel_errs.append(abs(pred.energy_cost_p50 - cost_true) / abs(cost_true))
        units_true = float(sim_res.kpis.units_completed.p50)
        if abs(units_true) >= SURROGATE_NEAR_ZERO_TARGET_TOL:
            rel_errs.append(abs(pred.units_completed_p50 - units_true) / abs(units_true))
    if not rel_errs:
        return 0.0
    return float(np.mean(rel_errs))


def run_nsga2_optimization(
    snapshot: TwinSnapshot,
    base_scenario: ScenarioSpec,
    *,
    use_surrogate: bool,
    surrogate: SurrogateEnsemble | None = None,
    n_trials: int | None = None,
    base_seed: int = OPTUNA_OPTIMIZE_SEED,
    budget_s: float = OPTUNA_BUDGET_S,
    n_runs_final: int = N_RUNS_FINAL,
    n_runs_trial: int = OPTUNA_SIMPY_TRIAL_RUNS,
    state: TwinState | None = None,
    envelope: ValidatedEnvelope | None = None,
    warnings: list[str] | None = None,
) -> OptimizationOutcome:
    """Run deterministic NSGA-II inverse search and re-verify top 3 finalists in full SimPy."""
    t_start = time.perf_counter()
    active_warnings = list(warnings or [])
    env = envelope if envelope is not None else get_default_envelope()

    if use_surrogate:
        if surrogate is None:
            raise ValueError("SurrogateEnsemble must be provided when use_surrogate=True.")
        target_trials = n_trials if n_trials is not None else OPTUNA_TRIALS_SURROGATE
        path_used: Literal["surrogate_nsga2", "simpy_nsga2"] = "surrogate_nsga2"
    else:
        target_trials = n_trials if n_trials is not None else OPTUNA_TRIALS_SIMPY_FALLBACK
        path_used = "simpy_nsga2"

    sampler = optuna.samplers.NSGAIISampler(
        seed=base_seed,
        constraints_func=lambda tr: tr.user_attrs["constraint"],
    )
    study = optuna.create_study(
        directions=["maximize", "minimize", "minimize"],
        sampler=sampler,
    )

    # Deterministically seed feasible anchor schedules so budget termination always has good trials
    study.enqueue_trial({"shift_hours": 0.0, "speed_multiplier": 1.0, "batch_offset_hours": 6.0})
    study.enqueue_trial({"shift_hours": 12.0, "speed_multiplier": 1.0, "batch_offset_hours": 6.0})
    study.enqueue_trial({"shift_hours": 36.0, "speed_multiplier": 1.10, "batch_offset_hours": 6.0})

    surrogate_preds_by_trial: dict[int, SurrogatePrediction] = {}

    def _objective(trial: optuna.Trial) -> tuple[float, float, float]:
        shift = trial.suggest_float("shift_hours", SHIFT_MIN_HOURS, SHIFT_MAX_HOURS)
        speed = trial.suggest_float("speed_multiplier", SPEED_MIN, SPEED_MAX)
        batch_off = trial.suggest_float(
            "batch_offset_hours", BATCH_OFFSET_MIN_HOURS, BATCH_OFFSET_MAX_HOURS
        )
        cand_spec = ScenarioSpec(
            scenario_id=f"{base_scenario.scenario_id}__trial_{trial.number:04d}",
            decision_type="combined",
            asset_id=ASSET_PRS1,
            shift_hours=shift,
            speed_multiplier=speed,
            batch_offset_hours=batch_off,
            order_quantity_delta_pct=base_scenario.order_quantity_delta_pct,
            horizon_hours=base_scenario.horizon_hours,
            source_text=f"Optuna trial {trial.number}",
        )

        if use_surrogate:
            assert surrogate is not None
            pred = surrogate.predict_one(cand_spec, snapshot.ambient_offset_c)
            surrogate_preds_by_trial[trial.number] = pred
            ot = pred.on_time_probability
            cost = pred.energy_cost_p50
            bd = pred.breakdown_probability
        else:
            sim_res = run_branches_batch(
                snapshot,
                [(cand_spec, n_runs_trial)],
                base_seed=DEFAULT_MASTER_SEED,
                use_pool=True,
            )[0]
            ot = float(sim_res.kpis.on_time_probability.value)
            cost = float(sim_res.kpis.energy_cost.p50)
            bd = float(sim_res.kpis.breakdown_probability.value)

        bd_margin = SURROGATE_BREAKDOWN_SCREEN_MARGIN if use_surrogate else 0.0
        trial.set_user_attr("constraint", _constraint_vector(speed, bd, bd_margin=bd_margin))
        return (ot, cost, bd)

    search_timeout_s = max(0.5, float(budget_s) - OPTUNA_VERIFY_RESERVE_S)
    study.optimize(_objective, n_trials=target_trials, timeout=search_timeout_s)

    picked = _pick_three_finalists(study.trials)[:OPTUNA_FINALISTS_COUNT]
    finalist_specs: list[ScenarioSpec] = []
    finalist_preds: list[SurrogatePrediction] = []
    for branch_id, _label, tr in picked:
        sid = f"{base_scenario.scenario_id}__{branch_id}"
        finalist_specs.append(
            ScenarioSpec(
                scenario_id=sid,
                decision_type="combined",
                asset_id=ASSET_PRS1,
                shift_hours=float(tr.params["shift_hours"]),
                speed_multiplier=float(tr.params["speed_multiplier"]),
                batch_offset_hours=float(tr.params["batch_offset_hours"]),
                order_quantity_delta_pct=base_scenario.order_quantity_delta_pct,
                horizon_hours=base_scenario.horizon_hours,
                source_text=f"Optuna finalist ({branch_id})",
            )
        )
        if use_surrogate and tr.number in surrogate_preds_by_trial:
            finalist_preds.append(surrogate_preds_by_trial[tr.number])

    # Mandatory re-verification in full SimPy Monte Carlo with shared CRN seeds
    t_sim = time.perf_counter()
    verified_sims = run_branches_batch(
        snapshot,
        [(spec, n_runs_final) for spec in finalist_specs],
        base_seed=DEFAULT_MASTER_SEED,
        use_pool=True,
    )
    sim_wall_ms = (time.perf_counter() - t_sim) * MS_PER_SECOND

    # If surrogate uncertainty caused any finalist to breach SimPy's safety gate,
    # backfill cleanly from feasible lower-breakdown Optuna trials verified in SimPy.
    completed_feasible = [
        tr
        for tr in study.trials
        if tr.state == optuna.trial.TrialState.COMPLETE
        and tr.values is not None
        and all(float(c) <= 1e-12 for c in tr.user_attrs.get("constraint", [0.0]))
    ]
    used_trial_nums = {tr.number for _, _, tr in picked}
    for i, ((branch_id, label, tr_orig), spec, sim_res) in enumerate(
        list(zip(picked, finalist_specs, verified_sims))
    ):
        if evaluate_safety_gate(spec, sim_res).passed:
            continue
        backups = sorted(
            (t for t in completed_feasible if t.number not in used_trial_nums),
            key=lambda t: (float(t.values[2]), float(t.values[1]), -float(t.values[0]), t.number),
        )[:4]
        if not backups:
            continue
        backup_specs = [
            ScenarioSpec(
                scenario_id=f"{base_scenario.scenario_id}__{branch_id}",
                decision_type="combined",
                asset_id=ASSET_PRS1,
                shift_hours=float(bt.params["shift_hours"]),
                speed_multiplier=float(bt.params["speed_multiplier"]),
                batch_offset_hours=float(bt.params["batch_offset_hours"]),
                order_quantity_delta_pct=base_scenario.order_quantity_delta_pct,
                horizon_hours=base_scenario.horizon_hours,
                source_text=f"Optuna finalist ({branch_id})",
            )
            for bt in backups
        ]
        backup_sims = run_branches_batch(
            snapshot,
            [(bs, n_runs_final) for bs in backup_specs],
            base_seed=DEFAULT_MASTER_SEED,
            use_pool=True,
        )
        for bt, bs, bsim in zip(backups, backup_specs, backup_sims):
            if evaluate_safety_gate(bs, bsim).passed:
                picked[i] = (branch_id, label, bt)
                finalist_specs[i] = bs
                verified_sims[i] = bsim
                used_trial_nums.add(bt.number)
                if use_surrogate and bt.number in surrogate_preds_by_trial and i < len(finalist_preds):
                    finalist_preds[i] = surrogate_preds_by_trial[bt.number]
                break

    per_branch_ms = sim_wall_ms / max(1, len(finalist_specs))
    verified_sims = [
        sr.model_copy(update={"wall_time_ms": per_branch_ms})
        for sr in verified_sims
    ]

    rel_err: float | None = (
        _compute_finalist_rel_error(finalist_preds, verified_sims)
        if use_surrogate and len(finalist_preds) == len(verified_sims)
        else None
    )

    finalists: list[BranchResult] = []
    for idx, ((branch_id, label, _), spec, sim_res) in enumerate(
        zip(picked, finalist_specs, verified_sims)
    ):
        gate_res = evaluate_safety_gate(spec, sim_res)
        trust_res = _evaluate_branch_trust(
            snapshot,
            spec,
            sim_res,
            state=state,
            surrogate_rel_err=rel_err,
            envelope=env,
        )
        e_chip = next((c for c in trust_res.chips if c.name == "E"), None)
        is_in_env = e_chip.status != "Block" if e_chip is not None else True
        finalists.append(
            BranchResult(
                branch_id=branch_id,
                label=label,
                scenario=spec,
                sim_result=sim_res,
                gate_result=gate_res,
                trust_result=trust_res,
                is_recommended=(branch_id == "opt_ideal" or (idx == 0 and len(picked) == 1)),
                is_in_envelope=is_in_env,
            )
        )

    return OptimizationOutcome(
        finalists=finalists,
        path_used=path_used,
        surrogate_used=use_surrogate,
        n_trials_completed=len(study.trials),
        surrogate_rel_err=rel_err,
        warnings=active_warnings,
        wall_time_ms=(time.perf_counter() - t_start) * MS_PER_SECOND,
    )
