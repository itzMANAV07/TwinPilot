"""XGBoost multi-target surrogate ensemble trained on SimPy LHS outputs."""

from __future__ import annotations

import argparse
from dataclasses import dataclass
from functools import lru_cache
import json
from pathlib import Path
from typing import Any

import numpy as np
import pandas as pd
from xgboost import XGBRegressor

from backend.config import (
    DEFAULT_MASTER_SEED,
    SURROGATE_DATASET_PATH,
    SURROGATE_MODELS_DIR,
    XGB_COLSAMPLE_BYTREE,
    XGB_LEARNING_RATE,
    XGB_MAX_DEPTH,
    XGB_N_ESTIMATORS,
    XGB_N_JOBS,
    XGB_SUBSAMPLE,
)
from backend.ml.dataset import SURROGATE_FEATURE_COLS, SURROGATE_TARGET_COLS
from backend.schemas import ScenarioSpec

_PROB_TARGETS: set[str] = {"on_time_probability", "breakdown_probability"}


@dataclass(frozen=True)
class SurrogatePrediction:
    """Single-candidate surrogate KPI estimates (used ONLY for screening, never displayed)."""

    on_time_probability: float
    energy_cost_p50: float
    breakdown_probability: float
    units_completed_p50: float


def _clip_prediction(target: str, values: np.ndarray) -> np.ndarray:
    """Enforce physical range bounds per predicted target."""
    arr = np.asarray(values, dtype=np.float64)
    if target in _PROB_TARGETS:
        return np.clip(arr, 0.0, 1.0)
    return np.maximum(arr, 0.0)


def scenario_to_surrogate_row(
    scenario: ScenarioSpec, ambient_offset_c: float
) -> np.ndarray:
    """Convert ScenarioSpec + ambient offset into a (1, 6) feature vector matching training order."""
    return np.array(
        [
            [
                float(scenario.shift_hours),
                float(scenario.speed_multiplier),
                float(scenario.batch_offset_hours),
                float(scenario.order_quantity_delta_pct),
                float(ambient_offset_c),
                float(scenario.horizon_hours),
            ]
        ],
        dtype=np.float64,
    )


class SurrogateEnsemble:
    """Container managing one saved XGBRegressor per simulation KPI target."""

    def __init__(
        self,
        models: dict[str, XGBRegressor],
        *,
        feature_cols: tuple[str, ...] = SURROGATE_FEATURE_COLS,
        metadata: dict[str, Any] | None = None,
    ) -> None:
        self.models = models
        self.feature_cols = tuple(feature_cols)
        self.metadata = metadata or {}

    def predict_batch(self, x_matrix: np.ndarray) -> dict[str, np.ndarray]:
        """Predict all four KPI targets for an (N, 6) feature matrix."""
        arr = np.asarray(x_matrix, dtype=np.float64)
        if arr.ndim == 1:
            arr = arr.reshape(1, -1)
        return {
            target: _clip_prediction(target, model.predict(arr))
            for target, model in self.models.items()
        }

    def predict_df(self, df: pd.DataFrame) -> dict[str, np.ndarray]:
        """Predict all targets from a DataFrame containing SURROGATE_FEATURE_COLS."""
        x_mat = df.loc[:, list(self.feature_cols)].to_numpy(dtype=np.float64)
        return self.predict_batch(x_mat)

    def predict_one(
        self, scenario: ScenarioSpec, ambient_offset_c: float
    ) -> SurrogatePrediction:
        """Predict KPI estimates for one ScenarioSpec + ambient offset."""
        preds = self.predict_batch(
            scenario_to_surrogate_row(scenario, ambient_offset_c)
        )
        return SurrogatePrediction(
            on_time_probability=float(preds["on_time_probability"][0]),
            energy_cost_p50=float(preds["energy_cost_p50"][0]),
            breakdown_probability=float(preds["breakdown_probability"][0]),
            units_completed_p50=float(preds["units_completed_p50"][0]),
        )

    def save(self, models_dir: str | Path = SURROGATE_MODELS_DIR) -> Path:
        """Persist every target regressor JSON and model metadata to disk."""
        out_dir = Path(models_dir)
        out_dir.mkdir(parents=True, exist_ok=True)
        for target, model in self.models.items():
            model.save_model(str(out_dir / f"{target}.json"))
        meta = {
            "feature_cols": list(self.feature_cols),
            "targets": list(self.models.keys()),
            **self.metadata,
        }
        (out_dir / "metadata.json").write_text(
            json.dumps(meta, indent=2), encoding="utf-8"
        )
        return out_dir

    @classmethod
    def load(cls, models_dir: str | Path = SURROGATE_MODELS_DIR) -> SurrogateEnsemble:
        """Load saved XGBoost target regressors and metadata from models_dir."""
        in_dir = Path(models_dir)
        meta_path = in_dir / "metadata.json"
        if not meta_path.exists():
            raise FileNotFoundError(f"Missing surrogate metadata at {meta_path}")
        meta = json.loads(meta_path.read_text(encoding="utf-8"))
        feature_cols = tuple(meta.get("feature_cols", SURROGATE_FEATURE_COLS))
        targets = tuple(meta.get("targets", SURROGATE_TARGET_COLS))
        models: dict[str, XGBRegressor] = {}
        for target in targets:
            model_path = in_dir / f"{target}.json"
            if not model_path.exists():
                raise FileNotFoundError(f"Missing surrogate model file {model_path}")
            reg = XGBRegressor()
            reg.load_model(str(model_path))
            models[target] = reg
        return cls(models=models, feature_cols=feature_cols, metadata=meta)


