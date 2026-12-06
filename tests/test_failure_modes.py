"""Verification tests covering all SPEC 3.11 and Step 11 failure & recovery modes."""

from __future__ import annotations

import asyncio
from pathlib import Path
import sqlite3

from fastapi.testclient import TestClient
import httpx
import pytest

from backend.api.app import create_app
from backend.api.ledger import LedgerStore
from backend.config import GOLDEN_CACHE_DIR, STALE_TICKS
from backend.llm.providers import GeminiProvider, OllamaProvider
from backend.schemas import CompileResponse, RunResponse, WorkOrder

PROJECT_ROOT = Path(__file__).resolve().parent.parent
GOLDEN_DIR = PROJECT_ROOT / GOLDEN_CACHE_DIR


def _build_isolated_app(
    tmp_path: Path,
    *,
    offline_mode: bool | None = None,
    enable_http_telemetry: bool | None = None,
    start_background_ticker: bool = False,
    tick_rate_hz: float = 20.0,
    planner_budget_s: float = 8.0,
    ledger_db_path: Path | None = None,
):
    return create_app(
        ledger_db_path=ledger_db_path or (tmp_path / "ledger.db"),
        work_orders_dir=tmp_path / "work_orders",
        log_file_path=tmp_path / "twinpilot.log",
        golden_dir=GOLDEN_DIR,
        planner_budget_s=planner_budget_s,
        tick_rate_hz=tick_rate_hz,
        warm_start=True,
        offline_mode=offline_mode,
        enable_http_telemetry=enable_http_telemetry,
        start_background_ticker=start_background_ticker,
    )


