"""End-to-end integration tests for the TwinPilot FastAPI service (Step 7)."""

from __future__ import annotations

import asyncio
from pathlib import Path
import sqlite3
import time

from fastapi.testclient import TestClient
import httpx
import pytest

from backend.api.app import create_app
from backend.schemas import CompileResponse, ProgressResponse, RunResponse, ValidationResults, WorkOrder
from backend.sim import montecarlo


def _build_test_app(
    tmp_path: Path,
    *,
    tick_rate_hz: float = 20.0,
    offline_mode: bool | None = None,
    enable_http_telemetry: bool | None = None,
    start_background_ticker: bool = True,
):
    return create_app(
        ledger_db_path=tmp_path / "ledger.db",
        work_orders_dir=tmp_path / "work_orders",
        tick_rate_hz=tick_rate_hz,
        warm_start=True,
        offline_mode=offline_mode,
        enable_http_telemetry=enable_http_telemetry,
        start_background_ticker=start_background_ticker,
    )


def test_health_cors_validation_and_structured_errors(tmp_path: Path) -> None:
    """Verify /health, CORS header for Vite, /validation/results, and {code, message} errors."""
    app = _build_test_app(tmp_path, start_background_ticker=False)
    with TestClient(app) as client:
        health = client.get("/health")
        assert health.status_code == 200
        hdata = health.json()
        assert hdata["status"] == "ok"
        assert hdata["pool_active"] is True
        assert hdata["ledger_journal_mode"] == "wal"
        assert "tamper-evident" in hdata["security_note"].lower()
        assert "not tamper-proof" in hdata["security_note"].lower()

        cors = client.options(
            "/state",
            headers={
                "Origin": "http://localhost:5173",
                "Access-Control-Request-Method": "GET",
            },
        )
        assert cors.headers.get("access-control-allow-origin") == "http://localhost:5173"

        bad_compile = client.post("/scenario/compile", json={})
        assert bad_compile.status_code == 422
        err_json = bad_compile.json()
        assert set(["code", "message"]).issubset(err_json.keys())
        assert "Traceback" not in bad_compile.text

        bad_shock = client.post("/shock/nonexistent_shock")
        assert bad_shock.status_code == 400
        assert bad_shock.json()["code"] == "INVALID_SHOCK"

        missing_prog = client.get("/scenario/progress/does_not_exist")
        assert missing_prog.status_code == 404
        assert missing_prog.json()["code"] == "SCENARIO_NOT_FOUND"

        val_resp = client.get("/validation/results")
        assert val_resp.status_code == 200
        val = ValidationResults.model_validate(val_resp.json())
        assert len(val.checks) >= 6
        assert all(c.passed for c in val.checks)


