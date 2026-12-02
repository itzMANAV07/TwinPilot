"""Verification tests for Step 8 surrogate dataset, XGBoost models, Optuna NSGA-II, router, and /optimize."""

from __future__ import annotations

import json
from pathlib import Path

from fastapi.testclient import TestClient
import numpy as np
import pandas as pd
import pytest

import backend.config as cfg
from backend.api.app import create_app
from backend.config import (
    ASSET_PRS1,
    N_RUNS_FINAL,
    OPTUNA_BUDGET_S,
    PLANNER_BUDGET_S,
    SURROGATE_BENCHMARK_PATH,
    SURROGATE_DATASET_PATH,
    SURROGATE_MODELS_DIR,
)
from backend.ml.dataset import SURROGATE_FEATURE_COLS, SURROGATE_TARGET_COLS
from backend.ml.optimize import run_nsga2_optimization
from backend.ml.router import route_and_optimize
from backend.ml.surrogate import SurrogateEnsemble
from backend.schemas import OptimizeResponse, ScenarioSpec, WorkOrder
from backend.sim.montecarlo import shutdown_pool
from backend.trust.chips import evaluate_e_chip
from backend.twin.parameters import make_default_snapshot


@pytest.fixture(scope="module", autouse=True)
def _cleanup_pool():
    """Shut down any shared process pool after module execution."""
    yield
    shutdown_pool()


def _rush_scenario(scenario_id: str = "ml_rush_test") -> ScenarioSpec:
    return ScenarioSpec(
        scenario_id=scenario_id,
        decision_type="combined",
        asset_id=ASSET_PRS1,
        shift_hours=0.0,
        speed_multiplier=1.0,
        batch_offset_hours=0.0,
        order_quantity_delta_pct=25.0,
        horizon_hours=72.0,
        source_text="Optimize rush order schedule",
    )


@pytest.mark.verification
def test_surrogate_artifacts_and_benchmark_report_written() -> None:
    """Verify Parquet dataset, XGBoost models, and surrogate_benchmark.json artifacts."""
    ds_path = Path(SURROGATE_DATASET_PATH)
    assert ds_path.exists(), f"Missing dataset at {ds_path}"
    df = pd.read_parquet(ds_path)
    assert len(df) == cfg.SURROGATE_LHS_SAMPLES
    for col in (*SURROGATE_FEATURE_COLS, *SURROGATE_TARGET_COLS, "split"):
        assert col in df.columns
    test_frac = float((df["split"] == "test").mean())
    assert abs(test_frac - cfg.SURROGATE_HOLDOUT_FRAC) <= 0.02

    ensemble = SurrogateEnsemble.load(SURROGATE_MODELS_DIR)
    assert set(ensemble.models.keys()) == set(SURROGATE_TARGET_COLS)

    bench_path = Path(SURROGATE_BENCHMARK_PATH)
    assert bench_path.exists(), f"Missing benchmark report at {bench_path}"
    report = json.loads(bench_path.read_text(encoding="utf-8"))
    assert report["held_out_rows"] == int((df["split"] == "test").sum())
    assert report["speedup"] > 0.0
    assert set(report["per_target"].keys()) == set(SURROGATE_TARGET_COLS)
    assert bool(report["surrogate_enabled"]) == bool(cfg.SURROGATE_ENABLED)


