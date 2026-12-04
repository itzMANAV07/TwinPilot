"""Verification tests for Step 4 Trust layer: envelope, gates, sensor health, chips, policy, drift, recalibration, CUSUM."""

from __future__ import annotations

from dataclasses import replace
import numpy as np
import pytest

from backend.config import (
    AMBIENT_OFFSET_MAX_C,
    AMBIENT_OFFSET_MIN_C,
    ASSET_CNC1,
    ASSET_PRS1,
    BATCH_OFFSET_MAX_HOURS,
    BATCH_OFFSET_MIN_HOURS,
    CHIP_PASS_MIN,
    CHIP_WARN_MIN,
    DEFAULT_MASTER_SEED,
    DRIFT_CONSECUTIVE_TICKS,
    ENVELOPE_PATH,
    ENVELOPE_TEST_IN_RANGE_COUNT,
    ENVELOPE_TEST_IN_RANGE_PASS_MIN,
    ENVELOPE_TEST_OUT_BLOCK_MIN,
    ENVELOPE_TEST_OUT_OF_RANGE_COUNT,
    HEURISTIC_INDEX_WEIGHTS,
    HORIZON_MAX_HOURS,
    HORIZON_MIN_HOURS,
    INJECT_DRIFT_TEMP_BIAS_ADD_C,
    INJECT_DRIFT_WEAR_MULT_FACTOR,
    MINUTES_PER_DAY,
    MIN_POST_DRIFT_TICKS,
    ORDER_DELTA_MAX_PCT,
    ORDER_DELTA_MIN_PCT,
    PLANTSIM_HIDDEN_TEMP_BIAS_C,
    PLANTSIM_HIDDEN_WEAR_MULTIPLIER,
    PLANTSIM_SEED,
    RECALIBRATION_MIN_IMPROVEMENT,
    RECALIBRATION_TEMP_BIAS_BOUNDS,
    RECALIBRATION_WEAR_MULT_BOUNDS,
    R_HISTORY_LENGTH,
    R_WINDOW_TICKS,
    SHIFT_MAX_HOURS,
    SHIFT_MIN_HOURS,
    SPEED_MAX,
    SPEED_MIN,
    STALE_TICKS,
    TAG_PHYSICAL_RANGES,
    TAG_SIGMAS,
)
from backend.schemas import (
    KPIBand,
    ProbabilityKPI,
    ScenarioSpec,
    SensorHealth,
    SimKPIs,
    SimResult,
    TrustPolicyDecision,
)
from backend.trust.chips import chip_from_score, evaluate_d_chip, evaluate_e_chip, evaluate_r_chip
from backend.trust.cusum import CusumMonitor
from backend.trust.drift import recalibrate, rollback
from backend.trust.envelope import (
    ValidatedEnvelope,
    get_default_envelope,
    legacy_e_density_formula,
)
from backend.trust.gates import evaluate_hard_gates
from backend.trust.overall import (
    assemble_trust_result,
    compute_heuristic_index,
    compute_outcome_spread,
    compute_renormalized_weights,
)
from backend.trust.sensor_health import evaluate_sensor_health
from backend.twin.parameters import TwinTheta, make_default_snapshot
from backend.twin.plantsim import PlantSim
from backend.twin.state import TwinState


def _make_sample_scenario() -> ScenarioSpec:
    return ScenarioSpec(
        scenario_id="trust_test_scen",
        decision_type="combined",
        asset_id=ASSET_PRS1,
        shift_hours=12.0,
        speed_multiplier=1.10,
        batch_offset_hours=4.0,
        order_quantity_delta_pct=25.0,
        horizon_hours=72.0,
        source_text="test",
    )


