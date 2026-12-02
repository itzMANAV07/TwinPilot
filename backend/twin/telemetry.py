"""Telemetry interfaces and in-process async stream over PlantSim."""

from __future__ import annotations

from abc import ABC, abstractmethod
import asyncio
from dataclasses import dataclass
from typing import TYPE_CHECKING, AsyncIterator

from backend.config import AMBIENT_MEAN_C, DEMO_TIME_WARP
from backend.schemas import AssetId

if TYPE_CHECKING:
    from backend.twin.plantsim import PlantSim


@dataclass(frozen=True)
class TelemetryFrame:
    """Single-asset telemetry sample emitted at one simulation tick."""

    tick: int
    asset_id: AssetId
    rpm_multiplier: float
    temperature: float | None
    vibration: float | None
    power_kw: float | None
    wear_index: float
    queue_length: int
    tariff_tier: str
    ambient_temp_c: float = AMBIENT_MEAN_C


class TelemetrySource(ABC):
    """Abstract read-only async iterator emitting TelemetryFrame observations."""

    @abstractmethod
    def __aiter__(self) -> AsyncIterator[TelemetryFrame]:
        """Return an async iterator yielding TelemetryFrame instances."""


class InProcessSource(TelemetrySource):
    """Async telemetry stream backed directly by an in-process PlantSim instance."""

    def __init__(
        self,
        plant: PlantSim,
        *,
        ticks_per_second: float = float(DEMO_TIME_WARP),
        max_ticks: int | None = None,
    ) -> None:
        self._plant = plant
        self._ticks_per_second = ticks_per_second
        self._max_ticks = max_ticks

    async def __aiter__(self) -> AsyncIterator[TelemetryFrame]:
        """Step PlantSim tick-by-tick and yield each asset's TelemetryFrame."""
        emitted_ticks = 0
        while self._max_ticks is None or emitted_ticks < self._max_ticks:
            frames = self._plant.step_tick()
            for frame in frames:
                yield frame
            emitted_ticks += 1
            if self._ticks_per_second > 0.0 and (
                self._max_ticks is None or emitted_ticks < self._max_ticks
            ):
                await asyncio.sleep(1.0 / self._ticks_per_second)
