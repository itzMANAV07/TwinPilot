"""Validated 18-candidate planner grid and normalised schedule distance helpers."""

from __future__ import annotations

import math

from backend.config import (
    BATCH_OFFSET_MAX_HOURS,
    BATCH_OFFSET_MIN_HOURS,
    CANDIDATE_GRID,
    CANDIDATE_GRID_SIZE_FULL,
    DEFAULT_BATCH_OFFSET_HOURS,
    DEFAULT_SHIFT_HOURS,
    DEFAULT_SPEED_MULTIPLIER,
    SHIFT_MAX_HOURS,
    SHIFT_MIN_HOURS,
    SPEED_MAX,
    SPEED_MIN,
)
from backend.schemas import ScenarioSpec


def schedule_key(spec: ScenarioSpec) -> tuple[float, float, float]:
    """Canonical decision key (shift_hours, speed_multiplier, batch_offset_hours)."""
    return (
        round(float(spec.shift_hours), 6),
        round(float(spec.speed_multiplier), 6),
        round(float(spec.batch_offset_hours), 6),
    )


def normalised_schedule_distance(a: ScenarioSpec, b: ScenarioSpec) -> float:
    """Normalised Euclidean distance between two scenarios over (shift, speed, batch_offset)."""
    shift_span = max(SHIFT_MAX_HOURS - SHIFT_MIN_HOURS, 1e-12)
    speed_span = max(SPEED_MAX - SPEED_MIN, 1e-12)
    batch_span = max(BATCH_OFFSET_MAX_HOURS - BATCH_OFFSET_MIN_HOURS, 1e-12)

    d_shift = (float(a.shift_hours) - float(b.shift_hours)) / shift_span
    d_speed = (float(a.speed_multiplier) - float(b.speed_multiplier)) / speed_span
    d_batch = (float(a.batch_offset_hours) - float(b.batch_offset_hours)) / batch_span
    return float(math.sqrt(d_shift * d_shift + d_speed * d_speed + d_batch * d_batch))


def normalised_schedule_change_from_baseline(spec: ScenarioSpec) -> float:
    """L1 normalised schedule excursion from default unshifted schedule (0, 1.0, 0)."""
    shift_span = max(SHIFT_MAX_HOURS - SHIFT_MIN_HOURS, 1e-12)
    speed_span = max(SPEED_MAX - SPEED_MIN, 1e-12)
    batch_span = max(BATCH_OFFSET_MAX_HOURS - BATCH_OFFSET_MIN_HOURS, 1e-12)

    return float(
        abs(float(spec.shift_hours) - DEFAULT_SHIFT_HOURS) / shift_span
        + abs(float(spec.speed_multiplier) - DEFAULT_SPEED_MULTIPLIER) / speed_span
        + abs(float(spec.batch_offset_hours) - DEFAULT_BATCH_OFFSET_HOURS) / batch_span
    )


def build_baseline_spec(operator_spec: ScenarioSpec) -> ScenarioSpec:
    """Build baseline schedule inheriting the operator's order/horizon shock context."""
    return ScenarioSpec(
        scenario_id=f"{operator_spec.scenario_id}__baseline",
        decision_type="speed_change",
        asset_id=operator_spec.asset_id,
        shift_hours=DEFAULT_SHIFT_HOURS,
        speed_multiplier=DEFAULT_SPEED_MULTIPLIER,
        batch_offset_hours=DEFAULT_BATCH_OFFSET_HOURS,
        order_quantity_delta_pct=operator_spec.order_quantity_delta_pct,
        horizon_hours=operator_spec.horizon_hours,
        ambient_offset_c=operator_spec.ambient_offset_c,
        reported_issue=operator_spec.reported_issue,
        source_text=f"Baseline reference for {operator_spec.scenario_id}",
    )


def build_candidate_specs(
    operator_spec: ScenarioSpec,
    *,
    grid_size: int = CANDIDATE_GRID_SIZE_FULL,
) -> list[ScenarioSpec]:
    """Generate candidate ScenarioSpecs from config.CANDIDATE_GRID preserving shock context."""
    if operator_spec.reported_issue == "unusual_sound":
        return [
            ScenarioSpec(
                scenario_id=f"{operator_spec.scenario_id}__inspection_{index}",
                decision_type="combined",
                asset_id=operator_spec.asset_id,
                shift_hours=shift,
                speed_multiplier=0.9,
                speed_duration_hours=operator_spec.speed_duration_hours,
                batch_offset_hours=batch,
                order_quantity_delta_pct=operator_spec.order_quantity_delta_pct,
                horizon_hours=operator_spec.horizon_hours,
                ambient_offset_c=operator_spec.ambient_offset_c,
                reported_issue=operator_spec.reported_issue,
                source_text="Precautionary option: reduce speed and advance maintenance for inspection.",
            )
            for index, (shift, batch) in enumerate(
                ((-6.0, 0.0), (-12.0, 0.0), (-6.0, 6.0), (-12.0, 6.0)),
                start=1,
            )
        ]
    limit = max(1, min(grid_size, len(CANDIDATE_GRID)))
    specs: list[ScenarioSpec] = []
    for pt in CANDIDATE_GRID[:limit]:
        specs.append(
            ScenarioSpec(
                scenario_id=f"{operator_spec.scenario_id}__{pt.candidate_id}",
                decision_type="combined",
                asset_id=operator_spec.asset_id,
                shift_hours=pt.shift_hours,
                speed_multiplier=pt.speed_multiplier,
                speed_duration_hours=operator_spec.speed_duration_hours,
                batch_offset_hours=pt.batch_offset_hours,
                order_quantity_delta_pct=operator_spec.order_quantity_delta_pct,
                horizon_hours=operator_spec.horizon_hours,
                ambient_offset_c=operator_spec.ambient_offset_c,
                reported_issue=operator_spec.reported_issue,
                source_text=(
                    f"Grid {pt.candidate_id}: shift={pt.shift_hours}h, "
                    f"speed={pt.speed_multiplier}x, batch={pt.batch_offset_hours}h"
                ),
            )
        )
    return specs