@pytest.mark.verification
def test_same_seed_returns_identical_gate_passing_simpy_finalists(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Same seed produces identical finalists, all gate-passing and SimPy-verified."""
    snap = make_default_snapshot(tick=1440)
    spec = _rush_scenario("ml_seed_repro")
    ensemble = SurrogateEnsemble.load(SURROGATE_MODELS_DIR)

    # 1. Determinism & SimPy verification under surrogate screening
    monkeypatch.setattr(cfg, "SURROGATE_ENABLED", True)
    r1 = route_and_optimize(
        snap,
        spec,
        n_runs_final=20,
        base_seed=42,
        surrogate=ensemble,
    )
    r2 = route_and_optimize(
        snap,
        spec,
        n_runs_final=20,
        base_seed=42,
        surrogate=ensemble,
    )
    assert r1.path_used == "surrogate_nsga2"
    assert r1.surrogate_used is True
    assert len(r1.finalists) == 3
    for b1, b2 in zip(r1.finalists, r2.finalists):
        assert b1.scenario == b2.scenario
        assert b1.sim_result.kpis == b2.sim_result.kpis
        assert b1.sim_result.path_used == "simpy"
        assert b1.gate_result.passed is True

    # 2. Determinism under SimPy-only search mode as well
    monkeypatch.setattr(cfg, "SURROGATE_ENABLED", False)
    s1 = route_and_optimize(
        snap, spec, n_runs_final=20, base_seed=42, budget_s=OPTUNA_BUDGET_S
    )
    s2 = route_and_optimize(
        snap, spec, n_runs_final=20, base_seed=42, budget_s=OPTUNA_BUDGET_S
    )
    assert s1.path_used == "simpy_nsga2"
    assert len(s1.finalists) == 3
    for b1, b2 in zip(s1.finalists, s2.finalists):
        assert b1.scenario == b2.scenario
        assert b1.sim_result.path_used == "simpy"
        assert b1.gate_result.passed is True


@pytest.mark.verification
def test_router_e_block_never_calls_surrogate_and_e_warn_shows_d(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """When E is Block, router skips surrogate completely; when E is Warn, shows active D."""
    snap = make_default_snapshot(tick=1440)
    monkeypatch.setattr(cfg, "SURROGATE_ENABLED", True)

    class _SpySurrogate(SurrogateEnsemble):
        def __init__(self) -> None:
            pass

        def predict_one(self, scenario, ambient_offset_c):
            raise AssertionError("Surrogate must NEVER be called when chip E is Block!")

        def predict_batch(self, x_matrix):
            raise AssertionError("Surrogate must NEVER be called when chip E is Block!")

    def _forbid_load(*_args, **_kwargs):
        raise AssertionError("get_default_surrogate must NEVER run when chip E is Block!")

    monkeypatch.setattr("backend.ml.router.get_default_surrogate", _forbid_load)

    # Scenario verified out-of-envelope -> E == Block
    block_spec = ScenarioSpec(
        scenario_id="ml_e_block",
        decision_type="combined",
        asset_id=ASSET_PRS1,
        shift_hours=-12.0,
        speed_multiplier=0.80,
        batch_offset_hours=24.0,
        order_quantity_delta_pct=-50.0,
        horizon_hours=1.0,
    )
    assert evaluate_e_chip(block_spec, snap.ambient_offset_c).status == "Block"

    res_block = route_and_optimize(
        snap,
        block_spec,
        n_runs_final=20,
        surrogate=_SpySurrogate(),
    )
    assert res_block.surrogate_used is False
    assert res_block.path_used == "simpy_nsga2"
    assert res_block.surrogate_rel_err is None
    assert any("Block" in w for w in res_block.warnings)
    d_block = next(c for c in res_block.trust_result.chips if c.name == "D")
    assert d_block.status == "n/a"
    assert d_block.active is False
    assert all(b.sim_result.path_used == "simpy" for b in res_block.finalists)

    # Restore default loader and test E == Warn -> surrogate screens + re-verify + active D shown
    real_surrogate = SurrogateEnsemble.load(SURROGATE_MODELS_DIR)
    warn_spec = ScenarioSpec(
        scenario_id="ml_e_warn",
        decision_type="combined",
        asset_id=ASSET_PRS1,
        shift_hours=72.0,
        speed_multiplier=0.90,
        batch_offset_hours=24.0,
        order_quantity_delta_pct=-45.0,
        horizon_hours=168.0,
    )
    assert evaluate_e_chip(warn_spec, snap.ambient_offset_c).status == "Warn"

    res_warn = route_and_optimize(
        snap,
        warn_spec,
        n_runs_final=20,
        surrogate=real_surrogate,
    )
    assert res_warn.surrogate_used is True
    assert res_warn.path_used == "surrogate_nsga2"
    assert res_warn.surrogate_rel_err is not None
    assert any("Warn" in w for w in res_warn.warnings)
    d_warn = next(c for c in res_warn.trust_result.chips if c.name == "D")
    assert d_warn.active is True
    assert d_warn.status in ("Pass", "Warn", "Block")
    assert all(b.sim_result.path_used == "simpy" for b in res_warn.finalists)


def test_post_optimize_endpoint_within_budget_and_ledger_logged(
    tmp_path: Path,
) -> None:
    """POST /optimize works end-to-end regardless of SURROGATE_ENABLED, within budget, and logs WAL."""
    app = create_app(
        ledger_db_path=tmp_path / "ledger.db",
        work_orders_dir=tmp_path / "work_orders",
        tick_rate_hz=20.0,
        warm_start=True,
        offline_mode=True,
        start_background_ticker=False,
    )
    with TestClient(app) as client:
        req_payload = {
            "scenario": _rush_scenario("api_opt_rush").model_dump(mode="json"),
            "n_runs": N_RUNS_FINAL,
            "base_seed": 42,
        }
        resp = client.post("/optimize", json=req_payload)
        assert resp.status_code == 200
        opt = OptimizeResponse.model_validate(resp.json())
        assert len(opt.finalists) == 3
        assert opt.wall_time_ms <= PLANNER_BUDGET_S * 1000.0
        assert all(f.sim_result.path_used == "simpy" for f in opt.finalists)
        assert all(f.sim_result.n_runs == N_RUNS_FINAL for f in opt.finalists)

        # Ledger logs "optimize" cleanly and chain verifies
        ledger = client.get("/ledger").json()
        assert any(e["event_type"] == "optimize" for e in ledger["entries"])
        assert client.get("/ledger/verify").json()["verified"] is True

        # A clean gate-passing, Trust-Pass finalist can be approved directly if Pass
        passing_pass = [
            f
            for f in opt.finalists
            if f.gate_result.passed and f.trust_result.status == "Pass"
        ]
        if passing_pass:
            wo_resp = client.post(
                "/approve",
                json={
                    "scenario_id": opt.scenario_id,
                    "branch_id": passing_pass[0].branch_id,
                    "operator": "op_opt",
                    "acknowledged_warnings": False,
                },
            )
            assert wo_resp.status_code == 200
            WorkOrder.model_validate(wo_resp.json())
