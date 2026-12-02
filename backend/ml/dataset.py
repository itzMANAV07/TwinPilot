"""Deterministic Latin hypercube SimPy dataset generator for surrogate training."""

from __future__ import annotations

import argparse
from pathlib import Path
import time

import numpy as np
import pandas as pd
from scipy.stats import qmc

from backend.config import (
    ASSET_PRS1,
    DEFAULT_MASTER_SEED,
    SURROGATE_DATASET_PATH,
    SURROGATE_DATASET_SEED,
    SURROGATE_HOLDOUT_FRAC,
    SURROGATE_LHS_SAMPLES,
    SURROGATE_RUNS_PER_POINT,
)
from backend.schemas import ScenarioSpec, TwinSnapshot
from backend.sim.cell import CellSimOptions
from backend.sim.montecarlo import (
    _aggregate_episodes,
    _run_episode_task,
    create_pool,
    shutdown_pool,
)
from backend.trust.envelope import ENVELOPE_FEATURE_BOUNDS, ENVELOPE_FEATURE_NAMES
from backend.twin.parameters import TwinTheta, make_default_snapshot, theta_from_snapshot

SURROGATE_FEATURE_COLS: tuple[str, ...] = (
    "shift_hours",
    "speed_multiplier",
    "batch_offset_hours",
    "order_quantity_delta_pct",
    "ambient_offset_c",
    "horizon_hours",
)

SURROGATE_TARGET_COLS: tuple[str, ...] = (
    "on_time_probability",
    "energy_cost_p50",
    "breakdown_probability",
    "units_completed_p50",
)


def sample_lhs_features(
    *,
    n_samples: int = SURROGATE_LHS_SAMPLES,
    seed: int = SURROGATE_DATASET_SEED,
) -> pd.DataFrame:
    """Draw deterministic 6D Latin hypercube samples over the ENVELOPE bounds."""
    sampler = qmc.LatinHypercube(d=len(ENVELOPE_FEATURE_BOUNDS), seed=seed)
    unit = sampler.random(n=n_samples)
    lows = np.array([b[0] for b in ENVELOPE_FEATURE_BOUNDS], dtype=np.float64)
    highs = np.array([b[1] for b in ENVELOPE_FEATURE_BOUNDS], dtype=np.float64)
    raw = qmc.scale(unit, lows, highs)

    # ENVELOPE_FEATURE_NAMES order: (shift, speed, batch, order_delta, horizon, ambient)
    raw_df = pd.DataFrame(raw, columns=list(ENVELOPE_FEATURE_NAMES))
    return raw_df.loc[:, list(SURROGATE_FEATURE_COLS)].copy()


def _snapshot_for_ambient(base_snap: TwinSnapshot, ambient_offset_c: float) -> TwinSnapshot:
    """Create an updated immutable snapshot holding a specific ambient offset."""
    base_amb = base_snap.ambient_temp_c - base_snap.ambient_offset_c
    return base_snap.model_copy(
        update={
            "ambient_offset_c": float(ambient_offset_c),
            "ambient_temp_c": float(base_amb + ambient_offset_c),
        }
    )


