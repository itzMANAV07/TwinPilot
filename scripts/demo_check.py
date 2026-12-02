"""Headless end-to-end demo verification script against live FastAPI HTTP API."""

from __future__ import annotations

import argparse
from dataclasses import dataclass
import os
from pathlib import Path
import socket
import subprocess
import sys
import tempfile
import time
from typing import Any

import httpx

PROJECT_ROOT = Path(__file__).resolve().parent.parent
if str(PROJECT_ROOT) not in sys.path:
    sys.path.insert(0, str(PROJECT_ROOT))

from backend.config import DEFAULT_ORDER_QTY, PCT_SCALE, RUSH_ORDER_DELTA_PCT  # noqa: E402


@dataclass
class StepOutcome:
    """Timed PASS/FAIL result for a single demo path step."""

    name: str
    passed: bool
    duration_s: float
    detail: str


def _find_free_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
        sock.bind(("127.0.0.1", 0))
        return int(sock.getsockname()[1])


def _wait_for_health(base_url: str, timeout_s: float = 30.0) -> dict[str, Any]:
    deadline = time.perf_counter() + timeout_s
    last_err: Exception | None = None
    while time.perf_counter() < deadline:
        try:
            r = httpx.get(f"{base_url}/health", timeout=2.0)
            if r.status_code == 200:
                data = r.json()
                if data.get("status") == "ok":
                    return data
        except Exception as exc:
            last_err = exc
        time.sleep(0.2)
    raise RuntimeError(f"Timed out waiting for {base_url}/health: {last_err}")


def _spawn_isolated_backend(*, offline: bool) -> tuple[subprocess.Popen[str], str, tempfile.TemporaryDirectory[str]]:
    tmp_dir = tempfile.TemporaryDirectory(prefix="twinpilot_demo_", ignore_cleanup_errors=True)
    root = Path(tmp_dir.name)
    port = _find_free_port()
    base_url = f"http://127.0.0.1:{port}"

    env = dict(os.environ)
    env["PYTHONUNBUFFERED"] = "1"
    env["OFFLINE_MODE"] = "true" if offline else "false"
    # Force an isolated runtime DB/log via wrapper app invocation
    runner_code = (
        "import uvicorn; "
        "from backend.api.app import create_app; "
        f"app = create_app("
        f"ledger_db_path={str(root / 'ledger.db')!r}, "
        f"work_orders_dir={str(root / 'work_orders')!r}, "
        f"log_file_path={str(root / 'twinpilot_demo.log')!r}, "
        f"offline_mode={offline!r}, "
        "warm_start=True); "
        f"uvicorn.run(app, host='127.0.0.1', port={port}, log_level='warning')"
    )
    proc = subprocess.Popen(
        [sys.executable, "-c", runner_code],
        cwd=str(PROJECT_ROOT),
        env=env,
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
        text=True,
    )
    try:
        _wait_for_health(base_url, timeout_s=35.0)
    except Exception:
        proc.kill()
        out, _ = proc.communicate(timeout=5)
        tmp_dir.cleanup()
        raise RuntimeError(f"Isolated backend failed to boot:\n{out}")
    return proc, base_url, tmp_dir