def _make_sample_sim_result(
    *,
    consistency_passed: bool = True,
    consistency_errors: list[str] | None = None,
    downtime_p10: float = 0.0,
    kwh_p10: float = 1500.0,
) -> SimResult:
    return SimResult(
        scenario_id="trust_test_scen",
        snapshot_tick=1440,
        seed_set_id="seed_42_n50",
        path_used="simpy",
        n_runs=50,
        horizon_hours=72.0,
        kpis=SimKPIs(
            units_completed=KPIBand(p10=490.0, p50=520.0, p90=540.0),
            on_time_probability=ProbabilityKPI(value=0.90, wilson_low=0.79, wilson_high=0.96),
            energy_cost=KPIBand(p10=16500.0, p50=17500.0, p90=19000.0),
            energy_kwh=KPIBand(p10=kwh_p10, p50=2100.0, p90=2350.0),
            breakdown_probability=ProbabilityKPI(value=0.06, wilson_low=0.02, wilson_high=0.16),
            unplanned_downtime_hours=KPIBand(p10=downtime_p10, p50=4.0, p90=12.0),
        ),
        wall_time_ms=250.0,
        consistency_passed=consistency_passed,
        consistency_errors=consistency_errors or [],
    )


def _make_healthy_sensor(tick: int = 1440) -> SensorHealth:
    return SensorHealth(
        healthy=True,
        stale_ticks=1,
        is_stale=False,
        stuck=False,
        missing_frames=False,
        out_of_range=False,
        spike_detected=False,
        fault_tags=[],
        reasons=["All critical tags healthy."],
        checked_at_tick=tick,
    )


@pytest.mark.verification
def test_chip_thresholds_worst_chip_renormalization_and_spread() -> None:
    """Thresholds at 0.70/0.40, worst active chip, n/a ignoring, weight sum 1, spread independence."""
    assert chip_from_score("R", 0.70).status == "Pass"
    assert chip_from_score("R", 0.71).status == "Pass"
    assert chip_from_score("R", 0.69).status == "Warn"
    assert chip_from_score("R", 0.40).status == "Warn"
    assert chip_from_score("R", 0.41).status == "Warn"
    assert chip_from_score("R", 0.39).status == "Block"
    assert chip_from_score("D", None).status == "n/a"

    scenario = _make_sample_scenario()
    snap = make_default_snapshot(tick=1440)
    sim_res = _make_sample_sim_result()
    health = _make_healthy_sensor(1440)
    gates = evaluate_hard_gates(scenario, snap, sim_res, sensor_health=health)
    assert gates.passed

    # n/a chip D is ignored by worst-chip rule and index renormalizes weights to 1.0
    chips_no_d = [
        chip_from_score("R", 0.85),
        chip_from_score("E", 0.90),
        evaluate_d_chip(None),
    ]
    weights_no_d = compute_renormalized_weights(chips_no_d)
    assert set(weights_no_d.keys()) == {"R", "E"}
    assert pytest.approx(sum(weights_no_d.values()), abs=1e-12) == 1.0
    expected_w_r = HEURISTIC_INDEX_WEIGHTS["R"] / (
        HEURISTIC_INDEX_WEIGHTS["R"] + HEURISTIC_INDEX_WEIGHTS["E"]
    )
    assert pytest.approx(weights_no_d["R"], abs=1e-12) == expected_w_r

    trust_pass = assemble_trust_result(
        gates=gates, chips=chips_no_d, sensor_health=health, sim_result=sim_res
    )
    assert trust_pass.status == "Pass"
    assert trust_pass.index_label == "heuristic index, not calibrated"

    # Worst-chip rule when D is active and Block while R, E are Pass
    chips_all = [
        chip_from_score("R", 0.92),
        chip_from_score("E", 0.88),
        chip_from_score("D", 0.25),
    ]
    weights_all = compute_renormalized_weights(chips_all)
    assert set(weights_all.keys()) == {"R", "E", "D"}
    assert pytest.approx(sum(weights_all.values()), abs=1e-12) == 1.0
    trust_block = assemble_trust_result(
        gates=gates, chips=chips_all, sensor_health=health, sim_result=sim_res
    )
    assert trust_block.status == "Block"

    # Worst-chip Warn when E is Warn and D is n/a
    chips_warn = [
        chip_from_score("R", 0.95),
        chip_from_score("E", 0.55),
        chip_from_score("D", None),
    ]
    trust_warn = assemble_trust_result(
        gates=gates, chips=chips_warn, sensor_health=health, sim_result=sim_res
    )
    assert trust_warn.status == "Warn"
    assert (
        compute_heuristic_index(chips_warn)
        == pytest.approx(100.0 * (0.4 * 0.95 + 0.3 * 0.55) / 0.7, abs=1e-9)
    )

    # Outcome spread depends solely on SimKPIs bands and is independent of R, E, D
    expected_spread = compute_outcome_spread(sim_res)
    assert trust_pass.outcome_spread == expected_spread
    assert trust_warn.outcome_spread == expected_spread
    assert trust_block.outcome_spread == expected_spread
    assert expected_spread["energy_cost"] == pytest.approx((19000.0 - 16500.0) / 17500.0)


