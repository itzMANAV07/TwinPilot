"""Validated 6D operating envelope using Latin hypercube sampling and piecewise density."""

from __future__ import annotations

from dataclasses import dataclass
from functools import lru_cache
from pathlib import Path

import numpy as np
from scipy.stats import qmc

from backend.config import (
    AMBIENT_OFFSET_MAX_C,
    AMBIENT_OFFSET_MIN_C,
    BATCH_OFFSET_MAX_HOURS,
    BATCH_OFFSET_MIN_HOURS,
    CHIP_PASS_MIN,
    CHIP_WARN_MIN,
    E_DENSITY_P50_WEIGHT,
    E_DENSITY_TAIL_BASE,
    E_DENSITY_TAIL_WEIGHT,
    E_K_NEIGHBORS,
    E_RANGE_EXCESS_SCALE,
    ENVELOPE_PATH,
    ENVELOPE_SAMPLE_COUNT,
    ENVELOPE_SEED,
    HORIZON_MAX_HOURS,
    HORIZON_MIN_HOURS,
    ORDER_DELTA_MAX_PCT,
    ORDER_DELTA_MIN_PCT,
    PERCENTILE_P50,
    PERCENTILE_P95,
    SHIFT_MAX_HOURS,
    SHIFT_MIN_HOURS,
    SPEED_MAX,
    SPEED_MIN,
)
from backend.schemas import ChipStatus, ScenarioSpec

ENVELOPE_FEATURE_NAMES: tuple[str, ...] = (
    "shift_hours",
    "speed_multiplier",
    "batch_offset_hours",
    "order_quantity_delta_pct",
    "horizon_hours",
    "ambient_offset_c",
)

ENVELOPE_FEATURE_BOUNDS: tuple[tuple[float, float], ...] = (
    (SHIFT_MIN_HOURS, SHIFT_MAX_HOURS),
    (SPEED_MIN, SPEED_MAX),
    (BATCH_OFFSET_MIN_HOURS, BATCH_OFFSET_MAX_HOURS),
    (ORDER_DELTA_MIN_PCT, ORDER_DELTA_MAX_PCT),
    (HORIZON_MIN_HOURS, HORIZON_MAX_HOURS),
    (AMBIENT_OFFSET_MIN_C, AMBIENT_OFFSET_MAX_C),
)


@dataclass(frozen=True)
class EnvelopeEvaluation:
    """Detailed envelope coverage evaluation for a single query point."""

    e_score: float
    e_range: float
    e_density: float
    dbar: float
    max_excess: float
    d50: float
    d95: float
    status: ChipStatus


def extract_envelope_features(
    scenario: ScenarioSpec, ambient_offset_c: float = 0.0
) -> np.ndarray:
    """Extract the 6D feature vector from ScenarioSpec plus snapshot ambient offset."""
    return np.array(
        [
            float(scenario.shift_hours),
            float(scenario.speed_multiplier),
            float(scenario.batch_offset_hours),
            float(scenario.order_quantity_delta_pct),
            float(scenario.horizon_hours),
            float(ambient_offset_c),
        ],
        dtype=np.float64,
    )


def score_to_chip_status(score: float) -> ChipStatus:
    """Map a normalized [0, 1] chip score to Pass / Warn / Block per SPEC 3.6."""
    if score >= CHIP_PASS_MIN:
        return "Pass"
    if score >= CHIP_WARN_MIN:
        return "Warn"
    return "Block"


def piecewise_e_density(dbar_val: float, d50: float, d95: float) -> float:
    """Compute piecewise E_density per SPEC 3.6."""
    if dbar_val <= d50:
        return 1.0
    denom = max(d95 - d50, 1e-12)
    if dbar_val <= d95:
        return float(1.0 - E_DENSITY_P50_WEIGHT * (dbar_val - d50) / denom)
    return float(
        max(0.0, E_DENSITY_TAIL_BASE - E_DENSITY_TAIL_WEIGHT * (dbar_val - d95) / denom)
    )


def piecewise_e_density_batch(
    dbar_vals: np.ndarray, d50: float, d95: float
) -> np.ndarray:
    """Vectorized piecewise E_density over an array of mean k-NN distances."""
    dbar_arr = np.asarray(dbar_vals, dtype=np.float64)
    denom = max(d95 - d50, 1e-12)
    out = np.ones_like(dbar_arr, dtype=np.float64)

    mid_mask = (dbar_arr > d50) & (dbar_arr <= d95)
    out[mid_mask] = 1.0 - E_DENSITY_P50_WEIGHT * (dbar_arr[mid_mask] - d50) / denom

    tail_mask = dbar_arr > d95
    out[tail_mask] = np.maximum(
        0.0,
        E_DENSITY_TAIL_BASE
        - E_DENSITY_TAIL_WEIGHT * (dbar_arr[tail_mask] - d95) / denom,
    )
    return np.clip(out, 0.0, 1.0)


