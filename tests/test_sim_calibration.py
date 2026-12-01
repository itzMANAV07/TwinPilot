"""Calibration target tests for the synthetic TwinPilot cell (design constraints only).

Rule 13: Never present calibration results as evidence of accuracy.
"""

from __future__ import annotations

import numpy as np
import pytest

from backend.config import (
    ASSET_PRS1,
    CALIBRATION_BASELINE_MIN_LEAD_HOURS,
    CALIBRATION_BASELINE_ON_TIME_MAX,
    CALIBRATION_BASELINE_ON_TIME_MIN,
    CALIBRATION_RISKY_BREAKDOWN_MIN,
    CALIBRATION_RISKY_BREAKDOWN_MULT,
    CALIBRATION_RISKY_ON_TIME_MIN,
    CALIBRATION_RUSH_ON_TIME_MAX,
    DEFAULT_MASTER_SEED,
    DEFAULT_ORDER_DUE_HOURS,
    N_RUNS_FINAL,
    PERCENTILE_P50,
    RUSH_ORDER_DELTA_PCT,
)
from backend.schemas import ScenarioSpec
from backend.sim.montecarlo import (
    run_branch,
    run_branch_with_episodes,
    shutdown_pool,
)
from backend.twin.parameters import make_default_snapshot


@pytest.fixture(scope="module", autouse=True)
def _cleanup_pool():
    """Ensure any shared process pool created during tests shuts down cleanly."""
    yield
    shutdown_pool()


def _baseline_scenario() -> ScenarioSpec:
    return ScenarioSpec(
        scenario_id="cal_baseline",
        decision_type="speed_change",
        asset_id=ASSET_PRS1,
        shift_hours=0.0,
        speed_multiplier=1.0,
        batch_offset_hours=0.0,
        order_quantity_delta_pct=0.0,
        horizon_hours=72.0,
    )


@pytest.mark.calibration
def test_calibration_target_1_baseline() -> None:
    """Target 1: Baseline (s=1.0, scheduled maint, Q=520) finishes >=2h early, on-time 0.75..0.95."""
    snap = make_default_snapshot()
    res, episodes = run_branch_with_episodes(
        snap, _baseline_scenario(), n_runs=N_RUNS_FINAL, base_seed=DEFAULT_MASTER_SEED
    )
    p50_completion_h = float(
        np.percentile([e.completion_time_hours for e in episodes], PERCENTILE_P50)
    )
    assert p50_completion_h <= DEFAULT_ORDER_DUE_HOURS - CALIBRATION_BASELINE_MIN_LEAD_HOURS
    assert (
        CALIBRATION_BASELINE_ON_TIME_MIN
        <= res.kpis.on_time_probability.value
        <= CALIBRATION_BASELINE_ON_TIME_MAX
    )


@pytest.mark.calibration
def test_calibration_target_2_rush_on_baseline() -> None:
    """Target 2: Rush order (Q=650) on baseline schedule has on-time probability < 0.40."""
    snap = make_default_snapshot()
    rush = _baseline_scenario().model_copy(
        update={
            "scenario_id": "cal_rush_baseline",
            "order_quantity_delta_pct": RUSH_ORDER_DELTA_PCT,
        }
    )
    res = run_branch(snap, rush, n_runs=N_RUNS_FINAL, base_seed=DEFAULT_MASTER_SEED)
    assert res.kpis.on_time_probability.value < CALIBRATION_RUSH_ON_TIME_MAX


