"""Verification and structure tests for PlantSim, TelemetrySource, TwinState, and TwinModel."""

from __future__ import annotations

import ast
import asyncio
from pathlib import Path
import threading

import numpy as np
import pytest

from backend.config import (
    ALL_ASSETS,
    ASSET_CNC1,
    ASSET_PRS1,
    BUFFER_CAPACITY_UNITS,
    CALIBRATION_CLEAN_R_PASS_MIN_FRAC,
    INJECT_DRIFT_TEMP_BIAS_ADD_C,
    MINUTES_PER_DAY,
    PLANTSIM_SEED,
    RING_BUFFER_LENGTH,
    R_WINDOW_TICKS,
    SENSOR_SPIKE_SIGMA,
    SENSOR_STUCK_MIN_STD,
    TAG_SIGMAS,
    TWIN_PREDICT_HORIZON_TICKS,
    WARM_START_TICKS,
)
from backend.twin.http_source import HTTPSource
from backend.twin.mqtt_source import MQTTSource
from backend.twin.parameters import TwinTheta
from backend.twin.plantsim import PlantSim
from backend.twin.predict import TwinModel
from backend.twin.state import TwinState
from backend.twin.telemetry import InProcessSource


@pytest.mark.verification
def test_snapshot_isolation_across_concurrent_advancement() -> None:
    """Advancing TwinState by 100 ticks in another thread must not mutate a prior snapshot."""
    plant = PlantSim(seed=PLANTSIM_SEED)
    state = TwinState(plant=plant, warm_start=True)
    snap_before = state.snapshot()
    snap_before_copy = snap_before.model_copy(deep=True)

    errors: list[Exception] = []

    def advance_worker() -> None:
        try:
            for _ in range(100):
                state.ingest_tick_frames(plant.step_tick())
        except Exception as exc:  # pragma: no cover
            errors.append(exc)

    worker = threading.Thread(target=advance_worker)
    worker.start()
    worker.join(timeout=10.0)
    assert not errors
    assert state.tick == snap_before.tick + 100
    assert snap_before == snap_before_copy
    assert snap_before.tick == WARM_START_TICKS


@pytest.mark.verification
def test_fork_consistency_same_tick_equal_snapshots() -> None:
    """Calling snapshot() twice at the same tick produces equal immutable snapshots."""
    state = TwinState(warm_start=True)
    snap1 = state.snapshot()
    snap2 = state.snapshot()
    assert snap1 == snap2
    assert snap1 is not snap2


@pytest.mark.verification
def test_import_guard_plantsim_not_imported_by_restricted_packages() -> None:
    """Parse Python AST across sim, trust, plans, and llm to forbid twin.plantsim imports."""
    backend_dir = Path(__file__).resolve().parent.parent / "backend"
    restricted_dirs = ("sim", "trust", "plans", "llm")
    violations: list[str] = []

    for pkg in restricted_dirs:
        pkg_dir = backend_dir / pkg
        for py_file in pkg_dir.rglob("*.py"):
            tree = ast.parse(py_file.read_text(encoding="utf-8"), filename=str(py_file))
            for node in ast.walk(tree):
                if isinstance(node, ast.Import):
                    for alias in node.names:
                        if "plantsim" in alias.name:
                            violations.append(
                                f"{py_file.name}: import {alias.name}"
                            )
                elif isinstance(node, ast.ImportFrom):
                    mod = node.module or ""
                    names = [a.name for a in node.names]
                    if "plantsim" in mod or "plantsim" in names:
                        violations.append(
                            f"{py_file.name}: from {mod} import {names}"
                        )

    assert not violations, f"Forbidden PlantSim imports found: {violations}"


