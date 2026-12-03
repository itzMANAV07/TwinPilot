"""Precomputed SimPy Monte Carlo golden cache for OFFLINE_MODE budget fallback."""

from __future__ import annotations

import json
from pathlib import Path
from typing import Literal

from backend.config import (
    ASSET_PRS1,
    DEFAULT_BATCH_START_HOURS,
    DEFAULT_HORIZON_HOURS,
    DEFAULT_MAINTENANCE_START_HOURS,
    DEFAULT_MASTER_SEED,
    DEFAULT_ORDER_DUE_HOURS,
    DEFAULT_ORDER_QTY,
    GOLDEN_CACHE_DIR,
    MIN_POST_DRIFT_TICKS,
    MINUTES_PER_HOUR,
    N_RUNS_FINAL,
    N_RUNS_SCREENING,
    PCT_SCALE,
    PLANNER_BUDGET_S,
    PLANTSIM_SEED,
    RUSH_ORDER_DELTA_PCT,
)
from backend.llm.explainer import explain_run_response
from backend.llm.providers import MockProvider, ResponseCache
from backend.plans.runner import run_scenario
from backend.schemas import RunResponse, ScenarioSpec, TwinSnapshot
from backend.twin.plantsim import PlantSim
from backend.twin.state import TwinState

GoldenKey = Literal["rush_order", "peak_tariff", "drift"]


def resolve_golden_scenario_key(
    spec: ScenarioSpec, snapshot: TwinSnapshot
) -> GoldenKey:
    """Map an active scenario & snapshot state cleanly to one of the 3 demo golden caches."""
    if snapshot.drift_active:
        return "drift"
    if (
        snapshot.peak_tariff_active
        or spec.decision_type == "tariff_shift"
        or spec.batch_offset_hours > 0.0
        or "peak" in spec.source_text.lower()
        or "tariff" in spec.source_text.lower()
        or "batch" in spec.source_text.lower()
    ):
        return "peak_tariff"
    if (
        snapshot.order_quantity > DEFAULT_ORDER_QTY
        or spec.order_quantity_delta_pct > 0.0
        or spec.shift_hours != 0.0
        or spec.speed_multiplier != 1.0
    ):
        return "rush_order"
    return "rush_order"


def _build_golden_cases() -> list[tuple[GoldenKey, TwinState, ScenarioSpec]]:
    """Construct the three genuine SimPy demo scenarios with deterministic seeds."""
    cases: list[tuple[GoldenKey, TwinState, ScenarioSpec]] = []

    # 1. Rush order (+25% order shock -> Q=650, +36h shift, 1.15x speed)
    p1 = PlantSim(seed=PLANTSIM_SEED)
    s1 = TwinState(plant=p1, warm_start=True)
    s1.set_order(
        order_quantity=round(DEFAULT_ORDER_QTY * (1.0 + RUSH_ORDER_DELTA_PCT / PCT_SCALE))
    )
    spec1 = ScenarioSpec(
        scenario_id="golden_rush_order",
        decision_type="combined",
        asset_id=ASSET_PRS1,
        shift_hours=36.0,
        speed_multiplier=1.15,
        batch_offset_hours=0.0,
        order_quantity_delta_pct=0.0,
        horizon_hours=DEFAULT_HORIZON_HOURS,
        source_text="delay press maintenance 36 hours and run 15 percent faster",
    )
    cases.append(("rush_order", s1, spec1))

    # 2. Peak tariff (deferrable batch shifted +6h to off-peak)
    p2 = PlantSim(seed=PLANTSIM_SEED)
    s2 = TwinState(plant=p2, warm_start=True)
    s2.set_flags(peak_tariff_active=True)
    spec2 = ScenarioSpec(
        scenario_id="golden_peak_tariff",
        decision_type="tariff_shift",
        asset_id=ASSET_PRS1,
        shift_hours=0.0,
        speed_multiplier=1.0,
        batch_offset_hours=6.0,
        order_quantity_delta_pct=0.0,
        horizon_hours=DEFAULT_HORIZON_HOURS,
        source_text="move the batch to off-peak during peak tariff",
    )
    cases.append(("peak_tariff", s2, spec2))

    # 3. Drift active (+4 C, 1.4x wear for 45 ticks -> R Block, advisory only)
    p3 = PlantSim(seed=PLANTSIM_SEED)
    s3 = TwinState(plant=p3, warm_start=True)
    inj_tick = p3.tick
    p3.inject_drift()
    s3.set_flags(drift_active=True, drift_injected_tick=inj_tick)
    s3.record_event_marker("inject_drift")
    for frames in p3.fast_forward(45):
        s3.ingest_tick_frames(frames)
    s3.set_schedules(
        maintenance_start_tick=s3.tick + round(DEFAULT_MAINTENANCE_START_HOURS * MINUTES_PER_HOUR),
        batch_start_tick=s3.tick + round(DEFAULT_BATCH_START_HOURS * MINUTES_PER_HOUR),
    )
    s3.set_order(order_due_tick=s3.tick + round(DEFAULT_ORDER_DUE_HOURS * MINUTES_PER_HOUR))
    spec3 = ScenarioSpec(
        scenario_id="golden_drift",
        decision_type="combined",
        asset_id=ASSET_PRS1,
        shift_hours=12.0,
        speed_multiplier=1.05,
        batch_offset_hours=0.0,
        order_quantity_delta_pct=0.0,
        horizon_hours=DEFAULT_HORIZON_HOURS,
        source_text="delay press maintenance 12 hours and run at 105 percent speed under drift",
    )
    cases.append(("drift", s3, spec3))
    return cases


