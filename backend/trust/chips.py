"""Trust chips R (residual health), E (envelope coverage), and D (surrogate agreement)."""

from __future__ import annotations

import math
from typing import TYPE_CHECKING

import numpy as np

from backend.config import (
    ASSET_CNC1,
    ASSET_PRS1,
    CHIP_PASS_MIN,
    CHIP_WARN_MIN,
    D_RELERR_SCALE,
    R_SIGMA_FACTOR,
    R_WINDOW_TICKS,
    TAG_SIGMAS,
)
from backend.schemas import AssetId, ChipName, ScenarioSpec, SensorHealth, TrustChip
from backend.trust.envelope import (
    ValidatedEnvelope,
    get_default_envelope,
    score_to_chip_status,
)
from backend.trust.sensor_health import evaluate_sensor_health

if TYPE_CHECKING:
    from backend.twin.state import TwinState


CRITICAL_RESIDUAL_TAGS: tuple[tuple[str, AssetId, str, float], ...] = (
    ("PRS1_temp_c", ASSET_PRS1, "temperature", TAG_SIGMAS["PRS1_temp_c"]),
    ("CNC1_temp_c", ASSET_CNC1, "temperature", TAG_SIGMAS["CNC1_temp_c"]),
    ("PRS1_vib_mm_s", ASSET_PRS1, "vibration", TAG_SIGMAS["PRS1_vib_mm_s"]),
    ("PRS1_power_kw", ASSET_PRS1, "power_kw", TAG_SIGMAS["PRS1_power_kw"]),
)


def chip_from_score(
    name: ChipName,
    score: float | None,
    *,
    label: str | None = None,
    reason: str | None = None,
) -> TrustChip:
    """Create a TrustChip from a score using SPEC 3.6 thresholds (0.70 / 0.40) or n/a."""
    default_labels: dict[ChipName, str] = {
        "R": "Residual health",
        "E": "Envelope coverage",
        "D": "Surrogate agreement",
    }
    chip_label = label or default_labels[name]
    if score is None:
        return TrustChip(
            name=name,
            label=chip_label,
            status="n/a",
            score=None,
            reason=reason or f"{name}=n/a (not used; active threshold >= {CHIP_PASS_MIN:.2f})",
            active=False,
        )
    clamped = float(np.clip(float(score), 0.0, 1.0))
    status = score_to_chip_status(clamped)
    if reason is None:
        if status == "Pass":
            reason = f"{name}={clamped:.2f} >= {CHIP_PASS_MIN:.2f} (Pass)"
        elif status == "Warn":
            reason = (
                f"{name}={clamped:.2f} in [{CHIP_WARN_MIN:.2f}, {CHIP_PASS_MIN:.2f}) (Warn)"
            )
        else:
            reason = f"{name}={clamped:.2f} < {CHIP_WARN_MIN:.2f} (Block)"
    return TrustChip(
        name=name,
        label=chip_label,
        status=status,
        score=clamped,
        reason=reason,
        active=True,
    )


def compute_r_score_from_errors(
    tag_mean_errors: dict[str, float],
) -> tuple[float, dict[str, float], str, float]:
    """Compute R = min_tag clip(1 - |mean_err_30| / (5 * sigma_tag), 0, 1)."""
    if not tag_mean_errors:
        return 0.0, {}, "unknown", 0.0

    per_tag_scores: dict[str, float] = {}
    worst_tag = ""
    worst_score = 2.0
    worst_abs_err = 0.0

    for tag_key, _, _, sigma in CRITICAL_RESIDUAL_TAGS:
        if tag_key not in tag_mean_errors:
            continue
        abs_err = abs(float(tag_mean_errors[tag_key]))
        score = float(np.clip(1.0 - abs_err / (R_SIGMA_FACTOR * sigma), 0.0, 1.0))
        per_tag_scores[tag_key] = score
        if score < worst_score - 1e-12 or (
            abs(score - worst_score) <= 1e-12 and abs_err > worst_abs_err
        ):
            worst_score = score
            worst_tag = tag_key
            worst_abs_err = abs_err

    if not per_tag_scores:
        return 0.0, {}, "unknown", 0.0

    return float(worst_score), per_tag_scores, worst_tag, float(worst_abs_err)


