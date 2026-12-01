"""Step 1 smoke, schema validation, config integrity, and export checks."""

from __future__ import annotations

import importlib
import json
from pathlib import Path
import re

import pytest
from pydantic import ValidationError

from scripts.export_schemas import export_schemas


@pytest.mark.verification
def test_imports_all_packages() -> None:
    """Smoke test confirming every skeleton module and dependency imports cleanly."""
    modules = [
        "backend",
        "backend.config",
        "backend.schemas",
        "backend.twin",
        "backend.sim",
        "backend.trust",
        "backend.plans",
        "backend.ml",
        "backend.llm",
        "backend.api",
        "scripts",
        "scripts.export_schemas",
        "simpy",
        "numpy",
        "scipy",
        "pandas",
        "sklearn",
        "xgboost",
        "optuna",
        "fastapi",
        "uvicorn",
        "pydantic",
        "httpx",
    ]
    for mod_name in modules:
        mod = importlib.import_module(mod_name)
        assert mod is not None


@pytest.mark.verification
def test_valid_scenario_spec_passes() -> None:
    """Valid ScenarioSpec matching SPEC.md section 8 example passes validation."""
    from backend.schemas import ScenarioSpec

    spec = ScenarioSpec(
        scenario_id="s_001",
        decision_type="combined",
        asset_id="PRS1",
        shift_hours=36.0,
        speed_multiplier=1.15,
        batch_offset_hours=0.0,
        order_quantity_delta_pct=25.0,
        horizon_hours=72.0,
        source_text="Delay Press maintenance 36 hours and run 15% faster for the rush order",
    )
    assert spec.asset_id == "PRS1"
    assert spec.speed_multiplier == 1.15


@pytest.mark.verification
def test_scenario_spec_rejects_invalid_speed() -> None:
    """Speed multiplier 3.0 must be rejected with a clear validation message."""
    from backend.schemas import ScenarioSpec

    with pytest.raises(ValidationError) as exc_info:
        ScenarioSpec(
            scenario_id="s_bad_speed",
            decision_type="speed_change",
            asset_id="PRS1",
            speed_multiplier=3.0,
        )
    assert "speed_multiplier" in str(exc_info.value)


@pytest.mark.verification
def test_scenario_spec_rejects_negative_horizon() -> None:
    """Negative horizon_hours must be rejected with a clear validation message."""
    from backend.schemas import ScenarioSpec

    with pytest.raises(ValidationError) as exc_info:
        ScenarioSpec(
            scenario_id="s_bad_horizon",
            decision_type="speed_change",
            asset_id="PRS1",
            horizon_hours=-10.0,
        )
    assert "horizon_hours" in str(exc_info.value)


@pytest.mark.verification
def test_scenario_spec_rejects_unknown_decision_type() -> None:
    """Unknown decision_type must be rejected by Pydantic validation."""
    from backend.schemas import ScenarioSpec

    with pytest.raises(ValidationError) as exc_info:
        ScenarioSpec(
            scenario_id="s_bad_decision",
            decision_type="overclock_forever",  # type: ignore[arg-type]
            asset_id="PRS1",
        )
    assert "decision_type" in str(exc_info.value)


@pytest.mark.verification
def test_config_constants_commented_assumption() -> None:
    """Every constant assignment in backend/config.py must carry an 'assumption' comment."""
    config_path = Path(__file__).resolve().parent.parent / "backend" / "config.py"
    lines = config_path.read_text(encoding="utf-8").splitlines()
    top_level_const = re.compile(r"^[A-Z][A-Z0-9_]*\s*(?::[^=]+)?=\s*(.+)$")

    missing_comment: list[str] = []
    for idx, line in enumerate(lines):
        match = top_level_const.match(line)
        if not match:
            continue
        # Multi-line containers/tuples carry '# assumption' on their closing line or elements.
        rhs = match.group(1).strip()
        if rhs.endswith(("(", "[", "{")):
            block_end = idx
            while block_end < len(lines) and not lines[block_end].strip().startswith((")", "]", "}")):
                block_end += 1
            block_text = "\n".join(lines[idx : block_end + 1])
            if "assumption" not in block_text:
                missing_comment.append(f"line {idx + 1}: {line}")
        else:
            if "assumption" not in line:
                missing_comment.append(f"line {idx + 1}: {line}")

    assert not missing_comment, f"Constants missing 'assumption' comment: {missing_comment}"


@pytest.mark.verification
def test_export_schemas_writes_valid_json(tmp_path: Path) -> None:
    """export_schemas produces valid JSON containing all Step 1 data contracts."""
    out_file = tmp_path / "schemas.json"
    export_schemas(out_file)
    data = json.loads(out_file.read_text(encoding="utf-8"))

    expected_models = {
        "ScenarioSpec",
        "TwinSnapshot",
        "KPIBand",
        "ProbabilityKPI",
        "SimResult",
        "GateResult",
        "SensorHealth",
        "TrustChip",
        "TrustResult",
        "Deltas",
        "Counterfactual",
        "BranchResult",
        "RunResponse",
        "ProgressResponse",
        "ApproveRequest",
        "WorkOrder",
        "LedgerEntry",
        "CompileResponse",
        "RunRequest",
        "ResidualPoint",
        "ValidationResults",
    }
    assert expected_models.issubset(set(data["models"].keys()))
    assert "ShockName" in data["enums"]
    assert set(data["enums"]["ShockName"]) == {
        "rush_order",
        "peak_tariff",
        "inject_drift",
        "sensor_fault",
    }
