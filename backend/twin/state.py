"""Thread-safe TwinState with 1,440-tick ring buffers, warm start, and snapshots."""

from __future__ import annotations

from collections import deque
from dataclasses import dataclass
from itertools import islice
import threading

from backend.config import (
    ALL_ASSETS,
    AMBIENT_MEAN_C,
    ASSET_CHL1,
    ASSET_CNC1,
    ASSET_CNV1,
    ASSET_PRS1,
    BUFFER_CAPACITY_UNITS,
    CLOCK_START_MINUTE,
    DEFAULT_BATCH_OFFSET_HOURS,
    DEFAULT_BATCH_START_HOURS,
    DEFAULT_MAINTENANCE_START_HOURS,
    DEFAULT_ORDER_DUE_HOURS,
    DEFAULT_ORDER_QTY,
    MINUTES_PER_HOUR,
    PRODUCTION_ASSETS,
    RING_BUFFER_LENGTH,
    R_WINDOW_TICKS,
    WARM_START_TICKS,
)
from backend.schemas import (
    AssetId,
    AssetState,
    ResidualPoint,
    SensorHealth,
    TrustChip,
    TwinParameters,
    TwinSnapshot,
)
from backend.trust.chips import evaluate_r_chip
from backend.trust.cusum import CusumMonitor, CusumStatus, ResidualHistoryTracker
from backend.trust.drift import update_drift_state_on_tick
from backend.twin.parameters import TwinTheta
from backend.twin.plantsim import PlantSim
from backend.twin.predict import AssetPrediction, TwinModel
from backend.twin.telemetry import TelemetryFrame


@dataclass(frozen=True)
class TickSample:
    """Single tick-stamped scalar measurement or prediction in a ring buffer."""

    tick: int
    value: float | None


