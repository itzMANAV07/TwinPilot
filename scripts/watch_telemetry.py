"""Watch 20 ticks of live PlantSim telemetry across all 4 cell assets."""

from __future__ import annotations

import argparse
import asyncio
from pathlib import Path
import sys

PROJECT_ROOT = Path(__file__).resolve().parent.parent
if str(PROJECT_ROOT) not in sys.path:
    sys.path.insert(0, str(PROJECT_ROOT))

from backend.config import (  # noqa: E402
    DEMO_TIME_WARP,
    WARM_START_TICKS,
    WATCH_TELEMETRY_DEFAULT_TICKS,
)
from backend.twin.plantsim import PlantSim  # noqa: E402
from backend.twin.telemetry import InProcessSource  # noqa: E402


async def stream_watch(n_ticks: int, ticks_per_second: float) -> None:
    """Warm-start PlantSim and print n_ticks of 4-asset telemetry via InProcessSource."""
    plant = PlantSim()
    plant.fast_forward(WARM_START_TICKS)
    source = InProcessSource(
        plant,
        ticks_per_second=ticks_per_second,
        max_ticks=n_ticks,
    )
    print(
        f"{'tick':>5}  {'asset':<5} {'rpm':>5} {'temp_C':>8} "
        f"{'vib_mm/s':>9} {'power_kW':>9} {'wear':>7} {'q':>3} {'tier':<8}"
    )
    print("-" * 74)
    async for frame in source:
        temp_s = f"{frame.temperature:8.2f}" if frame.temperature is not None else "    None"
        vib_s = f"{frame.vibration:9.3f}" if frame.vibration is not None else "     None"
        pow_s = f"{frame.power_kw:9.2f}" if frame.power_kw is not None else "     None"
        print(
            f"{frame.tick:5d}  {frame.asset_id:<5} {frame.rpm_multiplier:5.2f} "
            f"{temp_s} {vib_s} {pow_s} {frame.wear_index:7.4f} "
            f"{frame.queue_length:3d} {frame.tariff_tier:<8}"
        )


def main() -> None:
    """CLI entrypoint for watching simulated telemetry."""
    parser = argparse.ArgumentParser(description="Print live PlantSim telemetry ticks.")
    parser.add_argument(
        "--ticks",
        type=int,
        default=WATCH_TELEMETRY_DEFAULT_TICKS,
        help="Number of ticks to print (default: 20).",
    )
    parser.add_argument(
        "--rate",
        type=float,
        default=0.0,
        help=f"Ticks per second (0 for immediate; live demo uses {DEMO_TIME_WARP}).",
    )
    args = parser.parse_args()
    asyncio.run(stream_watch(args.ticks, args.rate))


if __name__ == "__main__":
    main()