@pytest.mark.verification
def test_envelope_piecewise_density_and_old_formula_regression() -> None:
    """Validate 6D LHS envelope (>=90% in-range Pass, >=95% out Block) vs old formula regression."""
    env = ValidatedEnvelope.load(ENVELOPE_PATH)
    assert env.samples_raw.shape == (300, 6)
    assert env.d95 > env.d50 > 0.0

    # Piecewise checks on training points and exact formula consistency
    assert env.e_density(env.samples_raw[0]) == 1.0
    assert env.e_range(env.samples_raw[0]) == 1.0

    rng = np.random.default_rng(DEFAULT_MASTER_SEED)
    lows = np.array(
        [
            SHIFT_MIN_HOURS,
            SPEED_MIN,
            BATCH_OFFSET_MIN_HOURS,
            ORDER_DELTA_MIN_PCT,
            HORIZON_MIN_HOURS,
            AMBIENT_OFFSET_MIN_C,
        ],
        dtype=np.float64,
    )
    highs = np.array(
        [
            SHIFT_MAX_HOURS,
            SPEED_MAX,
            BATCH_OFFSET_MAX_HOURS,
            ORDER_DELTA_MAX_PCT,
            HORIZON_MAX_HOURS,
            AMBIENT_OFFSET_MAX_C,
        ],
        dtype=np.float64,
    )

    in_queries = rng.uniform(lows, highs, size=(ENVELOPE_TEST_IN_RANGE_COUNT, 6))
    e_in, _, _, dbar_in = env.evaluate_batch(in_queries)
    in_pass_rate = float(np.mean(e_in >= CHIP_PASS_MIN))
    assert in_pass_rate >= ENVELOPE_TEST_IN_RANGE_PASS_MIN, (
        f"In-range Pass rate {in_pass_rate:.3f} < {ENVELOPE_TEST_IN_RANGE_PASS_MIN}"
    )

    # Documented regression test: old linear 1 - dbar/d95 fails the 90% in-range check in 6D
    old_e_dens = np.array(
        [legacy_e_density_formula(float(d), env.d95) for d in dbar_in],
        dtype=np.float64,
    )
    old_pass_rate = float(np.mean(old_e_dens >= CHIP_PASS_MIN))
    assert old_pass_rate < ENVELOPE_TEST_IN_RANGE_PASS_MIN, (
        f"Expected legacy 1-dbar/d95 formula to fail <90%, got {old_pass_rate:.3f}"
    )

    # Far-outside envelope queries (1.5x span shift along all coordinates)
    spans = highs - lows
    signs = rng.choice([-1.5, 1.5], size=(ENVELOPE_TEST_OUT_OF_RANGE_COUNT, 6))
    out_queries = in_queries[:ENVELOPE_TEST_OUT_OF_RANGE_COUNT] + spans * signs
    e_out, _, _, _ = env.evaluate_batch(out_queries)
    out_block_rate = float(np.mean(e_out < CHIP_WARN_MIN))
    assert out_block_rate >= ENVELOPE_TEST_OUT_BLOCK_MIN, (
        f"Out-of-range Block rate {out_block_rate:.3f} < {ENVELOPE_TEST_OUT_BLOCK_MIN}"
    )

    # ScenarioSpec helper integration matches evaluate_e_chip
    scen_chip = evaluate_e_chip(_make_sample_scenario(), ambient_offset_c=0.0, envelope=get_default_envelope())
    assert scen_chip.name == "E"
    assert scen_chip.status in ("Pass", "Warn", "Block")
    assert "E=" in scen_chip.reason


