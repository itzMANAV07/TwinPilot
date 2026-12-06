"""Hidden real-plant simulator (PlantSim) producing noisy telemetry.

PlantSim uses hidden true parameters (SPEC 3.3) that differ from TwinModel's
believed parameters from tick 0. This module must NEVER be imported by
backend/sim, backend/trust, backend/plans, or backend/llm.
"""

from __future__ import annotations

from dataclasses import dataclass
from typing import Literal

import numpy as np

from backend.config import (
    ALL_ASSETS,
    AMBIENT_MEAN_C,
    AMBIENT_NOISE_SIGMA_C,
    ASSET_CHL1,
    ASSET_CNC1,
    ASSET_CNV1,
    ASSET_PRS1,
    ASSET_TABLE,
    BUFFER_CAPACITY_UNITS,
    CLOCK_START_MINUTE,
    DEFAULT_SPEED_MULTIPLIER,
    HOURS_PER_DAY,
    INJECT_DRIFT_TEMP_BIAS_ADD_C,
    INJECT_DRIFT_WEAR_MULT_FACTOR,
    MINUTES_PER_HOUR,
    PLANTSIM_HIDDEN_CYCLE_FACTOR,
    PLANTSIM_HIDDEN_TEMP_BIAS_C,
    PLANTSIM_HIDDEN_WEAR_MULTIPLIER,
    PLANTSIM_SEED,
    POWER_MEAS_NOISE_REL,
    PRODUCTION_ASSETS,
    SENSOR_FAULT_SPIKE_SIGMAS,
    TAG_SIGMAS,
    TARIFF_BANDS,
    TEMP_NOISE_SIGMA_C,
    VIB_NOISE_SIGMA_MM_S,
    WEAR_MAX,
    WEAR_MIN,
)
from backend.schemas import AssetId
from backend.sim.cell import CellFlowState, step_cell_flow
from backend.sim.physics import (
    compute_ambient_temp_c,
    compute_chiller_power_kw,
    compute_machine_power_kw,
    compute_steady_state_temp_c,
    compute_vibration_mm_s,
    compute_wear_rate_per_hour,
    step_thermal_lag_c,
    tariff_start_offset_minutes,
)
from backend.twin.telemetry import TelemetryFrame

FaultType = Literal["stuck", "dropout", "spike"]
FaultTag = Literal["temperature", "vibration", "power_kw"]


@dataclass
class _SensorFaultState:
    """Active single-tag sensor fault configuration."""

    fault_type: FaultType
    asset_id: AssetId
    tag: FaultTag
    stuck_value: float | None = None
    spike_pending: bool = False