def compute_tag_mean_errors(
    state: TwinState,
    window_ticks: int = R_WINDOW_TICKS,
    *,
    prs1_temp_bias_shift_c: float = 0.0,
) -> dict[str, float]:
    """Compute signed 30-tick mean residual (telemetry - prediction) per critical tag."""
    end_tick = max(0, state.tick - 1)
    start_tick = max(0, end_tick - window_ticks + 1)
    mean_errors: dict[str, float] = {}

    meas_tail = getattr(state, "get_ring_buffer_tail", None)
    pred_tail = getattr(state, "get_prediction_buffer_tail", None)
    for tag_key, asset_id, buf_tag, _ in CRITICAL_RESIDUAL_TAGS:
        meas_samples = (
            meas_tail(asset_id, buf_tag, window_ticks + 5)
            if callable(meas_tail)
            else state.get_ring_buffer(asset_id, buf_tag)
        )
        pred_samples = (
            pred_tail(asset_id, buf_tag, window_ticks + 5)
            if callable(pred_tail)
            else state.get_prediction_buffer(asset_id, buf_tag)
        )
        meas_map = {
            s.tick: float(s.value)
            for s in meas_samples
            if start_tick <= s.tick <= end_tick
            and s.value is not None
            and math.isfinite(float(s.value))
        }
        pred_map = {
            s.tick: float(s.value)
            for s in pred_samples
            if start_tick <= s.tick <= end_tick
            and s.value is not None
            and math.isfinite(float(s.value))
        }
        common_ticks = sorted(set(meas_map.keys()) & set(pred_map.keys()))
        if not common_ticks:
            continue
        shift = prs1_temp_bias_shift_c if tag_key == "PRS1_temp_c" else 0.0
        errs = [meas_map[t] - (pred_map[t] + shift) for t in common_ticks]
        mean_errors[tag_key] = float(np.mean(errs))

    return mean_errors


def evaluate_r_chip(
    state: TwinState,
    *,
    sensor_health: SensorHealth | None = None,
    window_ticks: int = R_WINDOW_TICKS,
    current_tick: int | None = None,
) -> tuple[TrustChip, SensorHealth, dict[str, float]]:
    """Evaluate residual health chip R over the trailing 30 ticks."""
    health = (
        sensor_health
        if sensor_health is not None
        else evaluate_sensor_health(
            state, current_tick=current_tick, window_ticks=window_ticks
        )
    )
    mean_errors = compute_tag_mean_errors(state, window_ticks=window_ticks)

    if not health.healthy:
        failing = [
            r for r in health.reasons if ": Fail" in r or "stale" in r.lower()
        ]
        detail = "; ".join(failing) if failing else "integrity check failed"
        chip = TrustChip(
            name="R",
            label="Residual health",
            status="Block",
            score=0.0,
            reason=(
                f"sensor fault suspected ({detail}); R=0.00 < {CHIP_WARN_MIN:.2f} (Block)"
            ),
            active=True,
        )
        return chip, health, mean_errors

    if len(mean_errors) < len(CRITICAL_RESIDUAL_TAGS):
        chip = TrustChip(
            name="R",
            label="Residual health",
            status="Block",
            score=0.0,
            reason=(
                f"R=0.00 < {CHIP_WARN_MIN:.2f} (Block; incomplete critical tag residual history)"
            ),
            active=True,
        )
        return chip, health, mean_errors

    r_score, _, worst_tag, worst_abs_err = compute_r_score_from_errors(mean_errors)
    worst_sigma = TAG_SIGMAS[worst_tag]
    limit_5s = R_SIGMA_FACTOR * worst_sigma
    status = score_to_chip_status(r_score)

    if status == "Pass":
        reason = (
            f"R={r_score:.2f} >= {CHIP_PASS_MIN:.2f} (Pass; worst {worst_tag} "
            f"|mean_err_30|={worst_abs_err:.2f} vs 5*sigma={limit_5s:.2f})"
        )
    elif status == "Warn":
        reason = (
            f"R={r_score:.2f} in [{CHIP_WARN_MIN:.2f}, {CHIP_PASS_MIN:.2f}) (Warn; "
            f"{worst_tag} |mean_err_30|={worst_abs_err:.2f} vs 5*sigma={limit_5s:.2f})"
        )
    else:
        reason = (
            f"R={r_score:.2f} < {CHIP_WARN_MIN:.2f} (Block; "
            f"{worst_tag} |mean_err_30|={worst_abs_err:.2f} vs 5*sigma={limit_5s:.2f})"
        )

    chip = TrustChip(
        name="R",
        label="Residual health",
        status=status,
        score=r_score,
        reason=reason,
        active=True,
    )
    return chip, health, mean_errors


