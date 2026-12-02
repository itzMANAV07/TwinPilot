"""HTTP telemetry adapter placeholder (TODO: optional ESP32 HTTP POST transport)."""

from __future__ import annotations

from typing import AsyncIterator

from backend.twin.telemetry import TelemetryFrame, TelemetrySource


class HTTPSource(TelemetrySource):
    """TODO: Optional HTTP POST telemetry adapter for ESP32 (Prompt 7 stretch only)."""

    def __init__(self, endpoint_url: str) -> None:
        self.endpoint_url = endpoint_url

    async def __aiter__(self) -> AsyncIterator[TelemetryFrame]:
        """Raise NotImplementedError until HTTP ingestion is implemented."""
        raise NotImplementedError(
            "TODO: HTTPSource is an optional transport added only if time allows in Prompt 7."
        )
        yield  # pragma: no cover
