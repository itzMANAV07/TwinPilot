"""Latency benchmark for TwinPilot's full planner workload and 3x50 reference."""

from __future__ import annotations

from pathlib import Path
import sys
import time

import numpy as np

PROJECT_ROOT = Path(__file__).resolve().parent.parent
if str(PROJECT_ROOT) not in sys.path:
    sys.path.insert(0, str(PROJECT_ROOT))

from backend.config import (  # noqa: E402
    ASSET_PRS1,
    BENCHMARK_REF_BRANCHES,
    BENCHMARK_REF_RUNS_PER_BRANCH,
    BENCHMARK_REPEATS,
    CANDIDATE_GRID,
    CANDIDATE_GRID_SIZE_FULL,
    DEFAULT_HORIZON_HOURS,
    DEFAULT_MASTER_SEED,
    DEGRADATION_LADDER,
    MAX_VERIFIED_FINALISTS,
    N_RUNS_FINAL,
    N_RUNS_SCREENING,
    PERCENTILE_P50,
    PERCENTILE_P95,
    PLANNER_BUDGET_S,
    PLANNER_HEADLINE_BRANCHES,
)
from backend.schemas import ScenarioSpec, TwinSnapshot  # noqa: E402
from backend.sim.montecarlo import (  # noqa: E402
    create_pool,
    run_branches_batch,
    shutdown_pool,
)
from backend.twin.parameters import make_default_snapshot  # noqa: E402


def _build_planner_specs(
    horizon_hours: float,
    screening_n: int,
    final_n: int,
    grid_size: int,
) -> list[tuple[ScenarioSpec, int]]:
    """Construct the full planner workload: 2 headline + G screening + 4 finalists."""
    baseline = ScenarioSpec(
        scenario_id="bench_baseline",
        decision_type="speed_change",
        asset_id=ASSET_PRS1,
        shift_hours=0.0,
        speed_multiplier=1.0,
        batch_offset_hours=0.0,
        order_quantity_delta_pct=25.0,
        horizon_hours=horizon_hours,
    )
    operator = ScenarioSpec(
        scenario_id="bench_operator",
        decision_type="combined",
        asset_id=ASSET_PRS1,
        shift_hours=36.0,
        speed_multiplier=1.15,
        batch_offset_hours=0.0,
        order_quantity_delta_pct=25.0,
        horizon_hours=horizon_hours,
    )
    candidates = [
        ScenarioSpec(
            scenario_id=f"bench_cand_{pt.candidate_id}",
            decision_type="combined",
            asset_id=ASSET_PRS1,
            shift_hours=pt.shift_hours,
            speed_multiplier=pt.speed_multiplier,
            batch_offset_hours=pt.batch_offset_hours,
            order_quantity_delta_pct=25.0,
            horizon_hours=horizon_hours,
        )
        for pt in CANDIDATE_GRID[:grid_size]
    ]
    finalists = [
        cand.model_copy(update={"scenario_id": f"bench_fin_{idx}"})
        for idx, cand in enumerate(candidates[:MAX_VERIFIED_FINALISTS])
    ]

    workload: list[tuple[ScenarioSpec, int]] = [
        (baseline, final_n),
        (operator, final_n),
    ]
    workload.extend((cand, screening_n) for cand in candidates)
    workload.extend((fin, final_n) for fin in finalists)
    return workload


def _time_workload(
    snapshot: TwinSnapshot, workload: list[tuple[ScenarioSpec, int]]
) -> float:
    """Measure wall-clock seconds to run a batch workload on the active pool."""
    t0 = time.perf_counter()
    run_branches_batch(snapshot, workload, base_seed=DEFAULT_MASTER_SEED, use_pool=True)
    return time.perf_counter() - t0


