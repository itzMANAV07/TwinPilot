"""Analytical and structural verification tests for TwinPilot physics and CRN."""

from __future__ import annotations

import math

import numpy as np
import pytest

from backend.config import (
    AMBIENT_P90_C,
    ASSET_CNC1,
    ASSET_PRS1,
    ASSET_TABLE,
    CALIBRATION_POWER_RATIO_TARGET,
    CALIBRATION_POWER_RATIO_TOL,
    CHILLER_COOLING_REDUCTION,
    DEFAULT_MASTER_SEED,
    DEFAULT_SPEED_MULTIPLIER,
    DT_FRIC_C,
    N_RUNS_FINAL,
    N_RUNS_SCREENING,
    PRODUCTION_ASSETS,
    SINGLE_MACHINE_TOL_UNITS,
    TEMP_GATE_BLOCK_SPEED,
    TEMP_GATE_PASS_SPEED,
    TEMP_LIMIT_C,
    THERMAL_LAG_TAU_MIN,
    W_GATE,
)
from backend.schemas import ScenarioSpec
from backend.sim.cell import CellSimOptions, run_cell_episode
from backend.sim.order_context import resolve_order_target_units
from backend.sim.physics import (
    compute_gate_steady_state_temp_c,
    compute_heat_load_kw,
    compute_machine_power_kw,
    step_thermal_lag_c,
)
from backend.sim.montecarlo import (
    run_branch,
    run_branch_with_episodes,
    shutdown_pool,
    wilson_interval,
)
from backend.twin.parameters import TwinTheta, make_default_snapshot


@pytest.fixture(scope="module", autouse=True)
def _cleanup_pool():
    """Ensure any shared process pool created during tests shuts down cleanly."""
    yield
    shutdown_pool()


@pytest.mark.verification
def test_determinism_same_seed_identical_simresult() -> None:
    """Running the same snapshot, scenario, and seed twice yields identical SimResult."""
    snap = make_default_snapshot()
    spec = ScenarioSpec(
        scenario_id="ver_det",
        decision_type="combined",
        asset_id=ASSET_PRS1,
        shift_hours=12.0,
        speed_multiplier=1.10,
        batch_offset_hours=4.0,
        order_quantity_delta_pct=25.0,
        horizon_hours=72.0,
    )
    res1 = run_branch(snap, spec, n_runs=20, base_seed=DEFAULT_MASTER_SEED)
    res2 = run_branch(snap, spec, n_runs=20, base_seed=DEFAULT_MASTER_SEED)
    assert res1 == res2


@pytest.mark.verification
def test_new_order_what_if_does_not_stack_on_active_rush_order() -> None:
    """Explicit order changes use the configured base; no change preserves active qty."""
    rush_snapshot = make_default_snapshot().model_copy(update={"order_quantity": 650})
    rush_50 = ScenarioSpec(
        scenario_id="rush_50_after_rush_25",
        decision_type="combined",
        asset_id=ASSET_PRS1,
        order_quantity_delta_pct=50.0,
    )
    unchanged = rush_50.model_copy(
        update={"scenario_id": "preserve_active_order", "order_quantity_delta_pct": 0.0}
    )

    assert resolve_order_target_units(rush_snapshot, rush_50) == 780
    assert resolve_order_target_units(rush_snapshot, unchanged) == 650


@pytest.mark.verification
def test_crn_batch_offset_preserves_processing_time_draws() -> None:
    """Changing only batch_offset_hours reuses identical CRN processing-time draws."""
    snap = make_default_snapshot()
    spec_a = ScenarioSpec(
        scenario_id="ver_crn_a",
        decision_type="tariff_shift",
        asset_id=ASSET_PRS1,
        batch_offset_hours=0.0,
    )
    spec_b = spec_a.model_copy(
        update={"scenario_id": "ver_crn_b", "batch_offset_hours": 4.0}
    )

    res_a, eps_a = run_branch_with_episodes(
        snap, spec_a, n_runs=10, base_seed=DEFAULT_MASTER_SEED, use_pool=False
    )
    res_a_repeat, _ = run_branch_with_episodes(
        snap, spec_a, n_runs=10, base_seed=DEFAULT_MASTER_SEED, use_pool=False
    )
    _, eps_b = run_branch_with_episodes(
        snap, spec_b, n_runs=10, base_seed=DEFAULT_MASTER_SEED, use_pool=False
    )

    assert res_a == res_a_repeat
    for ep_a, ep_b in zip(eps_a, eps_b):
        for asset_id in PRODUCTION_ASSETS:
            draws_a = ep_a.proc_draws_by_asset[asset_id]
            draws_b = ep_b.proc_draws_by_asset[asset_id]
            overlap = min(len(draws_a), len(draws_b))
            assert overlap > 0
            assert np.allclose(draws_a[:overlap], draws_b[:overlap], rtol=0.0, atol=0.0)


