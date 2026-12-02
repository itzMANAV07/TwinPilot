"""Sensor health sub-check over the trailing 30-tick telemetry window."""

from __future__ import annotations

from dataclasses import dataclass
import math
from typing import TYPE_CHECKING

import numpy as np

from backend.config import (
    ASSET_CHL1,
    ASSET_CNC1,
    ASSET_PRS1,
    ASSET_TABLE,
    POWER_MEAS_NOISE_REL,
    PRODUCTION_ASSETS,
    SENSOR_HEALTH_WINDOW_TICKS,
    SENSOR_SPIKE_SIGMA,
    SENSOR_STUCK_MIN_STD,
    STALE_TICKS,
    TAG_PHYSICAL_RANGES,
    TAG_SIGMAS,
    TEMP_NOISE_SIGMA_C,
    VIB_NOISE_SIGMA_MM_S,
    VIB_SPEED_QUADRATIC_COEFF,
)
from backend.schemas import AssetId, SensorHealth
from backend.sim.physics import compute_machine_power_kw

if TYPE_CHECKING:
    from backend.twin.state import TickSample, TwinState


@dataclass(frozen=True)
class TagChannelSpec:
    """Specification mapping a physical telemetry channel to config bounds and sigma."""

    key: str
    asset_id: AssetId
    buffer_tag: str
    range_key: str
    sigma: float
    critical: bool = False


MONITORED_CHANNELS: tuple[TagChannelSpec, ...] = (
    TagChannelSpec("PRS1_temp_c", ASSET_PRS1, "temperature", "temp_c", TAG_SIGMAS["PRS1_temp_c"], critical=True),
    TagChannelSpec("CNC1_temp_c", ASSET_CNC1, "temperature", "temp_c", TAG_SIGMAS["CNC1_temp_c"], critical=True),
    TagChannelSpec("PRS1_vib_mm_s", ASSET_PRS1, "vibration", "vib_mm_s", TAG_SIGMAS["PRS1_vib_mm_s"], critical=True),
    TagChannelSpec("PRS1_power_kw", ASSET_PRS1, "power_kw", "power_kw", TAG_SIGMAS["PRS1_power_kw"], critical=True),
    TagChannelSpec("CNV1_temp_c", "CNV1", "temperature", "temp_c", TEMP_NOISE_SIGMA_C, critical=False),
    TagChannelSpec("CNC1_vib_mm_s", ASSET_CNC1, "vibration", "vib_mm_s", VIB_NOISE_SIGMA_MM_S, critical=False),
    TagChannelSpec("CNV1_vib_mm_s", "CNV1", "vibration", "vib_mm_s", VIB_NOISE_SIGMA_MM_S, critical=False),
    TagChannelSpec(
        "CNC1_power_kw",
        ASSET_CNC1,
        "power_kw",
        "power_kw",
        max(
            POWER_MEAS_NOISE_REL * (ASSET_TABLE[ASSET_CNC1].rated_power_kw or 1.0),
            VIB_NOISE_SIGMA_MM_S,
        ),
        critical=False,
    ),
    TagChannelSpec(
        "CNV1_power_kw",
        "CNV1",
        "power_kw",
        "power_kw",
        max(
            POWER_MEAS_NOISE_REL * (ASSET_TABLE["CNV1"].rated_power_kw or 1.0),
            VIB_NOISE_SIGMA_MM_S,
        ),
        critical=False,
    ),
    TagChannelSpec("CHL1_temp_c", ASSET_CHL1, "temperature", "temp_c", TEMP_NOISE_SIGMA_C, critical=False),
)


def _extract_window(
    samples: list[TickSample], start_tick: int, end_tick: int
) -> tuple[list[int], list[float | None]]:
    """Align TickSamples onto contiguous integer ticks [start_tick, end_tick]."""
    by_tick: dict[int, float | None] = {
        s.tick: s.value for s in samples if start_tick <= s.tick <= end_tick
    }
    ticks = list(range(start_tick, end_tick + 1))
    vals = [by_tick.get(t, None) for t in ticks]
    return ticks, vals