def evaluate_e_chip(
    scenario: ScenarioSpec,
    ambient_offset_c: float = 0.0,
    *,
    envelope: ValidatedEnvelope | None = None,
) -> TrustChip:
    """Evaluate envelope coverage chip E = min(E_range, E_density) from LHS envelope."""
    env = envelope if envelope is not None else get_default_envelope()
    ev = env.evaluate_scenario(scenario, ambient_offset_c)

    if ev.status == "Pass":
        reason = (
            f"E={ev.e_score:.2f} >= {CHIP_PASS_MIN:.2f} (Pass; "
            f"E_range={ev.e_range:.2f}, E_density={ev.e_density:.2f}, "
            f"dbar={ev.dbar:.3f}, d95={ev.d95:.3f})"
        )
    elif ev.status == "Warn":
        reason = (
            f"E={ev.e_score:.2f} in [{CHIP_WARN_MIN:.2f}, {CHIP_PASS_MIN:.2f}) (Warn; "
            f"E_range={ev.e_range:.2f}, E_density={ev.e_density:.2f}, "
            f"dbar={ev.dbar:.3f}, d95={ev.d95:.3f})"
        )
    else:
        reason = (
            f"E={ev.e_score:.2f} < {CHIP_WARN_MIN:.2f} (Block; "
            f"E_range={ev.e_range:.2f}, E_density={ev.e_density:.2f}, "
            f"dbar={ev.dbar:.3f}, d95={ev.d95:.3f})"
        )

    return TrustChip(
        name="E",
        label="Envelope coverage",
        status=ev.status,
        score=ev.e_score,
        reason=reason,
        active=True,
    )


def evaluate_d_chip(surrogate_rel_err: float | None = None) -> TrustChip:
    """Evaluate surrogate agreement chip D = clip(1 - relerr / 0.15, 0, 1) or n/a."""
    if surrogate_rel_err is None:
        return TrustChip(
            name="D",
            label="Surrogate agreement",
            status="n/a",
            score=None,
            reason=(
                f"D=n/a (no surrogate used; active threshold >= {CHIP_PASS_MIN:.2f})"
            ),
            active=False,
        )

    rel_err = max(0.0, float(surrogate_rel_err))
    d_score = float(np.clip(1.0 - rel_err / D_RELERR_SCALE, 0.0, 1.0))
    status = score_to_chip_status(d_score)
    if status == "Pass":
        reason = (
            f"D={d_score:.2f} >= {CHIP_PASS_MIN:.2f} (Pass; "
            f"rel_err={rel_err:.3f}, scale={D_RELERR_SCALE:.2f})"
        )
    elif status == "Warn":
        reason = (
            f"D={d_score:.2f} in [{CHIP_WARN_MIN:.2f}, {CHIP_PASS_MIN:.2f}) (Warn; "
            f"rel_err={rel_err:.3f}, scale={D_RELERR_SCALE:.2f})"
        )
    else:
        reason = (
            f"D={d_score:.2f} < {CHIP_WARN_MIN:.2f} (Block; "
            f"rel_err={rel_err:.3f}, scale={D_RELERR_SCALE:.2f})"
        )

    return TrustChip(
        name="D",
        label="Surrogate agreement",
        status=status,
        score=d_score,
        reason=reason,
        active=True,
    )