@pytest.mark.verification
def test_failure_mode_llm_unreachable_falls_back_to_rules_and_logs(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """When LLM endpoint is unreachable, compiler falls back cleanly to rules with badge and logs."""
    monkeypatch.setenv("OFFLINE_MODE", "false")
    monkeypatch.setenv("LLM_PROVIDER", "OLLAMA")
    monkeypatch.setenv("LLM_MODEL", "llama3.2")

    def _unreachable(*_args, **_kwargs):
        raise httpx.ConnectError("Simulated connection refused")

    monkeypatch.setattr(OllamaProvider, "complete", _unreachable)

    app = _build_isolated_app(tmp_path)
    with TestClient(app) as client:
        r = client.post(
            "/scenario/compile",
            json={"text": "delay press maintenance 36 hours and run 15 percent faster"},
        )
        assert r.status_code == 200
        comp = CompileResponse.model_validate(r.json())
        assert comp.valid is True
        assert comp.compile_path == "rules"
        assert "fallback" in comp.message.lower()

        h = client.get("/health").json()
        assert h["llm_provider"] == "OLLAMA"
        assert h["llm_fallback_active"] is True
        assert Path(h["log_file"]).exists()
        log_text = Path(h["log_file"]).read_text(encoding="utf-8")
        assert "Compile fallback" in log_text


@pytest.mark.verification
def test_failure_mode_invalid_llm_json_retries_then_falls_back(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Invalid JSON from live LLM retries once, then falls back to rules or form safely."""
    monkeypatch.setenv("OFFLINE_MODE", "false")
    monkeypatch.setenv("LLM_PROVIDER", "GEMINI")
    monkeypatch.setenv("GEMINI_API_KEY", "dummy-test-key-for-unit-test")
    monkeypatch.setenv("LLM_MODEL", "gemini-2.5-flash")

    calls = {"count": 0}

    def _bad_json(*_args, **_kwargs) -> str:
        calls["count"] += 1
        return "not valid json {broken"

    monkeypatch.setattr(GeminiProvider, "complete", _bad_json)

    app = _build_isolated_app(tmp_path)
    with TestClient(app) as client:
        r1 = client.post("/scenario/compile", json={"text": "move the batch to off-peak"})
        assert r1.status_code == 200
        c1 = CompileResponse.model_validate(r1.json())
        assert calls["count"] == 2
        assert c1.valid is True
        assert c1.compile_path == "rules"

        r2 = client.post("/scenario/compile", json={"text": "unparseable gibberish input"})
        assert r2.status_code == 200
        c2 = CompileResponse.model_validate(r2.json())
        assert c2.valid is True
        assert c2.request_supported is False
        assert c2.compile_path == "form"


@pytest.mark.verification
def test_failure_mode_backend_restart_verifies_ledger_on_start(tmp_path: Path) -> None:
    """Backend startup verifies SQLite ledger integrity automatically and surfaces tampering."""
    db_path = tmp_path / "persistent_ledger.db"

    app1 = _build_isolated_app(tmp_path, offline_mode=True, ledger_db_path=db_path)
    with TestClient(app1) as c1:
        comp = CompileResponse.model_validate(
            c1.post("/scenario/compile", json={"text": "move the batch to off-peak"}).json()
        )
        assert comp.scenario is not None
        rr = RunResponse.model_validate(
            c1.post("/scenario/run", json={"scenario": comp.scenario.model_dump(mode="json")}).json()
        )
        wo = c1.post(
            "/approve",
            json={
                "scenario_id": rr.scenario_id,
                "branch_id": rr.recommended_plan.branch_id,
                "operator": "restart_op",
                "acknowledged_warnings": True,
            },
        )
        assert wo.status_code == 200

    # Clean restart verifies chain automatically
    app2 = _build_isolated_app(tmp_path, offline_mode=True, ledger_db_path=db_path)
    with TestClient(app2) as c2:
        h2 = c2.get("/health").json()
        assert h2["ledger_verified"] is True
        assert h2["pool_active"] is True
        assert h2["surrogate_enabled"] is False
        assert "not calibrated" not in h2["security_note"].lower()

    # Tamper row 1 offline -> next restart logs failure and surfaces ledger_verified=False
    conn = sqlite3.connect(str(db_path))
    try:
        conn.execute(
            "UPDATE ledger_entries SET payload_json = ? WHERE entry_id = 1",
            ('{"tampered_at_rest":true}',),
        )
        conn.commit()
    finally:
        conn.close()

    app3 = _build_isolated_app(tmp_path, offline_mode=True, ledger_db_path=db_path)
    with TestClient(app3) as c3:
        h3 = c3.get("/health").json()
        assert h3["ledger_verified"] is False
        v3 = c3.get("/ledger/verify").json()
        assert v3["verified"] is False
        assert v3["first_broken_entry_id"] == 1


@pytest.mark.verification
def test_failure_mode_budget_exceeded_partial_online_and_golden_offline(
    tmp_path: Path,
) -> None:
    """Budget overrun returns partial results online, and labelled golden cache only in OFFLINE_MODE."""
    for key in ("rush_order", "peak_tariff", "drift"):
        assert (GOLDEN_DIR / f"{key}.json").exists(), f"Missing data/golden/{key}.json"

    # 1. Non-offline mode -> partial results flagged, NO golden cache
    app_online = _build_isolated_app(
        tmp_path / "online_budget",
        offline_mode=False,
        planner_budget_s=0.0001,
    )
    with TestClient(app_online) as client_on:
        comp_on = CompileResponse.model_validate(
            client_on.post(
                "/scenario/compile",
                json={"text": "delay press maintenance 36 hours and run 15 percent faster for the rush order"},
            ).json()
        )
        assert comp_on.scenario is not None
        rr_on = RunResponse.model_validate(
            client_on.post(
                "/scenario/run",
                json={"scenario": comp_on.scenario.model_dump(mode="json")},
            ).json()
        )
        assert rr_on.budget_exceeded is True
        assert rr_on.partial is True
        assert "cached_golden_result" not in rr_on.degradation_applied

    # 2. OFFLINE_MODE=true -> serves cached golden result when budget exceeded & preserves trust safety
    app_offline = _build_isolated_app(
        tmp_path / "offline_budget",
        offline_mode=True,
        planner_budget_s=0.0001,
    )
    with TestClient(app_offline) as client_off:
        comp_off = CompileResponse.model_validate(
            client_off.post(
                "/scenario/compile",
                json={"text": "delay press maintenance 36 hours and run 15 percent faster for the rush order"},
            ).json()
        )
        assert comp_off.scenario is not None
        rr_off = RunResponse.model_validate(
            client_off.post(
                "/scenario/run",
                json={"scenario": comp_off.scenario.model_dump(mode="json")},
            ).json()
        )
        assert rr_off.budget_exceeded is False
        assert rr_off.offline_cached is True
        assert "cached_golden_result" in rr_off.degradation_applied
        assert "golden_scenario:rush_order" in rr_off.degradation_applied


@pytest.mark.verification
def test_failure_mode_missing_db_recreated_and_locked_refuses_approve(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Missing ledger DB/table is auto-recreated; persistent write failure refuses /approve safely."""
    db_path = tmp_path / "recreate_ledger.db"

    async def _exercise_recreate() -> None:
        store = LedgerStore(db_path=db_path)
        await store.start()
        await store.log_event("shock", {"k": 1})
        await store.stop()

        # Delete DB while stopped, then write again -> recreates cleanly
        db_path.unlink()
        rec = await store.log_event("shock", {"k": 2})
        assert rec.entry_id == 1
        assert db_path.exists()
        assert store.verify_chain().verified is True

        # Drop table mid-session while writer connection is open -> recreates table seamlessly
        assert store._writer_conn is not None
        store._writer_conn.execute("DROP TABLE ledger_entries")
        store._writer_conn.commit()
        rec2 = await store.log_event("shock", {"k": 3})
        assert rec2.entry_id == 1
        assert store.recreated_count >= 1
        assert store.verify_chain().verified is True
        await store.stop()

    asyncio.run(_exercise_recreate())

    # If DB write still fails during /approve -> refuse 503 LEDGER_WRITE_FAILED & write 0 work orders
    app = _build_isolated_app(tmp_path / "lock_test", offline_mode=True)
    with TestClient(app) as client:
        comp = CompileResponse.model_validate(
            client.post("/scenario/compile", json={"text": "move the batch to off-peak"}).json()
        )
        assert comp.scenario is not None
        rr = RunResponse.model_validate(
            client.post("/scenario/run", json={"scenario": comp.scenario.model_dump(mode="json")}).json()
        )

        async def _fail_write(*_args, **_kwargs):
            raise sqlite3.OperationalError("database is locked")

        monkeypatch.setattr(app.state.runtime.ledger, "log_event", _fail_write)
        ref = client.post(
            "/approve",
            json={
                "scenario_id": rr.scenario_id,
                "branch_id": rr.recommended_plan.branch_id,
                "operator": "lock_op",
                "acknowledged_warnings": True,
            },
        )
        assert ref.status_code == 503
        assert ref.json()["code"] == "LEDGER_WRITE_FAILED"
        wo_files = list((tmp_path / "lock_test" / "work_orders").glob("wo_*.json"))
        assert len(wo_files) == 0


@pytest.mark.verification
def test_failure_mode_stale_telemetry_and_virtual_sensor_toggle(tmp_path: Path) -> None:
    """Stale telemetry drives R=Block, refuses recalibrate & approve; virtual sensor toggle recovers."""
    app = _build_isolated_app(
        tmp_path,
        offline_mode=True,
        enable_http_telemetry=False,
        start_background_ticker=False,
    )
    with TestClient(app) as client:
        comp = CompileResponse.model_validate(
            client.post("/scenario/compile", json={"text": "move the batch to off-peak"}).json()
        )
        assert comp.scenario is not None
        rr = RunResponse.model_validate(
            client.post("/scenario/run", json={"scenario": comp.scenario.model_dump(mode="json")}).json()
        )

        # Toggle virtual sensor OFF and simulate stale tick gap > STALE_TICKS
        off = client.post(
            "/telemetry/virtual",
            json={"enabled": False, "simulate_stale_ticks": STALE_TICKS + 4},
        )
        assert off.status_code == 200
        assert off.json()["virtual_sensor_active"] is False
        assert off.json()["sensor_healthy"] is False

        st = client.get("/state").json()
        assert st["sensor_health"]["is_stale"] is True
        assert st["trust_status"] == "Block"
        r_chip = next(c for c in st["trust_chips"] if c["name"] == "R")
        assert r_chip["status"] == "Block"

        ref_rec = client.post("/twin/recalibrate", json={"fit_wear": True})
        assert ref_rec.status_code == 409
        assert ref_rec.json()["code"] == "SENSOR_FAULT_REFUSED"

        ref_app = client.post(
            "/approve",
            json={
                "scenario_id": rr.scenario_id,
                "branch_id": rr.recommended_plan.branch_id,
                "operator": "stale_op",
                "acknowledged_warnings": True,
            },
        )
        assert ref_app.status_code == 409
        assert ref_app.json()["code"] == "TRUST_BLOCKED"

        # Toggle virtual sensor back ON without any ESP32 hardware -> recovers cleanly & approves
        on = client.post("/telemetry/virtual", json={"enabled": True})
        assert on.status_code == 200
        on_data = on.json()
        assert on_data["virtual_sensor_active"] is True
        assert on_data["stale_ticks"] <= 1
        assert on_data["sensor_healthy"] is True

        ok_app = client.post(
            "/approve",
            json={
                "scenario_id": rr.scenario_id,
                "branch_id": rr.recommended_plan.branch_id,
                "operator": "recovered_op",
                "acknowledged_warnings": True,
            },
        )
        assert ok_app.status_code == 200
        assert WorkOrder.model_validate(ok_app.json()).operator == "recovered_op"