def _normalize_for_spike(
    spec: TagChannelSpec,
    ticks: list[int],
    values: list[float],
    rpm_by_tick: dict[int, float | None],
) -> np.ndarray:
    """Remove deterministic speed-step shifts on vibration/power so speed changes aren't spikes."""
    arr = np.asarray(values, dtype=np.float64)
    if spec.buffer_tag == "vibration":
        adj = np.array(
            [
                VIB_SPEED_QUADRATIC_COEFF
                * ((rpm_by_tick.get(t, 1.0) or 1.0) ** 2 - 1.0)
                if rpm_by_tick.get(t) is not None
                else 0.0
                for t in ticks
            ],
            dtype=np.float64,
        )
        return arr - adj
    if spec.buffer_tag == "power_kw" and spec.asset_id in PRODUCTION_ASSETS:
        idle = ASSET_TABLE[spec.asset_id].idle_power_kw or 0.0
        expected = np.array(
            [
                compute_machine_power_kw(spec.asset_id, float(rpm_by_tick[t]))
                if (rpm_by_tick.get(t) is not None and float(rpm_by_tick[t]) > 0.0)
                else idle
                for t in ticks
            ],
            dtype=np.float64,
        )
        return arr - expected
    return arr


def _detect_single_tick_spike(
    series: np.ndarray, sigma: float
) -> tuple[bool, float]:
    """Detect single-tick spikes > SENSOR_SPIKE_SIGMA * sigma without flagging persistent steps."""
    threshold = SENSOR_SPIKE_SIGMA * sigma
    n = len(series)
    if n < 3:
        return False, 0.0

    # For power normalized against P_expected(rpm), residual should be centered at ~0 noise.
    max_dev = 0.0
    spiked = False
    med_all = float(np.median(series))

    for i in range(n):
        if i == 0:
            dev_neighbor = abs(series[0] - series[1])
            dev_med = abs(series[0] - float(np.median(series[1:])))
            dev = min(dev_neighbor, dev_med)
        elif i < n - 1:
            # Interior point: true 1-tick spike jumps away from BOTH neighbors and global median.
            dev_prev = abs(series[i] - series[i - 1])
            dev_next = abs(series[i] - series[i + 1])
            dev_med = abs(series[i] - med_all)
            dev = min(dev_prev, dev_next, dev_med)
        else:
            # Latest tick: compare against median of preceding points in the window.
            dev = abs(series[i] - float(np.median(series[:-1])))

        if dev > max_dev:
            max_dev = dev
        if dev > threshold:
            spiked = True

    return spiked, float(max_dev)


