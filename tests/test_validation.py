"""Verification tests for the Step 10 measured validation suite and artifacts."""

from __future__ import annotations

from pathlib import Path

from fastapi.testclient import TestClient
import pytest

from backend.api.app import create_app
from backend.api.validation import load_validation_results
from backend.config import (
    DEFAULT_MASTER_SEED,
    PLANTSIM_SEED,
    VALIDATION_DOCS_PATH,
    VALIDATION_RESULTS_PATH,
)
from backend.schemas import ValidationResults
from backend.twin.plantsim import PlantSim
from scripts.run_validation import (
    _build_20_disruption_scenarios,
    _build_30_fidelity_scenarios,
    _has_live_llm_key,
    _measure_nl_and_safety,
)

PROJECT_ROOT = Path(__file__).resolve().parent.parent

REQUIRED_SECTIONS = {
    "verification",
    "monte_carlo_convergence",
    "model_mismatch_fidelity",
    "interval_coverage",
    "latency",
    "nl_accuracy",
    "safety_and_guard",
    "decision_ablation",
    "trust_timing",
    "recalibration",
    "runtime_profile",
}


@pytest.mark.verification
def test_validation_results_and_markdown_complete() -> None:
    """Assert data/validation_results.json and docs/VALIDATION.md match schema and measured constraints."""
    json_path = PROJECT_ROOT / VALIDATION_RESULTS_PATH
    md_path = PROJECT_ROOT / VALIDATION_DOCS_PATH
    assert json_path.exists(), f"Missing generated file: {json_path}"
    assert md_path.exists(), f"Missing generated report: {md_path}"

    loaded = load_validation_results(json_path)
    assert loaded is not None
    assert len(loaded.checks) >= 6
    assert all(chk.passed for chk in loaded.checks)

    assert REQUIRED_SECTIONS.issubset(loaded.sections.keys())
    for sec_name in REQUIRED_SECTIONS:
        sec = loaded.sections[sec_name]
        assert {"method", "n", "seed", "measured"}.issubset(sec.keys()), sec_name

    # 1. Verification
    ver_m = loaded.sections["verification"]["measured"]
    assert ver_m["all_passed"] is True
    assert ver_m["failed"] == 0
    assert ver_m["passed"] > 0

    # 2. Monte Carlo convergence
    conv_m = loaded.sections["monte_carlo_convergence"]["measured"]
    assert conv_m["sample_counts"] == [50, 100, 250, 500]
    assert len(conv_m["scenarios"]) == 5

    # 3. Model-mismatch fidelity (no MAPE, >= 5 reliability bins, simulation vs simulation)
    fid_m = loaded.sections["model_mismatch_fidelity"]["measured"]
    assert "mape" not in " ".join(fid_m.keys()).lower()
    assert len(fid_m["reliability_table_on_time"]) >= 5
    assert len(fid_m["reliability_table_breakdown"]) >= 5
    assert "simulation versus simulation" in fid_m["simulation_vs_simulation_note"].lower()
    assert 0.0 <= float(fid_m["brier_score"]["on_time_probability_single_30"]) <= 1.0

    # 4. Nominal 80% interval coverage
    cov_m = loaded.sections["interval_coverage"]["measured"]
    assert cov_m["nominal_interval_pct"] == 80
    assert 0.0 <= float(cov_m["overall_pooled_1500_coverage_pct"]) <= 100.0

    # 5. Latency
    lat_m = loaded.sections["latency"]["measured"]
    assert float(lat_m["cold_pool"]["p50_ms"]) > 0.0
    assert float(lat_m["warm_pool"]["p95_ms"]) > 0.0
    assert lat_m["warm_pool"]["within_budget_p95"] is True

    # 6. NL accuracy ("not measured" when no key set)
    nl_m = loaded.sections["nl_accuracy"]["measured"]
    has_key, _ = _has_live_llm_key()
    if not has_key:
        assert nl_m["llm_provider_accuracy"] == "not measured"

    # 8. Decision ablation
    abl_m = loaded.sections["decision_ablation"]["measured"]
    assert abl_m["scenarios_count"] == 20
    assert abl_m["eval_runs_per_policy_scenario"] == 100
    assert set(abl_m["policies"].keys()) == {
        "baseline",
        "naive_heuristic",
        "twinpilot_no_trust_gate",
        "twinpilot_full",
    }

    # 9-10. Trust timing & recalibration
    tim_m = loaded.sections["trust_timing"]["measured"]
    assert [row["drift_temp_add_c"] for row in tim_m["by_magnitude"]] == [0.0, 0.5, 1.0, 2.0, 4.0]
    rec_m = loaded.sections["recalibration"]["measured"]
    assert len(rec_m["by_magnitude"]) == 5

    # Limitations & Markdown content
    lim_joined = " ".join(loaded.limitations).lower()
    assert "synthetic" in lim_joined
    assert "simulation-versus-simulation" in lim_joined or "simulation vs simulation" in lim_joined
    assert "calibration targets are design constraints" in lim_joined

    md_text = md_path.read_text(encoding="utf-8")
    assert "## Limitations & Scope" in md_text
    assert "## 8. Decision Ablation" in md_text
    assert "## 9. Trust Timing & 10. Recalibration" in md_text


@pytest.mark.verification
def test_validation_api_endpoint_serves_generated_sections(tmp_path: Path) -> None:
    """Ensure GET /validation/results serves the measured sections and limitations from disk."""
    expected = load_validation_results(PROJECT_ROOT / VALIDATION_RESULTS_PATH)
    assert expected is not None

    app = create_app(
        ledger_db_path=tmp_path / "ledger.db",
        work_orders_dir=tmp_path / "wo",
        start_background_ticker=False,
    )
    with TestClient(app) as client:
        resp = client.get("/validation/results")
        assert resp.status_code == 200
        served = ValidationResults.model_validate(resp.json())
        assert served.sections == expected.sections
        assert served.limitations == expected.limitations


@pytest.mark.verification
def test_validation_deterministic_repeatability(monkeypatch: pytest.MonkeyPatch) -> None:
    """Confirm deterministic scenario builders, NL/safety eval, and PlantSim steps match identically."""
    # Live-provider accuracy is intentionally variable and should not be part of
    # the deterministic offline repeatability check.
    monkeypatch.setattr(
        "scripts.run_validation._has_live_llm_key", lambda: (False, "")
    )
    nl_a, saf_a, ng_v_a, ng_i_a = _measure_nl_and_safety()
    nl_b, saf_b, ng_v_b, ng_i_b = _measure_nl_and_safety()
    assert nl_a == nl_b
    assert saf_a == saf_b
    assert ng_v_a == ng_v_b
    assert ng_i_a == ng_i_b

    scens_a = _build_30_fidelity_scenarios(DEFAULT_MASTER_SEED + 300)
    scens_b = _build_30_fidelity_scenarios(DEFAULT_MASTER_SEED + 300)
    assert scens_a == scens_b

    dis_a = _build_20_disruption_scenarios(DEFAULT_MASTER_SEED + 500)
    dis_b = _build_20_disruption_scenarios(DEFAULT_MASTER_SEED + 500)
    assert dis_a == dis_b

    p1 = PlantSim(seed=PLANTSIM_SEED)
    p2 = PlantSim(seed=PLANTSIM_SEED)
    assert p1.fast_forward(60) == p2.fast_forward(60)