def test_rush_order_e2e_approve_enforcement_and_tamper_detection(tmp_path: Path) -> None:
    """Test rush-order compile->run->progress, approve gate/trust enforcement, and ledger tamper verify."""
    app = _build_test_app(tmp_path, offline_mode=True, start_background_ticker=False)
    wo_dir = tmp_path / "work_orders"

    with TestClient(app) as client:
        # 1. Compile rush-order risky operator request
        comp_resp = client.post(
            "/scenario/compile",
            json={
                "text": (
                    "rush order plus 25 percent delay maintenance by 36 hours "
                    "and run at 115 percent speed"
                )
            },
        )
        assert comp_resp.status_code == 200
        comp = CompileResponse.model_validate(comp_resp.json())
        assert comp.valid is True
        assert comp.scenario is not None
        assert comp.scenario.order_quantity_delta_pct == pytest.approx(25.0)
        assert comp.scenario.shift_hours == pytest.approx(36.0)
        assert comp.scenario.speed_multiplier == pytest.approx(1.15)

        # 2. Run simulation scenario + inspect progress
        run_resp = client.post(
            "/scenario/run",
            json={"scenario": comp.scenario.model_dump(mode="json")},
        )
        assert run_resp.status_code == 200
        rr = RunResponse.model_validate(run_resp.json())
        assert len(rr.branches) == 6
        assert len(rr.explanation) == 4
        assert rr.offline_cached is False

        prog_resp = client.get(f"/scenario/progress/{rr.scenario_id}")
        assert prog_resp.status_code == 200
        prog = ProgressResponse.model_validate(prog_resp.json())
        assert prog.completed is True
        assert prog.runs_done == prog.runs_total

        # 3a. Approval on gate-blocked risky operator plan MUST fail
        assert rr.operator_plan.gate_result.passed is False
        refuse_gate = client.post(
            "/approve",
            json={
                "scenario_id": rr.scenario_id,
                "branch_id": rr.operator_plan.branch_id,
                "operator": "op_alice",
                "acknowledged_warnings": True,
            },
        )
        assert refuse_gate.status_code == 409
        assert refuse_gate.json()["code"] == "SAFETY_GATE_BLOCKED"

        # 3b. Approval on clean passing recommended plan MUST succeed and write WorkOrder + ledger
        assert rr.recommended_plan.gate_result.passed is True
        assert rr.recommended_plan.trust_result.status == "Pass"
        ok_approve = client.post(
            "/approve",
            json={
                "scenario_id": rr.scenario_id,
                "branch_id": rr.recommended_plan.branch_id,
                "operator": "op_alice",
                "acknowledged_warnings": False,
                "notes": "Clean pass approval.",
            },
        )
        assert ok_approve.status_code == 200
        wo = WorkOrder.model_validate(ok_approve.json())
        assert wo.operator == "op_alice"
        wo_file = wo_dir / f"{wo.work_order_id}.json"
        assert wo_file.exists()

        # 3c. Trust=Warn requires acknowledged_warnings=True, refuses without it, passes with it
        # Verified out-of-hull corner giving E in Warn [0.40, 0.70) while gate passes
        warn_spec = comp.scenario.model_copy(
            update={
                "scenario_id": "scen_warn_e",
                "shift_hours": 72.0,
                "speed_multiplier": 0.90,
                "batch_offset_hours": 24.0,
                "order_quantity_delta_pct": -45.0,
                "horizon_hours": 168.0,
            }
        )
        warn_run = RunResponse.model_validate(
            client.post("/scenario/run", json={"scenario": warn_spec.model_dump(mode="json")}).json()
        )
        assert warn_run.operator_plan.gate_result.passed is True
        assert warn_run.operator_plan.trust_result.status == "Warn"

        no_ack = client.post(
            "/approve",
            json={
                "scenario_id": warn_run.scenario_id,
                "branch_id": warn_run.operator_plan.branch_id,
                "operator": "op_bob",
                "acknowledged_warnings": False,
            },
        )
        assert no_ack.status_code == 409
        assert no_ack.json()["code"] == "WARNINGS_NOT_ACKNOWLEDGED"

        with_ack = client.post(
            "/approve",
            json={
                "scenario_id": warn_run.scenario_id,
                "branch_id": warn_run.operator_plan.branch_id,
                "operator": "op_bob",
                "acknowledged_warnings": True,
            },
        )
        assert with_ack.status_code == 200
        assert WorkOrder.model_validate(with_ack.json()).acknowledged_warnings is True

        # 3d. Trust=Block refuses approval EVEN IF safety gate passes (far-out-of-envelope E=Block)
        block_spec = comp.scenario.model_copy(
            update={
                "scenario_id": "scen_block_e",
                "shift_hours": -12.0,
                "speed_multiplier": 0.80,
                "batch_offset_hours": 24.0,
                "order_quantity_delta_pct": -50.0,
                "horizon_hours": 1.0,
            }
        )
        block_run = RunResponse.model_validate(
            client.post("/scenario/run", json={"scenario": block_spec.model_dump(mode="json")}).json()
        )
        assert block_run.operator_plan.gate_result.passed is True
        assert block_run.operator_plan.trust_result.status == "Block"
        refuse_block = client.post(
            "/approve",
            json={
                "scenario_id": block_run.scenario_id,
                "branch_id": block_run.operator_plan.branch_id,
                "operator": "op_alice",
                "acknowledged_warnings": True,
            },
        )
        assert refuse_block.status_code == 409
        assert refuse_block.json()["code"] == "TRUST_BLOCKED"

        # 4. Ledger verification passes, then detects SQLite tampering at exact broken entry
        verify_ok = client.get("/ledger/verify").json()
        assert verify_ok["verified"] is True
        assert verify_ok["first_broken_entry_id"] is None
        assert "tamper-evident" in verify_ok["security_note"].lower()
        assert "not tamper-proof" in verify_ok["security_note"].lower()

        ledger_list = client.get("/ledger").json()
        assert ledger_list["count"] >= 4
        event_types = {e["event_type"] for e in ledger_list["entries"]}
        assert {"compile", "run", "approve"}.issubset(event_types)

        # Tamper row 2 directly in SQLite
        conn = sqlite3.connect(str(tmp_path / "ledger.db"))
        try:
            conn.execute(
                "UPDATE ledger_entries SET payload_json = ? WHERE entry_id = 2",
                ('{"tampered":true}',),
            )
            conn.commit()
        finally:
            conn.close()

        verify_bad = client.get("/ledger/verify").json()
        assert verify_bad["verified"] is False
        assert verify_bad["first_broken_entry_id"] == 2