@pytest.mark.calibration
def test_calibration_target_3_risky_plan() -> None:
    """Target 3: Risky plan (s=1.15, maint +36h) >=0.80 on-time, >=2x baseline & >=0.15 breakdown."""
    snap = make_default_snapshot()
    base_res = run_branch(
        snap, _baseline_scenario(), n_runs=N_RUNS_FINAL, base_seed=DEFAULT_MASTER_SEED
    )
    risky = ScenarioSpec(
        scenario_id="cal_risky_rush",
        decision_type="combined",
        asset_id=ASSET_PRS1,
        shift_hours=36.0,
        speed_multiplier=1.15,
        batch_offset_hours=0.0,
        order_quantity_delta_pct=RUSH_ORDER_DELTA_PCT,
        horizon_hours=72.0,
    )
    risky_res = run_branch(
        snap, risky, n_runs=N_RUNS_FINAL, base_seed=DEFAULT_MASTER_SEED
    )
    assert risky_res.kpis.on_time_probability.value >= CALIBRATION_RISKY_ON_TIME_MIN
    assert risky_res.kpis.breakdown_probability.value >= CALIBRATION_RISKY_BREAKDOWN_MIN
    assert (
        risky_res.kpis.breakdown_probability.value
        >= CALIBRATION_RISKY_BREAKDOWN_MULT * base_res.kpis.breakdown_probability.value
    )


@pytest.mark.calibration
def test_calibration_target_5_batch_1800_vs_2200() -> None:
    """Target 5: Batch starting at 18:00 costs more energy money than starting at 22:00."""
    snap = make_default_snapshot()
    idle_snap = snap.model_copy(update={"order_completed_units": snap.order_quantity})
    peak_batch = ScenarioSpec(
        scenario_id="cal_batch_1800",
        decision_type="tariff_shift",
        asset_id=ASSET_PRS1,
        batch_offset_hours=0.0,
    )
    offpeak_batch = peak_batch.model_copy(
        update={"scenario_id": "cal_batch_2200", "batch_offset_hours": 4.0}
    )
    res_1800 = run_branch(
        idle_snap, peak_batch, n_runs=N_RUNS_FINAL, base_seed=DEFAULT_MASTER_SEED
    )
    res_2200 = run_branch(
        idle_snap, offpeak_batch, n_runs=N_RUNS_FINAL, base_seed=DEFAULT_MASTER_SEED
    )
    assert res_1800.kpis.energy_cost.p50 > res_2200.kpis.energy_cost.p50


@pytest.mark.calibration
def test_calibration_target_6_rush_pareto_plans() -> None:
    """Target 6: Across 3 rule-based plans for rush scenario, at least two are Pareto optimal."""
    snap = make_default_snapshot()
    plans = [
        ScenarioSpec(
            scenario_id="cal_plan_max_throughput",
            decision_type="combined",
            asset_id=ASSET_PRS1,
            shift_hours=36.0,
            speed_multiplier=1.15,
            batch_offset_hours=0.0,
            order_quantity_delta_pct=RUSH_ORDER_DELTA_PCT,
            horizon_hours=72.0,
        ),
        ScenarioSpec(
            scenario_id="cal_plan_min_energy",
            decision_type="combined",
            asset_id=ASSET_PRS1,
            shift_hours=0.0,
            speed_multiplier=0.80,
            batch_offset_hours=0.0,
            order_quantity_delta_pct=RUSH_ORDER_DELTA_PCT,
            horizon_hours=72.0,
        ),
        ScenarioSpec(
            scenario_id="cal_plan_balanced_safe",
            decision_type="combined",
            asset_id=ASSET_PRS1,
            shift_hours=12.0,
            speed_multiplier=1.10,
            batch_offset_hours=0.0,
            order_quantity_delta_pct=RUSH_ORDER_DELTA_PCT,
            horizon_hours=72.0,
        ),
    ]
    results = [
        run_branch(snap, p, n_runs=N_RUNS_FINAL, base_seed=DEFAULT_MASTER_SEED)
        for p in plans
    ]

    # Objectives: maximize on_time, minimize energy_cost_p50, minimize breakdown_prob
    objectives = [
        (
            r.kpis.on_time_probability.value,
            -r.kpis.energy_cost.p50,
            -r.kpis.breakdown_probability.value,
        )
        for r in results
    ]

    pareto_count = 0
    for i, obj_i in enumerate(objectives):
        dominated = any(
            j != i
            and all(obj_j[k] >= obj_i[k] for k in range(3))
            and any(obj_j[k] > obj_i[k] for k in range(3))
            for j, obj_j in enumerate(objectives)
        )
        if not dominated:
            pareto_count += 1

    assert pareto_count >= 2