def run_benchmark() -> None:
    """Run cold-pool, warm-pool 10-repeat planner benchmark, 3x50 ref, and ladder check."""
    snapshot = make_default_snapshot()

    screening_n = N_RUNS_SCREENING
    final_n = N_RUNS_FINAL
    horizon_hours = DEFAULT_HORIZON_HOURS
    grid_size = CANDIDATE_GRID_SIZE_FULL

    workload = _build_planner_specs(horizon_hours, screening_n, final_n, grid_size)
    total_runs = sum(n for _, n in workload)
    print(
        "Planner workload breakdown: "
        f"{PLANNER_HEADLINE_BRANCHES}x{final_n} + "
        f"{grid_size}x{screening_n} + "
        f"{MAX_VERIFIED_FINALISTS}x{final_n} = {total_runs} runs "
        f"(horizon={horizon_hours}h)"
    )

    # 1. Cold-pool measurement (includes worker spawn + workload)
    shutdown_pool()
    t_cold_start = time.perf_counter()
    create_pool(warm=False)
    run_branches_batch(snapshot, workload, base_seed=DEFAULT_MASTER_SEED, use_pool=True)
    cold_s = time.perf_counter() - t_cold_start
    print(f"Cold pool ({total_runs} runs): {cold_s:.3f}s")

    # 2. Warm-pool 10 repeats
    warm_times = [_time_workload(snapshot, workload) for _ in range(BENCHMARK_REPEATS)]
    p50_s = float(np.percentile(warm_times, PERCENTILE_P50))
    p95_s = float(np.percentile(warm_times, PERCENTILE_P95))
    print(
        f"Warm pool ({BENCHMARK_REPEATS} repeats, {total_runs} runs each): "
        f"P50={p50_s:.3f}s, P95={p95_s:.3f}s (budget={PLANNER_BUDGET_S:.3f}s)"
    )

    # 3. Reference 3 x 50 workload on warm pool
    ref_specs = [
        (workload[0][0], BENCHMARK_REF_RUNS_PER_BRANCH),
        (workload[1][0], BENCHMARK_REF_RUNS_PER_BRANCH),
        (workload[2][0], BENCHMARK_REF_RUNS_PER_BRANCH),
    ]
    ref_runs = BENCHMARK_REF_BRANCHES * BENCHMARK_REF_RUNS_PER_BRANCH
    ref_s = _time_workload(snapshot, ref_specs)
    print(
        f"Reference {BENCHMARK_REF_BRANCHES}x{BENCHMARK_REF_RUNS_PER_BRANCH} "
        f"({ref_runs} runs, warm pool): {ref_s:.3f}s"
    )

    # 4. Degradation ladder check (SPEC 3.9)
    applied_steps: list[str] = []
    current_p95 = p95_s
    for step in DEGRADATION_LADDER:
        if current_p95 <= PLANNER_BUDGET_S:
            break
        if step.parameter == "screening_n":
            screening_n = int(step.to_value)
        elif step.parameter == "final_n":
            final_n = int(step.to_value)
        elif step.parameter == "horizon_hours":
            horizon_hours = float(step.to_value)
        elif step.parameter == "candidate_grid_size":
            grid_size = int(step.to_value)

        applied_steps.append(
            f"step {step.step_order}: {step.parameter} {step.from_value} -> {step.to_value}"
        )
        degraded_workload = _build_planner_specs(
            horizon_hours, screening_n, final_n, grid_size
        )
        degraded_runs = sum(n for _, n in degraded_workload)
        degraded_times = [
            _time_workload(snapshot, degraded_workload)
            for _ in range(BENCHMARK_REPEATS)
        ]
        degraded_p50 = float(np.percentile(degraded_times, PERCENTILE_P50))
        current_p95 = float(np.percentile(degraded_times, PERCENTILE_P95))
        print(
            f"Degradation {applied_steps[-1]} ({degraded_runs} runs): "
            f"P50={degraded_p50:.3f}s, P95={current_p95:.3f}s"
        )

    if not applied_steps:
        print("Degradation ladder: none needed (warm P95 within PLANNER_BUDGET_S).")
    elif current_p95 <= PLANNER_BUDGET_S:
        print(f"Degradation ladder resolved within budget using: {applied_steps}")
    else:
        print(
            f"WARNING: P95={current_p95:.3f}s still exceeds budget={PLANNER_BUDGET_S:.3f}s "
            f"after all ladder steps: {applied_steps}"
        )

    shutdown_pool()


if __name__ == "__main__":
    run_benchmark()
