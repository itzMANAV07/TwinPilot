"""Benchmark trained XGBoost surrogates against held-out SimPy ground truth."""

from __future__ import annotations

import argparse
import json
from pathlib import Path
import re
import sys
import time
from typing import Any

import numpy as np
import pandas as pd

PROJECT_ROOT = Path(__file__).resolve().parent.parent
if str(PROJECT_ROOT) not in sys.path:
    sys.path.insert(0, str(PROJECT_ROOT))

from backend.config import (  # noqa: E402
    ASSET_PRS1,
    DEFAULT_MASTER_SEED,
    SURROGATE_BENCHMARK_PATH,
    SURROGATE_BENCHMARK_SAMPLE_SIZE,
    SURROGATE_DATASET_PATH,
    SURROGATE_MODELS_DIR,
    SURROGATE_NEAR_ZERO_TARGET_TOL,
    SURROGATE_REL_ERR_MAX,
    SURROGATE_RUNS_PER_POINT,
    SURROGATE_SPEEDUP_MIN,
)
from backend.ml.dataset import SURROGATE_FEATURE_COLS, SURROGATE_TARGET_COLS  # noqa: E402
from backend.ml.surrogate import SurrogateEnsemble  # noqa: E402
from backend.schemas import ScenarioSpec  # noqa: E402
from backend.sim.cell import CellSimOptions  # noqa: E402
from backend.sim.montecarlo import (  # noqa: E402
    _aggregate_episodes,
    _run_episode_task,
    create_pool,
    shutdown_pool,
)
from backend.twin.parameters import make_default_snapshot, theta_from_snapshot  # noqa: E402


def _update_config_flag(enabled: bool, config_path: Path) -> None:
    """Update SURROGATE_ENABLED constant in backend/config.py cleanly."""
    text = config_path.read_text(encoding="utf-8")
    replacement = f"SURROGATE_ENABLED: bool = {str(enabled)}  # assumption"
    updated, n_subs = re.subn(
        r"^SURROGATE_ENABLED:\s*bool\s*=\s*(?:True|False)\s*#\s*assumption.*$",
        replacement,
        text,
        count=1,
        flags=re.MULTILINE,
    )
    if n_subs != 1:
        raise RuntimeError(f"Expected 1 SURROGATE_ENABLED line in {config_path}, found {n_subs}.")
    config_path.write_text(updated, encoding="utf-8")


