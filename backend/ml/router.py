"""Trust-aware optimization router dispatching surrogate NSGA-II vs SimPy NSGA-II."""

from __future__ import annotations

from typing import TYPE_CHECKING

import backend.config as cfg
from backend.config import (
    N_RUNS_FINAL,
    OPTUNA_BUDGET_S,
    OPTUNA_OPTIMIZE_SEED,
    OPTUNA_SIMPY_TRIAL_RUNS,
    OPTUNA_TRIALS_SIMPY_FALLBACK,
    OPTUNA_TRIALS_SURROGATE,
)
from backend.ml.optimize import run_nsga2_optimization
from backend.ml.surrogate import SurrogateEnsemble, get_default_surrogate
from backend.schemas import (
    OptimizeResponse,
    ScenarioSpec,
    TwinSnapshot,
)
from backend.trust.chips import evaluate_e_chip
from backend.trust.envelope import ValidatedEnvelope, get_default_envelope

if TYPE_CHECKING:
    from backend.twin.state import TwinState


def route_and_optimize(
    snapshot: TwinSnapshot,
    scenario: ScenarioSpec,
    *,
    state: TwinState | None = None,
    n_runs_final: int | None = None,
    base_seed: int | None = None,
    budget_s: float = OPTUNA_BUDGET_S,
    surrogate: SurrogateEnsemble | None = None,
    envelope: ValidatedEnvelope | None = None,
) -> OptimizeResponse:
    """Route /optimize between surrogate-screened NSGA-II and reduced SimPy NSGA-II.

    Routing policy (SPEC section 6 & Step 8):
    - If chip E is Block: skip surrogate completely and run fewer-trial NSGA-II on SimPy
      with a stated warning; D remains n/a.
    - If SURROGATE_ENABLED is False (or model weights missing): fall back to SimPy NSGA-II
      with a stated warning; D remains n/a.
    - If chip E is Warn and SURROGATE_ENABLED is True: permit surrogate screening,
      re-verify all 3 finalists in full SimPy, activate and show chip D, and include warning.
    - If chip E is Pass and SURROGATE_ENABLED is True: run surrogate-screened NSGA-II,
      re-verify all 3 finalists in full SimPy, and activate chip D.
    """
    env = envelope if envelope is not None else get_default_envelope()
    e_chip = evaluate_e_chip(scenario, snapshot.ambient_offset_c, envelope=env)
    surrogate_enabled = bool(cfg.SURROGATE_ENABLED)
    warnings: list[str] = []

    if e_chip.status == "Block":
        use_surrogate = False
        n_trials = OPTUNA_TRIALS_SIMPY_FALLBACK
        active_surrogate = None
        warnings.append(
            f"Envelope chip E is Block ({e_chip.reason}): skipped surrogate and "
            f"ran SimPy NSGA-II fallback ({n_trials} trials) with full SimPy verification."
        )
    elif not surrogate_enabled:
        use_surrogate = False
        n_trials = OPTUNA_TRIALS_SIMPY_FALLBACK
        active_surrogate = None
        warnings.append(
            "SURROGATE_ENABLED is False: skipped surrogate screening and ran "
            f"SimPy NSGA-II fallback ({n_trials} trials) with full SimPy verification."
        )
    else:
        loaded = surrogate if surrogate is not None else get_default_surrogate()
        if loaded is None:
            use_surrogate = False
            n_trials = OPTUNA_TRIALS_SIMPY_FALLBACK
            active_surrogate = None
            warnings.append(
                "Trained surrogate models not available on disk: ran SimPy NSGA-II "
                f"fallback ({n_trials} trials) with full SimPy verification."
            )
        else:
            use_surrogate = True
            n_trials = OPTUNA_TRIALS_SURROGATE
            active_surrogate = loaded
            if e_chip.status == "Warn":
                warnings.append(
                    f"Envelope chip E is Warn ({e_chip.reason}): surrogate screening used "
                    "with mandatory full SimPy finalist re-verification and active chip D."
                )

    outcome = run_nsga2_optimization(
        snapshot,
        scenario,
        use_surrogate=use_surrogate,
        surrogate=active_surrogate,
        n_trials=n_trials,
        base_seed=OPTUNA_OPTIMIZE_SEED if base_seed is None else int(base_seed),
        budget_s=budget_s,
        n_runs_final=N_RUNS_FINAL if n_runs_final is None else int(n_runs_final),
        n_runs_trial=OPTUNA_SIMPY_TRIAL_RUNS,
        state=state,
        envelope=env,
        warnings=warnings,
    )

    rep_branch = next(
        (f for f in outcome.finalists if f.is_recommended),
        outcome.finalists[0],
    )
    return OptimizeResponse(
        scenario_id=scenario.scenario_id,
        snapshot_tick=snapshot.tick,
        finalists=outcome.finalists,
        path_used=outcome.path_used,
        surrogate_enabled=surrogate_enabled,
        surrogate_used=outcome.surrogate_used,
        n_trials=outcome.n_trials_completed,
        warnings=outcome.warnings,
        trust_result=rep_branch.trust_result,
        surrogate_rel_err=outcome.surrogate_rel_err,
        wall_time_ms=outcome.wall_time_ms,
    )
