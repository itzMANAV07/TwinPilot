"""Deterministic Step-1 Trust hard gates: schema, units, ranges, consistency, freshness."""

from __future__ import annotations

import math
from typing import Any

from pydantic import ValidationError

from backend.config import (
    ALL_ASSETS,
    AMBIENT_OFFSET_MAX_C,
    AMBIENT_OFFSET_MIN_C,
    BATCH_OFFSET_MAX_HOURS,
    BATCH_OFFSET_MIN_HOURS,
    BUFFER_CAPACITY_UNITS,
    HORIZON_MAX_HOURS,
    HORIZON_MIN_HOURS,
    ORDER_DELTA_MAX_PCT,
    ORDER_DELTA_MIN_PCT,
    SHIFT_MAX_HOURS,
    SHIFT_MIN_HOURS,
    SPEED_MAX,
    SPEED_MIN,
    STALE_TICKS,
    WEAR_MAX,
    WEAR_MIN,
)
from backend.schemas import (
    GateResult,
    GateRuleCheck,
    KPIBand,
    ProbabilityKPI,
    ScenarioSpec,
    SensorHealth,
    SimResult,
    TwinSnapshot,
)


def _check_finite(val: float) -> bool:
    """Return True when float is finite (neither NaN nor +/-Inf)."""
    return math.isfinite(float(val))


def _validate_band(band: KPIBand, label: str, *, non_negative: bool = True) -> list[str]:
    """Check finite values, ordering p10 <= p50 <= p90, and non-negativity."""
    errs: list[str] = []
    vals = (band.p10, band.p50, band.p90)
    if not all(_check_finite(v) for v in vals):
        errs.append(f"{label} contains non-finite quantile values")
        return errs
    if non_negative and band.p10 < 0.0:
        errs.append(f"{label}.p10={band.p10:.4f} < 0")
    if band.p10 > band.p50 + 1e-12 or band.p50 > band.p90 + 1e-12:
        errs.append(
            f"{label} quantile ordering violated ({band.p10}, {band.p50}, {band.p90})"
        )
    return errs


def _validate_prob_kpi(prob: ProbabilityKPI, label: str) -> list[str]:
    """Check finite probability and valid Wilson interval ordering in [0, 1]."""
    errs: list[str] = []
    vals = (prob.value, prob.wilson_low, prob.wilson_high)
    if not all(_check_finite(v) for v in vals):
        errs.append(f"{label} contains non-finite probability values")
        return errs
    if not (0.0 <= prob.wilson_low <= prob.wilson_high <= 1.0):
        errs.append(
            f"{label} Wilson interval out of [0, 1] or inverted "
            f"[{prob.wilson_low}, {prob.wilson_high}]"
        )
    if not (0.0 <= prob.value <= 1.0):
        errs.append(f"{label}.value={prob.value} outside [0, 1]")
    return errs


