"""Regression tests for TwinState schedule rollover, /shock/rush_order re-anchoring, and order_due_passed guard."""

from __future__ import annotations

from pathlib import Path

from fastapi.testclient import TestClient
import pytest

from backend.api.app import create_app
from backend.config import (
    ASSET_PRS1,
    DEFAULT_HORIZON_HOURS,
    DEFAULT_MASTER_SEED,
    DEFAULT_ORDER_DUE_HOURS,
    DEFAULT_ORDER_QTY,
    MINUTES_PER_HOUR,
    PCT_SCALE,
    PLANNER_BUDGET_S,
    PLANTSIM_SEED,
    RUSH_ORDER_DELTA_PCT,
    WARM_START_TICKS,
)
from backend.plans.runner import OrderDuePassedError, run_scenario
from backend.schemas import RunResponse, ScenarioSpec
from backend.twin.plantsim import PlantSim
from backend.twin.state import TwinState


@pytest.mark.verification
def test_twin_state_rollover_over_6000_ticks_and_tick_5552() -> None:
    """Advancing TwinState 6000 ticks rolls order, maintenance, and batch schedules forward."""
    plant = PlantSim(seed=PLANTSIM_SEED)
    state = TwinState(plant=plant, warm_start=True)

    # Just after first order cycle rollover (5040 -> 8640), full 60h cycle is available
    for _ in range(5041 - WARM_START_TICKS):
        state.ingest_tick_frames(plant.step_tick())
    snap_rolled = state.snapshot()
    assert snap_rolled.tick == 5041
    assert snap_rolled.order_due_tick > snap_rolled.tick

    # Advance to tick 5552 (where original un-rolled deadline 5040 had already expired)
    for _ in range(5552 - 5041):
        state.ingest_tick_frames(plant.step_tick())
    snap_5552 = state.snapshot()
    assert snap_5552.tick == 5552
    assert snap_5552.order_due_tick > snap_5552.tick
    assert snap_5552.maintenance_start_tick >= snap_5552.tick
    assert snap_5552.batch_start_tick >= snap_5552.tick

    rush_spec = ScenarioSpec(
        scenario_id="reg_rush_rollover",
        decision_type="combined",
        asset_id=ASSET_PRS1,
        shift_hours=36.0,
        speed_multiplier=1.15,
        batch_offset_hours=0.0,
        order_quantity_delta_pct=RUSH_ORDER_DELTA_PCT,
        horizon_hours=DEFAULT_HORIZON_HOURS,
        source_text="delay press maintenance 36 hours and run 15 percent faster",
    )
    res_5552 = run_scenario(
        snap_5552,
        rush_spec,
        base_seed=DEFAULT_MASTER_SEED,
        state=state,
        use_pool=False,
        n_runs_final=10,
        n_runs_screening=5,
        budget_s=PLANNER_BUDGET_S * 4.0,
    )
    assert res_5552.recommended_plan.sim_result.kpis.units_completed.p50 > 0.0

    # Complete advancing 6000 ticks past warm-start (total 7440 ticks)
    for _ in range(6000 - (5552 - WARM_START_TICKS)):
        state.ingest_tick_frames(plant.step_tick())
    snap_6000 = state.snapshot()
    assert snap_6000.tick == WARM_START_TICKS + 6000
    assert snap_6000.order_due_tick > snap_6000.tick
    assert snap_6000.maintenance_start_tick >= snap_6000.tick
    assert snap_6000.batch_start_tick >= snap_6000.tick
    res_6000 = run_scenario(
        snap_6000,
        rush_spec,
        base_seed=DEFAULT_MASTER_SEED,
        state=state,
        use_pool=False,
        n_runs_final=10,
        n_runs_screening=5,
        budget_s=PLANNER_BUDGET_S * 4.0,
    )
    assert res_6000.recommended_plan.sim_result.kpis.units_completed.p50 > 0.0


@pytest.mark.verification
def test_rush_quantity_applies_to_one_order_cycle_then_resets() -> None:
    """A one-off rush order must not silently inflate every later order cycle."""
    plant = PlantSim(seed=PLANTSIM_SEED)
    state = TwinState(plant=plant, warm_start=False)
    state.set_order(
        order_quantity=round(DEFAULT_ORDER_QTY * (1.0 + RUSH_ORDER_DELTA_PCT / PCT_SCALE)),
        order_due_tick=1,
        order_completed_units=0,
    )
    state.ingest_tick_frames(plant.step_tick())
    snapshot = state.snapshot()
    assert snapshot.order_quantity == DEFAULT_ORDER_QTY
    assert snapshot.order_completed_units == 0
    assert snapshot.order_due_tick > snapshot.tick