def legacy_e_density_formula(dbar_val: float, d95: float) -> float:
    """Deprecated v3 density formula clip(1 - dbar / d95, 0, 1) kept for regression test."""
    if d95 <= 0.0:
        return 0.0
    return float(np.clip(1.0 - dbar_val / d95, 0.0, 1.0))


class ValidatedEnvelope:
    """6D LHS validated operating envelope supporting E_range, E_density, and E."""

    def __init__(
        self,
        *,
        samples_raw: np.ndarray,
        samples_norm: np.ndarray,
        train_min: np.ndarray,
        train_max: np.ndarray,
        d50: float,
        d95: float,
        feature_names: tuple[str, ...] = ENVELOPE_FEATURE_NAMES,
        k_neighbors: int = E_K_NEIGHBORS,
    ) -> None:
        self.samples_raw = np.asarray(samples_raw, dtype=np.float64)
        self.samples_norm = np.asarray(samples_norm, dtype=np.float64)
        self.train_min = np.asarray(train_min, dtype=np.float64)
        self.train_max = np.asarray(train_max, dtype=np.float64)
        self.d50 = float(d50)
        self.d95 = float(d95)
        self.feature_names = tuple(feature_names)
        self.k_neighbors = int(k_neighbors)
        self._span = np.where(
            (self.train_max - self.train_min) > 1e-12,
            self.train_max - self.train_min,
            1.0,
        )

    def normalize(self, x: np.ndarray) -> np.ndarray:
        """Normalise raw feature vector(s) using training min and max."""
        arr = np.asarray(x, dtype=np.float64)
        return (arr - self.train_min) / self._span

    def compute_max_excess(self, x: np.ndarray) -> float:
        """Return max coordinate excursion outside normalised [0, 1] box."""
        x_norm = self.normalize(np.asarray(x, dtype=np.float64))
        excess = np.maximum(0.0, np.maximum(-x_norm, x_norm - 1.0))
        return float(np.max(excess))

    def e_range(self, x: np.ndarray) -> float:
        """Compute range coverage E_range = clip(1 - max_excess / 0.25, 0, 1)."""
        max_excess = self.compute_max_excess(x)
        return float(np.clip(1.0 - max_excess / E_RANGE_EXCESS_SCALE, 0.0, 1.0))

    def e_range_batch(self, queries: np.ndarray) -> np.ndarray:
        """Vectorized E_range for (N, 6) raw queries."""
        q_norm = self.normalize(np.asarray(queries, dtype=np.float64))
        excess = np.maximum(0.0, np.maximum(-q_norm, q_norm - 1.0))
        max_excess = np.max(excess, axis=1)
        return np.clip(1.0 - max_excess / E_RANGE_EXCESS_SCALE, 0.0, 1.0)

    def compute_dbar(self, x: np.ndarray) -> float:
        """Return mean Euclidean distance from normalized x to k nearest training points."""
        x_norm = self.normalize(np.asarray(x, dtype=np.float64))
        dists = np.linalg.norm(self.samples_norm - x_norm, axis=1)
        k = min(self.k_neighbors, len(dists))
        nearest = np.partition(dists, k - 1)[:k]
        return float(np.mean(nearest))

    def compute_dbar_batch(self, queries: np.ndarray) -> np.ndarray:
        """Vectorized mean distance to k nearest training points for (N, 6) queries."""
        q_norm = self.normalize(np.asarray(queries, dtype=np.float64))
        diff = q_norm[:, None, :] - self.samples_norm[None, :, :]
        dists = np.linalg.norm(diff, axis=2)
        k = min(self.k_neighbors, dists.shape[1])
        nearest = np.partition(dists, k - 1, axis=1)[:, :k]
        return np.mean(nearest, axis=1)

    def e_density(self, x: np.ndarray) -> float:
        """Compute piecewise E_density(x) using saved d50 and d95."""
        return piecewise_e_density(self.compute_dbar(x), self.d50, self.d95)

    def e_density_batch(self, queries: np.ndarray) -> np.ndarray:
        """Vectorized piecewise E_density for (N, 6) raw queries."""
        dbar_vals = self.compute_dbar_batch(queries)
        return piecewise_e_density_batch(dbar_vals, self.d50, self.d95)

    def evaluate(self, x: np.ndarray) -> EnvelopeEvaluation:
        """Evaluate E_range, E_density, and E = min(E_range, E_density) for raw 6D x."""
        max_excess = self.compute_max_excess(x)
        e_rng = float(np.clip(1.0 - max_excess / E_RANGE_EXCESS_SCALE, 0.0, 1.0))
        dbar_val = self.compute_dbar(x)
        e_dens = piecewise_e_density(dbar_val, self.d50, self.d95)
        e_val = min(e_rng, e_dens)
        return EnvelopeEvaluation(
            e_score=e_val,
            e_range=e_rng,
            e_density=e_dens,
            dbar=dbar_val,
            max_excess=max_excess,
            d50=self.d50,
            d95=self.d95,
            status=score_to_chip_status(e_val),
        )

    def evaluate_batch(self, queries: np.ndarray) -> tuple[np.ndarray, np.ndarray, np.ndarray, np.ndarray]:
        """Return (e_scores, e_range, e_density, dbar_vals) for (N, 6) raw queries."""
        e_rng = self.e_range_batch(queries)
        dbar_vals = self.compute_dbar_batch(queries)
        e_dens = piecewise_e_density_batch(dbar_vals, self.d50, self.d95)
        e_scores = np.minimum(e_rng, e_dens)
        return e_scores, e_rng, e_dens, dbar_vals

    def evaluate_scenario(
        self, scenario: ScenarioSpec, ambient_offset_c: float = 0.0
    ) -> EnvelopeEvaluation:
        """Evaluate E for a ScenarioSpec plus snapshot ambient offset."""
        return self.evaluate(extract_envelope_features(scenario, ambient_offset_c))

    def save(self, path: Path | str = ENVELOPE_PATH) -> Path:
        """Save envelope arrays and calibration statistics to an .npz file."""
        target = Path(path)
        target.parent.mkdir(parents=True, exist_ok=True)
        np.savez(
            target,
            samples_raw=self.samples_raw,
            samples_norm=self.samples_norm,
            train_min=self.train_min,
            train_max=self.train_max,
            d50=np.array(self.d50, dtype=np.float64),
            d95=np.array(self.d95, dtype=np.float64),
            feature_names=np.array(self.feature_names),
            k_neighbors=np.array(self.k_neighbors, dtype=np.int64),
        )
        return target

    @classmethod
    def load(cls, path: Path | str = ENVELOPE_PATH) -> ValidatedEnvelope:
        """Load a previously saved ValidatedEnvelope from disk."""
        with np.load(Path(path), allow_pickle=False) as data:
            return cls(
                samples_raw=data["samples_raw"],
                samples_norm=data["samples_norm"],
                train_min=data["train_min"],
                train_max=data["train_max"],
                d50=float(data["d50"]),
                d95=float(data["d95"]),
                feature_names=tuple(str(v) for v in data["feature_names"]),
                k_neighbors=int(data["k_neighbors"]),
            )