def build_surrogate_dataset(
    *,
    n_samples: int = SURROGATE_LHS_SAMPLES,
    n_runs: int = SURROGATE_RUNS_PER_POINT,
    holdout_frac: float = SURROGATE_HOLDOUT_FRAC,
    lhs_seed: int = SURROGATE_DATASET_SEED,
    crn_seed: int = DEFAULT_MASTER_SEED,
    output_path: str | Path = SURROGATE_DATASET_PATH,
    use_pool: bool = True,
    chunk_size: int = 100,
) -> pd.DataFrame:
    """Simulate LHS design points in SimPy with fixed CRN seeds and write Parquet."""
    features_df = sample_lhs_features(n_samples=n_samples, seed=lhs_seed)
    base_snap = make_default_snapshot(tick=0)

    rng = np.random.default_rng(lhs_seed)
    perm = rng.permutation(n_samples)
    n_test = max(1, round(float(n_samples) * float(holdout_frac)))
    splits = np.array(["train"] * n_samples, dtype=object)
    splits[perm[:n_test]] = "test"

    records: list[dict[str, float | int | str]] = []
    pool = create_pool(warm=True) if use_pool else None
    active_theta: TwinTheta = theta_from_snapshot(base_snap)
    opts = CellSimOptions()

    t_start = time.perf_counter()
    step = max(1, int(chunk_size))
    for chunk_start in range(0, n_samples, step):
        chunk_end = min(n_samples, chunk_start + step)
        tasks = []
        chunk_meta: list[tuple[int, pd.Series, TwinSnapshot, ScenarioSpec]] = []

        for idx in range(chunk_start, chunk_end):
            row = features_df.iloc[idx]
            snap = _snapshot_for_ambient(base_snap, float(row["ambient_offset_c"]))
            spec = ScenarioSpec(
                scenario_id=f"lhs_{idx:04d}",
                decision_type="combined",
                asset_id=ASSET_PRS1,
                shift_hours=float(row["shift_hours"]),
                speed_multiplier=float(row["speed_multiplier"]),
                batch_offset_hours=float(row["batch_offset_hours"]),
                order_quantity_delta_pct=float(row["order_quantity_delta_pct"]),
                horizon_hours=float(row["horizon_hours"]),
                source_text="lhs_surrogate_dataset",
            )
            snap_dict = snap.model_dump(mode="python")
            scen_dict = spec.model_dump(mode="python")
            for run_idx in range(n_runs):
                tasks.append((snap_dict, scen_dict, active_theta, crn_seed, run_idx, opts))
            chunk_meta.append((idx, row, snap, spec))

        if pool is not None and len(tasks) > 1:
            workers = getattr(pool, "_max_workers", 4) or 4
            ipc_chunk = max(1, len(tasks) // (workers * 2))
            episodes = list(pool.map(_run_episode_task, tasks, chunksize=ipc_chunk))
        else:
            episodes = [_run_episode_task(t) for t in tasks]

        for pos, (idx, row, snap, spec) in enumerate(chunk_meta):
            ep_slice = episodes[pos * n_runs : (pos + 1) * n_runs]
            sim_res = _aggregate_episodes(snap, spec, ep_slice, n_runs, crn_seed)
            kpis = sim_res.kpis
            records.append(
                {
                    "sample_id": idx,
                    "split": str(splits[idx]),
                    "shift_hours": float(row["shift_hours"]),
                    "speed_multiplier": float(row["speed_multiplier"]),
                    "batch_offset_hours": float(row["batch_offset_hours"]),
                    "order_quantity_delta_pct": float(row["order_quantity_delta_pct"]),
                    "ambient_offset_c": float(row["ambient_offset_c"]),
                    "horizon_hours": float(row["horizon_hours"]),
                    "on_time_probability": float(kpis.on_time_probability.value),
                    "energy_cost_p50": float(kpis.energy_cost.p50),
                    "breakdown_probability": float(kpis.breakdown_probability.value),
                    "units_completed_p50": float(kpis.units_completed.p50),
                }
            )

        elapsed = time.perf_counter() - t_start
        print(
            f"Simulated {chunk_end}/{n_samples} LHS points in {elapsed:.1f}s "
            f"({chunk_end / max(elapsed, 1e-6):.2f} pts/s)"
        )

    df = pd.DataFrame.from_records(records)
    out = Path(output_path)
    out.parent.mkdir(parents=True, exist_ok=True)
    df.to_parquet(out, index=False)
    return df


def main() -> None:
    """CLI entrypoint generating data/surrogate_train.parquet cleanly."""
    parser = argparse.ArgumentParser(description="Generate SimPy LHS dataset for surrogate training.")
    parser.add_argument("--samples", type=int, default=SURROGATE_LHS_SAMPLES)
    parser.add_argument("--runs", type=int, default=SURROGATE_RUNS_PER_POINT)
    parser.add_argument("--output", type=str, default=SURROGATE_DATASET_PATH)
    args = parser.parse_args()
    try:
        df = build_surrogate_dataset(
            n_samples=args.samples,
            n_runs=args.runs,
            output_path=args.output,
        )
        print(
            f"Saved dataset shape={df.shape} (train={(df['split'] == 'train').sum()}, "
            f"test={(df['split'] == 'test').sum()}) -> {args.output}"
        )
    finally:
        shutdown_pool()


if __name__ == "__main__":
    main()
