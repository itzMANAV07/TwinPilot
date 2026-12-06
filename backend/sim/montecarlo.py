"""Monte Carlo simulation runner with CRN and persistent process pool."""

from __future__ import annotations

import atexit
from concurrent.futures import ProcessPoolExecutor
import math
import os
import threading
from typing import Any, Callable

for _blas_var in (
    "OPENBLAS_NUM_THREADS",
    "OMP_NUM_THREADS",
    "MKL_NUM_THREADS",
    "NUMEXPR_NUM_THREADS",
):
    os.environ.setdefault(_blas_var, "1")

import numpy as np

from backend.config import (
    DEFAULT_MASTER_SEED,
    N_RUNS_FINAL,
    PERCENTILE_P10,
    PERCENTILE_P50,
    PERCENTILE_P90,
    WILSON_Z_95,
)
from backend.schemas import (
    KPIBand,
    ProbabilityKPI,
    ScenarioSpec,
    SimKPIs,
    SimResult,
    TwinSnapshot,
)
from backend.sim.cell import (
    CellSimOptions,
    EpisodeResult,
    run_cell_episode,
    spawn_run_streams,
)
from backend.twin.parameters import TwinTheta, theta_from_snapshot

_POOL_LOCK = threading.Lock()
_POOL: ProcessPoolExecutor | None = None
_POOL_WORKERS: int | None = None


def _init_worker_env() -> None:
    """Force single-threaded BLAS in worker processes to prevent OpenBLAS OOM/thrashing."""
    for var in (
        "OPENBLAS_NUM_THREADS",
        "OMP_NUM_THREADS",
        "MKL_NUM_THREADS",
        "NUMEXPR_NUM_THREADS",
    ):
        os.environ[var] = "1"


def _noop_warmup() -> int:
    """Lightweight worker initializer for warming the persistent process pool."""
    return 1


def create_pool(
    max_workers: int | None = None, *, warm: bool = True
) -> ProcessPoolExecutor:
    """Create (or return) the single persistent ProcessPoolExecutor for Monte Carlo."""
    global _POOL, _POOL_WORKERS
    with _POOL_LOCK:
        if _POOL is None:
            configured_workers = os.environ.get("TP_MC_WORKERS")
            try:
                default_workers = int(configured_workers) if configured_workers else (os.cpu_count() or 1)
            except ValueError:
                default_workers = os.cpu_count() or 1
            workers = max(1, max_workers or default_workers)
            _POOL = ProcessPoolExecutor(
                max_workers=workers, initializer=_init_worker_env
            )
            _POOL_WORKERS = workers
            if warm:
                list(_POOL.map(_noop_warmup_wrapper, range(workers)))
        return _POOL


def _noop_warmup_wrapper(_idx: int) -> int:
    """Top-level picklable wrapper used to warm worker processes."""
    return _noop_warmup()


def shutdown_pool() -> None:
    """Shutdown and clear the persistent ProcessPoolExecutor if active."""
    global _POOL, _POOL_WORKERS
    with _POOL_LOCK:
        if _POOL is not None:
            _POOL.shutdown(wait=True)
            _POOL = None
            _POOL_WORKERS = None


atexit.register(shutdown_pool)


def wilson_interval(
    successes: int, total: int, z: float = WILSON_Z_95
) -> ProbabilityKPI:
    """Compute a point-estimate probability and its 95% Wilson score interval."""
    if total <= 0:
        return ProbabilityKPI(value=0.0, wilson_low=0.0, wilson_high=0.0)
    n = float(total)
    p = min(1.0, max(0.0, float(successes) / n))
    z2 = z * z
    denom = 1.0 + z2 / n
    center = (p + z2 / (2.0 * n)) / denom
    half = (z / denom) * math.sqrt((p * (1.0 - p) / n) + (z2 / (4.0 * n * n)))
    return ProbabilityKPI(
        value=p,
        wilson_low=max(0.0, center - half),
        wilson_high=min(1.0, center + half),
    )


def _kpi_band(values: list[float]) -> KPIBand:
    """Compute P10, P50, P90 quantiles over an episode metric vector."""
    arr = np.asarray(values, dtype=np.float64)
    p10, p50, p90 = np.percentile(
        arr, [PERCENTILE_P10, PERCENTILE_P50, PERCENTILE_P90]
    )
    return KPIBand(p10=float(p10), p50=float(p50), p90=float(p90))


def _check_consistency(episodes: list[EpisodeResult]) -> tuple[bool, list[str]]:
    """Run SPEC hard consistency checks across simulated episodes."""
    errors: list[str] = []
    for idx, ep in enumerate(episodes):
        if ep.completion_time_hours < 0.0 or ep.unplanned_downtime_hours < 0.0:
            errors.append(f"run {idx}: negative time detected")
        if ep.energy_kwh < 0.0 or ep.energy_cost < 0.0:
            errors.append(f"run {idx}: negative energy or cost detected")
        if ep.units_completed_horizon > ep.units_started:
            errors.append(
                f"run {idx}: completed {ep.units_completed_horizon} > started {ep.units_started}"
            )
    return (len(errors) == 0, errors)


def _run_episode_task(
    payload: tuple[
        dict[str, Any],
        dict[str, Any],
        TwinTheta,
        int,
        int,
        CellSimOptions,
    ],
) -> EpisodeResult:
    """Top-level picklable worker executing a single CRN-seeded episode."""
    snap_dict, scen_dict, theta, base_seed, run_idx, opts = payload
    snapshot = TwinSnapshot.model_validate(snap_dict)
    scenario = ScenarioSpec.model_validate(scen_dict)
    streams = spawn_run_streams(base_seed, run_idx)
    return run_cell_episode(
        snapshot=snapshot,
        scenario=scenario,
        theta=theta,
        streams=streams,
        options=opts,
    )