@pytest.mark.verification
def test_r_chip_clean_plus2c_plus4c_drift_and_no_tag_dilution() -> None:
    """Verify R Pass on clean mismatch, Warn at +2 C, Block at +4 C without dilution, drift flag at 30."""
    # 1. Clean hidden mismatch -> Pass
    plant = PlantSim(seed=PLANTSIM_SEED)
    state = TwinState(plant=plant, warm_start=True)
    r_clean, _, errs_clean = evaluate_r_chip(state)
    assert r_clean.status == "Pass"
    assert r_clean.score is not None and r_clean.score >= CHIP_PASS_MIN
    assert not state.drift_flag

    # 2. +2 C temperature offset (total +2.0 C above TwinModel prediction -> ~0.43 Warn)
    # Using PlantSim warm start (seed=DEFAULT_MASTER_SEED) + adjusting incoming PRS1 frame by +(2.0 - 0.5) = +1.5 C
    plant_2c = PlantSim(seed=DEFAULT_MASTER_SEED)
    state_2c = TwinState(plant=plant_2c, warm_start=True)
    added_2c = 2.0 - PLANTSIM_HIDDEN_TEMP_BIAS_C
    for _ in range(R_WINDOW_TICKS):
        batch = plant_2c.step_tick()
        batch_adj = [
            replace(f, temperature=f.temperature + added_2c)
            if (f.asset_id == ASSET_PRS1 and f.temperature is not None)
            else f
            for f in batch
        ]
        state_2c.ingest_tick_frames(batch_adj)
    r_2c, _, _ = evaluate_r_chip(state_2c)
    assert r_2c.status == "Warn"
    assert r_2c.score is not None and CHIP_WARN_MIN <= r_2c.score < CHIP_PASS_MIN

    # 3. +4 C drift on ONE asset (PRS1) via inject_drift: healthy CNC1/vib/power must NOT dilute R
    plant_4c = PlantSim(seed=PLANTSIM_SEED)
    state_4c = TwinState(plant=plant_4c, warm_start=True)
    plant_4c.inject_drift()
    state_4c.set_flags(drift_active=True, drift_injected_tick=plant_4c.tick)
    state_4c.record_event_marker("inject_drift")

    non_pass_seen = 0
    for _ in range(45):
        state_4c.ingest_tick_frames(plant_4c.step_tick())
        latest_r = state_4c.latest_r_chip
        assert latest_r is not None
        if latest_r.status in ("Warn", "Block"):
            non_pass_seen += 1
        else:
            non_pass_seen = 0
        if non_pass_seen < DRIFT_CONSECUTIVE_TICKS:
            assert not state_4c.drift_flag
        else:
            assert state_4c.drift_flag

    assert state_4c.drift_flag
    r_4c, _, _ = evaluate_r_chip(state_4c)
    assert r_4c.status == "Block"
    assert r_4c.score is not None and r_4c.score < CHIP_WARN_MIN

    # 4. Also prove +4 C on ONLY CNC1_temp_c cannot be diluted by healthy PRS1 tags
    plant_cnc = PlantSim(seed=PLANTSIM_SEED)
    state_cnc = TwinState(plant=plant_cnc, warm_start=True)
    for _ in range(R_WINDOW_TICKS):
        batch = plant_cnc.step_tick()
        batch_adj = [
            replace(f, temperature=f.temperature + 4.0)
            if (f.asset_id == ASSET_CNC1 and f.temperature is not None)
            else f
            for f in batch
        ]
        state_cnc.ingest_tick_frames(batch_adj)
    r_cnc, _, _ = evaluate_r_chip(state_cnc)
    assert r_cnc.status == "Block"
    assert r_cnc.score == pytest.approx(0.0, abs=1e-9)


