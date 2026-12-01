"""Believed physical adjustment parameters (theta) and snapshot helpers for TwinModel."""

from __future__ import annotations

from dataclasses import dataclass

from backend.config import (
    ASSET_CHL1,
    ASSET_CNC1,
    ASSET_CNV1,
    ASSET_PRS1,
    ASSET_TABLE,
    AMBIENT_MEAN_C,
    CLOCK_START_MINUTE,
    DEFAULT_BATCH_OFFSET_HOURS,
    DEFAULT_BATCH_START_HOURS,
    DEFAULT_MAINTENANCE_START_HOURS,
    DEFAULT_ORDER_DUE_HOURS,
    DEFAULT_ORDER_QTY,
    MINUTES_PER_HOUR,
    TWIN_INIT_CYCLE_FACTOR,
    TWIN_INIT_TEMP_BIAS_C,
    TWIN_INIT_WEAR_MULTIPLIER,
    VIB_BASE_MM_S,
    VIB_WEAR_COEFF,
)
from backend.schemas import AssetState, TwinParameters, TwinSnapshot


@dataclass(frozen=True)
class TwinTheta:
    """Believed physical adjustment parameters read by the SimPy cell."""

    wear_multiplier: float = TWIN_INIT_WEAR_MULTIPLIER
    temp_bias: float = TWIN_INIT_TEMP_BIAS_C
    cycle_factor: float = TWIN_INIT_CYCLE_FACTOR


# Short alias matching the specification symbol theta.
Theta = TwinTheta


def theta_from_snapshot(snapshot: TwinSnapshot) -> TwinTheta:
    """Extract TwinTheta from an immutable TwinSnapshot."""
    params = snapshot.twin_params
    return TwinTheta(
        wear_multiplier=params.wear_multiplier,
        temp_bias=params.temp_bias_c,
        cycle_factor=params.cycle_time_factor,
    )


def make_default_snapshot(
    *,
    tick: int = 0,
    order_quantity: int = DEFAULT_ORDER_QTY,
    ambient_offset_c: float = 0.0,
    chiller_on: bool = True,
    theta: TwinTheta | None = None,
) -> TwinSnapshot:
    """Create a deterministic default TwinSnapshot matching SPEC.md section 3.1."""
    active_theta = theta or TwinTheta()
    clock_min = CLOCK_START_MINUTE + tick
    assets = {
        ASSET_CNC1: AssetState(
            asset_id=ASSET_CNC1,
            temp_c=AMBIENT_MEAN_C,
            wear=ASSET_TABLE[ASSET_CNC1].w0,
            vibration_mm_s=VIB_BASE_MM_S + VIB_WEAR_COEFF * ASSET_TABLE[ASSET_CNC1].w0,
            power_kw=ASSET_TABLE[ASSET_CNC1].idle_power_kw or 0.0,
            running=False,
        ),
        ASSET_PRS1: AssetState(
            asset_id=ASSET_PRS1,
            temp_c=AMBIENT_MEAN_C,
            wear=ASSET_TABLE[ASSET_PRS1].w0,
            vibration_mm_s=VIB_BASE_MM_S + VIB_WEAR_COEFF * ASSET_TABLE[ASSET_PRS1].w0,
            power_kw=ASSET_TABLE[ASSET_PRS1].idle_power_kw or 0.0,
            running=False,
        ),
        ASSET_CNV1: AssetState(
            asset_id=ASSET_CNV1,
            temp_c=AMBIENT_MEAN_C,
            wear=ASSET_TABLE[ASSET_CNV1].w0,
            vibration_mm_s=VIB_BASE_MM_S + VIB_WEAR_COEFF * ASSET_TABLE[ASSET_CNV1].w0,
            power_kw=ASSET_TABLE[ASSET_CNV1].idle_power_kw or 0.0,
            running=False,
        ),
        ASSET_CHL1: AssetState(
            asset_id=ASSET_CHL1,
            temp_c=AMBIENT_MEAN_C,
            wear=0.0,
            vibration_mm_s=0.0,
            power_kw=0.0,
            running=chiller_on,
        ),
    }
    return TwinSnapshot(
        snapshot_id=f"snap_{tick}",
        tick=tick,
        clock_minutes=clock_min,
        ambient_temp_c=AMBIENT_MEAN_C + ambient_offset_c,
        ambient_offset_c=ambient_offset_c,
        assets=assets,
        buffer_cnc_to_prs=0,
        buffer_prs_to_cnv=0,
        order_quantity=order_quantity,
        order_due_tick=tick + round(DEFAULT_ORDER_DUE_HOURS * MINUTES_PER_HOUR),
        order_completed_units=0,
        maintenance_start_tick=tick
        + round(DEFAULT_MAINTENANCE_START_HOURS * MINUTES_PER_HOUR),
        batch_start_tick=tick + round(DEFAULT_BATCH_START_HOURS * MINUTES_PER_HOUR),
        batch_offset_hours=DEFAULT_BATCH_OFFSET_HOURS,
        chiller_on=chiller_on,
        twin_params=TwinParameters(
            wear_multiplier=active_theta.wear_multiplier,
            temp_bias_c=active_theta.temp_bias,
            cycle_time_factor=active_theta.cycle_factor,
        ),
        last_telemetry_tick=tick,
    )
