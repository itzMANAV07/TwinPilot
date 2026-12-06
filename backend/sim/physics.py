"""Shared v4.1 physics equations for SimPy cell, PlantSim, and TwinModel.

This module is the single source of truth for heat generation Q(s), energy-balance
steady-state temperature, chiller heat load, vibration, Arrhenius wear, hazard,
power, ambient cycle, and tariff lookup.
"""

from __future__ import annotations

import math

import backend.config as cfg


def compute_machine_power_kw(asset_id: str, speed: float) -> float:
    """Compute running electric power P_run(s) in kW using the v4 power law."""
    asset_cfg = cfg.ASSET_TABLE[asset_id]
    if asset_cfg.rated_power_kw is None or asset_cfg.idle_power_kw is None:
        return 0.0
    p_idle = asset_cfg.idle_power_kw
    p_rated = asset_cfg.rated_power_kw
    if asset_id in (cfg.ASSET_CNC1, cfg.ASSET_PRS1):
        scale = cfg.POWER_LINEAR_WEIGHT * speed + cfg.POWER_QUADRATIC_WEIGHT * (
            speed**2
        )
        return p_idle + (p_rated - p_idle) * scale
    if asset_id == cfg.ASSET_CNV1:
        return p_idle + (p_rated - p_idle) * speed
    return 0.0


def compute_heat_load_kw(asset_id: str, speed: float) -> float:
    """Compute thermal heat generation Q(s) = HEAT_FRACTION * P_run(s) in kW."""
    if speed < 0.0:
        return 0.0
    return cfg.HEAT_FRACTION * compute_machine_power_kw(asset_id, speed)


def compute_chiller_cop(ambient_temp_c: float) -> float:
    """Compute chiller COP clipped to [CHILLER_COP_MIN, CHILLER_COP_MAX]."""
    raw = cfg.CHILLER_COP_BASE - cfg.CHILLER_COP_SLOPE * (
        ambient_temp_c - cfg.CHILLER_COP_REF_AMBIENT_C
    )
    return min(cfg.CHILLER_COP_MAX, max(cfg.CHILLER_COP_MIN, raw))


def compute_chiller_heat_load_kw(
    cnc_speed: float | None, prs_speed: float | None
) -> float:
    """Sum CNC1 and PRS1 thermal heat loads using the single shared Q(s) function."""
    q_cnc = (
        compute_heat_load_kw(cfg.ASSET_CNC1, cnc_speed)
        if cnc_speed is not None
        else 0.0
    )
    q_prs = (
        compute_heat_load_kw(cfg.ASSET_PRS1, prs_speed)
        if prs_speed is not None
        else 0.0
    )
    return q_cnc + q_prs


def compute_chiller_power_from_loads_kw(
    q_cnc1_kw: float, q_prs1_kw: float, ambient_temp_c: float
) -> float:
    """Compute CHL1 electric power from pre-evaluated CNC1 and PRS1 Q(s) loads."""
    cop = compute_chiller_cop(ambient_temp_c)
    return (q_cnc1_kw + q_prs1_kw) / cop


def compute_chiller_power_kw(
    cnc_speed: float | None, prs_speed: float | None, ambient_temp_c: float
) -> float:
    """Compute CHL1 electric power using Q(s) heat loads for CNC1 and PRS1."""
    total_q = compute_chiller_heat_load_kw(cnc_speed, prs_speed)
    return total_q / compute_chiller_cop(ambient_temp_c)


def compute_ambient_temp_c(
    clock_min: int, ambient_offset_c: float = 0.0, noise_c: float = 0.0
) -> float:
    """Compute ambient temperature (C) from diurnal cycle, forecast offset, and noise."""
    phase = (
        2.0
        * math.pi
        * (clock_min - cfg.AMBIENT_PEAK_OFFSET_MIN)
        / float(cfg.MINUTES_PER_DAY)
    )
    return (
        cfg.AMBIENT_MEAN_C
        + ambient_offset_c
        + cfg.AMBIENT_AMP_C * math.sin(phase)
        + noise_c
    )


def compute_steady_state_temp_c(
    asset_id: str,
    ambient_temp_c: float,
    speed: float,
    chiller_on: bool,
    wear: float,
) -> float:
    """Compute steady-state temperature using lumped thermal resistance R_th and Q(s)."""
    if speed <= 0.0:
        return ambient_temp_c
    q_kw = compute_heat_load_kw(asset_id, speed)
    r_th = cfg.R_TH[asset_id]
    chiller_factor = (1.0 - cfg.CHILLER_COOLING_REDUCTION) if chiller_on else 1.0
    return ambient_temp_c + r_th * q_kw * chiller_factor + cfg.DT_FRIC_C * wear