@pytest.mark.verification
@pytest.mark.parametrize("fault_type", ["stuck", "dropout", "spike"])
def test_sensor_health_faults_block_r_and_refuse_recalibration(fault_type: str) -> None:
    """Stuck, dropout, and spike each fail sensor health, Block R, and refuse recalibration."""
    plant = PlantSim(seed=PLANTSIM_SEED)
    state = TwinState(plant=plant, warm_start=True)
    theta_before = state.theta

    plant.inject_sensor_fault(fault_type, asset_id=ASSET_PRS1, tag="temperature")  # type: ignore[arg-type]
    state.set_flags(sensor_fault_active=True)
    state.record_event_marker("sensor_fault")

    step_count = 30 if fault_type == "stuck" else 5
    for _ in range(step_count):
        state.ingest_tick_frames(plant.step_tick())

    health = evaluate_sensor_health(state)
    assert not health.healthy
    assert "PRS1_temp_c" in health.fault_tags
    if fault_type == "stuck":
        assert health.stuck
    elif fault_type == "dropout":
        assert health.missing_frames
    elif fault_type == "spike":
        assert health.spike_detected

    r_chip, _, _ = evaluate_r_chip(state, sensor_health=health)
    assert r_chip.status == "Block"
    assert "sensor fault suspected" in r_chip.reason.lower()

    recal = recalibrate(state)
    assert not recal.accepted
    assert recal.stage1_status == "refused_sensor_fault"
    assert state.theta == theta_before


@pytest.mark.verification
def test_sensor_health_out_of_range_and_smooth_persistent_bias_limitation() -> None:
    """Out-of-range fires sensor health; document that smooth persistent bias does NOT fire."""
    plant = PlantSim(seed=PLANTSIM_SEED)
    state = TwinState(plant=plant, warm_start=True)

    # Smooth persistent bias (+0.15 C/tick ramp -> +4.5 C over 30 ticks) looks like drift, not sensor fault.
    # Documented SPEC 3.6 limitation: smooth persistent sensor bias is NOT flagged by sensor_health.
    for step in range(R_WINDOW_TICKS):
        batch = plant.step_tick()
        ramp = INJECT_DRIFT_TEMP_BIAS_ADD_C * ((step + 1) / float(R_WINDOW_TICKS))
        batch_adj = [
            replace(f, temperature=f.temperature + ramp)
            if (f.asset_id == ASSET_PRS1 and f.temperature is not None)
            else f
            for f in batch
        ]
        state.ingest_tick_frames(batch_adj)

    health_bias = evaluate_sensor_health(state)
    assert health_bias.healthy
    assert not health_bias.spike_detected
    assert not health_bias.stuck

    # Out-of-physical-range temperature triggers sensor_health and blocks recalibration
    batch_oor = plant.step_tick()
    hi_temp = TAG_PHYSICAL_RANGES["temp_c"][1]
    batch_oor_adj = [
        replace(f, temperature=hi_temp + 25.0)
        if f.asset_id == ASSET_PRS1
        else f
        for f in batch_oor
    ]
    state.ingest_tick_frames(batch_oor_adj)
    health_oor = evaluate_sensor_health(state)
    assert not health_oor.healthy
    assert health_oor.out_of_range
    recal = recalibrate(state)
    assert not recal.accepted
    assert recal.stage1_status == "refused_sensor_fault"