def evaluate_sensor_health(
    state: TwinState,
    *,
    current_tick: int | None = None,
    window_ticks: int = SENSOR_HEALTH_WINDOW_TICKS,
    channels: tuple[TagChannelSpec, ...] = MONITORED_CHANNELS,
) -> SensorHealth:
    """Check last 30 ticks for staleness, stuck, missing frames, out-of-range, and >6 sigma spikes."""
    state_tick = int(state.tick)
    last_telem = int(state.last_telemetry_tick)
    ref_tick = int(current_tick) if current_tick is not None else state_tick
    stale_ticks = max(0, ref_tick - last_telem)
    is_stale = stale_ticks > STALE_TICKS

    # Determine inclusive tick range matching the last `window_ticks` ingested telemetry frames.
    end_tick = state_tick - 1 if state_tick > 0 else 0
    if state_tick <= 0:
        start_tick = 0
        expected_len = 0
    elif end_tick >= window_ticks - 1:
        start_tick = end_tick - window_ticks + 1
        expected_len = window_ticks
    else:
        start_tick = 0
        expected_len = end_tick + 1

    stuck_any = False
    missing_any = False
    out_of_range_any = False
    spike_any = False
    fault_tags: list[str] = []
    reasons: list[str] = []

    if is_stale:
        reasons.append(
            f"Telemetry: Fail (stale_ticks={stale_ticks} > STALE_TICKS={STALE_TICKS})"
        )

    rpm_cache: dict[AssetId, dict[int, float | None]] = {}

    if expected_len > 0:
        tail_getter = getattr(state, "get_ring_buffer_tail", None)
        for spec in channels:
            samples = (
                tail_getter(spec.asset_id, spec.buffer_tag, window_ticks + 5)
                if callable(tail_getter)
                else state.get_ring_buffer(spec.asset_id, spec.buffer_tag)
            )
            # Only enforce non-critical channels if they actually received telemetry data.
            if not spec.critical and not samples:
                continue

            ticks, vals = _extract_window(samples, start_tick, end_tick)
            valid_pairs = [
                (t, v)
                for t, v in zip(ticks, vals)
                if v is not None and math.isfinite(float(v))
            ]
            valid_vals = [float(v) for _, v in valid_pairs]

            tag_failures: list[str] = []

            # 1. Missing frames / NaN / dropped values
            if len(valid_vals) < expected_len:
                missing_any = True
                missing_cnt = expected_len - len(valid_vals)
                tag_failures.append(
                    f"missing frames ({missing_cnt}/{expected_len} missing)"
                )

            # 2. Out-of-physical-range check
            lo, hi = TAG_PHYSICAL_RANGES[spec.range_key]
            bad_range = [v for v in valid_vals if v < lo or v > hi]
            if bad_range:
                out_of_range_any = True
                tag_failures.append(
                    f"out of physical range [{lo}, {hi}] (observed {bad_range[0]:.2f})"
                )

            # 3. Stuck sensor (near-zero variance over window)
            if len(valid_vals) >= 2:
                std_val = float(np.std(valid_vals))
                if std_val < SENSOR_STUCK_MIN_STD:
                    stuck_any = True
                    tag_failures.append(
                        f"stuck sensor (std={std_val:.2e} < {SENSOR_STUCK_MIN_STD:.0e})"
                    )

            # 4. Single-tick spike (> 6 * sigma)
            if len(valid_vals) >= 3:
                if spec.asset_id not in rpm_cache:
                    rpm_samples = (
                        tail_getter(spec.asset_id, "rpm_multiplier", window_ticks + 5)
                        if callable(tail_getter)
                        else state.get_ring_buffer(spec.asset_id, "rpm_multiplier")
                    )
                    rpm_cache[spec.asset_id] = {
                        s.tick: s.value for s in rpm_samples if start_tick <= s.tick <= end_tick
                    }
                norm_series = _normalize_for_spike(
                    spec,
                    [t for t, _ in valid_pairs],
                    valid_vals,
                    rpm_cache[spec.asset_id],
                )
                spiked, max_dev = _detect_single_tick_spike(norm_series, spec.sigma)
                if spiked:
                    spike_any = True
                    thresh = SENSOR_SPIKE_SIGMA * spec.sigma
                    tag_failures.append(
                        f"single-tick spike {max_dev:.2f} > {SENSOR_SPIKE_SIGMA:.0f}*sigma={thresh:.2f}"
                    )

            if tag_failures:
                fault_tags.append(spec.key)
                reasons.append(f"{spec.key}: Fail ({'; '.join(tag_failures)})")
            elif spec.critical:
                reasons.append(f"{spec.key}: Pass (healthy over {len(valid_vals)} ticks)")
    else:
        missing_any = True
        fault_tags.extend([c.key for c in channels if c.critical])
        reasons.append("No telemetry frames available in ring buffer.")

    healthy = not (
        is_stale or stuck_any or missing_any or out_of_range_any or spike_any
    )
    return SensorHealth(
        healthy=healthy,
        stale_ticks=stale_ticks,
        is_stale=is_stale,
        stuck=stuck_any,
        missing_frames=missing_any,
        out_of_range=out_of_range_any,
        spike_detected=spike_any,
        fault_tags=fault_tags,
        reasons=reasons,
        checked_at_tick=state_tick,
    )
