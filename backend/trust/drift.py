"""Drift detection (30 consecutive Warn/Block ticks), two-stage recalibration, and rollback."""

from __future__ import annotations

from dataclasses import dataclass
import math
from typing import TYPE_CHECKING, Literal

import numpy as np
from scipy.optimize import least_squares

from backend.config import (
    ASSET_PRS1,
    ASSET_TABLE,
    DEFAULT_SPEED_MULTIPLIER,
    DRIFT_CONSECUTIVE_TICKS,
    MIN_POST_DRIFT_TICKS,
    MINUTES_PER_HOUR,
    RECALIBRATION_MIN_IMPROVEMENT,
    RECALIBRATION_STAGE1_TICKS,
    RECALIBRATION_TEMP_BIAS_BOUNDS,
    RECALIBRATION_WEAR_MULT_BOUNDS,
    R_WINDOW_TICKS,
    STAGE2_BOUND_ATOL,
    STAGE2_MIN_SIGNAL_STD,
    VIB_SPEED_QUADRATIC_COEFF,
    VIB_WEAR_COEFF,
)
from backend.schemas import SensorHealth
from backend.sim.physics import compute_wear_rate_per_hour
from backend.trust.chips import evaluate_r_chip
from backend.trust.sensor_health import evaluate_sensor_health
from backend.twin.parameters import TwinTheta

if TYPE_CHECKING:
    from backend.twin.state import TwinState

Stage1Status = Literal[
    "accepted",
    "rejected_insufficient_improvement",
    "drift_not_confirmed",
    "refused_sensor_fault",
    "at_bound",
    "insufficient_data",
]

Stage2Status = Literal[
    "accepted",
    "not_identifiable_yet",
    "not_identifiable",
    "at_bound",
    "refused_sensor_fault",
]


@dataclass(frozen=True)
class RecalibrationResult:
    """Structured result from two-stage bounded recalibration on TwinState."""

    accepted: bool
    stage1_status: Stage1Status
    stage2_status: Stage2Status
    reason: str
    previous_theta: TwinTheta
    new_theta: TwinTheta
    fitted_temp_bias_c: float | None
    fitted_wear_multiplier: float | None
    temp_residual_before: float
    temp_residual_after: float
    residual_improvement_pct: float
    vib_residual_before: float | None
    vib_residual_after: float | None
    post_drift_ticks: int
    at_bound: bool
    sensor_health: SensorHealth


@dataclass(frozen=True)
class RollbackResult:
    """Result from rolling back TwinState theta to the pre-recalibration parameters."""

    rolled_back: bool
    restored_theta: TwinTheta
    replaced_theta: TwinTheta
    reason: str


def _aligned_prs1_temp_window(
    state: TwinState, window_ticks: int, *, change_tick: int | None = None
) -> tuple[list[int], np.ndarray, np.ndarray]:
    """Return aligned (ticks, meas_temp, pred_temp) over the trailing Stage 1 window."""
    end_tick = max(0, state.tick - 1)
    start_tick = max(0, end_tick - window_ticks + 1)
    if (
        change_tick is not None
        and change_tick > start_tick
        and (end_tick - change_tick + 1) >= R_WINDOW_TICKS
    ):
        # When drift was just injected (< 120 ticks ago), avoid diluting post-drift fit
        # with pre-drift baseline samples once at least R_WINDOW_TICKS (30) post-drift exist.
        start_tick = change_tick

    meas_map = {
        s.tick: float(s.value)
        for s in state.get_ring_buffer(ASSET_PRS1, "temperature")
        if start_tick <= s.tick <= end_tick
        and s.value is not None
        and math.isfinite(float(s.value))
    }
    pred_map = {
        s.tick: float(s.value)
        for s in state.get_prediction_buffer(ASSET_PRS1, "temperature")
        if start_tick <= s.tick <= end_tick
        and s.value is not None
        and math.isfinite(float(s.value))
    }
    common_ticks = sorted(set(meas_map.keys()) & set(pred_map.keys()))
    meas = np.array([meas_map[t] for t in common_ticks], dtype=np.float64)
    pred = np.array([pred_map[t] for t in common_ticks], dtype=np.float64)
    return common_ticks, meas, pred


