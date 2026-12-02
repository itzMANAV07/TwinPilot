"""Thread-safe TwinState with 1,440-tick ring buffers, warm start, and snapshots."""

from __future__ import annotations

from collections import deque
from dataclasses import dataclass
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
    WARM_START_TICKS,
)
from backend.schemas import AssetId, AssetState, TwinParameters, TwinSnapshot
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
        self._sensor_fault_active = False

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

    def set_theta(self, new_theta: TwinTheta, *, save_previous: bool = True) -> None:
        """Update believed theta and propagate to the internal TwinModel."""
        with self._lock:
            if save_previous:
                self._previous_theta = self._theta
            self._theta = new_theta
            self._predictor.set_theta(new_theta)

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

    def get_latest_frames(self) -> dict[AssetId, TelemetryFrame]:
        """Return a shallow copy of the latest frame per asset under lock."""
        with self._lock:
            return dict(self._latest_frames)

    def get_ring_buffer(self, asset_id: AssetId, tag: str) -> list[TickSample]:
        """Return a copy of the 1,440-tick ring buffer for (asset_id, tag)."""
        with self._lock:
            return list(self._ring_buffers[(asset_id, tag)])

    def get_prediction_buffer(self, asset_id: AssetId, tag: str) -> list[TickSample]:
        """Return a copy of the TwinModel prediction buffer for (asset_id, tag)."""
        with self._lock:
            return list(self._prediction_buffers[(asset_id, tag)])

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
                    temp_c = pred.temperature - self._theta.temp_bias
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
                sensor_fault_active=self._sensor_fault_active,
            )
            return snap.model_copy(deep=True)