@pytest.mark.verification
def test_mismatch_exists_between_plantsim_and_twinmodel_over_24h() -> None:
    """With no drift, PlantSim and TwinModel predictions differ by 0.2 to 1.0 C mean over 24h."""
    plant = PlantSim(seed=PLANTSIM_SEED)
    twin = TwinModel()

    residuals_prs1: list[float] = []
    residuals_cnc1: list[float] = []
    for _ in range(MINUTES_PER_DAY):
        frames = plant.step_tick()
        preds = twin.step_from_frames(frames)
        by_asset = {f.asset_id: f for f in frames}
        t_prs_meas = by_asset[ASSET_PRS1].temperature
        t_cnc_meas = by_asset[ASSET_CNC1].temperature
        assert t_prs_meas is not None and t_cnc_meas is not None
        residuals_prs1.append(t_prs_meas - preds[ASSET_PRS1].temperature)
        residuals_cnc1.append(t_cnc_meas - preds[ASSET_CNC1].temperature)

    mean_prs1 = float(np.mean(residuals_prs1))
    mean_cnc1 = float(np.mean(residuals_cnc1))
    assert 0.2 <= mean_prs1 <= 1.0
    assert 0.2 <= mean_cnc1 <= 1.0

    # Also verify 30-tick-ahead forecast does not mutate TwinModel internal state
    before_one = twin.predict_one_step(
        ambient_temp_c=28.0,
        speeds_by_asset={a: 1.0 for a in (ASSET_CNC1, ASSET_PRS1, "CNV1")},
        advance_state=False,
    )
    horizon = twin.predict_ahead(n_steps=TWIN_PREDICT_HORIZON_TICKS)
    assert len(horizon) == TWIN_PREDICT_HORIZON_TICKS
    after_one = twin.predict_one_step(
        ambient_temp_c=28.0,
        speeds_by_asset={a: 1.0 for a in (ASSET_CNC1, ASSET_PRS1, "CNV1")},
        advance_state=False,
    )
    assert before_one == after_one


@pytest.mark.verification
def test_drift_injection_raises_temp_by_about_4c_and_preserves_theta() -> None:
    """Injecting drift raises PlantSim PRS1 temperature by ~4 C within 30 ticks without changing theta."""
    plant_clean = PlantSim(seed=PLANTSIM_SEED)
    plant_drift = PlantSim(seed=PLANTSIM_SEED)
    state = TwinState(plant=plant_drift, warm_start=True)
    plant_clean.fast_forward(WARM_START_TICKS)

    theta_before = state.theta
    plant_drift.inject_drift()

    diffs: list[float] = []
    for _ in range(R_WINDOW_TICKS):
        clean_frames = {f.asset_id: f for f in plant_clean.step_tick()}
        drift_frames_list = plant_drift.step_tick()
        state.ingest_tick_frames(drift_frames_list)
        drift_frames = {f.asset_id: f for f in drift_frames_list}
        t_clean = clean_frames[ASSET_PRS1].temperature
        t_drift = drift_frames[ASSET_PRS1].temperature
        assert t_clean is not None and t_drift is not None
        diffs.append(t_drift - t_clean)

    mean_delta = float(np.mean(diffs))
    assert abs(mean_delta - INJECT_DRIFT_TEMP_BIAS_ADD_C) <= 0.5
    assert state.theta == theta_before


@pytest.mark.verification
@pytest.mark.parametrize("fault_type", ["stuck", "dropout", "spike"])
def test_sensor_fault_injection_only_affects_selected_tag(fault_type: str) -> None:
    """Injecting stuck, dropout, or spike alters only the targeted (asset, tag)."""
    baseline = PlantSim(seed=PLANTSIM_SEED)
    faulted = PlantSim(seed=PLANTSIM_SEED)
    baseline.fast_forward(100)
    faulted.fast_forward(100)

    faulted.inject_sensor_fault(fault_type, asset_id=ASSET_PRS1, tag="temperature")  # type: ignore[arg-type]

    prs_temps_faulted: list[float | None] = []
    prs_temps_baseline: list[float | None] = []
    for _ in range(10):
        b_map = {f.asset_id: f for f in baseline.step_tick()}
        f_map = {f.asset_id: f for f in faulted.step_tick()}

        for asset_id in ALL_ASSETS:
            bf = b_map[asset_id]
            ff = f_map[asset_id]
            # Untargeted tags and untargeted assets must remain bit-for-bit identical.
            assert ff.vibration == bf.vibration
            assert ff.power_kw == bf.power_kw
            if asset_id != ASSET_PRS1:
                assert ff.temperature == bf.temperature
        prs_temps_faulted.append(f_map[ASSET_PRS1].temperature)
        prs_temps_baseline.append(b_map[ASSET_PRS1].temperature)

    if fault_type == "stuck":
        non_null = [v for v in prs_temps_faulted if v is not None]
        assert len(non_null) == 10
        assert len(set(non_null)) == 1
        assert float(np.std(non_null)) < SENSOR_STUCK_MIN_STD
    elif fault_type == "dropout":
        assert all(v is None for v in prs_temps_faulted)
    elif fault_type == "spike":
        t_f0 = prs_temps_faulted[0]
        t_b0 = prs_temps_baseline[0]
        assert t_f0 is not None and t_b0 is not None
        assert (t_f0 - t_b0) > SENSOR_SPIKE_SIGMA * TAG_SIGMAS["PRS1_temp_c"]
        # Subsequent ticks return to normal
        assert prs_temps_faulted[1:] == prs_temps_baseline[1:]