def _tariff_tier_name(clock_min: int) -> str:
    """Return the tariff tier label for the given clock minute."""
    hour = (clock_min // MINUTES_PER_HOUR) % HOURS_PER_DAY
    for band in TARIFF_BANDS:
        if band.start_hour < band.end_hour:
            if band.start_hour <= hour < band.end_hour:
                return band.name
        elif hour >= band.start_hour or hour < band.end_hour:
            return band.name
    return TARIFF_BANDS[0].name


class PlantSim:
    """Synthetic ground-truth plant producing tick-by-tick telemetry frames."""

    def __init__(
        self,
        *,
        seed: int = PLANTSIM_SEED,
        ambient_offset_c: float = 0.0,
        chiller_on: bool = True,
        nominal_speed: float = DEFAULT_SPEED_MULTIPLIER,
        wear_multiplier: float = PLANTSIM_HIDDEN_WEAR_MULTIPLIER,
        temp_bias_c: float = PLANTSIM_HIDDEN_TEMP_BIAS_C,
        cycle_factor: float = PLANTSIM_HIDDEN_CYCLE_FACTOR,
    ) -> None:
        self._seed = seed
        self._rng = np.random.default_rng(seed)
        self._ambient_offset_c = ambient_offset_c
        self._chiller_on = chiller_on
        self._tariff_override: str | None = None
        self._tariff_clock_offset_min = 0
        self._nominal_speed = nominal_speed

        self._tick = 0
        self._drift_injected = False
        self._drift_tick: int | None = None
        self._fault: _SensorFaultState | None = None

        # Hidden true plant parameters (never exposed to TwinModel/SimPy predictions).
        self._true_wear_mult: dict[str, float] = {
            asset: wear_multiplier for asset in PRODUCTION_ASSETS
        }
        self._true_temp_bias_c: dict[str, float] = {
            asset: temp_bias_c for asset in PRODUCTION_ASSETS
        }
        self._true_cycle_factor: float = cycle_factor

        self._temps_true: dict[str, float] = {
            asset: AMBIENT_MEAN_C for asset in ALL_ASSETS
        }
        self._wear: dict[str, float] = {
            asset: ASSET_TABLE[asset].w0 for asset in ALL_ASSETS
        }
        self._active_minutes_hour: dict[str, float] = {
            asset: 0.0 for asset in PRODUCTION_ASSETS
        }
        self._last_emitted: dict[tuple[str, str], float | None] = {}

        # Simple discrete-unit flow buffers between CNC1 -> PRS1 -> CNV1.
        self._flow = CellFlowState()
        self._last_ambient_c: float = AMBIENT_MEAN_C + ambient_offset_c

    @property
    def tick(self) -> int:
        """Return the number of ticks already simulated."""
        return self._tick

    @property
    def drift_injected(self) -> bool:
        """Return True if plant drift has been injected."""
        return self._drift_injected

    @property
    def drift_tick(self) -> int | None:
        """Return the tick at which drift was injected, if any."""
        return self._drift_tick

    @property
    def buffer_cnc_to_prs(self) -> int:
        """Return integer units currently buffered between CNC1 and PRS1."""
        return min(BUFFER_CAPACITY_UNITS, max(0, self._flow.buf_cnc_prs))

    @property
    def buffer_prs_to_cnv(self) -> int:
        """Return integer units currently buffered between PRS1 and CNV1."""
        return min(BUFFER_CAPACITY_UNITS, max(0, self._flow.buf_prs_cnv))

    def set_ambient_offset(self, ambient_offset_c: float) -> None:
        """Update the weather forecast offset applied to ambient temperature."""
        self._ambient_offset_c = ambient_offset_c

    def set_chiller(self, chiller_on: bool) -> None:
        """Toggle the plant chiller state."""
        self._chiller_on = chiller_on

    def set_tariff_override(self, tariff_override: str | None) -> None:
        """Choose the tariff tier at setup, then follow normal time-of-use windows."""
        self._tariff_override = tariff_override
        self._tariff_clock_offset_min = (
            tariff_start_offset_minutes(
                CLOCK_START_MINUTE + self._tick,
                tariff_override,
            )
            if tariff_override is not None
            else 0
        )

    def inject_drift(
        self,
        *,
        temp_bias_add_c: float | None = None,
        wear_mult_factor: float | None = None,
    ) -> None:
        """Inject press drift per SPEC 3.7 (default wear multiplier x1.4, temp bias +4 C)."""
        bias_delta = (
            INJECT_DRIFT_TEMP_BIAS_ADD_C
            if temp_bias_add_c is None
            else float(temp_bias_add_c)
        )
        wear_factor = (
            INJECT_DRIFT_WEAR_MULT_FACTOR
            if wear_mult_factor is None
            else float(wear_mult_factor)
        )
        self._true_wear_mult[ASSET_PRS1] *= wear_factor
        self._true_temp_bias_c[ASSET_PRS1] += bias_delta
        self._drift_injected = True
        if self._drift_tick is None:
            self._drift_tick = self._tick

    def inject_sensor_fault(
        self,
        fault_type: FaultType,
        *,
        asset_id: AssetId = ASSET_PRS1,
        tag: FaultTag = "temperature",
    ) -> None:
        """Inject a selectable sensor fault on a single (asset_id, tag) channel."""
        stuck_val = (
            self._last_emitted.get((asset_id, tag)) if fault_type == "stuck" else None
        )
        self._fault = _SensorFaultState(
            fault_type=fault_type,
            asset_id=asset_id,
            tag=tag,
            stuck_value=stuck_val,
            spike_pending=(fault_type == "spike"),
        )

    def clear_sensor_fault(self) -> None:
        """Clear any active sensor fault injection."""
        self._fault = None

    def _apply_fault(
        self, asset_id: AssetId, tag: FaultTag, value: float
    ) -> float | None:
        """Apply active sensor fault only to the selected (asset_id, tag)."""
        fault = self._fault
        if fault is None or fault.asset_id != asset_id or fault.tag != tag:
            self._last_emitted[(asset_id, tag)] = value
            return value

        if fault.fault_type == "stuck":
            if fault.stuck_value is None:
                fault.stuck_value = self._last_emitted.get((asset_id, tag), value)
            return fault.stuck_value
        if fault.fault_type == "dropout":
            return None
        if fault.fault_type == "spike":
            if fault.spike_pending:
                fault.spike_pending = False
                sigma_key = f"{asset_id}_{'temp_c' if tag == 'temperature' else 'vib_mm_s' if tag == 'vibration' else 'power_kw'}"
                sigma = TAG_SIGMAS.get(
                    sigma_key,
                    TEMP_NOISE_SIGMA_C if tag == "temperature" else VIB_NOISE_SIGMA_MM_S,
                )
                spiked = value + SENSOR_FAULT_SPIKE_SIGMAS * sigma
                self._last_emitted[(asset_id, tag)] = spiked
                return spiked
            self._last_emitted[(asset_id, tag)] = value
            return value
        return value

    def step_tick(self) -> list[TelemetryFrame]:
        """Advance hidden plant state by one 1-minute tick and emit 4 asset frames."""
        t = self._tick
        clock_min = CLOCK_START_MINUTE + t
        tier = _tariff_tier_name(clock_min + self._tariff_clock_offset_min)

        amb_noise = float(self._rng.normal(0.0, AMBIENT_NOISE_SIGMA_C))
        t_amb = compute_ambient_temp_c(clock_min, self._ambient_offset_c, amb_noise)
        self._last_ambient_c = t_amb

        s = self._nominal_speed
        speeds = step_cell_flow(self._flow, s, self._true_cycle_factor)
        queues: dict[str, int] = {
            ASSET_CNC1: self.buffer_cnc_to_prs,
            ASSET_PRS1: self.buffer_cnc_to_prs,
            ASSET_CNV1: self.buffer_prs_to_cnv,
            ASSET_CHL1: 0,
        }

        clean_powers: dict[str, float] = {}
        frames: list[TelemetryFrame] = []

        for asset_id in PRODUCTION_ASSETS:
            s_eff = speeds[asset_id]
            cfg = ASSET_TABLE[asset_id]
            if s_eff > 0.0:
                self._active_minutes_hour[asset_id] += 1.0
                p_clean = compute_machine_power_kw(asset_id, s_eff)
            else:
                p_clean = cfg.idle_power_kw or 0.0
            clean_powers[asset_id] = p_clean

            t_ss = compute_steady_state_temp_c(
                asset_id=asset_id,
                ambient_temp_c=t_amb,
                speed=s_eff,
                chiller_on=self._chiller_on,
                wear=self._wear[asset_id],
            )
            self._temps_true[asset_id] = step_thermal_lag_c(
                self._temps_true[asset_id], t_ss
            )

            temp_noise = float(self._rng.normal(0.0, TEMP_NOISE_SIGMA_C))
            vib_noise = float(self._rng.normal(0.0, VIB_NOISE_SIGMA_MM_S))
            pow_noise_rel = float(self._rng.normal(0.0, POWER_MEAS_NOISE_REL))

            raw_temp = (
                self._temps_true[asset_id] + self._true_temp_bias_c[asset_id] + temp_noise
            )
            raw_vib = compute_vibration_mm_s(self._wear[asset_id], s_eff, vib_noise)
            raw_power = max(0.0, p_clean * (1.0 + pow_noise_rel))

            meas_temp = self._apply_fault(asset_id, "temperature", raw_temp)
            meas_vib = self._apply_fault(asset_id, "vibration", raw_vib)
            meas_power = self._apply_fault(asset_id, "power_kw", raw_power)

            frames.append(
                TelemetryFrame(
                    tick=t,
                    asset_id=asset_id,  # type: ignore[arg-type]
                    rpm_multiplier=s_eff,
                    temperature=meas_temp,
                    vibration=meas_vib,
                    power_kw=meas_power,
                    wear_index=self._wear[asset_id],
                    queue_length=queues[asset_id],
                    tariff_tier=tier,
                    ambient_temp_c=t_amb,
                )
            )

        # Hourly wear accumulation matching SPEC 3.2
        if (t + 1) % MINUTES_PER_HOUR == 0:
            for asset_id in PRODUCTION_ASSETS:
                active_frac = min(
                    1.0, self._active_minutes_hour[asset_id] / float(MINUTES_PER_HOUR)
                )
                self._active_minutes_hour[asset_id] = 0.0
                if active_frac > 0.0:
                    dw = (
                        compute_wear_rate_per_hour(
                            asset_id=asset_id,
                            temp_c=self._temps_true[asset_id],
                            speed=self._nominal_speed,
                            wear_multiplier=self._true_wear_mult[asset_id],
                        )
                        * active_frac
                    )
                    self._wear[asset_id] = min(
                        WEAR_MAX, max(WEAR_MIN, self._wear[asset_id] + dw)
                    )

        # CHL1 utility telemetry (uses shared Q(s) via compute_chiller_power_kw)
        p_chl_clean = (
            compute_chiller_power_kw(
                speeds[ASSET_CNC1], speeds[ASSET_PRS1], t_amb
            )
            if self._chiller_on
            else 0.0
        )
        chl_temp_noise = float(self._rng.normal(0.0, TEMP_NOISE_SIGMA_C))
        chl_pow_noise = float(self._rng.normal(0.0, POWER_MEAS_NOISE_REL))
        self._temps_true[ASSET_CHL1] = t_amb
        chl_temp = self._apply_fault(ASSET_CHL1, "temperature", t_amb + chl_temp_noise)
        chl_vib = self._apply_fault(ASSET_CHL1, "vibration", 0.0)
        chl_power = self._apply_fault(
            ASSET_CHL1, "power_kw", max(0.0, p_chl_clean * (1.0 + chl_pow_noise))
        )
        frames.append(
            TelemetryFrame(
                tick=t,
                asset_id=ASSET_CHL1,  # type: ignore[arg-type]
                rpm_multiplier=1.0 if self._chiller_on else 0.0,
                temperature=chl_temp,
                vibration=chl_vib,
                power_kw=chl_power,
                wear_index=0.0,
                queue_length=0,
                tariff_tier=tier,
                ambient_temp_c=t_amb,
            )
        )

        self._tick += 1
        return frames

    def fast_forward(self, n_ticks: int) -> list[list[TelemetryFrame]]:
        """Advance PlantSim deterministically by n_ticks and return all tick frames."""
        return [self.step_tick() for _ in range(max(0, n_ticks))]
