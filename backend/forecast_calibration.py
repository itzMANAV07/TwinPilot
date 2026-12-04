"""Load the independently measured additive offsets for displayed KPI ranges."""

from __future__ import annotations

import json
from functools import lru_cache
from pathlib import Path
from typing import Any

@lru_cache(maxsize=1)
def load_interval_offsets() -> dict[str, float]:
    """Return non-negative, held-out calibrated margins; missing data means raw ranges."""
    path = Path(__file__).resolve().parents[1] / "data" / "forecast_interval_calibration.json"
    try:
        payload: dict[str, Any] = json.loads(path.read_text(encoding="utf-8"))
        offsets = payload.get("offsets", {})
        return {
            key: max(0.0, float(offsets.get(key, 0.0)))
            for key in ("units_completed", "energy_cost", "energy_kwh", "unplanned_downtime_hours")
        }
    except (OSError, ValueError, TypeError):
        return {key: 0.0 for key in ("units_completed", "energy_cost", "energy_kwh", "unplanned_downtime_hours")}
