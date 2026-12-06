"""API-local request models for FastAPI routes (keeps backend/schemas.py frozen)."""

from __future__ import annotations

from typing import Literal

from pydantic import BaseModel, Field

from backend.config import SENSOR_FAULT_DEFAULT_TYPE
from backend.schemas import AssetId

FaultTypeInput = Literal["stuck", "dropout", "spike"]
FaultTagInput = Literal["temperature", "vibration", "power_kw"]


class CompileRequest(BaseModel):
    """JSON request body for POST /scenario/compile."""

    text: str = Field(..., min_length=1)


class ShockRequest(BaseModel):
    """Optional configuration payload for POST /shock/{name}."""

    fault_type: FaultTypeInput = SENSOR_FAULT_DEFAULT_TYPE  # type: ignore[assignment]
    asset_id: AssetId = "PRS1"
    tag: FaultTagInput = "temperature"
    clear: bool = False


class DemoSetupRequest(BaseModel):
    """Repeatable scenario inputs for wear, tariff start, and order timing."""

    scenario_press_wear: float = Field(..., ge=0.05, le=0.95)
    order_due_hours: float = Field(..., ge=6.0, le=72.0)
    tariff_tier: Literal["auto", "off_peak", "mid", "peak"] = "auto"


class RecalibrateRequest(BaseModel):
    """Optional request payload for POST /twin/recalibrate."""

    fit_wear: bool = True


class HttpTelemetryPayload(BaseModel):
    """Optional ESP32 HTTP telemetry adapter payload for POST /telemetry.

    Accepts ONLY PRS1 temperature and vibration tags when ENABLE_HTTP_TELEMETRY=true.
    """

    asset_id: AssetId = "PRS1"
    temperature: float
    vibration: float
    tick: int | None = Field(default=None, ge=0)


class VirtualSensorRequest(BaseModel):
    """Request payload for POST /telemetry/virtual toggling virtual sensor streaming."""

    enabled: bool = True
    simulate_stale_ticks: int | None = Field(default=None, ge=0, le=1000)