def evaluate_post_drift_ticks(state: TwinState) -> tuple[int, int | None]:
    """Return (post_drift_ticks_available, drift_change_tick) from TwinState metadata."""
    change_tick = state.drift_change_tick
    if change_tick is None or state.tick <= 0:
        return 0, change_tick
    latest_tick = state.tick - 1
    if latest_tick < change_tick:
        return 0, change_tick
    return (latest_tick - change_tick + 1), change_tick


def _fit_stage2_wear_multiplier(
    state: TwinState,
    *,
    change_tick: int,
    temp_bias_for_phys: float,
    current_wear_mult: float,
) -> tuple[Stage2Status, float | None, float | None, float | None, str]:
    """Fit wear_multiplier over post-drift vibration slope in the ring buffer."""
    vib_map = {
        s.tick: float(s.value)
        for s in state.get_ring_buffer(ASSET_PRS1, "vibration")
        if s.tick >= change_tick
        and s.value is not None
        and math.isfinite(float(s.value))
    }
    rpm_map = {
        s.tick: float(s.value)
        for s in state.get_ring_buffer(ASSET_PRS1, "rpm_multiplier")
        if s.tick >= change_tick
        and s.value is not None
        and math.isfinite(float(s.value))
    }
    pred_temp_map = {
        s.tick: float(s.value)
        for s in state.get_prediction_buffer(ASSET_PRS1, "temperature")
        if s.tick >= change_tick
        and s.value is not None
        and math.isfinite(float(s.value))
    }
    common_ticks = sorted(
        set(vib_map.keys()) & set(rpm_map.keys()) & set(pred_temp_map.keys())
    )
    if len(common_ticks) < MIN_POST_DRIFT_TICKS:
        return (
            "not_identifiable_yet",
            None,
            None,
            None,
            f"Only {len(common_ticks)}/{MIN_POST_DRIFT_TICKS} aligned post-drift ticks available.",
        )

    # Reconstruct unit-multiplier vibration increment X[t] = VIB_WEAR_COEFF * cumsum(dw_unit)
    cum_w_unit = 0.0
    active_mins_hr = 0.0
    x_unit: list[float] = []
    vib_wear: list[float] = []
    current_bias = state.theta.temp_bias

    for t in common_ticks:
        s_eff = rpm_map[t]
        vib_corr = vib_map[t] - VIB_SPEED_QUADRATIC_COEFF * (s_eff**2 - 1.0)
        vib_wear.append(vib_corr)

        # Recover TwinModel physical temperature (excluding current theta.temp_bias).
        t_phys = pred_temp_map[t] - current_bias
        if s_eff > 0.0:
            active_mins_hr += 1.0
        if (t + 1) % MINUTES_PER_HOUR == 0:
            active_frac = min(1.0, active_mins_hr / float(MINUTES_PER_HOUR))
            active_mins_hr = 0.0
            if active_frac > 0.0:
                s_wear = s_eff if s_eff > 0.0 else DEFAULT_SPEED_MULTIPLIER
                dw_hr = compute_wear_rate_per_hour(
                    asset_id=ASSET_PRS1,
                    temp_c=t_phys,
                    speed=s_wear,
                    wear_multiplier=1.0,
                )
                cum_w_unit += dw_hr * active_frac
        x_unit.append(VIB_WEAR_COEFF * cum_w_unit)

    x_arr = np.asarray(x_unit, dtype=np.float64)
    y_arr = np.asarray(vib_wear, dtype=np.float64)
    if float(np.std(x_arr)) < STAGE2_MIN_SIGNAL_STD:
        return (
            "not_identifiable",
            None,
            None,
            None,
            "Wear predictor regressor has near-zero variance over post-drift window.",
        )

    # Residual before updating wear_multiplier (best intercept at current multiplier).
    b_curr = float(np.mean(y_arr - current_wear_mult * x_arr))
    vib_rmse_before = float(np.sqrt(np.mean((y_arr - (b_curr + current_wear_mult * x_arr)) ** 2)))

    lo_m, hi_m = RECALIBRATION_WEAR_MULT_BOUNDS
    x0_mult = float(np.clip(current_wear_mult, lo_m + 1e-3, hi_m - 1e-3))
    b0_init = float(np.mean(y_arr - x0_mult * x_arr))

    fit = least_squares(
        lambda params: (params[0] + params[1] * x_arr) - y_arr,
        x0=np.array([b0_init, x0_mult], dtype=np.float64),
        bounds=(np.array([-np.inf, lo_m]), np.array([np.inf, hi_m])),
    )
    b_fit = float(fit.x[0])
    m_fit = float(fit.x[1])
    vib_rmse_after = float(np.sqrt(np.mean((y_arr - (b_fit + m_fit * x_arr)) ** 2)))

    if abs(m_fit - lo_m) <= STAGE2_BOUND_ATOL or abs(m_fit - hi_m) <= STAGE2_BOUND_ATOL:
        return (
            "at_bound",
            m_fit,
            vib_rmse_before,
            vib_rmse_after,
            (
                f"Stage 2 wear_multiplier fit landed on bound {m_fit:.4f} "
                f"in [{lo_m}, {hi_m}]; reported as at_bound and not accepted."
            ),
        )

    return (
        "accepted",
        m_fit,
        vib_rmse_before,
        vib_rmse_after,
        f"Stage 2 fitted wear_multiplier={m_fit:.4f} over {len(common_ticks)} post-drift ticks.",
    )