def train_surrogates(
    *,
    dataset_path: str | Path = SURROGATE_DATASET_PATH,
    models_dir: str | Path = SURROGATE_MODELS_DIR,
    seed: int = DEFAULT_MASTER_SEED,
) -> SurrogateEnsemble:
    """Fit one XGBRegressor per target on the 80% training split and save to data/models/."""
    df = pd.read_parquet(Path(dataset_path))
    train_df = df[df["split"] == "train"].reset_index(drop=True)
    x_train = train_df.loc[:, list(SURROGATE_FEATURE_COLS)].to_numpy(dtype=np.float64)

    models: dict[str, XGBRegressor] = {}
    for target in SURROGATE_TARGET_COLS:
        y_train = train_df[target].to_numpy(dtype=np.float64)
        reg = XGBRegressor(
            n_estimators=XGB_N_ESTIMATORS,
            max_depth=XGB_MAX_DEPTH,
            learning_rate=XGB_LEARNING_RATE,
            subsample=XGB_SUBSAMPLE,
            colsample_bytree=XGB_COLSAMPLE_BYTREE,
            objective="reg:squarederror",
            random_state=seed,
            n_jobs=XGB_N_JOBS,
        )
        reg.fit(x_train, y_train)
        models[target] = reg

    ensemble = SurrogateEnsemble(
        models=models,
        feature_cols=SURROGATE_FEATURE_COLS,
        metadata={
            "dataset_path": str(dataset_path),
            "train_rows": int(len(train_df)),
            "total_rows": int(len(df)),
            "seed": int(seed),
            "hyperparameters": {
                "n_estimators": XGB_N_ESTIMATORS,
                "max_depth": XGB_MAX_DEPTH,
                "learning_rate": XGB_LEARNING_RATE,
                "subsample": XGB_SUBSAMPLE,
                "colsample_bytree": XGB_COLSAMPLE_BYTREE,
            },
        },
    )
    ensemble.save(models_dir)
    get_default_surrogate.cache_clear()
    return ensemble


@lru_cache(maxsize=2)
def get_default_surrogate(
    models_dir_str: str = SURROGATE_MODELS_DIR,
) -> SurrogateEnsemble | None:
    """Return cached SurrogateEnsemble if trained models exist on disk, else None."""
    meta = Path(models_dir_str) / "metadata.json"
    if not meta.exists():
        return None
    return SurrogateEnsemble.load(models_dir_str)


def main() -> None:
    """CLI entrypoint fitting and persisting XGBoost target models."""
    parser = argparse.ArgumentParser(description="Train XGBoost surrogates on SimPy LHS dataset.")
    parser.add_argument("--dataset", type=str, default=SURROGATE_DATASET_PATH)
    parser.add_argument("--models-dir", type=str, default=SURROGATE_MODELS_DIR)
    args = parser.parse_args()
    ensemble = train_surrogates(dataset_path=args.dataset, models_dir=args.models_dir)
    print(
        f"Trained {len(ensemble.models)} XGBoost regressors on {ensemble.metadata.get('train_rows')} rows -> {args.models_dir}"
    )


if __name__ == "__main__":
    main()
