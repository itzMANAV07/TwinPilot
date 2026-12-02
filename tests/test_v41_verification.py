"""Analytical verification tests added by the v4.1 physics patch (Part C)."""

from __future__ import annotations

import math
from unittest.mock import patch

import numpy as np
import pytest

from backend.config import (
    AMBIENT_MEAN_C,
    ARRHENIUS_RATIO_TOL,
    ARRHENIUS_T_HIGH_K,
    ARRHENIUS_T_LOW_K,
    ASSET_CNC1,
    ASSET_PRS1,
    ASSET_TABLE,
    BOTTLENECK_CNC1_UTIL_TARGET,
    BOTTLENECK_PRS1_EXPECTED_UNITS,
    BOTTLENECK_PRS1_UTIL_TARGET,
    BOTTLENECK_TEST_MINUTES,
    BOTTLENECK_UNITS_TOL,
    BOTTLENECK_UTIL_TOL,
    BUFFER_CAPACITY_UNITS,
    CELSIUS_TO_KELVIN,
    CHILLER_COOLING_REDUCTION,
    CLOCK_START_MINUTE,
    DEFAULT_HORIZON_HOURS,
    DEFAULT_MASTER_SEED,
    DEFAULT_SPEED_MULTIPLIER,
    DT_FRIC_C,
    ENERGY_BALANCE_TOL,
    HAZARD_C,
    HAZARD_H0_PER_HOUR,
    HAZARD_TEST_N_RUNS,
    HAZARD_TEST_SIGMA_BOUND,
    MINUTES_PER_DAY,
    MINUTES_PER_HOUR,
    R_TH,
    STEADY_STATE_TAU_MULT,
    STEADY_STATE_TEMP_TOL_C,
    TARIFF_24H_1KW_EXPECTED_COST,
    TARIFF_TEST_TOL,
    THERMAL_LAG_TAU_MIN,
    WEAR_EA_OVER_R_K,
    WEAR_W0,
)
from backend.schemas import ScenarioSpec
from backend.sim import physics
from backend.sim.cell import CellSimOptions, run_cell_episode
from backend.sim.montecarlo import run_branch, shutdown_pool
from backend.sim.physics import (
    compute_ambient_temp_c,
    compute_chiller_cop,
    compute_chiller_heat_load_kw,
    compute_chiller_power_kw,
    compute_heat_load_kw,
    compute_steady_state_temp_c,
    compute_vibration_mm_s,
    compute_wear_rate_per_hour,
    get_tariff_rate_per_kwh,
)
from backend.twin.parameters import TwinTheta, make_default_snapshot


@pytest.fixture(scope="module", autouse=True)
def _cleanup_pool():
    """Ensure any shared process pool shuts down cleanly after module tests."""
    yield
    shutdown_pool()


@pytest.mark.verification
def test_arrhenius_wear_ratio_343k_vs_333k() -> None:
    """Part C #5: Arrhenius wear-rate ratio between 343 K and 333 K matches theory within 1%."""
    t_low_c = ARRHENIUS_T_LOW_K - CELSIUS_TO_KELVIN
    t_high_c = ARRHENIUS_T_HIGH_K - CELSIUS_TO_KELVIN
    rate_low = compute_wear_rate_per_hour(
        ASSET_PRS1, t_low_c, DEFAULT_SPEED_MULTIPLIER
    )
    rate_high = compute_wear_rate_per_hour(
        ASSET_PRS1, t_high_c, DEFAULT_SPEED_MULTIPLIER
    )
    ratio = rate_high / rate_low
    expected = math.exp(
        WEAR_EA_OVER_R_K * ((1.0 / ARRHENIUS_T_LOW_K) - (1.0 / ARRHENIUS_T_HIGH_K))
    )
    assert abs(ratio - expected) / expected <= ARRHENIUS_RATIO_TOL


