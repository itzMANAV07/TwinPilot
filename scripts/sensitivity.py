"""One-at-a-time +/-20% sensitivity analysis on rush-order recommended plan (Part D)."""

from __future__ import annotations

from contextlib import contextmanager
from dataclasses import dataclass
import json
from pathlib import Path
import sys
from typing import Callable, Iterator

PROJECT_ROOT = Path(__file__).resolve().parent.parent
if str(PROJECT_ROOT) not in sys.path:
    sys.path.insert(0, str(PROJECT_ROOT))

import backend.config as cfg  # noqa: E402
from backend.schemas import ScenarioSpec  # noqa: E402
from backend.sim.montecarlo import run_branch  # noqa: E402
from backend.twin.parameters import make_default_snapshot  # noqa: E402


@dataclass(frozen=True)
class SensitivityFactor:
    """Named parameter variation hook for +/-20% sensitivity analysis."""

    name: str
    get_base: Callable[[], float]
    apply_value: Callable[[float], None]
    restore_value: Callable[[float], None]


def _make_factors() -> list[SensitivityFactor]:
    """Build the 9 constants required by SPEC v4.1 Part D."""
    base_prs1_cfg = cfg.ASSET_TABLE[cfg.ASSET_PRS1]
    base_q1_prs1 = cfg.HEAT_FRACTION * (base_prs1_cfg.rated_power_kw or 1.0)

    def _set_k0(val: float) -> None:
        cfg.WEAR_K0_PER_HOUR = val
        for asset_id in cfg.PRODUCTION_ASSETS:
            c = cfg.ASSET_TABLE[asset_id]
            cfg.ASSET_TABLE[asset_id] = cfg.AssetConfig(
                asset_id=c.asset_id,
                cycle_time_min=c.cycle_time_min,
                rated_power_kw=c.rated_power_kw,
                idle_power_kw=c.idle_power_kw,
                dt_c=c.dt_c,
                k0_per_hour=val,
                w0=c.w0,
            )

    def _set_dt_prs1(val: float) -> None:
        c = cfg.ASSET_TABLE[cfg.ASSET_PRS1]
        cfg.ASSET_TABLE[cfg.ASSET_PRS1] = cfg.AssetConfig(
            asset_id=c.asset_id,
            cycle_time_min=c.cycle_time_min,
            rated_power_kw=c.rated_power_kw,
            idle_power_kw=c.idle_power_kw,
            dt_c=val,
            k0_per_hour=c.k0_per_hour,
            w0=c.w0,
        )
        cfg.R_TH[cfg.ASSET_PRS1] = val / base_q1_prs1

    def _set_heat_fraction(val: float) -> None:
        cfg.HEAT_FRACTION = val
        cfg.CHILLER_HEAT_FRACTION = val

    return [
        SensitivityFactor(
            name="Ea/R",
            get_base=lambda: cfg.WEAR_EA_OVER_R_K,
            apply_value=lambda v: setattr(cfg, "WEAR_EA_OVER_R_K", v),
            restore_value=lambda v: setattr(cfg, "WEAR_EA_OVER_R_K", v),
        ),
        SensitivityFactor(
            name="k0",
            get_base=lambda: cfg.WEAR_K0_PER_HOUR,
            apply_value=_set_k0,
            restore_value=_set_k0,
        ),
        SensitivityFactor(
            name="c",
            get_base=lambda: cfg.HAZARD_C,
            apply_value=lambda v: setattr(cfg, "HAZARD_C", v),
            restore_value=lambda v: setattr(cfg, "HAZARD_C", v),
        ),
        SensitivityFactor(
            name="h0",
            get_base=lambda: cfg.HAZARD_H0_PER_HOUR,
            apply_value=lambda v: setattr(cfg, "HAZARD_H0_PER_HOUR", v),
            restore_value=lambda v: setattr(cfg, "HAZARD_H0_PER_HOUR", v),
        ),
        SensitivityFactor(
            name="dT_PRS1",
            get_base=lambda: cfg.ASSET_TABLE[cfg.ASSET_PRS1].dt_c,
            apply_value=_set_dt_prs1,
            restore_value=_set_dt_prs1,
        ),
        SensitivityFactor(
            name="dT_fric",
            get_base=lambda: cfg.DT_FRIC_C,
            apply_value=lambda v: setattr(cfg, "DT_FRIC_C", v),
            restore_value=lambda v: setattr(cfg, "DT_FRIC_C", v),
        ),
        SensitivityFactor(
            name="HEAT_FRACTION",
            get_base=lambda: cfg.HEAT_FRACTION,
            apply_value=_set_heat_fraction,
            restore_value=_set_heat_fraction,
        ),
        SensitivityFactor(
            name="proc_sigma",
            get_base=lambda: cfg.PROC_TIME_LOGNORMAL_SIGMA,
            apply_value=lambda v: setattr(cfg, "PROC_TIME_LOGNORMAL_SIGMA", v),
            restore_value=lambda v: setattr(cfg, "PROC_TIME_LOGNORMAL_SIGMA", v),
        ),
        SensitivityFactor(
            name="repair_median",
            get_base=lambda: cfg.REPAIR_MEDIAN_HOURS,
            apply_value=lambda v: setattr(cfg, "REPAIR_MEDIAN_HOURS", v),
            restore_value=lambda v: setattr(cfg, "REPAIR_MEDIAN_HOURS", v),
        ),
    ]