def compute_gate_steady_state_temp_c(
    speed: float, asset_id: str = cfg.ASSET_PRS1, ambient_offset_c: float = 0.0
) -> float:
    """Compute deterministic steady-state gate temperature at P90 ambient and w_gate."""
    return compute_steady_state_temp_c(
        asset_id=asset_id,
        ambient_temp_c=cfg.AMBIENT_P90_C + ambient_offset_c,
        speed=speed,
        chiller_on=True,
        wear=cfg.W_GATE,
    )


def step_thermal_lag_c(
    current_temp_c: float,
    steady_state_temp_c: float,
    tau_min: float | None = None,
) -> float:
    """Advance first-order thermal lag by one tick (1 minute)."""
    tau = cfg.THERMAL_LAG_TAU_MIN if tau_min is None else tau_min
    alpha = 1.0 - math.exp(-1.0 / tau)
    return current_temp_c + (steady_state_temp_c - current_temp_c) * alpha


def compute_vibration_mm_s(
    wear: float, speed: float, noise_mm_s: float = 0.0
) -> float:
    """Compute v4.1 vibration RMS (mm/s): 1.0 + 4.0*w + 0.75*(s^2 - 1) + noise."""
    return max(
        0.0,
        cfg.VIB_BASE_MM_S
        + cfg.VIB_WEAR_COEFF * wear
        + cfg.VIB_SPEED_QUADRATIC_COEFF * (speed**2 - 1.0)
        + noise_mm_s,
    )


def compute_wear_rate_per_hour(
    asset_id: str,
    temp_c: float,
    speed: float,
    wear_multiplier: float = 1.0,
) -> float:
    """Compute Arrhenius-style hourly wear rate dw/dt using Kelvin temperature."""
    k0 = cfg.ASSET_TABLE[asset_id].k0_per_hour
    if k0 <= 0.0 or speed <= 0.0:
        return 0.0
    temp_k = temp_c + cfg.CELSIUS_TO_KELVIN
    arrhenius = math.exp(
        cfg.WEAR_EA_OVER_R_K * ((1.0 / cfg.WEAR_T_REF_K) - (1.0 / temp_k))
    )
    return wear_multiplier * k0 * arrhenius * (speed**cfg.WEAR_SPEED_EXPONENT)


def compute_hourly_failure_prob(wear: float) -> float:
    """Convert hourly exponential hazard h(w) into 1-hour failure probability."""
    hazard = cfg.HAZARD_H0_PER_HOUR * math.exp(cfg.HAZARD_C * wear)
    return 1.0 - math.exp(-hazard)


def get_tariff_rate_per_kwh(clock_min: int) -> float:
    """Return ToU electricity tariff rate per kWh for the given clock minute."""
    hour = (clock_min // cfg.MINUTES_PER_HOUR) % cfg.HOURS_PER_DAY
    for band in cfg.TARIFF_BANDS:
        if band.start_hour < band.end_hour:
            if band.start_hour <= hour < band.end_hour:
                return band.rate_per_kwh
        elif hour >= band.start_hour or hour < band.end_hour:
            return band.rate_per_kwh
    return cfg.TARIFF_BANDS[0].rate_per_kwh


def tariff_start_offset_minutes(clock_min: int, tier_name: str) -> int:
    """Shift the simulated tariff clock forward to the next requested tier window."""
    current_tier = next(
        band.name
        for band in cfg.TARIFF_BANDS
        if get_tariff_rate_per_kwh(clock_min) == band.rate_per_kwh
    )
    if current_tier == tier_name:
        return 0
    target_band = next(band for band in cfg.TARIFF_BANDS if band.name == tier_name)
    day_start = (clock_min // (cfg.HOURS_PER_DAY * cfg.MINUTES_PER_HOUR)) * (
        cfg.HOURS_PER_DAY * cfg.MINUTES_PER_HOUR
    )
    target_minute = day_start + target_band.start_hour * cfg.MINUTES_PER_HOUR
    if target_minute <= clock_min:
        target_minute += cfg.HOURS_PER_DAY * cfg.MINUTES_PER_HOUR
    return target_minute - clock_min