@pytest.mark.verification
def test_hazard_conversion_monte_carlo_matches_analytical() -> None:
    """Part C #6: Frozen wear w0=0.30 over 72h matches 1 - exp(-72h) within 3 SE (N=2000)."""
    theta_frozen = TwinTheta(wear_multiplier=0.0, temp_bias=0.0, cycle_factor=1.0)
    snap = make_default_snapshot(order_quantity=10000, theta=theta_frozen)
    spec = ScenarioSpec(
        scenario_id="ver_hazard_72h",
        decision_type="speed_change",
        asset_id=ASSET_PRS1,
        horizon_hours=DEFAULT_HORIZON_HOURS,
    )
    opts = CellSimOptions(
        noise_enabled=False,
        failures_enabled=True,
        maintenance_enabled=False,
        batch_enabled=False,
        active_assets=(ASSET_PRS1,),
    )
    res = run_branch(
        snap,
        spec,
        n_runs=HAZARD_TEST_N_RUNS,
        base_seed=DEFAULT_MASTER_SEED,
        theta=theta_frozen,
        use_pool=True,
        options=opts,
    )

    h = HAZARD_H0_PER_HOUR * math.exp(HAZARD_C * WEAR_W0)
    p_theory = 1.0 - math.exp(-DEFAULT_HORIZON_HOURS * h)
    se = math.sqrt(p_theory * (1.0 - p_theory) / float(HAZARD_TEST_N_RUNS))
    assert abs(res.kpis.breakdown_probability.value - p_theory) <= (
        HAZARD_TEST_SIGMA_BOUND * se
    )