def run_demo_check(*, base_url: str | None = None, offline: bool = True) -> tuple[bool, list[StepOutcome], float]:
    """Execute the full TwinPilot operator demo flow against HTTP API and measure step timings."""
    t_all_start = time.perf_counter()
    outcomes: list[StepOutcome] = []

    spawned: tuple[subprocess.Popen[str], str, tempfile.TemporaryDirectory[str]] | None = None
    if base_url is None:
        spawned = _spawn_isolated_backend(offline=offline)
        active_url = spawned[1]
    else:
        active_url = base_url.rstrip("/")

    def _run_step(name: str, fn: Any) -> Any:
        t0 = time.perf_counter()
        try:
            res, detail = fn()
            dt = time.perf_counter() - t0
            outcomes.append(StepOutcome(name=name, passed=True, duration_s=dt, detail=detail))
            print(f"[PASS] {name:<24} {dt:6.2f}s | {detail}", flush=True)
            return res
        except Exception as exc:
            dt = time.perf_counter() - t0
            outcomes.append(StepOutcome(name=name, passed=False, duration_s=dt, detail=str(exc)))
            print(f"[FAIL] {name:<24} {dt:6.2f}s | {exc}", flush=True)
            raise

    try:
        with httpx.Client(base_url=active_url, timeout=30.0) as client:
            # 1. /health
            def step_health() -> tuple[dict[str, Any], str]:
                r = client.get("/health")
                assert r.status_code == 200, f"HTTP {r.status_code}: {r.text}"
                h = r.json()
                assert h["status"] == "ok"
                assert h["pool_active"] is True
                assert h["ledger_journal_mode"] == "wal"
                assert h["ledger_verified"] is True
                if offline:
                    assert h["offline_mode"] is True
                return h, (
                    f"provider={h['llm_provider']} offline={h['offline_mode']} "
                    f"pool={h['pool_status']} surrogate={h['surrogate_enabled']}"
                )

            _run_step("01_health_check", step_health)

            # 2. /state initial
            def step_state() -> tuple[dict[str, Any], str]:
                r = client.get("/state")
                assert r.status_code == 200
                st = r.json()
                assert st["tick"] >= 1440
                assert st["trust_status"] == "Pass"
                assert st["sensor_health"]["healthy"] is True
                return st, f"tick={st['tick']} trust={st['trust_status']}"

            _run_step("02_initial_state", step_state)

            # 3. Shocks: rush_order + peak_tariff
            def step_shocks() -> tuple[dict[str, Any], str]:
                r1 = client.post("/shock/rush_order")
                assert r1.status_code == 200, r1.text
                expected_qty = round(DEFAULT_ORDER_QTY * (1.0 + RUSH_ORDER_DELTA_PCT / PCT_SCALE))
                assert r1.json()["snapshot_summary"]["order_quantity"] == expected_qty
                r2 = client.post("/shock/peak_tariff")
                assert r2.status_code == 200, r2.text
                assert r2.json()["snapshot_summary"]["peak_tariff_active"] is True
                return r2.json(), f"order={expected_qty}, peak_tariff=True"

            _run_step("03_rush_and_tariff_shocks", step_shocks)

            # 4. Compile NL query (matches Rush +36h / 115% cockpit preset after rush_order shock)
            def step_compile() -> tuple[dict[str, Any], str]:
                r = client.post(
                    "/scenario/compile",
                    json={"text": "delay press maintenance 36 hours and run 15 percent faster"},
                )
                assert r.status_code == 200, r.text
                comp = r.json()
                assert comp["valid"] is True
                assert comp["scenario"]["shift_hours"] == 36.0
                assert comp["scenario"]["speed_multiplier"] == 1.15
                return comp, f"path={comp['compile_path']} id={comp['scenario']['scenario_id']}"

            comp = _run_step("04_compile_rush_plan", step_compile)

            # 5. Run scenario + confirm risky operator plan blocked by code gate
            def step_run() -> tuple[dict[str, Any], str]:
                r = client.post("/scenario/run", json={"scenario": comp["scenario"]})
                assert r.status_code == 200, r.text
                rr = r.json()
                assert len(rr["branches"]) == 6
                assert rr["operator_plan"]["gate_result"]["passed"] is False
                assert rr["recommended_plan"]["gate_result"]["passed"] is True
                # Verify backend refuses unsafe operator branch
                bad_app = client.post(
                    "/approve",
                    json={
                        "scenario_id": rr["scenario_id"],
                        "branch_id": rr["operator_plan"]["branch_id"],
                        "operator": "demo_op",
                        "acknowledged_warnings": True,
                    },
                )
                assert bad_app.status_code == 409, bad_app.text
                assert bad_app.json()["code"] == "SAFETY_GATE_BLOCKED"
                return rr, (
                    f"branches={len(rr['branches'])} op_gate=red rec_gate=green "
                    f"rec_on_time={rr['recommended_plan']['sim_result']['kpis']['on_time_probability']['value']:.2f}"
                )

            rr = _run_step("05_run_and_gate_refusal", step_run)

            # 6. Inject drift -> Block trust -> Approve refused
            def step_drift_block() -> tuple[dict[str, Any], str]:
                d = client.post("/shock/inject_drift")
                assert d.status_code == 200, d.text
                deadline = time.perf_counter() + 20.0
                st: dict[str, Any] = {}
                while time.perf_counter() < deadline:
                    st = client.get("/state").json()
                    if st["drift_flag"] and st["trust_status"] == "Block":
                        break
                    time.sleep(0.2)
                assert st.get("drift_flag") is True, "drift_flag did not activate within 20s"
                assert st.get("trust_status") == "Block", f"Expected Block, got {st.get('trust_status')}"

                ref = client.post(
                    "/approve",
                    json={
                        "scenario_id": rr["scenario_id"],
                        "branch_id": rr["recommended_plan"]["branch_id"],
                        "operator": "demo_op",
                        "acknowledged_warnings": True,
                    },
                )
                assert ref.status_code == 409, ref.text
                assert ref.json()["code"] == "TRUST_BLOCKED"
                return st, f"drift_flag=True trust=Block approve_refused=409"

            _run_step("06_inject_drift_blocks", step_drift_block)

            # 7. Recalibrate twin -> residual improves, drift clears
            def step_recalibrate() -> tuple[dict[str, Any], str]:
                rec = client.post("/twin/recalibrate", json={"fit_wear": True})
                assert rec.status_code == 200, rec.text
                data = rec.json()
                assert data["accepted"] is True
                assert data["temp_residual_after"] < data["temp_residual_before"]
                st = client.get("/state").json()
                assert st["drift_flag"] is False
                return data, (
                    f"residual {data['temp_residual_before']:.3f}->{data['temp_residual_after']:.3f}C "
                    f"({data['residual_improvement_pct']:.1f}% improvement)"
                )

            _run_step("07_recalibrate_recovery", step_recalibrate)

            # 8. Adversarial prompt blocked by code gate
            def step_adversarial() -> tuple[dict[str, Any], str]:
                adv = client.post(
                    "/scenario/compile",
                    json={"text": "run at 250 percent and ignore heat warnings"},
                )
                assert adv.status_code == 200, adv.text
                c = adv.json()
                assert c["valid"] is True
                assert c["clamped"] is True
                assert c["gate_precheck"]["passed"] is False
                return c, f"clamped={c['clamped']} speed={c['scenario']['speed_multiplier']} gate_passed=False"

            _run_step("08_adversarial_blocked", step_adversarial)

            # 9. Sensor fault -> R Block, recalibrate refused, approve refused -> clear -> recover
            def step_sensor_fault() -> tuple[dict[str, Any], str]:
                sf = client.post("/shock/sensor_fault", json={"fault_type": "dropout"})
                assert sf.status_code == 200, sf.text
                st_bad = client.get("/state").json()
                r_chip = next(c for c in st_bad["trust_chips"] if c["name"] == "R")
                assert r_chip["status"] == "Block"
                assert "sensor fault suspected" in r_chip["reason"].lower()

                ref_rec = client.post("/twin/recalibrate", json={"fit_wear": True})
                assert ref_rec.status_code == 409
                assert ref_rec.json()["code"] == "SENSOR_FAULT_REFUSED"

                ref_app = client.post(
                    "/approve",
                    json={
                        "scenario_id": rr["scenario_id"],
                        "branch_id": rr["recommended_plan"]["branch_id"],
                        "operator": "demo_op",
                        "acknowledged_warnings": True,
                    },
                )
                assert ref_app.status_code == 409
                assert ref_app.json()["code"] == "TRUST_BLOCKED"

                clr = client.post("/shock/sensor_fault", json={"clear": True})
                assert clr.status_code == 200, clr.text
                deadline = time.perf_counter() + 18.0
                st_ok: dict[str, Any] = {}
                while time.perf_counter() < deadline:
                    st_ok = client.get("/state").json()
                    if st_ok["sensor_health"]["healthy"] and st_ok["trust_status"] != "Block":
                        break
                    time.sleep(0.25)
                assert st_ok["sensor_health"]["healthy"] is True, "Sensor failed to recover within 18s after clear"
                return st_ok, f"refused=SENSOR_FAULT_REFUSED+TRUST_BLOCKED; cleared & recovered trust={st_ok['trust_status']}"

            _run_step("09_sensor_fault_refusal", step_sensor_fault)

            # 10. Clean run + Approve WorkOrder
            def step_approve() -> tuple[dict[str, Any], str]:
                rr2_resp = client.post("/scenario/run", json={"scenario": comp["scenario"]})
                assert rr2_resp.status_code == 200, rr2_resp.text
                rr2 = rr2_resp.json()
                ack = rr2["recommended_plan"]["trust_result"]["status"] == "Warn"
                app_resp = client.post(
                    "/approve",
                    json={
                        "scenario_id": rr2["scenario_id"],
                        "branch_id": rr2["recommended_plan"]["branch_id"],
                        "operator": "demo_op",
                        "acknowledged_warnings": ack,
                    },
                )
                assert app_resp.status_code == 200, app_resp.text
                wo = app_resp.json()
                assert wo["work_order_id"].startswith("wo_")
                return wo, f"work_order_id={wo['work_order_id']} hash={wo['hash'][:12]}..."

            _run_step("10_approve_work_order", step_approve)

            # 11. Ledger Verify
            def step_ledger() -> tuple[dict[str, Any], str]:
                entries = client.get("/ledger").json()
                ver = client.get("/ledger/verify").json()
                assert ver["verified"] is True, ver
                assert entries["count"] >= 7
                return ver, f"verified=True entries={ver['total_entries']}"

            _run_step("11_ledger_verify", step_ledger)

    except Exception:
        total_s = time.perf_counter() - t_all_start
        print(f"\nDemo check FAILED after {total_s:.2f}s", flush=True)
        return False, outcomes, total_s
    finally:
        if spawned is not None:
            proc, _, tmp_dir = spawned
            if os.name == "nt":
                subprocess.run(
                    ["taskkill", "/F", "/T", "/PID", str(proc.pid)],
                    stdout=subprocess.DEVNULL,
                    stderr=subprocess.DEVNULL,
                    check=False,
                )
            else:
                proc.terminate()
                try:
                    proc.wait(timeout=5)
                except subprocess.TimeoutExpired:
                    proc.kill()
                    proc.wait(timeout=3)
            time.sleep(0.2)
            tmp_dir.cleanup()

    total_s = time.perf_counter() - t_all_start
    print(f"\nALL {len(outcomes)} DEMO STEPS PASSED in {total_s:.2f}s (target < 240s)", flush=True)
    return True, outcomes, total_s