@pytest.mark.verification
def test_rush_order_shock_reanchors_due_after_6000_ticks(tmp_path: Path) -> None:
    """POST /shock/rush_order sets +25% quantity and anchors order_due_tick to tick + 3600."""
    app = create_app(
        ledger_db_path=tmp_path / "ledger.db",
        work_orders_dir=tmp_path / "work_orders",
        log_file_path=tmp_path / "app.log",
        offline_mode=False,
        warm_start=True,
        start_background_ticker=False,
        planner_budget_s=PLANNER_BUDGET_S * 4.0,
    )
    with TestClient(app) as client:
        runtime = app.state.runtime
        for _ in range(6000):
            runtime.twin_state.ingest_tick_frames(runtime.plant.step_tick())
        tick_now = runtime.twin_state.tick
        assert tick_now == WARM_START_TICKS + 6000
        runtime.twin_state.set_order(order_completed_units=35)

        shock_resp = client.post("/shock/rush_order")
        assert shock_resp.status_code == 200
        shock_payload = shock_resp.json()
        expected_qty = round(DEFAULT_ORDER_QTY * (1.0 + RUSH_ORDER_DELTA_PCT / PCT_SCALE))
        expected_due = tick_now + round(DEFAULT_ORDER_DUE_HOURS * MINUTES_PER_HOUR)
        assert shock_payload["snapshot_summary"]["order_quantity"] == expected_qty
        assert shock_payload["snapshot_summary"]["order_due_tick"] == expected_due
        assert runtime.twin_state.snapshot().order_completed_units == 0

        rush_spec = ScenarioSpec(
            scenario_id="reg_rush_api",
            decision_type="combined",
            asset_id=ASSET_PRS1,
            shift_hours=36.0,
            speed_multiplier=1.15,
            batch_offset_hours=0.0,
            order_quantity_delta_pct=0.0,
            horizon_hours=DEFAULT_HORIZON_HOURS,
            source_text="delay press maintenance 36 hours and run 15 percent faster",
        )
        run_resp = client.post(
            "/scenario/run",
            json={"scenario": rush_spec.model_dump(mode="json"), "n_runs": 12},
        )
        assert run_resp.status_code == 200
        parsed = RunResponse.model_validate(run_resp.json())
        assert parsed.recommended_plan.sim_result.kpis.units_completed.p50 > 0.0
        assert 0.0 <= parsed.recommended_plan.sim_result.kpis.on_time_probability.value <= 1.0
        assert runtime.twin_state.snapshot().order_due_tick > parsed.snapshot_tick


@pytest.mark.verification
def test_planner_guard_rejects_expired_order_due_tick(tmp_path: Path) -> None:
    """Planner raises OrderDuePassedError and API returns HTTP 409 {code, message} when due <= tick."""
    state = TwinState(warm_start=True)
    state.set_order(order_due_tick=state.tick)
    snap = state.snapshot()
    spec = ScenarioSpec(
        scenario_id="reg_expired_due",
        decision_type="speed_change",
        asset_id=ASSET_PRS1,
        shift_hours=0.0,
        speed_multiplier=1.0,
        batch_offset_hours=0.0,
        order_quantity_delta_pct=0.0,
        horizon_hours=DEFAULT_HORIZON_HOURS,
        source_text="run baseline",
    )
    with pytest.raises(OrderDuePassedError) as exc_info:
        run_scenario(snap, spec, use_pool=False, n_runs_final=5, n_runs_screening=3)
    assert exc_info.value.code == "order_due_passed"

    app = create_app(
        ledger_db_path=tmp_path / "ledger.db",
        work_orders_dir=tmp_path / "work_orders",
        log_file_path=tmp_path / "app.log",
        offline_mode=False,
        warm_start=True,
        start_background_ticker=False,
    )
    with TestClient(app) as client:
        rt = app.state.runtime
        rt.twin_state.set_order(order_due_tick=rt.twin_state.tick - 5)
        resp = client.post(
            "/scenario/run",
            json={"scenario": spec.model_dump(mode="json")},
        )
        assert resp.status_code == 409
        body = resp.json()
        assert body["code"] == "order_due_passed"
        assert "not after snapshot tick" in body["message"]