@pytest.mark.verification
def test_hard_gates_enforce_schema_units_ranges_consistency_and_staleness() -> None:
    """Hard gates turn red and force TrustPolicyDecision.REFUSE on any gate failure."""
    scenario = _make_sample_scenario()
    snap = make_default_snapshot(tick=1440)
    sim_ok = _make_sample_sim_result()

    clean_gate = evaluate_hard_gates(scenario, snap, sim_ok)
    assert clean_gate.passed
    assert clean_gate.status == "green"

    # 1. Invalid schema / range via unvalidated dict
    bad_scen = scenario.model_dump()
    bad_scen["speed_multiplier"] = 3.0
    g_bad_schema = evaluate_hard_gates(bad_scen, snap, sim_ok)
    assert not g_bad_schema.passed
    assert g_bad_schema.status == "red"

    # 2. Range check on model_construct bypassed object
    bypassed = ScenarioSpec.model_construct(
        scenario_id="bad_range",
        decision_type="speed_change",
        asset_id=ASSET_PRS1,
        shift_hours=0.0,
        speed_multiplier=2.5,
        batch_offset_hours=0.0,
        order_quantity_delta_pct=0.0,
        horizon_hours=72.0,
        source_text="",
    )
    g_range = evaluate_hard_gates(bypassed, snap, sim_ok)
    assert not g_range.passed
    assert g_range.status == "red"

    # 3. Simulator consistency failures: completed > started, negative energy, negative time
    bad_sim = _make_sample_sim_result(
        consistency_passed=False,
        consistency_errors=["run 0: completed 530 > started 520"],
        downtime_p10=-1.0,
        kwh_p10=-5.0,
    )
    g_cons = evaluate_hard_gates(scenario, snap, bad_sim)
    assert not g_cons.passed
    assert g_cons.status == "red"

    # 4. Stale telemetry (> STALE_TICKS)
    g_stale = evaluate_hard_gates(
        scenario, snap, sim_ok, current_tick=snap.last_telemetry_tick + STALE_TICKS + 1
    )
    assert not g_stale.passed
    assert g_stale.status == "red"

    trust_refused = assemble_trust_result(
        gates=g_stale,
        chips=[chip_from_score("R", 0.90), chip_from_score("E", 0.90), evaluate_d_chip(None)],
        sensor_health=_make_healthy_sensor(),
        sim_result=sim_ok,
    )
    assert trust_refused.status == "Block"
    assert trust_refused.policy_decision == TrustPolicyDecision.REFUSE