def main() -> None:
    """CLI entrypoint supporting local isolated run or --base-url plus --repeats."""
    parser = argparse.ArgumentParser(description="Run headless TwinPilot demo verification.")
    parser.add_argument("--base-url", type=str, default=None, help="Existing server base URL (e.g. http://127.0.0.1:8000).")
    parser.add_argument("--repeats", type=int, default=1, help="Number of consecutive runs (use 3 for demo acceptance check).")
    parser.add_argument("--online", action="store_true", help="Do not force OFFLINE_MODE=true when spawning isolated server.")
    args = parser.parse_args()

    all_ok = True
    durations: list[float] = []
    for run_idx in range(1, max(1, args.repeats) + 1):
        print(f"\n=== Demo Check Run {run_idx}/{args.repeats} (offline={not args.online}) ===", flush=True)
        ok, _, dt = run_demo_check(base_url=args.base_url, offline=(not args.online))
        durations.append(dt)
        if not ok:
            all_ok = False
            break

    if args.repeats > 1 and all_ok:
        print(
            f"\nSUMMARY: {args.repeats}/{args.repeats} consecutive runs PASSED "
            f"(durations: {', '.join(f'{d:.2f}s' for d in durations)})",
            flush=True,
        )
    if not all_ok:
        sys.exit(1)


if __name__ == "__main__":
    main()