@pytest.mark.verification
def test_dynamic_power_ratio_v4_no_cubic() -> None:
    """SPEC Target #4: dynamic power at s=1.15 equals 1.2018x s=1.0 within 1%."""
    for asset_id in (ASSET_CNC1, ASSET_PRS1):
        p_idle = ASSET_TABLE[asset_id].idle_power_kw or 0.0
        dyn_115 = compute_machine_power_kw(asset_id, 1.15) - p_idle
        dyn_100 = compute_machine_power_kw(asset_id, 1.00) - p_idle
        ratio = dyn_115 / dyn_100
        assert abs(ratio - CALIBRATION_POWER_RATIO_TARGET) / CALIBRATION_POWER_RATIO_TARGET <= CALIBRATION_POWER_RATIO_TOL


@pytest.mark.verification
def test_idle_plant_consumes_idle_power_times_time() -> None:
    """Idle cell with chiller off and no failures consumes sum(idle_kw) * hours within 1%."""
    snap = make_default_snapshot(order_quantity=10, chiller_on=False).model_copy(
        update={"order_completed_units": 10}
    )
    spec = ScenarioSpec(
        scenario_id="ver_idle",
        decision_type="speed_change",
        asset_id=ASSET_PRS1,
        horizon_hours=24.0,
    )
    ep = run_cell_episode(
        snapshot=snap,
        scenario=spec,
        options=CellSimOptions(
            noise_enabled=False,
            failures_enabled=False,
            maintenance_enabled=False,
            batch_enabled=False,
        ),
    )
    expected_idle_kw = sum(
        ASSET_TABLE[a].idle_power_kw or 0.0 for a in PRODUCTION_ASSETS
    )
    expected_kwh = expected_idle_kw * spec.horizon_hours
    assert abs(ep.energy_kwh - expected_kwh) / expected_kwh <= 0.01


@pytest.mark.verification
def test_single_machine_no_noise_throughput() -> None:
    """Single machine without noise produces floor(time / cycle) units within 1 unit."""
    horizon_h = 20.0
    speed = 1.15
    snap = make_default_snapshot(order_quantity=1000)
    spec = ScenarioSpec(
        scenario_id="ver_single",
        decision_type="speed_change",
        asset_id=ASSET_PRS1,
        speed_multiplier=speed,
        horizon_hours=horizon_h,
    )
    ep = run_cell_episode(
        snapshot=snap,
        scenario=spec,
        options=CellSimOptions(
            noise_enabled=False,
            failures_enabled=False,
            maintenance_enabled=False,
            batch_enabled=False,
            active_assets=(ASSET_PRS1,),
        ),
    )
    cycle_min = (ASSET_TABLE[ASSET_PRS1].cycle_time_min or 1.0) / speed
    expected_units = math.floor((horizon_h * 60.0) / cycle_min)
    assert abs(ep.units_completed_horizon - expected_units) <= SINGLE_MACHINE_TOL_UNITS


@pytest.mark.verification
def test_thermal_lag_reaches_63_percent_in_tau_minutes() -> None:
    """First-order thermal lag reaches ~63.2% (1 - 1/e) of step in tau minutes."""
    t0 = 28.0
    t_ss = 88.0
    temp = t0
    for _ in range(round(THERMAL_LAG_TAU_MIN)):
        temp = step_thermal_lag_c(temp, t_ss, THERMAL_LAG_TAU_MIN)
    frac = (temp - t0) / (t_ss - t0)
    assert abs(frac - (1.0 - math.exp(-1.0))) <= 0.01


@pytest.mark.verification
def test_gate_temperature_window_from_config() -> None:
    """SPEC Target #7: recomputed v4.1 dT_PRS1 gate window holds from config values."""
    budget_c = TEMP_LIMIT_C - AMBIENT_P90_C - DT_FRIC_C * W_GATE
    chiller_factor = 1.0 - CHILLER_COOLING_REDUCTION
    h_pass = compute_heat_load_kw(ASSET_PRS1, TEMP_GATE_PASS_SPEED) / compute_heat_load_kw(
        ASSET_PRS1, DEFAULT_SPEED_MULTIPLIER
    )
    h_block = compute_heat_load_kw(ASSET_PRS1, TEMP_GATE_BLOCK_SPEED) / compute_heat_load_kw(
        ASSET_PRS1, DEFAULT_SPEED_MULTIPLIER
    )
    dt_min = budget_c / (chiller_factor * h_block)
    dt_max = budget_c / (chiller_factor * h_pass)
    assert dt_min < ASSET_TABLE[ASSET_PRS1].dt_c < dt_max

    temp_pass = compute_gate_steady_state_temp_c(TEMP_GATE_PASS_SPEED, ASSET_PRS1)
    temp_block = compute_gate_steady_state_temp_c(TEMP_GATE_BLOCK_SPEED, ASSET_PRS1)
    assert temp_pass < TEMP_LIMIT_C
    assert temp_block >= TEMP_LIMIT_C