@contextmanager
def _varied_factor(factor: SensitivityFactor, multiplier: float) -> Iterator[float]:
    """Temporarily scale one constant in config and restore cleanly afterwards."""
    original = factor.get_base()
    new_val = original * multiplier
    factor.apply_value(new_val)
    try:
        yield new_val
    finally:
        factor.restore_value(original)


def run_sensitivity(output_path: Path | None = None) -> dict[str, object]:
    """Run +/-20% OAT sensitivity analysis using CRN (N=50) and save JSON output."""
    snapshot = make_default_snapshot()
    # Rush-order scenario with a fixed Recommended-style balanced plan (s=1.10, shift=+24h, off-peak batch).
    scenario = ScenarioSpec(
        scenario_id="sensitivity_rush_recommended",
        decision_type="combined",
        asset_id=cfg.ASSET_PRS1,
        shift_hours=24.0,
        speed_multiplier=1.10,
        batch_offset_hours=4.0,
        order_quantity_delta_pct=cfg.RUSH_ORDER_DELTA_PCT,
        horizon_hours=cfg.DEFAULT_HORIZON_HOURS,
    )

    base_res = run_branch(
        snapshot,
        scenario,
        n_runs=cfg.SENSITIVITY_N_RUNS,
        base_seed=cfg.DEFAULT_MASTER_SEED,
        use_pool=False,
    )
    base_on_time = base_res.kpis.on_time_probability.value
    base_breakdown = base_res.kpis.breakdown_probability.value
    base_cost = base_res.kpis.energy_cost.p50

    rows: list[dict[str, object]] = []
    for factor in _make_factors():
        base_val = factor.get_base()
        with _varied_factor(factor, 1.0 - cfg.SENSITIVITY_DELTA_FRAC) as low_val:
            low_res = run_branch(
                snapshot,
                scenario,
                n_runs=cfg.SENSITIVITY_N_RUNS,
                base_seed=cfg.DEFAULT_MASTER_SEED,
                use_pool=False,
            )
        with _varied_factor(factor, 1.0 + cfg.SENSITIVITY_DELTA_FRAC) as high_val:
            high_res = run_branch(
                snapshot,
                scenario,
                n_runs=cfg.SENSITIVITY_N_RUNS,
                base_seed=cfg.DEFAULT_MASTER_SEED,
                use_pool=False,
            )

        d_ot_low = low_res.kpis.on_time_probability.value - base_on_time
        d_ot_high = high_res.kpis.on_time_probability.value - base_on_time
        d_bd_low = low_res.kpis.breakdown_probability.value - base_breakdown
        d_bd_high = high_res.kpis.breakdown_probability.value - base_breakdown
        d_cost_low = low_res.kpis.energy_cost.p50 - base_cost
        d_cost_high = high_res.kpis.energy_cost.p50 - base_cost

        max_abs_ot = max(abs(d_ot_low), abs(d_ot_high))
        max_abs_bd = max(abs(d_bd_low), abs(d_bd_high))
        max_abs_cost = max(abs(d_cost_low), abs(d_cost_high))
        effect_score = (
            max_abs_ot
            + max_abs_bd
            + (max_abs_cost / base_cost if base_cost > 0.0 else 0.0)
        )

        rows.append(
            {
                "constant": factor.name,
                "base_value": base_val,
                "minus_20_value": low_val,
                "plus_20_value": high_val,
                "minus_20": {
                    "delta_on_time_prob": d_ot_low,
                    "delta_breakdown_prob": d_bd_low,
                    "delta_energy_cost_p50": d_cost_low,
                },
                "plus_20": {
                    "delta_on_time_prob": d_ot_high,
                    "delta_breakdown_prob": d_bd_high,
                    "delta_energy_cost_p50": d_cost_high,
                },
                "max_abs_delta_on_time_prob": max_abs_ot,
                "max_abs_delta_breakdown_prob": max_abs_bd,
                "max_abs_delta_energy_cost_p50": max_abs_cost,
                "combined_effect_score": effect_score,
            }
        )

    rows.sort(key=lambda r: float(r["combined_effect_score"]), reverse=True)
    for rank, row in enumerate(rows, start=1):
        row["rank"] = rank

    payload = {
        "scenario": scenario.model_dump(mode="json"),
        "n_runs": cfg.SENSITIVITY_N_RUNS,
        "seed": cfg.DEFAULT_MASTER_SEED,
        "variation_pct": cfg.SENSITIVITY_DELTA_FRAC * cfg.PCT_SCALE,
        "baseline": {
            "on_time_probability": base_on_time,
            "breakdown_probability": base_breakdown,
            "energy_cost_p50": base_cost,
        },
        "ranked_results": rows,
    }

    target = output_path or (PROJECT_ROOT / "data" / "sensitivity.json")
    target.parent.mkdir(parents=True, exist_ok=True)
    target.write_text(json.dumps(payload, indent=2) + "\n", encoding="utf-8")

    print(
        f"Baseline (N={cfg.SENSITIVITY_N_RUNS}, seed={cfg.DEFAULT_MASTER_SEED}): "
        f"on_time={base_on_time:.3f}, breakdown={base_breakdown:.3f}, cost_p50={base_cost:.1f}"
    )
    print(
        f"{'Rank':>4} {'Constant':<15} {'dOT(-20/+20)':>17} {'dBD(-20/+20)':>17} "
        f"{'dCost(-20/+20)':>21} {'Effect':>8}"
    )
    print("-" * 88)
    for row in rows:
        m20 = row["minus_20"]
        p20 = row["plus_20"]
        dot_str = f"{m20['delta_on_time_prob']:+.3f}/{p20['delta_on_time_prob']:+.3f}"
        dbd_str = f"{m20['delta_breakdown_prob']:+.3f}/{p20['delta_breakdown_prob']:+.3f}"
        dcost_str = f"{m20['delta_energy_cost_p50']:+.1f}/{p20['delta_energy_cost_p50']:+.1f}"
        print(
            f"{row['rank']:4d} {row['constant']:<15} {dot_str:>17} {dbd_str:>17} "
            f"{dcost_str:>21} {row['combined_effect_score']:8.4f}"
        )
    print(f"Saved sensitivity results to {target}")
    return payload


if __name__ == "__main__":
    run_sensitivity()