class TwinState:
    """Thread-safe live digital twin state, ring buffers, and snapshot factory."""

    TRACKED_TAGS: tuple[str, ...] = (
        "temperature",
        "vibration",
        "power_kw",
        "wear_index",
        "rpm_multiplier",
        "queue_length",
        "ambient_temp_c",
    )

    def __init__(
        self,
        *,
        plant: PlantSim | None = None,
        warm_start: bool = True,
        theta: TwinTheta | None = None,
        chiller_on: bool = True,
        ambient_offset_c: float = 0.0,
    ) -> None:
        self._lock = threading.RLock()
        self._theta = theta if theta is not None else TwinTheta()
        self._previous_theta: TwinTheta | None = None
        self._chiller_on = chiller_on
        self._ambient_offset_c = ambient_offset_c

        self._tick = 0
        self._clock_minutes = CLOCK_START_MINUTE
        self._ambient_temp_c = AMBIENT_MEAN_C + ambient_offset_c
        self._last_telemetry_tick = 0

        self._order_quantity = DEFAULT_ORDER_QTY
        self._order_due_tick = round(DEFAULT_ORDER_DUE_HOURS * MINUTES_PER_HOUR)
        self._order_completed_units = 0
        self._maintenance_start_tick = round(
            DEFAULT_MAINTENANCE_START_HOURS * MINUTES_PER_HOUR
        )
        self._batch_start_tick = round(DEFAULT_BATCH_START_HOURS * MINUTES_PER_HOUR)
        self._batch_offset_hours = DEFAULT_BATCH_OFFSET_HOURS

        self._drift_active = False
        self._drift_injected_tick: int | None = None
        self._peak_tariff_active = False
        self._tariff_override: str | None = None
        self._sensor_fault_active = False

        self._rollback_pred_backup: list[TickSample] | None = None
        self._consecutive_non_pass_ticks: int = 0
        self._drift_flag: bool = False
        self._warn_streak_start_tick: int | None = None
        self._auto_drift_onset_tick: int | None = None
        self._cusum = CusumMonitor()
        self._residual_history = ResidualHistoryTracker()
        self._latest_r_chip: TrustChip | None = None
        self._latest_sensor_health: SensorHealth | None = None

        self._predictor = TwinModel(
            theta=self._theta,
            chiller_on=chiller_on,
            initial_ambient_c=AMBIENT_MEAN_C,
        )

        self._latest_frames: dict[AssetId, TelemetryFrame] = {}
        self._latest_predictions: dict[AssetId, AssetPrediction] = {}
        self._ring_buffers: dict[tuple[AssetId, str], deque[TickSample]] = {
            (asset_id, tag): deque(maxlen=RING_BUFFER_LENGTH)  # type: ignore[misc]
            for asset_id in ALL_ASSETS
            for tag in self.TRACKED_TAGS
        }
        self._prediction_buffers: dict[tuple[AssetId, str], deque[TickSample]] = {
            (asset_id, tag): deque(maxlen=RING_BUFFER_LENGTH)  # type: ignore[misc]
            for asset_id in ALL_ASSETS
            for tag in ("temperature", "vibration", "power_kw")
        }

        if warm_start:
            source_plant = plant if plant is not None else PlantSim(
                ambient_offset_c=ambient_offset_c,
                chiller_on=chiller_on,
            )
            self._warm_start_from_plant(source_plant, WARM_START_TICKS)

    def _warm_start_from_plant(self, plant: PlantSim, n_ticks: int) -> None:
        """Fast-forward PlantSim via TelemetryFrames only and schedule relative to now."""
        batches = plant.fast_forward(n_ticks)
        for frames in batches:
            self.ingest_tick_frames(frames)
        with self._lock:
            now = self._tick
            self._order_due_tick = now + round(
                DEFAULT_ORDER_DUE_HOURS * MINUTES_PER_HOUR
            )
            self._maintenance_start_tick = now + round(
                DEFAULT_MAINTENANCE_START_HOURS * MINUTES_PER_HOUR
            )
            self._batch_start_tick = now + round(
                DEFAULT_BATCH_START_HOURS * MINUTES_PER_HOUR
            )
            self._order_completed_units = 0

    @property
    def tick(self) -> int:
        """Return current twin tick count under lock."""
        with self._lock:
            return self._tick

    @property
    def theta(self) -> TwinTheta:
        """Return current believed parameter vector theta under lock."""
        with self._lock:
            return self._theta

    @property
    def previous_theta(self) -> TwinTheta | None:
        """Return prior theta stored before recalibration, if any."""
        with self._lock:
            return self._previous_theta

    @property
    def last_telemetry_tick(self) -> int:
        """Return tick index of the most recently ingested telemetry batch."""
        with self._lock:
            return self._last_telemetry_tick

    @property
    def drift_flag(self) -> bool:
        """Return live trust drift flag (R Warn or Block for 30 consecutive ticks)."""
        with self._lock:
            return self._drift_flag

    @property
    def drift_active(self) -> bool:
        """Return whether plant drift shock is marked active."""
        with self._lock:
            return self._drift_active

    @property
    def drift_injected_tick(self) -> int | None:
        """Return explicitly marked drift injection tick, if set."""
        with self._lock:
            return self._drift_injected_tick

    @property
    def drift_change_tick(self) -> int | None:
        """Return best-known start tick of drift change for Stage 2 lookback."""
        with self._lock:
            if self._drift_injected_tick is not None:
                return self._drift_injected_tick
            if self._drift_active or self._drift_flag:
                return self._auto_drift_onset_tick
            return None

    @property
    def consecutive_non_pass_ticks(self) -> int:
        """Return consecutive count of ticks where live R has been Warn or Block."""
        with self._lock:
            return self._consecutive_non_pass_ticks

    @property
    def latest_r_chip(self) -> TrustChip | None:
        """Return most recently evaluated residual health chip R."""
        with self._lock:
            return self._latest_r_chip.model_copy(deep=True) if self._latest_r_chip else None

    @property
    def latest_sensor_health(self) -> SensorHealth | None:
        """Return most recently evaluated SensorHealth report."""
        with self._lock:
            return (
                self._latest_sensor_health.model_copy(deep=True)
                if self._latest_sensor_health
                else None
            )

    @property
    def cusum_status(self) -> CusumStatus:
        """Return validation-only CUSUM tracker state on PRS1 temperature residuals."""
        with self._lock:
            return self._cusum.status

    def get_cusum_history(self) -> list[CusumStatus]:
        """Return recent validation-only CUSUM tracker history."""
        with self._lock:
            return self._cusum.get_history()

    def record_event_marker(
        self, marker: str, *, on_next_tick: bool | None = None
    ) -> None:
        """Record an event marker (inject_drift, sensor_fault, recalibrate, rollback)."""
        with self._lock:
            use_next = (
                marker in {"inject_drift", "sensor_fault"}
                if on_next_tick is None
                else on_next_tick
            )
            if use_next:
                self._residual_history.schedule_marker(marker)
            else:
                self._residual_history.attach_marker_latest(marker)

    def get_r_history(self, limit: int | None = None) -> list[ResidualPoint]:
        """Return up to R_HISTORY_LENGTH (300) trailing ResidualPoint entries."""
        with self._lock:
            return self._residual_history.get_history(limit=limit)

    def set_theta(self, new_theta: TwinTheta, *, save_previous: bool = True) -> None:
        """Update believed theta and propagate to the internal TwinModel."""
        with self._lock:
            if save_previous:
                self._previous_theta = self._theta
            self._theta = new_theta
            self._predictor.set_theta(new_theta)

    def apply_recalibration(
        self,
        new_theta: TwinTheta,
        *,
        save_previous: bool = True,
        mark_event: str | None = "recalibrate",
    ) -> None:
        """Apply calibrated theta, update PRS1 temp prediction bias, and mark r_history."""
        with self._lock:
            old_theta = self._theta
            if save_previous:
                self._previous_theta = old_theta
                self._rollback_pred_backup = list(
                    self._prediction_buffers[(ASSET_PRS1, "temperature")]
                )

            delta_bias = new_theta.temp_bias - old_theta.temp_bias
            if abs(delta_bias) > 0.0:
                shifted = [
                    TickSample(
                        tick=s.tick,
                        value=(s.value + delta_bias) if s.value is not None else None,
                    )
                    for s in self._prediction_buffers[(ASSET_PRS1, "temperature")]
                ]
                buf = self._prediction_buffers[(ASSET_PRS1, "temperature")]
                buf.clear()
                buf.extend(shifted)

            self._theta = new_theta
            self._predictor.set_theta(new_theta)

            r_chip, health, mean_errors = evaluate_r_chip(self)
            self._latest_r_chip = r_chip
            self._latest_sensor_health = health
            self._consecutive_non_pass_ticks = 0
            self._drift_flag = False
            self._warn_streak_start_tick = None

            if mark_event is not None:
                self._residual_history.attach_marker_latest(
                    mark_event,
                    r_value=r_chip.score if r_chip.score is not None else 0.0,
                    status="Pass" if r_chip.status == "n/a" else r_chip.status,
                    tag_errors=mean_errors,
                )

    def rollback_theta(self, *, mark_event: str | None = "rollback") -> TwinTheta:
        """Restore previous theta and PRS1 temp predictions bit-for-bit."""
        with self._lock:
            if self._previous_theta is None:
                return self._theta
            restored = self._previous_theta
            self._theta = restored
            self._predictor.set_theta(restored)

            if self._rollback_pred_backup is not None:
                buf = self._prediction_buffers[(ASSET_PRS1, "temperature")]
                buf.clear()
                buf.extend(self._rollback_pred_backup)

            self._previous_theta = None
            self._rollback_pred_backup = None

            r_chip, health, mean_errors = evaluate_r_chip(self)
            self._latest_r_chip = r_chip
            self._latest_sensor_health = health
            if r_chip.status in ("Warn", "Block"):
                self._consecutive_non_pass_ticks = max(
                    self._consecutive_non_pass_ticks, 1
                )

            if mark_event is not None:
                self._residual_history.attach_marker_latest(
                    mark_event,
                    r_value=r_chip.score if r_chip.score is not None else 0.0,
                    status="Pass" if r_chip.status == "n/a" else r_chip.status,
                    tag_errors=mean_errors,
                )
            return restored

    def set_order(
        self,
        *,
        order_quantity: int | None = None,
        order_due_tick: int | None = None,
        order_completed_units: int | None = None,
    ) -> None:
        """Update active order targets under lock."""
        with self._lock:
            if order_quantity is not None:
                self._order_quantity = order_quantity
            if order_due_tick is not None:
                self._order_due_tick = order_due_tick
            if order_completed_units is not None:
                self._order_completed_units = order_completed_units

    def set_schedules(
        self,
        *,
        maintenance_start_tick: int | None = None,
        batch_start_tick: int | None = None,
        batch_offset_hours: float | None = None,
    ) -> None:
        """Update planned maintenance or deferrable batch schedule under lock."""
        with self._lock:
            if maintenance_start_tick is not None:
                self._maintenance_start_tick = maintenance_start_tick
            if batch_start_tick is not None:
                self._batch_start_tick = batch_start_tick
            if batch_offset_hours is not None:
                self._batch_offset_hours = batch_offset_hours

    def set_flags(
        self,
        *,
        drift_active: bool | None = None,
        drift_injected_tick: int | None = None,
        peak_tariff_active: bool | None = None,
        sensor_fault_active: bool | None = None,
        ambient_offset_c: float | None = None,
        chiller_on: bool | None = None,
    ) -> None:
        """Update operational status flags under lock."""
        with self._lock:
            if drift_active is not None:
                self._drift_active = drift_active
                if not drift_active and drift_injected_tick is None:
                    self._auto_drift_onset_tick = None
            if drift_injected_tick is not None:
                self._drift_injected_tick = drift_injected_tick
            if peak_tariff_active is not None:
                self._peak_tariff_active = peak_tariff_active
            if sensor_fault_active is not None:
                self._sensor_fault_active = sensor_fault_active
            if ambient_offset_c is not None:
                self._ambient_offset_c = ambient_offset_c
            if chiller_on is not None:
                self._chiller_on = chiller_on
                self._predictor.set_chiller(chiller_on)

    def set_demo_setup(
        self,
        *,
        order_quantity: int,
        order_due_tick: int,
        tariff_override: str | None,
    ) -> None:
        """Set repeatable synthetic demo inputs under the state lock."""
        with self._lock:
            self._order_quantity = order_quantity
            self._order_due_tick = order_due_tick
            self._order_completed_units = 0
            self._tariff_override = tariff_override
            self._peak_tariff_active = tariff_override == "peak"

    def set_tariff_override(self, tariff_override: str | None) -> None:
        """Set a demo tariff start tier without changing the active order."""
        with self._lock:
            self._tariff_override = tariff_override
            self._peak_tariff_active = tariff_override == "peak"

    def ingest_tick_frames(self, frames: list[TelemetryFrame]) -> None:
        """Ingest one tick batch of TelemetryFrames, updating ring buffers and predictor."""
        if not frames:
            return
        with self._lock:
            preds = self._predictor.step_from_frames(frames)
            tick_num = frames[0].tick
            self._tick = tick_num + 1
            self._clock_minutes = CLOCK_START_MINUTE + self._tick
            self._last_telemetry_tick = tick_num
            self._ambient_temp_c = frames[0].ambient_temp_c

            order_horizon_ticks = round(DEFAULT_ORDER_DUE_HOURS * MINUTES_PER_HOUR)
            maint_horizon_ticks = round(DEFAULT_MAINTENANCE_START_HOURS * MINUTES_PER_HOUR)
            batch_horizon_ticks = round(DEFAULT_BATCH_START_HOURS * MINUTES_PER_HOUR)
            if self._tick >= self._order_due_tick:
                self._order_completed_units = 0
                self._order_quantity = DEFAULT_ORDER_QTY
                self._order_due_tick = self._tick + order_horizon_ticks
            if self._tick > self._maintenance_start_tick:
                self._maintenance_start_tick = self._tick + maint_horizon_ticks
            if self._tick > self._batch_start_tick:
                self._batch_start_tick = self._tick + batch_horizon_ticks

            for frame in frames:
                asset_id = frame.asset_id
                self._latest_frames[asset_id] = frame
                sample_map: dict[str, float | None] = {
                    "temperature": frame.temperature,
                    "vibration": frame.vibration,
                    "power_kw": frame.power_kw,
                    "wear_index": frame.wear_index,
                    "rpm_multiplier": frame.rpm_multiplier,
                    "queue_length": float(frame.queue_length),
                    "ambient_temp_c": frame.ambient_temp_c,
                }
                for tag, value in sample_map.items():
                    self._ring_buffers[(asset_id, tag)].append(
                        TickSample(tick=frame.tick, value=value)
                    )
                if asset_id in preds:
                    pred = preds[asset_id]
                    self._latest_predictions[asset_id] = pred  # type: ignore[index]
                    self._prediction_buffers[(asset_id, "temperature")].append(
                        TickSample(tick=frame.tick, value=pred.temperature)
                    )
                    self._prediction_buffers[(asset_id, "vibration")].append(
                        TickSample(tick=frame.tick, value=pred.vibration)
                    )
                    self._prediction_buffers[(asset_id, "power_kw")].append(
                        TickSample(tick=frame.tick, value=pred.power_kw)
                    )

            r_chip, health, mean_errors = evaluate_r_chip(self)
            self._latest_r_chip = r_chip
            self._latest_sensor_health = health
            r_status = "Pass" if r_chip.status == "n/a" else r_chip.status
            if (tick_num + 1) >= R_WINDOW_TICKS:
                (
                    self._consecutive_non_pass_ticks,
                    self._drift_flag,
                    self._warn_streak_start_tick,
                    self._auto_drift_onset_tick,
                ) = update_drift_state_on_tick(
                    r_status=r_status,
                    tick=tick_num,
                    consecutive_warn_block=self._consecutive_non_pass_ticks,
                    current_drift_flag=self._drift_flag,
                    warn_streak_start_tick=self._warn_streak_start_tick,
                    auto_drift_onset_tick=self._auto_drift_onset_tick,
                )

            prs_frame = next((f for f in frames if f.asset_id == ASSET_PRS1), None)
            if (
                prs_frame is not None
                and prs_frame.temperature is not None
                and ASSET_PRS1 in preds
            ):
                self._cusum.update(
                    tick_num,
                    float(prs_frame.temperature) - float(preds[ASSET_PRS1].temperature),
                )

            self._residual_history.record(
                tick=tick_num,
                r_value=float(r_chip.score) if r_chip.score is not None else 0.0,
                status=r_status,
                tag_errors=mean_errors,
            )

    def get_latest_frames(self) -> dict[AssetId, TelemetryFrame]:
        """Return a shallow copy of the latest frame per asset under lock."""
        with self._lock:
            return dict(self._latest_frames)

    def get_ring_buffer(self, asset_id: AssetId, tag: str) -> list[TickSample]:
        """Return a copy of the 1,440-tick ring buffer for (asset_id, tag)."""
        with self._lock:
            return list(self._ring_buffers[(asset_id, tag)])

    def get_ring_buffer_tail(
        self, asset_id: AssetId, tag: str, limit: int
    ) -> list[TickSample]:
        """Return up to the last `limit` samples from a ring buffer in O(limit)."""
        with self._lock:
            buf = self._ring_buffers[(asset_id, tag)]
            start = max(0, len(buf) - limit)
            return list(islice(buf, start, None))

    def get_prediction_buffer(self, asset_id: AssetId, tag: str) -> list[TickSample]:
        """Return a copy of the TwinModel prediction buffer for (asset_id, tag)."""
        with self._lock:
            return list(self._prediction_buffers[(asset_id, tag)])

    def get_prediction_buffer_tail(
        self, asset_id: AssetId, tag: str, limit: int
    ) -> list[TickSample]:
        """Return up to the last `limit` predictions from the buffer in O(limit)."""
        with self._lock:
            buf = self._prediction_buffers[(asset_id, tag)]
            start = max(0, len(buf) - limit)
            return list(islice(buf, start, None))

    def predict_ahead(self, n_steps: int = 30) -> list[dict[str, AssetPrediction]]:
        """Generate an n-step-ahead TwinModel prediction under lock without mutation."""
        with self._lock:
            return self._predictor.predict_ahead(
                n_steps=n_steps,
                ambient_offset_c=self._ambient_offset_c,
            )

    def snapshot(self) -> TwinSnapshot:
        """Take a lock and return a deep-copied immutable TwinSnapshot stamped with tick."""
        with self._lock:
            assets: dict[AssetId, AssetState] = {}
            for asset_id in ALL_ASSETS:
                pred = self._latest_predictions.get(asset_id)  # type: ignore[arg-type]
                frame = self._latest_frames.get(asset_id)  # type: ignore[arg-type]

                if pred is not None:
                    # Use TwinModel's believed physical temperature (excluding sensor bias)
                    # and believed wear index so hidden PlantSim parameters never leak.
                    applied_bias = (
                        self._theta.temp_bias if asset_id == ASSET_PRS1 else 0.0
                    )
                    temp_c = pred.temperature - applied_bias
                    wear = pred.wear_index
                    vib = pred.vibration
                    power_kw = pred.power_kw
                else:
                    temp_c = self._ambient_temp_c
                    wear = 0.0
                    vib = 0.0
                    power_kw = 0.0

                running = (
                    bool(frame.rpm_multiplier > 0.0)
                    if frame is not None
                    else (asset_id == ASSET_CHL1 and self._chiller_on)
                )
                assets[asset_id] = AssetState(  # type: ignore[index]
                    asset_id=asset_id,  # type: ignore[arg-type]
                    temp_c=float(temp_c),
                    wear=float(wear),
                    vibration_mm_s=float(vib),
                    power_kw=float(power_kw),
                    running=running,
                )

            prs_frame = self._latest_frames.get(ASSET_PRS1)  # type: ignore[arg-type]
            cnv_frame = self._latest_frames.get(ASSET_CNV1)  # type: ignore[arg-type]
            buf_cnc_prs = (
                min(BUFFER_CAPACITY_UNITS, max(0, prs_frame.queue_length))
                if prs_frame is not None
                else 0
            )
            buf_prs_cnv = (
                min(BUFFER_CAPACITY_UNITS, max(0, cnv_frame.queue_length))
                if cnv_frame is not None
                else 0
            )

            snap = TwinSnapshot(
                snapshot_id=f"snap_{self._tick}",
                tick=self._tick,
                clock_minutes=self._clock_minutes,
                ambient_temp_c=self._ambient_temp_c,
                ambient_offset_c=self._ambient_offset_c,
                assets=assets,
                buffer_cnc_to_prs=buf_cnc_prs,
                buffer_prs_to_cnv=buf_prs_cnv,
                order_quantity=self._order_quantity,
                order_due_tick=self._order_due_tick,
                order_completed_units=self._order_completed_units,
                maintenance_start_tick=self._maintenance_start_tick,
                batch_start_tick=self._batch_start_tick,
                batch_offset_hours=self._batch_offset_hours,
                chiller_on=self._chiller_on,
                twin_params=TwinParameters(
                    wear_multiplier=self._theta.wear_multiplier,
                    temp_bias_c=self._theta.temp_bias,
                    cycle_time_factor=self._theta.cycle_factor,
                ),
                last_telemetry_tick=self._last_telemetry_tick,
                drift_active=self._drift_active,
                drift_injected_tick=self._drift_injected_tick,
                peak_tariff_active=self._peak_tariff_active,
                tariff_override=self._tariff_override,
                sensor_fault_active=self._sensor_fault_active,
            )
            return snap.model_copy(deep=True)