def run_benchmark(
    *,
    dataset_path: str | Path = SURROGATE_DATASET_PATH,
    models_dir: str | Path = SURROGATE_MODELS_DIR,
    output_path: str | Path = SURROGATE_BENCHMARK_PATH,
    speed_sample_size: int = SURROGATE_BENCHMARK_SAMPLE_SIZE,
    update_config: bool = True,
) -> dict[str, Any]:
    """Compute held-out target errors, SimPy vs surrogate latency speedup, and write JSON."""
    df = pd.read_parquet(Path(dataset_path))
    test_df = df[df["split"] == "test"].reset_index(drop=True)
    if test_df.empty:
        raise RuntimeError("No held-out test rows found in surrogate dataset.")

    ensemble = SurrogateEnsemble.load(models_dir)
    preds = ensemble.predict_df(test_df)

    per_target: dict[str, dict[str, float | int | bool | None]] = {}
    all_non_zero_rel_errs: list[float] = []

    for target in SURROGATE_TARGET_COLS:
        y_true = test_df[target].to_numpy(dtype=np.float64)
        y_pred = preds[target]
        abs_err = np.abs(y_pred - y_true)
        mae = float(np.mean(abs_err))
        rmse = float(np.sqrt(np.mean((y_pred - y_true) ** 2)))

        mask = np.abs(y_true) >= SURROGATE_NEAR_ZERO_TARGET_TOL
        non_zero_n = int(np.sum(mask))
        if non_zero_n > 0:
            rel_errs = abs_err[mask] / np.abs(y_true[mask])
            median_rel = float(np.median(rel_errs))
            mean_rel = float(np.mean(rel_errs))
            p90_rel = float(np.percentile(rel_errs, 90.0))
            all_non_zero_rel_errs.extend(rel_errs.tolist())
            target_err_pass = median_rel <= SURROGATE_REL_ERR_MAX
        else:
            median_rel = None
            mean_rel = None
            p90_rel = None
            target_err_pass = True

        per_target[target] = {
            "mae": mae,
            "rmse": rmse,
            "near_zero_tol": SURROGATE_NEAR_ZERO_TARGET_TOL,
            "non_near_zero_count": non_zero_n,
            "total_count": int(len(y_true)),
            "median_rel_err": median_rel,
            "mean_rel_err": mean_rel,
            "p90_rel_err": p90_rel,
            "passes_10pct_gate": target_err_pass,
        }

    # Same-candidate runtime speedup: compare pooled SimPy (N=20 per point) vs surrogate batch
    n_bench = min(int(speed_sample_size), len(test_df))
    bench_df = test_df.iloc[:n_bench].reset_index(drop=True)
    x_bench = bench_df.loc[:, list(SURROGATE_FEATURE_COLS)].to_numpy(dtype=np.float64)

    base_snap = make_default_snapshot(tick=0)
    theta = theta_from_snapshot(base_snap)
    opts = CellSimOptions()
    simpy_tasks = []
    meta = []
    for idx in range(n_bench):
        row = bench_df.iloc[idx]
        amb = float(row["ambient_offset_c"])
        snap = base_snap.model_copy(
            update={
                "ambient_offset_c": amb,
                "ambient_temp_c": (base_snap.ambient_temp_c - base_snap.ambient_offset_c) + amb,
            }
        )
        spec = ScenarioSpec(
            scenario_id=f"bench_{idx:04d}",
            decision_type="combined",
            asset_id=ASSET_PRS1,
            shift_hours=float(row["shift_hours"]),
            speed_multiplier=float(row["speed_multiplier"]),
            batch_offset_hours=float(row["batch_offset_hours"]),
            order_quantity_delta_pct=float(row["order_quantity_delta_pct"]),
            horizon_hours=float(row["horizon_hours"]),
            source_text="surrogate_benchmark",
        )
        s_dict = snap.model_dump(mode="python")
        c_dict = spec.model_dump(mode="python")
        for r_idx in range(SURROGATE_RUNS_PER_POINT):
            simpy_tasks.append((s_dict, c_dict, theta, DEFAULT_MASTER_SEED, r_idx, opts))
        meta.append((snap, spec))

    pool = create_pool(warm=True)
    workers = getattr(pool, "_max_workers", 4) or 4
    chunk = max(1, len(simpy_tasks) // (workers * 2))

    # Warm surrogate once, then measure BOTH SimPy pooled & surrogate batch over identical candidates
    _ = ensemble.predict_batch(x_bench)

    t0 = time.perf_counter()
    episodes = list(pool.map(_run_episode_task, simpy_tasks, chunksize=chunk))
    for i, (snap, spec) in enumerate(meta):
        _ = _aggregate_episodes(
            snap,
            spec,
            episodes[i * SURROGATE_RUNS_PER_POINT : (i + 1) * SURROGATE_RUNS_PER_POINT],
            SURROGATE_RUNS_PER_POINT,
            DEFAULT_MASTER_SEED,
        )
    simpy_time_s = time.perf_counter() - t0

    t1 = time.perf_counter()
    _ = ensemble.predict_batch(x_bench)
    surrogate_time_s = max(1e-6, time.perf_counter() - t1)
    speedup = float(simpy_time_s / surrogate_time_s)

    overall_median_rel_err = (
        float(np.median(all_non_zero_rel_errs)) if all_non_zero_rel_errs else 0.0
    )
    max_target_median_rel_err = float(
        max(
            float(m["median_rel_err"])
            for m in per_target.values()
            if m["median_rel_err"] is not None
        )
    )
    error_gate_passed = (
        overall_median_rel_err <= SURROGATE_REL_ERR_MAX
        and max_target_median_rel_err <= SURROGATE_REL_ERR_MAX
    )
    speedup_gate_passed = speedup >= SURROGATE_SPEEDUP_MIN
    surrogate_enabled = bool(error_gate_passed and speedup_gate_passed)

    if update_config:
        _update_config_flag(surrogate_enabled, PROJECT_ROOT / "backend" / "config.py")

    report: dict[str, Any] = {
        "dataset_path": str(dataset_path),
        "models_dir": str(models_dir),
        "held_out_rows": int(len(test_df)),
        "benchmark_candidates": int(n_bench),
        "runs_per_candidate_simpy": int(SURROGATE_RUNS_PER_POINT),
        "error_gate_threshold": SURROGATE_REL_ERR_MAX,
        "speedup_gate_threshold": SURROGATE_SPEEDUP_MIN,
        "overall_median_rel_err": overall_median_rel_err,
        "max_target_median_rel_err": max_target_median_rel_err,
        "per_target": per_target,
        "simpy_time_s": float(simpy_time_s),
        "surrogate_time_s": float(surrogate_time_s),
        "speedup": speedup,
        "error_gate_passed": error_gate_passed,
        "speedup_gate_passed": speedup_gate_passed,
        "surrogate_enabled": surrogate_enabled,
        "decision_reason": (
            f"SURROGATE_ENABLED={surrogate_enabled}: max target median relative error "
            f"{max_target_median_rel_err:.2%} (limit <= {SURROGATE_REL_ERR_MAX:.0%}), "
            f"overall median relative error {overall_median_rel_err:.2%}, "
            f"speedup {speedup:.1f}x (limit >= {SURROGATE_SPEEDUP_MIN:.0f}x)."
        ),
    }

    out = Path(output_path)
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_text(json.dumps(report, indent=2), encoding="utf-8")
    return report


def main() -> None:
    """CLI entrypoint running benchmark and updating config.SURROGATE_ENABLED."""
    parser = argparse.ArgumentParser(description="Benchmark XGBoost surrogate vs held-out SimPy.")
    parser.add_argument("--no-config-update", action="store_true")
    args = parser.parse_args()
    try:
        report = run_benchmark(update_config=not args.no_config_update)
        print(json.dumps(report, indent=2))
    finally:
        shutdown_pool()


if __name__ == "__main__":
    main()