@pytest.mark.verification
def test_sanity_speed_maintenance_tariff_wilson_and_theta() -> None:
    """Sanity checks: speed, maintenance deferral, peak vs off-peak batch, Wilson, theta."""
    snap = make_default_snapshot()

    # 1. Faster speed raises throughput and machine power
    slow_spec = ScenarioSpec(
        scenario_id="san_slow",
        decision_type="speed_change",
        asset_id=ASSET_PRS1,
        speed_multiplier=0.90,
        order_quantity_delta_pct=25.0,
    )
    fast_spec = slow_spec.model_copy(
        update={"scenario_id": "san_fast", "speed_multiplier": 1.15}
    )
    res_slow = run_branch(snap, slow_spec, n_runs=N_RUNS_SCREENING, base_seed=DEFAULT_MASTER_SEED)
    res_fast = run_branch(snap, fast_spec, n_runs=N_RUNS_SCREENING, base_seed=DEFAULT_MASTER_SEED)
    assert res_fast.kpis.units_completed.p50 > res_slow.kpis.units_completed.p50
    assert compute_machine_power_kw(ASSET_PRS1, 1.15) > compute_machine_power_kw(
        ASSET_PRS1, 0.90
    )

    # 2. Deferring maintenance raises breakdown probability
    base_spec = ScenarioSpec(
        scenario_id="san_maint_0",
        decision_type="maintenance_shift",
        asset_id=ASSET_PRS1,
        shift_hours=0.0,
        speed_multiplier=1.15,
    )
    delayed_spec = base_spec.model_copy(
        update={"scenario_id": "san_maint_36", "shift_hours": 36.0}
    )
    res_m0 = run_branch(snap, base_spec, n_runs=N_RUNS_FINAL, base_seed=DEFAULT_MASTER_SEED)
    res_m36 = run_branch(snap, delayed_spec, n_runs=N_RUNS_FINAL, base_seed=DEFAULT_MASTER_SEED)
    assert (
        res_m36.kpis.breakdown_probability.value
        > res_m0.kpis.breakdown_probability.value
    )

    # 3. Peak batch start (18:00) costs more than off-peak batch start (22:00)
    idle_snap = snap.model_copy(update={"order_completed_units": snap.order_quantity})
    peak_batch = ScenarioSpec(
        scenario_id="san_peak",
        decision_type="tariff_shift",
        asset_id=ASSET_PRS1,
        batch_offset_hours=0.0,
    )
    offpeak_batch = peak_batch.model_copy(
        update={"scenario_id": "san_offpeak", "batch_offset_hours": 4.0}
    )
    res_peak = run_branch(idle_snap, peak_batch, n_runs=10, base_seed=DEFAULT_MASTER_SEED)
    res_offpeak = run_branch(
        idle_snap, offpeak_batch, n_runs=10, base_seed=DEFAULT_MASTER_SEED
    )
    assert res_peak.kpis.energy_cost.p50 > res_offpeak.kpis.energy_cost.p50

    # 4. Wilson interval contains the point estimate across extremes and simulation outputs
    for k, n in ((0, 50), (1, 50), (25, 50), (50, 50)):
        w = wilson_interval(k, n)
        assert 0.0 <= w.wilson_low <= w.value <= w.wilson_high <= 1.0
    for prob_kpi in (
        res_m36.kpis.on_time_probability,
        res_m36.kpis.breakdown_probability,
    ):
        assert 0.0 <= prob_kpi.wilson_low <= prob_kpi.value <= prob_kpi.wilson_high <= 1.0

    # 5. Cell reads theta (wear_multiplier, temp_bias, cycle_factor)
    ep_nom = run_cell_episode(snap, base_spec, theta=TwinTheta(1.0, 0.0, 1.0))
    ep_alt = run_cell_episode(snap, base_spec, theta=TwinTheta(1.5, 4.0, 1.15))
    assert ep_alt.completion_time_hours > ep_nom.completion_time_hours
    assert ep_alt.prs1_final_wear > ep_nom.prs1_final_wear
    assert ep_alt.prs1_measured_final_temp_c > ep_nom.prs1_measured_final_temp_c