def build_golden_cache_files(
    golden_dir: str | Path = GOLDEN_CACHE_DIR,
    *,
    use_pool: bool = True,
) -> dict[str, Path]:
    """Run full SimPy Monte Carlo on all 3 demo scenarios and persist data/golden/*.json."""
    out_dir = Path(golden_dir)
    out_dir.mkdir(parents=True, exist_ok=True)
    provider = MockProvider(model="mock-offline", cache=ResponseCache())
    written: dict[str, Path] = {}

    for key, twin_state, spec in _build_golden_cases():
        snap = twin_state.snapshot()
        res = run_scenario(
            snap,
            spec,
            base_seed=DEFAULT_MASTER_SEED,
            state=twin_state,
            use_pool=use_pool,
            n_runs_final=N_RUNS_FINAL,
            n_runs_screening=N_RUNS_SCREENING,
            budget_s=PLANNER_BUDGET_S * 10.0,
        )
        explained = explain_run_response(res, provider=provider).model_copy(
            update={
                "offline_cached": True,
                "budget_exceeded": False,
                "degradation_applied": ["cached_golden_result", f"golden_scenario:{key}"],
            }
        )
        dest = out_dir / f"{key}.json"
        dest.write_text(
            json.dumps(explained.model_dump(mode="json"), indent=2, sort_keys=True) + "\n",
            encoding="utf-8",
        )
        written[key] = dest
    return written


def load_golden_run_response(
    key: GoldenKey,
    *,
    scenario_id: str,
    golden_dir: str | Path = GOLDEN_CACHE_DIR,
    budget_degradation: list[str] | None = None,
) -> RunResponse | None:
    """Load and schema-validate a cached golden RunResponse for OFFLINE_MODE budget fallback."""
    path = Path(golden_dir) / f"{key}.json"
    if not path.exists():
        return None
    try:
        raw = json.loads(path.read_text(encoding="utf-8"))
        cached = RunResponse.model_validate(raw)
    except Exception:
        return None
    tags = ["cached_golden_result", f"golden_scenario:{key}"]
    for item in budget_degradation or []:
        if item not in tags:
            tags.append(item)
    return cached.model_copy(
        update={
            "scenario_id": scenario_id,
            "offline_cached": True,
            "budget_exceeded": False,
            "partial": False,
            "degradation_applied": tags,
        }
    )