def evaluate_hard_gates(
    scenario: ScenarioSpec | dict[str, Any],
    snapshot: TwinSnapshot | dict[str, Any],
    sim_result: SimResult | dict[str, Any] | None = None,
    *,
    sensor_health: SensorHealth | None = None,
    current_tick: int | None = None,
) -> GateResult:
    """Evaluate all SPEC section 6 & 3.6 hard trust gates (any failure -> red)."""
    rules: list[GateRuleCheck] = []
    violations: list[str] = []

    def record(
        rule_id: str,
        description: str,
        passed: bool,
        message: str,
        *,
        value: float | None = None,
        threshold: float | None = None,
    ) -> None:
        rules.append(
            GateRuleCheck(
                rule_id=rule_id,
                description=description,
                passed=passed,
                blocking=True,
                borderline=False,
                value=value,
                threshold=threshold,
                message=message,
            )
        )
        if not passed:
            violations.append(f"{rule_id}: {message}")

    # 1. Schema validation
    parsed_scenario: ScenarioSpec | None = None
    parsed_snapshot: TwinSnapshot | None = None
    parsed_sim: SimResult | None = None
    schema_errors: list[str] = []

    try:
        parsed_scenario = (
            scenario
            if isinstance(scenario, ScenarioSpec)
            else ScenarioSpec.model_validate(scenario)
        )
        # Ensure attribute mutating (model_construct / bypassed) stays schema valid.
        ScenarioSpec.model_validate(parsed_scenario.model_dump())
    except ValidationError as exc:
        schema_errors.append(f"ScenarioSpec invalid: {exc.errors()[0]['msg']}")

    try:
        parsed_snapshot = (
            snapshot
            if isinstance(snapshot, TwinSnapshot)
            else TwinSnapshot.model_validate(snapshot)
        )
        TwinSnapshot.model_validate(parsed_snapshot.model_dump())
    except ValidationError as exc:
        schema_errors.append(f"TwinSnapshot invalid: {exc.errors()[0]['msg']}")

    if sim_result is not None:
        try:
            parsed_sim = (
                sim_result
                if isinstance(sim_result, SimResult)
                else SimResult.model_validate(sim_result)
            )
            SimResult.model_validate(parsed_sim.model_dump())
        except ValidationError as exc:
            schema_errors.append(f"SimResult invalid: {exc.errors()[0]['msg']}")

    if parsed_scenario is not None and parsed_scenario.asset_id not in ALL_ASSETS:
        schema_errors.append(f"Unknown asset_id={parsed_scenario.asset_id}")

    record(
        "schema_valid",
        "Pydantic schema validation for ScenarioSpec, TwinSnapshot, and SimResult.",
        len(schema_errors) == 0,
        "Schema checks passed." if not schema_errors else "; ".join(schema_errors),
    )

    # 2. Units validity
    unit_errors: list[str] = []
    if parsed_snapshot is not None:
        if not (0 <= parsed_snapshot.buffer_cnc_to_prs <= BUFFER_CAPACITY_UNITS):
            unit_errors.append(
                f"buffer_cnc_to_prs={parsed_snapshot.buffer_cnc_to_prs} out of [0, {BUFFER_CAPACITY_UNITS}]"
            )
        if not (0 <= parsed_snapshot.buffer_prs_to_cnv <= BUFFER_CAPACITY_UNITS):
            unit_errors.append(
                f"buffer_prs_to_cnv={parsed_snapshot.buffer_prs_to_cnv} out of [0, {BUFFER_CAPACITY_UNITS}]"
            )
        if not _check_finite(parsed_snapshot.ambient_temp_c):
            unit_errors.append("ambient_temp_c is non-finite")
        for asset_id, asset in parsed_snapshot.assets.items():
            if not (WEAR_MIN <= asset.wear <= WEAR_MAX) or not _check_finite(asset.wear):
                unit_errors.append(f"{asset_id}.wear={asset.wear} outside [0, 1]")
            if asset.vibration_mm_s < 0.0 or not _check_finite(asset.vibration_mm_s):
                unit_errors.append(f"{asset_id}.vibration_mm_s={asset.vibration_mm_s} invalid")
            if asset.power_kw < 0.0 or not _check_finite(asset.power_kw):
                unit_errors.append(f"{asset_id}.power_kw={asset.power_kw} invalid")
            if not _check_finite(asset.temp_c):
                unit_errors.append(f"{asset_id}.temp_c={asset.temp_c} non-finite")

    if parsed_sim is not None:
        unit_errors.extend(_validate_band(parsed_sim.kpis.units_completed, "units_completed"))
        unit_errors.extend(_validate_band(parsed_sim.kpis.energy_cost, "energy_cost"))
        unit_errors.extend(_validate_band(parsed_sim.kpis.energy_kwh, "energy_kwh"))
        unit_errors.extend(
            _validate_band(
                parsed_sim.kpis.unplanned_downtime_hours,
                "unplanned_downtime_hours",
            )
        )
        unit_errors.extend(
            _validate_prob_kpi(parsed_sim.kpis.on_time_probability, "on_time_probability")
        )
        unit_errors.extend(
            _validate_prob_kpi(
                parsed_sim.kpis.breakdown_probability, "breakdown_probability"
            )
        )

    record(
        "units_valid",
        "Physical units, finite bounds, buffer limits, and quantile consistency.",
        len(unit_errors) == 0,
        "All units valid." if not unit_errors else "; ".join(unit_errors),
    )

    # 3. Parameter ranges against config.py bounds
    range_errors: list[str] = []
    if parsed_scenario is not None:
        checks = (
            ("shift_hours", parsed_scenario.shift_hours, SHIFT_MIN_HOURS, SHIFT_MAX_HOURS),
            ("speed_multiplier", parsed_scenario.speed_multiplier, SPEED_MIN, SPEED_MAX),
            (
                "batch_offset_hours",
                parsed_scenario.batch_offset_hours,
                BATCH_OFFSET_MIN_HOURS,
                BATCH_OFFSET_MAX_HOURS,
            ),
            (
                "order_quantity_delta_pct",
                parsed_scenario.order_quantity_delta_pct,
                ORDER_DELTA_MIN_PCT,
                ORDER_DELTA_MAX_PCT,
            ),
            (
                "horizon_hours",
                parsed_scenario.horizon_hours,
                HORIZON_MIN_HOURS,
                HORIZON_MAX_HOURS,
            ),
        )
        for name, val, lo, hi in checks:
            if not _check_finite(val) or val < lo or val > hi:
                range_errors.append(f"{name}={val} outside [{lo}, {hi}]")
        if parsed_scenario.horizon_hours <= 0.0:
            range_errors.append(f"horizon_hours={parsed_scenario.horizon_hours} <= 0")
    if parsed_snapshot is not None:
        off = parsed_snapshot.ambient_offset_c
        if not _check_finite(off) or off < AMBIENT_OFFSET_MIN_C or off > AMBIENT_OFFSET_MAX_C:
            range_errors.append(
                f"ambient_offset_c={off} outside [{AMBIENT_OFFSET_MIN_C}, {AMBIENT_OFFSET_MAX_C}]"
            )

    record(
        "parameter_ranges",
        "All decision and snapshot inputs within validated config.py bounds.",
        len(range_errors) == 0,
        "All parameters within validated ranges." if not range_errors else "; ".join(range_errors),
    )

    # 4. Simulator consistency checks
    if parsed_sim is not None:
        cons_errors = list(parsed_sim.consistency_errors)
        if not parsed_sim.consistency_passed and not cons_errors:
            cons_errors.append("Simulator reported consistency_passed=False")
        if parsed_sim.wall_time_ms < 0.0:
            cons_errors.append(f"wall_time_ms={parsed_sim.wall_time_ms} < 0")
        if parsed_sim.kpis.energy_kwh.p10 < 0.0 or parsed_sim.kpis.energy_cost.p10 < 0.0:
            cons_errors.append("Negative energy kWh or cost in KPI bands")
        if parsed_sim.kpis.unplanned_downtime_hours.p10 < 0.0:
            cons_errors.append("Negative unplanned downtime hours in KPI bands")
        record(
            "sim_consistency",
            "No negative time or energy and completed units <= started units.",
            len(cons_errors) == 0,
            "Simulator consistency checks passed." if not cons_errors else "; ".join(cons_errors),
        )

    # 5. Telemetry freshness check (no frame for more than STALE_TICKS => red)
    if sensor_health is not None:
        stale_ticks = int(sensor_health.stale_ticks)
    elif parsed_snapshot is not None:
        ref_tick = current_tick if current_tick is not None else parsed_snapshot.tick
        stale_ticks = max(0, int(ref_tick) - int(parsed_snapshot.last_telemetry_tick))
    else:
        stale_ticks = 0

    fresh_passed = stale_ticks <= STALE_TICKS
    record(
        "telemetry_freshness",
        f"Latest telemetry frame must be within STALE_TICKS={STALE_TICKS} ticks.",
        fresh_passed,
        (
            f"Telemetry fresh (stale_ticks={stale_ticks} <= {STALE_TICKS})."
            if fresh_passed
            else f"Telemetry stale: no frame for {stale_ticks} ticks (> {STALE_TICKS})."
        ),
        value=float(stale_ticks),
        threshold=float(STALE_TICKS),
    )

    all_passed = len(violations) == 0
    return GateResult(
        passed=all_passed,
        status="green" if all_passed else "red",
        rules_checked=rules,
        violations=violations,
        borderline_rules=[],
    )