def build_envelope(
    *,
    n_samples: int = ENVELOPE_SAMPLE_COUNT,
    seed: int = ENVELOPE_SEED,
    k_neighbors: int = E_K_NEIGHBORS,
    save_path: Path | str | None = ENVELOPE_PATH,
) -> ValidatedEnvelope:
    """Build the 6D LHS envelope, compute LOO d50/d95, and optionally save .npz."""
    sampler = qmc.LatinHypercube(d=len(ENVELOPE_FEATURE_BOUNDS), seed=seed)
    unit_samples = sampler.random(n=n_samples)
    lows = np.array([b[0] for b in ENVELOPE_FEATURE_BOUNDS], dtype=np.float64)
    highs = np.array([b[1] for b in ENVELOPE_FEATURE_BOUNDS], dtype=np.float64)
    samples_raw = qmc.scale(unit_samples, lows, highs)

    train_min = np.min(samples_raw, axis=0)
    train_max = np.max(samples_raw, axis=0)
    span = np.where((train_max - train_min) > 1e-12, train_max - train_min, 1.0)
    samples_norm = (samples_raw - train_min) / span

    # Leave-one-out mean k-nearest-neighbor distance over normalized LHS points.
    diff = samples_norm[:, None, :] - samples_norm[None, :, :]
    dist_matrix = np.linalg.norm(diff, axis=2)
    np.fill_diagonal(dist_matrix, np.inf)
    k = min(k_neighbors, n_samples - 1)
    nearest_k = np.partition(dist_matrix, k - 1, axis=1)[:, :k]
    loo_dbar = np.mean(nearest_k, axis=1)
    d50 = float(np.percentile(loo_dbar, PERCENTILE_P50))
    d95 = float(np.percentile(loo_dbar, PERCENTILE_P95))

    env = ValidatedEnvelope(
        samples_raw=samples_raw,
        samples_norm=samples_norm,
        train_min=train_min,
        train_max=train_max,
        d50=d50,
        d95=d95,
        k_neighbors=k_neighbors,
    )
    if save_path is not None:
        env.save(save_path)
    return env


@lru_cache(maxsize=4)
def get_default_envelope(path_str: str = ENVELOPE_PATH) -> ValidatedEnvelope:
    """Load the cached default envelope from disk, building it if missing."""
    path = Path(path_str)
    if path.exists():
        return ValidatedEnvelope.load(path)
    return build_envelope(save_path=path)


if __name__ == "__main__":
    envelope = build_envelope(save_path=ENVELOPE_PATH)
    print(
        f"Built LHS envelope (n={len(envelope.samples_raw)}, d50={envelope.d50:.4f}, "
        f"d95={envelope.d95:.4f}) -> {ENVELOPE_PATH}"
    )