@pytest.mark.verification
def test_recalibration_no_drift_rejection_stage1_stage2_bounds_and_rollback() -> None:
    """Verify no-drift rejection, Stage 1 bias fit, Stage 2 12h/24h behavior, at_bound, and rollback."""
    # 1. With no drift, recalibration is rejected and theta unchanged
    plant_clean = PlantSim(seed=PLANTSIM_SEED)
    state_clean = TwinState(plant=plant_clean, warm_start=True)
    theta0 = state_clean.theta
    res_clean = recalibrate(state_clean)
    assert not res_clean.accepted
    assert res_clean.stage1_status == "drift_not_confirmed"
    assert "No sustained drift warning has been confirmed" in res_clean.reason
    assert "below" not in res_clean.reason
    assert res_clean.stage2_status == "not_identifiable_yet"
    assert state_clean.theta == theta0
    assert state_clean.previous_theta is None

    # 2. Inject drift -> Stage 1 at ~45 ticks (< MIN_POST_DRIFT_TICKS)
    plant = PlantSim(seed=PLANTSIM_SEED)
    state = TwinState(plant=plant, warm_start=True)
    theta_orig = state.theta

    plant.inject_drift()
    state.set_flags(drift_active=True, drift_injected_tick=plant.tick)
    state.record_event_marker("inject_drift")
    for _ in range(45):
        state.ingest_tick_frames(plant.step_tick())

    assert state.drift_flag
    true_bias = PLANTSIM_HIDDEN_TEMP_BIAS_C + INJECT_DRIFT_TEMP_BIAS_ADD_C
    res_s1 = recalibrate(state)
    assert res_s1.accepted
    assert res_s1.stage1_status == "accepted"
    assert res_s1.stage2_status == "not_identifiable_yet"
    assert abs(res_s1.new_theta.temp_bias - true_bias) <= 0.5
    assert RECALIBRATION_TEMP_BIAS_BOUNDS[0] <= res_s1.new_theta.temp_bias <= RECALIBRATION_TEMP_BIAS_BOUNDS[1]
    assert res_s1.residual_improvement_pct >= RECALIBRATION_MIN_IMPROVEMENT * 100.0
    assert res_s1.temp_residual_after < res_s1.temp_residual_before
    # Stage 2 left wear_multiplier untouched because < MIN_POST_DRIFT_TICKS elapsed
    assert res_s1.new_theta.wear_multiplier == theta_orig.wear_multiplier

    # Rollback restores theta bit-for-bit identically
    rb = rollback(state)
    assert rb.rolled_back
    assert state.theta == theta_orig

    # 3. Fast-forward 24h after drift injection -> Stage 2 >= MIN_POST_DRIFT_TICKS
    plant_24 = PlantSim(seed=PLANTSIM_SEED)
    state_24 = TwinState(plant=plant_24, warm_start=True)
    plant_24.inject_drift()
    state_24.set_flags(drift_active=True, drift_injected_tick=plant_24.tick)
    state_24.record_event_marker("inject_drift")

    # Stage 1 after 120 ticks, then complete 24h fast-forward post-drift
    for _ in range(120):
        state_24.ingest_tick_frames(plant_24.step_tick())
    res_mid = recalibrate(state_24)
    assert res_mid.accepted and res_mid.stage2_status == "not_identifiable_yet"

    remaining_24h = MINUTES_PER_DAY - 120
    for _ in range(remaining_24h):
        state_24.ingest_tick_frames(plant_24.step_tick())

    res_s2 = recalibrate(state_24)
    assert res_s2.post_drift_ticks >= MIN_POST_DRIFT_TICKS
    assert res_s2.stage2_status in ("accepted", "at_bound", "not_identifiable")
    true_mult = PLANTSIM_HIDDEN_WEAR_MULTIPLIER * INJECT_DRIFT_WEAR_MULT_FACTOR
    lo_m, hi_m = RECALIBRATION_WEAR_MULT_BOUNDS
    if res_s2.stage2_status == "accepted":
        assert lo_m < res_s2.new_theta.wear_multiplier < hi_m
        assert abs(res_s2.new_theta.wear_multiplier - true_mult) / true_mult <= 0.15
    else:
        assert res_s2.new_theta.wear_multiplier == res_mid.new_theta.wear_multiplier

    # 4. Bound safety: extreme synthetic vibration slope hitting upper bound 2.0 must return at_bound, never accepted
    plant_bnd = PlantSim(seed=PLANTSIM_SEED)
    state_bnd = TwinState(plant=plant_bnd, warm_start=True)
    change_t = plant_bnd.tick
    plant_bnd.inject_drift()
    # Apply extreme 3.0x vibration wear slope so Stage 2 wants > 2.0 upper bound
    plant_bnd._true_wear_mult[ASSET_PRS1] = 3.5
    state_bnd.set_flags(drift_active=True, drift_injected_tick=change_t)
    for _ in range(MIN_POST_DRIFT_TICKS):
        state_bnd.ingest_tick_frames(plant_bnd.step_tick())
    res_bnd = recalibrate(state_bnd)
    assert res_bnd.stage2_status == "at_bound"
    assert res_bnd.at_bound
    assert res_bnd.new_theta.wear_multiplier != hi_m