@pytest.mark.verification
def test_bottleneck_600_minutes_utilization_and_units() -> None:
    """Part C #7: 600 min deterministic run yields ~120 PRS1 units, CNC1 util ~0.80, PRS1 ~1.0."""
    snap = make_default_snapshot(order_quantity=1000).model_copy(
        update={"buffer_cnc_to_prs": BUFFER_CAPACITY_UNITS}
    )
    spec = ScenarioSpec(
        scenario_id="ver_bottleneck_600m",
        decision_type="speed_change",
        asset_id=ASSET_PRS1,
        horizon_hours=BOTTLENECK_TEST_MINUTES / float(MINUTES_PER_HOUR),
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
    assert abs(ep.units_completed_horizon - BOTTLENECK_PRS1_EXPECTED_UNITS) <= (
        BOTTLENECK_UNITS_TOL
    )
    assert abs(ep.asset_utilization[ASSET_CNC1] - BOTTLENECK_CNC1_UTIL_TARGET) <= (
        BOTTLENECK_UTIL_TOL
    )
    assert abs(ep.asset_utilization[ASSET_PRS1] - BOTTLENECK_PRS1_UTIL_TARGET) <= (
        BOTTLENECK_UTIL_TOL
    )


@pytest.mark.verification
def test_tariff_integration_24h_1kw_starting_0800() -> None:
    """Part C #8: Constant 1 kW load for 24h starting at 08:00 costs 188 within 0.5%."""
    total_cost = sum(
        (1.0 / float(MINUTES_PER_HOUR))
        * get_tariff_rate_per_kwh(CLOCK_START_MINUTE + t)
        for t in range(MINUTES_PER_DAY)
    )
    assert abs(total_cost - TARIFF_24H_1KW_EXPECTED_COST) / TARIFF_24H_1KW_EXPECTED_COST <= (
        TARIFF_TEST_TOL
    )


@pytest.mark.verification
def test_single_heat_source_shared_by_temperature_and_chiller() -> None:
    """Part C #9: Chiller heat load equals sum of CNC1 and PRS1 Q(s) via shared function."""
    speed = 1.15
    t_amb = 30.0
    with patch(
        "backend.sim.physics.compute_heat_load_kw", wraps=compute_heat_load_kw
    ) as spy_q:
        t_cnc = compute_steady_state_temp_c(
            ASSET_CNC1, t_amb, speed, chiller_on=True, wear=WEAR_W0
        )
        t_prs = compute_steady_state_temp_c(
            ASSET_PRS1, t_amb, speed, chiller_on=True, wear=WEAR_W0
        )
        chiller_q = compute_chiller_heat_load_kw(speed, speed)
        chiller_kw = compute_chiller_power_kw(speed, speed, t_amb)

    assert spy_q.call_count >= 6
    q_sum = compute_heat_load_kw(ASSET_CNC1, speed) + compute_heat_load_kw(
        ASSET_PRS1, speed
    )
    assert math.isclose(chiller_q, q_sum, rel_tol=1e-12)
    assert math.isclose(
        chiller_kw, q_sum / compute_chiller_cop(t_amb), rel_tol=1e-12
    )
    expected_cnc_ss = (
        t_amb
        + R_TH[ASSET_CNC1]
        * compute_heat_load_kw(ASSET_CNC1, speed)
        * (1.0 - CHILLER_COOLING_REDUCTION)
        + DT_FRIC_C * WEAR_W0
    )
    expected_prs_ss = (
        t_amb
        + R_TH[ASSET_PRS1]
        * compute_heat_load_kw(ASSET_PRS1, speed)
        * (1.0 - CHILLER_COOLING_REDUCTION)
        + DT_FRIC_C * WEAR_W0
    )
    assert math.isclose(t_cnc, expected_cnc_ss, rel_tol=1e-12)
    assert math.isclose(t_prs, expected_prs_ss, rel_tol=1e-12)


@pytest.mark.verification
def test_steady_state_temperature_after_10_tau() -> None:
    """Part C #10: After 10 tau with constant s and w, simulated T matches R_th*Q(s) formula."""
    horizon_ticks = round(STEADY_STATE_TAU_MULT * THERMAL_LAG_TAU_MIN)
    horizon_hours = horizon_ticks / float(MINUTES_PER_HOUR)
    speed = 1.15
    theta_const_w = TwinTheta(wear_multiplier=0.0, temp_bias=0.0, cycle_factor=1.0)
    snap = make_default_snapshot(order_quantity=1000, theta=theta_const_w)
    spec = ScenarioSpec(
        scenario_id="ver_steady_10tau",
        decision_type="speed_change",
        asset_id=ASSET_PRS1,
        speed_multiplier=speed,
        horizon_hours=horizon_hours,
    )
    ep = run_cell_episode(
        snapshot=snap,
        scenario=spec,
        theta=theta_const_w,
        options=CellSimOptions(
            noise_enabled=False,
            failures_enabled=False,
            maintenance_enabled=False,
            batch_enabled=False,
            active_assets=(ASSET_PRS1,),
        ),
    )

    t_amb_end = compute_ambient_temp_c(CLOCK_START_MINUTE + horizon_ticks - 1)
    q_prs = compute_heat_load_kw(ASSET_PRS1, speed)
    expected_t_ss = (
        t_amb_end
        + R_TH[ASSET_PRS1] * q_prs * (1.0 - CHILLER_COOLING_REDUCTION)
        + DT_FRIC_C * WEAR_W0
    )
    assert abs(ep.prs1_measured_final_temp_c - expected_t_ss) <= STEADY_STATE_TEMP_TOL_C


@pytest.mark.verification
def test_energy_balance_noisy_run_matches_power_integral() -> None:
    """Part C #11: Total kWh equals integral of power over time within 1% for a noisy run."""
    from backend.sim.cell import spawn_run_streams

    snap = make_default_snapshot()
    spec = ScenarioSpec(
        scenario_id="ver_energy_bal",
        decision_type="combined",
        asset_id=ASSET_PRS1,
        shift_hours=12.0,
        speed_multiplier=1.10,
        batch_offset_hours=4.0,
        order_quantity_delta_pct=25.0,
    )
    ep = run_cell_episode(
        snapshot=snap,
        scenario=spec,
        streams=spawn_run_streams(DEFAULT_MASTER_SEED, 0),
        options=CellSimOptions(record_trace=True),
    )
    expected_ticks = round(spec.horizon_hours * MINUTES_PER_HOUR)
    assert expected_ticks - 1 <= len(ep.power_trace_kw) <= expected_ticks
    integral_kwh = float(np.sum(ep.power_trace_kw)) / float(MINUTES_PER_HOUR)
    assert abs(ep.energy_kwh - integral_kwh) / integral_kwh <= ENERGY_BALANCE_TOL


@pytest.mark.verification
def test_v41_cnc1_steady_state_unchanged_and_quadratic_vibration() -> None:
    """Verify CNC1 s=1 steady state stayed unchanged and vibration uses 0.75*(s^2 - 1)."""
    t_cnc_ss = compute_steady_state_temp_c(
        ASSET_CNC1, AMBIENT_MEAN_C, DEFAULT_SPEED_MULTIPLIER, chiller_on=True, wear=WEAR_W0
    )
    expected = (
        AMBIENT_MEAN_C
        + ASSET_TABLE[ASSET_CNC1].dt_c * (1.0 - CHILLER_COOLING_REDUCTION)
        + DT_FRIC_C * WEAR_W0
    )
    assert math.isclose(t_cnc_ss, expected, rel_tol=1e-12)

    s_test = 1.20
    vib = compute_vibration_mm_s(WEAR_W0, s_test)
    expected_vib = 1.0 + 4.0 * WEAR_W0 + 0.75 * (s_test**2 - 1.0)
    assert math.isclose(vib, expected_vib, rel_tol=1e-12)