def test_shocks_recalibration_rollback_and_websocket(tmp_path: Path) -> None:
    """Test all 4 shocks, drift flag <= 60 ticks, recalibrate+rollback, sensor fault refusal, and WS."""
    app = _build_test_app(tmp_path, tick_rate_hz=120.0, start_background_ticker=True)
    with TestClient(app) as client:
        # WebSocket receives live tick batch
        with client.websocket_connect("/ws/telemetry") as ws:
            ws_msg = ws.receive_json()
            assert "frames" in ws_msg
            assert "PRS1" in ws_msg["frames"]

        # 1. rush_order + peak_tariff shocks
        r_shock = client.post("/shock/rush_order")
        assert r_shock.status_code == 200
        assert r_shock.json()["snapshot_summary"]["order_quantity"] == 650

        p_shock = client.post("/shock/peak_tariff")
        assert p_shock.status_code == 200
        assert p_shock.json()["snapshot_summary"]["peak_tariff_active"] is True

        # 2. inject_drift -> drift_flag becomes True and trust becomes Block within 60 ticks
        d_shock = client.post("/shock/inject_drift")
        assert d_shock.status_code == 200
        start_tick = d_shock.json()["tick"]

        deadline = time.perf_counter() + 4.0
        state_data = client.get("/state").json()
        while time.perf_counter() < deadline:
            state_data = client.get("/state").json()
            if state_data["drift_flag"] and state_data["trust_status"] == "Block":
                break
            time.sleep(0.03)

        assert state_data["drift_flag"] is True
        assert state_data["trust_status"] == "Block"
        assert (state_data["tick"] - start_tick) <= 60
        markers = [pt["event_marker"] for pt in state_data["r_history"] if pt["event_marker"]]
        assert "inject_drift" in markers

        # 3. Recalibrate succeeds and rollback restores original theta cleanly
        rec_resp = client.post("/twin/recalibrate", json={"fit_wear": True})
        assert rec_resp.status_code == 200
        rec_json = rec_resp.json()
        assert rec_json["accepted"] is True
        assert rec_json["new_theta"]["temp_bias_c"] > 2.5

        rb_resp = client.post("/twin/rollback")
        assert rb_resp.status_code == 200
        rb_json = rb_resp.json()
        assert rb_json["rolled_back"] is True
        assert rb_json["restored_theta"] == rec_json["previous_theta"]

        state_after_rb = client.get("/state").json()
        rb_markers = [pt["event_marker"] for pt in state_after_rb["r_history"] if pt["event_marker"]]
        assert "recalibrate" in rb_markers
        assert "rollback" in rb_markers

        # 4. sensor_fault -> R is Block with "sensor fault suspected" & recalibrate is refused
        sf_resp = client.post("/shock/sensor_fault", json={"fault_type": "dropout"})
        assert sf_resp.status_code == 200
        st_fault = client.get("/state").json()
        r_chip = next(c for c in st_fault["trust_chips"] if c["name"] == "R")
        assert r_chip["status"] == "Block"
        assert "sensor fault suspected" in r_chip["reason"].lower()

        refuse_rec = client.post("/twin/recalibrate")
        assert refuse_rec.status_code == 409
        assert refuse_rec.json()["code"] == "SENSOR_FAULT_REFUSED"