@pytest.mark.verification
def test_ring_buffer_keeps_1440_ticks_and_drops_oldest() -> None:
    """Ring buffer stores at most RING_BUFFER_LENGTH (1,440) ticks and evicts oldest."""
    plant = PlantSim(seed=PLANTSIM_SEED)
    state = TwinState(plant=plant, warm_start=True)

    buf = state.get_ring_buffer(ASSET_PRS1, "temperature")
    assert len(buf) == RING_BUFFER_LENGTH
    assert buf[0].tick == 0
    assert buf[-1].tick == WARM_START_TICKS - 1

    extra_ticks = 25
    for _ in range(extra_ticks):
        state.ingest_tick_frames(plant.step_tick())

    buf_after = state.get_ring_buffer(ASSET_PRS1, "temperature")
    assert len(buf_after) == RING_BUFFER_LENGTH
    assert buf_after[0].tick == extra_ticks
    assert buf_after[-1].tick == WARM_START_TICKS + extra_ticks - 1
    assert [sample.tick for sample in buf_after] == list(
        range(extra_ticks, WARM_START_TICKS + extra_ticks)
    )


@pytest.mark.verification
def test_telemetry_noise_is_seeded_and_reproducible() -> None:
    """PlantSim and InProcessSource produce identical streams for identical seeds."""
    p1 = PlantSim(seed=777)
    p2 = PlantSim(seed=777)

    async def collect(plant: PlantSim) -> list:
        src = InProcessSource(plant, ticks_per_second=0.0, max_ticks=25)
        return [frame async for frame in src]

    frames1 = asyncio.run(collect(p1))
    frames2 = asyncio.run(collect(p2))
    assert frames1 == frames2
    assert len(frames1) == 25 * len(ALL_ASSETS)

    # Verify queue length stays bounded in physical buffer range [0, 20]
    assert all(0 <= f.queue_length <= BUFFER_CAPACITY_UNITS for f in frames1)

    # Verify placeholder adapters explicitly raise NotImplementedError
    async def check_todo_adapters() -> None:
        with pytest.raises(NotImplementedError):
            async for _ in MQTTSource("mqtt://localhost", "twin/telemetry"):
                pass
        with pytest.raises(NotImplementedError):
            async for _ in HTTPSource("http://localhost:8000/telemetry"):
                pass

    asyncio.run(check_todo_adapters())


@pytest.mark.verification
def test_twinmodel_uses_theta_and_never_reads_plantsim() -> None:
    """TwinModel predictions respond directly to theta without touching PlantSim."""
    t_default = TwinModel(theta=TwinTheta(1.0, 0.0, 1.0))
    t_biased = TwinModel(theta=TwinTheta(1.5, 3.0, 1.0))
    traj_a = t_default.predict_ahead(n_steps=10)
    traj_b = t_biased.predict_ahead(n_steps=10)
    assert (
        traj_b[-1][ASSET_PRS1].temperature - traj_a[-1][ASSET_PRS1].temperature
    ) >= 2.5


@pytest.mark.calibration
def test_calibration_target_8_clean_24h_r_stays_pass() -> None:
    """Target 8: With hidden mismatch and no drift, R stays Pass >=95% over 24h."""
    plant = PlantSim(seed=PLANTSIM_SEED)
    state = TwinState(plant=plant, warm_start=True)

    pass_ticks = 0
    for _ in range(MINUTES_PER_DAY):
        state.ingest_tick_frames(plant.step_tick())
        chip = state.latest_r_chip
        assert chip is not None
        if chip.status == "Pass":
            pass_ticks += 1

    pass_frac = pass_ticks / float(MINUTES_PER_DAY)
    assert pass_frac >= CALIBRATION_CLEAN_R_PASS_MIN_FRAC, (
        f"Clean 24h R Pass fraction {pass_frac:.4f} < {CALIBRATION_CLEAN_R_PASS_MIN_FRAC:.2f}"
    )
    assert not state.drift_flag