@pytest.mark.verification
def test_trust_policy_mapping_and_next_steps() -> None:
    """Trust policy returns exact SPEC 3.6 labels, decisions, and per-cause Block next steps."""
    scen = _make_sample_scenario()
    snap = make_default_snapshot(tick=1440)
    sim_res = _make_sample_sim_result()
    health_ok = _make_healthy_sensor()
    gates_ok = evaluate_hard_gates(scen, snap, sim_res, sensor_health=health_ok)

    p = assemble_trust_result(
        gates=gates_ok,
        chips=[chip_from_score("R", 0.9), chip_from_score("E", 0.9), evaluate_d_chip(None)],
        sensor_health=health_ok,
        sim_result=sim_res,
    )
    assert p.status == "Pass"
    assert p.result_label == "Normal"
    assert p.policy_decision == TrustPolicyDecision.ALLOW

    w = assemble_trust_result(
        gates=gates_ok,
        chips=[chip_from_score("R", 0.55), chip_from_score("E", 0.9), evaluate_d_chip(None)],
        sensor_health=health_ok,
        sim_result=sim_res,
    )
    assert w.status == "Warn"
    assert w.result_label == "Caution"
    assert w.policy_decision == TrustPolicyDecision.ALLOW_WITH_ACKNOWLEDGEMENT

    # R Block -> recalibrate guidance
    b_r = assemble_trust_result(
        gates=gates_ok,
        chips=[chip_from_score("R", 0.10), chip_from_score("E", 0.9), evaluate_d_chip(None)],
        sensor_health=health_ok,
        sim_result=sim_res,
    )
    assert b_r.status == "Block"
    assert b_r.result_label == "UNVERIFIED, advisory only"
    assert b_r.policy_decision == TrustPolicyDecision.REFUSE
    assert "recalibrate" in b_r.policy_reason.lower()

    # E Block -> Recommended plan guidance
    b_e = assemble_trust_result(
        gates=gates_ok,
        chips=[chip_from_score("R", 0.90), chip_from_score("E", 0.2), evaluate_d_chip(None)],
        sensor_health=health_ok,
        sim_result=sim_res,
    )
    assert b_e.policy_decision == TrustPolicyDecision.REFUSE
    assert "recommended" in b_e.policy_reason.lower()

    # D Block -> full SimPy guidance
    b_d = assemble_trust_result(
        gates=gates_ok,
        chips=[chip_from_score("R", 0.90), chip_from_score("E", 0.90), chip_from_score("D", 0.2)],
        sensor_health=health_ok,
        sim_result=sim_res,
    )
    assert b_d.policy_decision == TrustPolicyDecision.REFUSE
    assert "simpy" in b_d.policy_reason.lower()


@pytest.mark.verification
def test_cusum_isolation_and_r_history_markers() -> None:
    """CUSUM tracks PRS1 residuals without affecting drift_flag; r_history records 300 ticks & markers."""
    plant = PlantSim(seed=PLANTSIM_SEED)
    state = TwinState(plant=plant, warm_start=True)

    hist0 = state.get_r_history()
    assert len(hist0) == R_HISTORY_LENGTH
    assert not state.cusum_status.triggered
    assert not state.drift_flag

    # Standalone CUSUM triggering has no connection to live drift_flag
    cusum = CusumMonitor()
    for t in range(10):
        cusum.update(t, 4.0)
    assert cusum.status.triggered
    assert not state.drift_flag

    # Inject drift on plant and check exact marker tick + R falling + CUSUM passive trigger
    inject_tick = plant.tick
    plant.inject_drift()
    state.set_flags(drift_active=True, drift_injected_tick=inject_tick)
    state.record_event_marker("inject_drift")

    for _ in range(45):
        state.ingest_tick_frames(plant.step_tick())

    # CUSUM triggers quickly on +4.5 C, whereas live drift_flag waits 30 consecutive Warn/Block ticks
    assert state.cusum_status.triggered
    assert state.drift_flag

    hist = state.get_r_history()
    assert len(hist) == R_HISTORY_LENGTH
    markers = [pt for pt in hist if pt.event_marker == "inject_drift"]
    assert len(markers) == 1
    assert markers[0].tick == inject_tick

    pre_r = [pt.r_value for pt in hist if pt.tick < inject_tick][-5:]
    post_r = [pt.r_value for pt in hist if pt.tick >= inject_tick]
    assert np.mean(pre_r) >= CHIP_PASS_MIN
    assert post_r[-1] < CHIP_WARN_MIN

    recalibrate(state)
    hist_recal = state.get_r_history()
    assert any("recalibrate" in (pt.event_marker or "") for pt in hist_recal)

    rollback(state)
    hist_rb = state.get_r_history()
    assert any("rollback" in (pt.event_marker or "") for pt in hist_rb)