def test_offline_mode_and_http_telemetry_adapter(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Verify OFFLINE_MODE skips network LLM calls and ENABLE_HTTP_TELEMETRY gates POST /telemetry."""
    from backend.llm.providers import GeminiProvider, GroqProvider, OllamaProvider

    # Fail immediately if any external network LLM provider is ever invoked
    def _forbid_network(*_args, **_kwargs):
        raise AssertionError("External LLM HTTP request must not run in OFFLINE_MODE=true")

    monkeypatch.setenv("OFFLINE_MODE", "true")
    monkeypatch.setenv("LLM_PROVIDER", "GEMINI")
    monkeypatch.setenv("LLM_MODEL", "gemini-2.5-flash")
    monkeypatch.setattr(GeminiProvider, "complete", _forbid_network)
    monkeypatch.setattr(GroqProvider, "complete", _forbid_network)
    monkeypatch.setattr(OllamaProvider, "complete", _forbid_network)

    app_disabled = _build_test_app(
        tmp_path / "disabled",
        enable_http_telemetry=False,
        start_background_ticker=False,
    )
    with TestClient(app_disabled) as client:
        comp = CompileResponse.model_validate(
            client.post("/scenario/compile", json={"text": "run 10 percent faster"}).json()
        )
        assert comp.valid is True
        assert comp.compile_path in ("rules", "llm")

        form_comp = CompileResponse.model_validate(
            client.post("/scenario/compile", json={"text": "xyzzy frobnicate schedule"}).json()
        )
        assert form_comp.valid is True
        assert form_comp.request_supported is False
        assert form_comp.compile_path == "form"

        off_telem = client.post(
            "/telemetry",
            json={"asset_id": "PRS1", "temperature": 62.5, "vibration": 2.4},
        )
        assert off_telem.status_code == 403
        assert off_telem.json()["code"] == "HTTP_TELEMETRY_DISABLED"

    # Enabled HTTP telemetry updates ONLY PRS1 temperature & vibration
    app_enabled = _build_test_app(
        tmp_path / "enabled",
        enable_http_telemetry=True,
        start_background_ticker=False,
    )
    with TestClient(app_enabled) as client:
        before = client.get("/state").json()
        cnc_before = before["latest_frames"]["CNC1"]

        bad_asset = client.post(
            "/telemetry",
            json={"asset_id": "CNC1", "temperature": 55.0, "vibration": 1.8},
        )
        assert bad_asset.status_code == 422
        assert bad_asset.json()["code"] == "INVALID_TELEMETRY_ASSET"

        ok_telem = client.post(
            "/telemetry",
            json={"asset_id": "PRS1", "temperature": 64.25, "vibration": 2.75},
        )
        assert ok_telem.status_code == 200
        after = client.get("/state").json()
        prs_after = after["latest_frames"]["PRS1"]
        assert prs_after["temperature"] == pytest.approx(64.25)
        assert prs_after["vibration"] == pytest.approx(2.75)
        assert prs_after["power_kw"] > 0.0
        assert after["latest_frames"]["CNC1"]["tick"] == cnc_before["tick"] + 1


def test_concurrent_requests_single_writer_and_persistent_pool(tmp_path: Path) -> None:
    """Issue 5 concurrent async requests; assert zero WAL lock errors and 1 persistent pool."""
    app = _build_test_app(
        tmp_path, offline_mode=True, start_background_ticker=True, tick_rate_hz=20.0
    )

    async def _run_concurrent() -> None:
        async with app.router.lifespan_context(app):
            pool_id_start = id(montecarlo._POOL)
            assert montecarlo._POOL is not None

            transport = httpx.ASGITransport(app=app)
            async with httpx.AsyncClient(transport=transport, base_url="http://test") as ac:
                c_resp = await ac.post(
                    "/scenario/compile",
                    json={"text": "delay maintenance by 12 hours and run at 100 percent speed"},
                )
                assert c_resp.status_code == 200
                spec = CompileResponse.model_validate(c_resp.json()).scenario
                assert spec is not None

                spec_a = spec.model_copy(update={"scenario_id": "conc_a"})
                spec_b = spec.model_copy(update={"scenario_id": "conc_b"})

                results = await asyncio.gather(
                    ac.post("/scenario/run", json={"scenario": spec_a.model_dump(mode="json")}),
                    ac.post("/scenario/run", json={"scenario": spec_b.model_dump(mode="json")}),
                    ac.post("/shock/peak_tariff"),
                    ac.post("/scenario/compile", json={"text": "run 10 percent slower"}),
                    ac.get("/state"),
                )
                for resp in results:
                    assert resp.status_code == 200

                pool_id_end = id(montecarlo._POOL)
                assert pool_id_start == pool_id_end

                verify = (await ac.get("/ledger/verify")).json()
                assert verify["verified"] is True
                assert verify["total_entries"] >= 5

    asyncio.run(_run_concurrent())


def test_recalibration_before_drift_returns_status_and_rollback_stays_unavailable(
    tmp_path: Path,
) -> None:
    """An early recalibration is a clear no-change result, and rollback requires an accepted fit."""
    app = _build_test_app(
        tmp_path, offline_mode=True, start_background_ticker=False
    )
    with TestClient(app) as client:
        recal = client.post("/twin/recalibrate", json={"fit_wear": True})
        assert recal.status_code == 200
        result = recal.json()
        assert result["accepted"] is False
        assert result["stage1_status"] == "drift_not_confirmed"
        assert "No sustained drift warning has been confirmed" in result["reason"]
        assert "< 20% required" not in result["reason"]

        rollback_resp = client.post("/twin/rollback")
        assert rollback_resp.status_code == 409
        assert rollback_resp.json()["code"] == "NO_PREVIOUS_THETA"