def _aggregate_episodes(
    snapshot: TwinSnapshot,
    scenario: ScenarioSpec,
    episodes: list[EpisodeResult],
    n_runs: int,
    base_seed: int,
) -> SimResult:
    """Aggregate raw episode outputs into a validated SimResult."""
    consistency_passed, consistency_errors = _check_consistency(episodes)
    on_time_count = sum(1 for ep in episodes if ep.on_time)
    breakdown_count = sum(1 for ep in episodes if ep.critical_breakdown)

    kpis = SimKPIs(
        units_completed=_kpi_band(
            [float(ep.units_completed_by_due) for ep in episodes]
        ),
        on_time_probability=wilson_interval(on_time_count, n_runs),
        energy_cost=_kpi_band([ep.energy_cost for ep in episodes]),
        energy_kwh=_kpi_band([ep.energy_kwh for ep in episodes]),
        breakdown_probability=wilson_interval(breakdown_count, n_runs),
        unplanned_downtime_hours=_kpi_band(
            [ep.unplanned_downtime_hours for ep in episodes]
        ),
    )

    return SimResult(
        scenario_id=scenario.scenario_id,
        snapshot_tick=snapshot.tick,
        seed_set_id=f"seed_{base_seed}_n{n_runs}",
        path_used="simpy",
        n_runs=n_runs,
        horizon_hours=scenario.horizon_hours,
        kpis=kpis,
        wall_time_ms=0.0,
        consistency_passed=consistency_passed,
        consistency_errors=consistency_errors,
    )


def run_branch_with_episodes(
    snapshot: TwinSnapshot,
    scenario: ScenarioSpec,
    n_runs: int = N_RUNS_FINAL,
    base_seed: int = DEFAULT_MASTER_SEED,
    *,
    theta: TwinTheta | None = None,
    use_pool: bool = True,
    options: CellSimOptions | None = None,
) -> tuple[SimResult, list[EpisodeResult]]:
    """Run N Monte Carlo episodes with CRN and return both SimResult and raw episodes."""
    active_theta = theta if theta is not None else theta_from_snapshot(snapshot)
    opts = options if options is not None else CellSimOptions()
    snap_dict = snapshot.model_dump(mode="python")
    scen_dict = scenario.model_dump(mode="python")

    tasks = [
        (snap_dict, scen_dict, active_theta, base_seed, idx, opts)
        for idx in range(n_runs)
    ]

    if use_pool and n_runs > 1:
        pool = create_pool()
        episodes = list(pool.map(_run_episode_task, tasks, chunksize=max(1, n_runs // (_POOL_WORKERS or 4))))
    else:
        episodes = [_run_episode_task(task) for task in tasks]

    result = _aggregate_episodes(snapshot, scenario, episodes, n_runs, base_seed)
    return result, episodes


def run_branch(
    snapshot: TwinSnapshot,
    scenario: ScenarioSpec,
    n_runs: int = N_RUNS_FINAL,
    base_seed: int = DEFAULT_MASTER_SEED,
    *,
    theta: TwinTheta | None = None,
    use_pool: bool = True,
    options: CellSimOptions | None = None,
) -> SimResult:
    """Run N Monte Carlo SimPy episodes with CRN from an immutable snapshot."""
    result, _ = run_branch_with_episodes(
        snapshot=snapshot,
        scenario=scenario,
        n_runs=n_runs,
        base_seed=base_seed,
        theta=theta,
        use_pool=use_pool,
        options=options,
    )
    return result


def run_branches_batch(
    snapshot: TwinSnapshot,
    branch_specs: list[tuple[ScenarioSpec, int]],
    base_seed: int = DEFAULT_MASTER_SEED,
    *,
    theta: TwinTheta | None = None,
    use_pool: bool = True,
    options: CellSimOptions | None = None,
    progress_cb: Callable[[int, int], None] | None = None,
) -> list[SimResult]:
    """Execute multiple branches across the shared persistent process pool."""
    if not branch_specs:
        return []
    active_theta = theta if theta is not None else theta_from_snapshot(snapshot)
    opts = options if options is not None else CellSimOptions()
    snap_dict = snapshot.model_dump(mode="python")

    all_tasks: list[
        tuple[dict[str, Any], dict[str, Any], TwinTheta, int, int, CellSimOptions]
    ] = []
    slices: list[tuple[ScenarioSpec, int, int, int]] = []
    offset = 0
    for scenario, n_runs in branch_specs:
        scen_dict = scenario.model_dump(mode="python")
        for idx in range(n_runs):
            all_tasks.append((snap_dict, scen_dict, active_theta, base_seed, idx, opts))
        slices.append((scenario, n_runs, offset, offset + n_runs))
        offset += n_runs

    completed = 0
    if use_pool and len(all_tasks) > 1:
        pool = create_pool()
        all_episodes = []
        for episode in pool.map(_run_episode_task, all_tasks, chunksize=5):
            all_episodes.append(episode)
            completed += 1
            if progress_cb is not None and (completed % 5 == 0 or completed == len(all_tasks)):
                progress_cb(completed, len(all_tasks))
    else:
        all_episodes = []
        for task in all_tasks:
            all_episodes.append(_run_episode_task(task))
            completed += 1
            if progress_cb is not None and (completed % 5 == 0 or completed == len(all_tasks)):
                progress_cb(completed, len(all_tasks))

    results: list[SimResult] = []
    for scenario, n_runs, start, end in slices:
        results.append(
            _aggregate_episodes(
                snapshot, scenario, all_episodes[start:end], n_runs, base_seed
            )
        )
    return results
