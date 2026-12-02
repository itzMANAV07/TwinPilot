"""MQTT telemetry adapter placeholder (TODO: optional external transport)."""

from __future__ import annotations

from typing import AsyncIterator

from backend.twin.telemetry import TelemetryFrame, TelemetrySource


class MQTTSource(TelemetrySource):
    """TODO: Optional Mosquitto MQTT telemetry adapter (never required for MVP)."""

    def __init__(self, broker_url: str, topic: str) -> None:
        self.broker_url = broker_url
        self.topic = topic

    async def __aiter__(self) -> AsyncIterator[TelemetryFrame]:
        """Raise NotImplementedError until MQTT transport is implemented."""
        raise NotImplementedError(
            "TODO: MQTTSource is an optional transport not implemented yet."
        )
        yield  # pragma: no cover