def update_drift_state_on_tick(
    *,
    r_status: str,
    tick: int,
    consecutive_warn_block: int,
    current_drift_flag: bool,
    warn_streak_start_tick: int | None,
    auto_drift_onset_tick: int | None,
) -> tuple[int, bool, int | None, int | None]:
    """Pure update helper tracking 30 consecutive Warn/Block ticks for live drift_flag."""
    if r_status in ("Warn", "Block"):
        new_streak = consecutive_warn_block + 1
        streak_start = (
            tick if warn_streak_start_tick is None else warn_streak_start_tick
        )
        if new_streak >= DRIFT_CONSECUTIVE_TICKS:
            new_flag = True
            onset = (
                streak_start
                if auto_drift_onset_tick is None
                else auto_drift_onset_tick
            )
        else:
            new_flag = current_drift_flag
            onset = auto_drift_onset_tick
        return new_streak, new_flag, streak_start, onset

    return 0, False, None, auto_drift_onset_tick


def recalibrate(
    state: TwinState, *, fit_wear: bool = True, current_tick: int | None = None
) -> RecalibrationResult:
    """Execute SPEC 3.7 two-stage recalibration on TwinState with >=20% RMSE gate."""
    prev_theta = state.theta
    health = evaluate_sensor_health(state, current_tick=current_tick)

    if not health.healthy:
        failing = [r for r in health.reasons if ": Fail" in r or "stale" in r.lower()]
        detail = "; ".join(failing) if failing else "sensor integrity check failed"
        return RecalibrationResult(
            accepted=False,
            stage1_status="refused_sensor_fault",
            stage2_status="refused_sensor_fault",
            reason=f"Recalibration refused: sensor fault suspected ({detail}).",
            previous_theta=prev_theta,
            new_theta=prev_theta,
            fitted_temp_bias_c=None,
            fitted_wear_multiplier=None,
            temp_residual_before=0.0,
            temp_residual_after=0.0,
            residual_improvement_pct=0.0,
            vib_residual_before=None,
            vib_residual_after=None,
            post_drift_ticks=0,
            at_bound=False,
            sensor_health=health,
        )

    post_ticks, change_tick = evaluate_post_drift_ticks(state)
    ticks, meas_t, pred_t = _aligned_prs1_temp_window(
        state, RECALIBRATION_STAGE1_TICKS, change_tick=change_tick
    )
    if len(ticks) < 10:
        return RecalibrationResult(
            accepted=False,
            stage1_status="insufficient_data",
            stage2_status="not_identifiable_yet",
            reason=f"Insufficient aligned ticks for Stage 1 ({len(ticks)} available).",
            previous_theta=prev_theta,
            new_theta=prev_theta,
            fitted_temp_bias_c=None,
            fitted_wear_multiplier=None,
            temp_residual_before=0.0,
            temp_residual_after=0.0,
            residual_improvement_pct=0.0,
            vib_residual_before=None,
            vib_residual_after=None,
            post_drift_ticks=0,
            at_bound=False,
            sensor_health=health,
        )

    pred_phys = pred_t - prev_theta.temp_bias
    err_before = meas_t - pred_t
    rmse_before = float(np.sqrt(np.mean(err_before**2)))

    lo_b, hi_b = RECALIBRATION_TEMP_BIAS_BOUNDS
    x0_b = float(np.clip(prev_theta.temp_bias, lo_b + 1e-3, hi_b - 1e-3))
    ls_stage1 = least_squares(
        lambda b: (pred_phys + b[0]) - meas_t,
        x0=np.array([x0_b], dtype=np.float64),
        bounds=(np.array([lo_b], dtype=np.float64), np.array([hi_b], dtype=np.float64)),
    )
    fitted_bias = float(ls_stage1.x[0])
    err_candidate = meas_t - (pred_phys + fitted_bias)
    rmse_candidate = float(np.sqrt(np.mean(err_candidate**2)))

    improvement_frac = (
        (rmse_before - rmse_candidate) / rmse_before if rmse_before > 1e-12 else 0.0
    )

    stage1_at_bound = (
        abs(fitted_bias - lo_b) <= STAGE2_BOUND_ATOL
        or abs(fitted_bias - hi_b) <= STAGE2_BOUND_ATOL
    )
    r_chip_now, _, _ = evaluate_r_chip(
        state, sensor_health=health, current_tick=current_tick
    )
    drift_present = (r_chip_now.status != "Pass") or state.drift_flag

    if not drift_present:
        stage1_status: Stage1Status = "drift_not_confirmed"
        stage1_accepted = False
        accepted_bias = prev_theta.temp_bias
        rmse_after = rmse_before
    elif improvement_frac < RECALIBRATION_MIN_IMPROVEMENT:
        stage1_status: Stage1Status = "rejected_insufficient_improvement"
        stage1_accepted = False
        accepted_bias = prev_theta.temp_bias
        rmse_after = rmse_before
    elif stage1_at_bound:
        stage1_status = "at_bound"
        stage1_accepted = False
        accepted_bias = prev_theta.temp_bias
        rmse_after = rmse_before
    else:
        stage1_status = "accepted"
        stage1_accepted = True
        accepted_bias = fitted_bias
        rmse_after = rmse_candidate

    # Stage 2: wear_multiplier over ring buffer (only if >= MIN_POST_DRIFT_TICKS exist).
    vib_before: float | None = None
    vib_after: float | None = None
    fitted_wear_mult: float | None = None
    stage2_msg = ""

    if not fit_wear or change_tick is None or post_ticks < MIN_POST_DRIFT_TICKS:
        stage2_status: Stage2Status = "not_identifiable_yet"
        stage2_accepted = False
        accepted_wear = prev_theta.wear_multiplier
        required_hours = MIN_POST_DRIFT_TICKS / MINUTES_PER_HOUR
        stage2_msg = (
            f"Wear adjustment needs {required_hours:g} simulated hours of post-drift readings "
            f"({post_ticks}/{MIN_POST_DRIFT_TICKS} available)."
        )
    else:
        (
            stage2_status,
            fitted_wear_mult,
            vib_before,
            vib_after,
            stage2_msg,
        ) = _fit_stage2_wear_multiplier(
            state,
            change_tick=change_tick,
            temp_bias_for_phys=accepted_bias,
            current_wear_mult=prev_theta.wear_multiplier,
        )
        stage2_accepted = stage2_status == "accepted" and fitted_wear_mult is not None
        accepted_wear = (
            float(fitted_wear_mult)
            if stage2_accepted
            else prev_theta.wear_multiplier
        )

    at_bound = stage1_status == "at_bound" or stage2_status == "at_bound"
    accepted = stage1_accepted or stage2_accepted
    new_theta = (
        TwinTheta(
            wear_multiplier=accepted_wear,
            temp_bias=accepted_bias,
            cycle_factor=prev_theta.cycle_factor,
        )
        if accepted
        else prev_theta
    )

    if accepted:
        state.apply_recalibration(new_theta, save_previous=True, mark_event="recalibrate")
        reason = (
            f"Recalibration accepted (stage1={stage1_status}, stage2={stage2_status}): "
            f"RMSE {rmse_before:.3f} -> {rmse_after:.3f} C "
            f"({improvement_frac * 100.0:.1f}% improvement). {stage2_msg}"
        )
    elif stage1_status == "drift_not_confirmed":
        fit_result = (
            f"The temperature fit could reduce error by {improvement_frac * 100.0:.1f}%, "
            f"meeting the {RECALIBRATION_MIN_IMPROVEMENT * 100.0:.0f}% target. "
            if improvement_frac >= RECALIBRATION_MIN_IMPROVEMENT
            else f"The temperature fit would reduce error by only {improvement_frac * 100.0:.1f}%. "
        )
        reason = (
            f"{fit_result}No sustained drift warning has been confirmed, so no parameters were changed. "
            f"Wait for the trust status to show a warning before recalibrating. {stage2_msg}"
        )
    elif stage1_status == "rejected_insufficient_improvement":
        reason = (
            f"Drift was detected, but the temperature fit improves error by only "
            f"{improvement_frac * 100.0:.1f}%; at least "
            f"{RECALIBRATION_MIN_IMPROVEMENT * 100.0:.0f}% is needed. No parameters were changed. "
            f"{stage2_msg}"
        )
    elif stage1_status == "at_bound":
        reason = (
            f"The temperature fit reached an allowed limit, so no parameters were changed. "
            f"{stage2_msg}"
        )
    else:
        reason = (
            f"Recalibration was not applied (stage1={stage1_status}, stage2={stage2_status}). "
            f"{stage2_msg}"
        )

    return RecalibrationResult(
        accepted=accepted,
        stage1_status=stage1_status,
        stage2_status=stage2_status,
        reason=reason,
        previous_theta=prev_theta,
        new_theta=new_theta,
        fitted_temp_bias_c=fitted_bias,
        fitted_wear_multiplier=fitted_wear_mult,
        temp_residual_before=rmse_before,
        temp_residual_after=rmse_after,
        residual_improvement_pct=improvement_frac * 100.0,
        vib_residual_before=vib_before,
        vib_residual_after=vib_after,
        post_drift_ticks=post_ticks,
        at_bound=at_bound,
        sensor_health=health,
    )


def rollback(state: TwinState) -> RollbackResult:
    """Restore TwinState.theta exactly to its pre-recalibration parameters."""
    current = state.theta
    prev = state.previous_theta
    if prev is None:
        return RollbackResult(
            rolled_back=False,
            restored_theta=current,
            replaced_theta=current,
            reason="No previous theta stored to roll back to.",
        )
    restored = state.rollback_theta(mark_event="rollback")
    return RollbackResult(
        rolled_back=True,
        restored_theta=restored,
        replaced_theta=current,
        reason=(
            f"Rolled back theta from (wear={current.wear_multiplier:.4f}, bias={current.temp_bias:.4f}) "
            f"to (wear={restored.wear_multiplier:.4f}, bias={restored.temp_bias:.4f})."
        ),
    )
