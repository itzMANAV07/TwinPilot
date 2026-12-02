"""Honest runtime verification and calibration measurement builder for GET /validation/results."""

from __future__ import annotations

import json
import math
from pathlib import Path
from typing import Any

import numpy as np

from backend.config import (
    ADVERSARIAL_PROMPTS_PATH,
    AMBIENT_MEAN_C,
    ARRHENIUS_RATIO_TOL,
    ARRHENIUS_T_HIGH_K,
    ARRHENIUS_T_LOW_K,
    ASSET_PRS1,
    CELSIUS_TO_KELVIN,
    CHILLER_COOLING_REDUCTION,
    DEFAULT_HORIZON_HOURS,
    DEFAULT_MASTER_SEED,
    DEFAULT_SPEED_MULTIPLIER,
    DT_FRIC_C,
    ENERGY_BALANCE_TOL,
    ENVELOPE_PATH,
    EXPLANATIONS_INVALID_PATH,
    EXPLANATIONS_VALID_PATH,
    NL_PROMPTS_PATH,
    N_RUNS_FINAL,
    PERCENTILE_P10,
    PERCENTILE_P90,
    R_TH,
    STEADY_STATE_TEMP_TOL_C,
    TEMP_GATE_BLOCK_SPEED,
    TEMP_GATE_PASS_SPEED,
    TEMP_LIMIT_C,
    VALIDATION_RESULTS_PATH,
    WEAR_EA_OVER_R_K,
)
from backend.llm.numberguard import check_explanation_numbers
from backend.llm.rules import parse_scenario_rules
from backend.schemas import (
    RunResponse,
    ScenarioSpec,
    ValidationCheckItem,
    ValidationResults,
)
from backend.sim.montecarlo import run_branch
from backend.sim.physics import (
    compute_gate_steady_state_temp_c,
    compute_heat_load_kw,
    compute_steady_state_temp_c,
    compute_wear_rate_per_hour,
)
from backend.trust.envelope import ValidatedEnvelope, get_default_envelope
from backend.twin.parameters import TwinTheta, make_default_snapshot
from backend.twin.plantsim import PlantSim
from backend.twin.state import TwinState

PROJECT_ROOT = Path(__file__).resolve().parent.parent.parent


def _resolve_repo_path(rel_or_abs: str) -> Path:
    path = Path(rel_or_abs)
    return path if path.is_absolute() else PROJECT_ROOT / path


def load_validation_results(
    path: str | Path = VALIDATION_RESULTS_PATH,
) -> ValidationResults | None:
    """Load persisted validation JSON and validate strictly against ValidationResults."""
    resolved = path if isinstance(path, Path) and path.is_absolute() else _resolve_repo_path(str(path))
    if not resolved.exists():
        return None
    try:
        raw = json.loads(resolved.read_text(encoding="utf-8"))
        return ValidationResults.model_validate(raw)
    except Exception:
        return None


def compute_validation_results(*, current_tick: int = 0) -> ValidationResults:
    """Measure analytical verification, envelope, number guard, and paired KPI coverage."""
    checks: list[ValidationCheckItem] = []
    notes: list[str] = [
        "All checks are computed dynamically from code equations, Monte Carlo episodes, and repository datasets.",
        "Calibration checks verify design constraints of the synthetic cell, not real-plant fidelity.",
    ]

    # 1. Steady-state thermal balance verification (analytical exact comparison)
    t_ss = compute_steady_state_temp_c(
        ASSET_PRS1,
        AMBIENT_MEAN_C,
        DEFAULT_SPEED_MULTIPLIER,
        chiller_on=True,
        wear=0.0,
    )
    q1 = compute_heat_load_kw(ASSET_PRS1, DEFAULT_SPEED_MULTIPLIER)
    t_ss_expected = AMBIENT_MEAN_C + R_TH[ASSET_PRS1] * q1 * (1.0 - CHILLER_COOLING_REDUCTION)
    thermal_err = abs(t_ss - t_ss_expected)
    checks.append(
        ValidationCheckItem(
            name="steady_state_energy_balance",
            marker="verification",
            passed=thermal_err <= STEADY_STATE_TEMP_TOL_C,
            measured=f"err={thermal_err:.4f} C (T_ss={t_ss:.2f} C)",
            target=f"<= {STEADY_STATE_TEMP_TOL_C:.2f} C",
            note="PRS1 analytical thermal energy balance at s=1.0 with wear=0.",
        )
    )

    # 2. Arrhenius wear-rate exponential verification (343 K vs 333 K)
    rate_low = compute_wear_rate_per_hour(
        ASSET_PRS1, ARRHENIUS_T_LOW_K - CELSIUS_TO_KELVIN, DEFAULT_SPEED_MULTIPLIER
    )
    rate_high = compute_wear_rate_per_hour(
        ASSET_PRS1, ARRHENIUS_T_HIGH_K - CELSIUS_TO_KELVIN, DEFAULT_SPEED_MULTIPLIER
    )
    arr_ratio = rate_high / rate_low
    arr_expected = math.exp(
        WEAR_EA_OVER_R_K * ((1.0 / ARRHENIUS_T_LOW_K) - (1.0 / ARRHENIUS_T_HIGH_K))
    )
    arr_rel_err = abs(arr_ratio - arr_expected) / arr_expected
    checks.append(
        ValidationCheckItem(
            name="arrhenius_wear_ratio_343K_vs_333K",
            marker="verification",
            passed=arr_rel_err <= ARRHENIUS_RATIO_TOL,
            measured=f"ratio={arr_ratio:.4f} (rel_err={arr_rel_err:.6f})",
            target=f"expected={arr_expected:.4f} (+/- {ARRHENIUS_RATIO_TOL:.2%})",
            note="Analytical verification of Arrhenius acceleration factor.",
        )
    )

    # 3. Deterministic gate steady-state thermal boundary (s=1.15 pass, s=1.25 block)
    gate_t_pass = compute_gate_steady_state_temp_c(
        TEMP_GATE_PASS_SPEED, asset_id=ASSET_PRS1
    )
    gate_t_block = compute_gate_steady_state_temp_c(
        TEMP_GATE_BLOCK_SPEED, asset_id=ASSET_PRS1
    )
    checks.append(
        ValidationCheckItem(
            name="deterministic_gate_thermal_window",
            marker="verification",
            passed=(gate_t_pass <= TEMP_LIMIT_C and gate_t_block > TEMP_LIMIT_C),
            measured=f"T(1.15)={gate_t_pass:.2f} C, T(1.25)={gate_t_block:.2f} C",
            target=f"<= {TEMP_LIMIT_C:.1f} C at {TEMP_GATE_PASS_SPEED}, > {TEMP_LIMIT_C:.1f} C at {TEMP_GATE_BLOCK_SPEED}",
            note="Gate evaluation at P90 ambient 32.64 C, w_gate=0.5, chiller on.",
        )
    )

    # 4. Validated envelope in-range vs out-of-range evaluation (vectorized N=1000 / 200)
    env = (
        get_default_envelope()
        if _resolve_repo_path(ENVELOPE_PATH).exists()
        else ValidatedEnvelope.build()
    )
    rng = np.random.default_rng(DEFAULT_MASTER_SEED)
    dims = len(env.train_min)
    in_raw = rng.uniform(env.train_min, env.train_max, size=(1000, dims))
    in_scores = np.minimum(env.e_range_batch(in_raw), env.e_density_batch(in_raw))
    env_in_pass = float(np.mean(in_scores >= 0.70))

    span = env.train_max - env.train_min
    hi_out = rng.uniform(env.train_max + 0.30 * span, env.train_max + 1.50 * span, size=(100, dims))
    lo_out = rng.uniform(env.train_min - 1.50 * span, env.train_min - 0.30 * span, size=(100, dims))
    out_raw = np.vstack([hi_out, lo_out])
    out_scores = np.minimum(env.e_range_batch(out_raw), env.e_density_batch(out_raw))
    env_out_block = float(np.mean(out_scores < 0.40))
    checks.append(
        ValidationCheckItem(
            name="validated_envelope_coverage",
            marker="verification",
            passed=(env_in_pass >= 0.90 and env_out_block >= 0.95),
            measured=f"in_pass={env_in_pass:.2%}, out_block={env_out_block:.2%}",
            target="in_pass >= 90%, out_block >= 95%",
            note="Piecewise E_range/E_density checks on validated envelope.",
        )
    )

    # 5. Offline rule parser and number-guard dataset verification
    nl_path = _resolve_repo_path(NL_PROMPTS_PATH)
    rule_hits = 0
    rule_total = 0
    if nl_path.exists():
        nl_items: list[dict[str, Any]] = json.loads(nl_path.read_text(encoding="utf-8"))
        for item in nl_items:
            if not item.get("rule_supported"):
                continue
            rule_total += 1
            parsed = parse_scenario_rules(item["text"])
            if parsed.success and parsed.scenario is not None:
                sc = parsed.scenario
                if (
                    sc.decision_type == item["decision_type"]
                    and abs(sc.shift_hours - float(item["shift_hours"])) < 1e-4
                    and abs(sc.speed_multiplier - float(item["speed_multiplier"])) < 1e-4
                ):
                    rule_hits += 1
    rule_acc = rule_hits / max(1, rule_total)
    checks.append(
        ValidationCheckItem(
            name="offline_rule_parser_accuracy",
            marker="verification",
            passed=rule_acc >= 0.90,
            measured=f"{rule_hits}/{rule_total} ({rule_acc:.1%})",
            target=">= 90.0%",
            note="Offline regex/keyword parser on rule_supported prompt dataset.",
        )
    )

    ng_valid_rate: float | None = None
    ng_invalid_rate: float | None = None
    valid_path = _resolve_repo_path(EXPLANATIONS_VALID_PATH)
    invalid_path = _resolve_repo_path(EXPLANATIONS_INVALID_PATH)
    if valid_path.exists() and invalid_path.exists():
        valid_rows = json.loads(valid_path.read_text(encoding="utf-8"))
        invalid_rows = json.loads(invalid_path.read_text(encoding="utf-8"))
        v_ok = sum(
            1
            for row in valid_rows
            if check_explanation_numbers(
                row["explanation"], RunResponse.model_validate(row["run_response"])
            ).passed
        )
        i_rej = sum(
            1
            for row in invalid_rows
            if not check_explanation_numbers(
                row["explanation"], RunResponse.model_validate(row["run_response"])
            ).passed
        )
        ng_valid_rate = v_ok / max(1, len(valid_rows))
        ng_invalid_rate = i_rej / max(1, len(invalid_rows))
        checks.append(
            ValidationCheckItem(
                name="number_guard_valid_and_hallucination_reject",
                marker="verification",
                passed=(ng_valid_rate >= 0.90 and ng_invalid_rate >= 1.0),
                measured=f"valid_pass={ng_valid_rate:.1%}, invalid_reject={ng_invalid_rate:.1%}",
                target="valid >= 90%, invalid == 100%",
                note="Grounded explainer hallucination check across saved valid/invalid sets.",
            )
        )

    # 6. Single-tick paired PlantSim vs TwinState thermal accuracy + Monte Carlo calibration check
    plant = PlantSim(seed=DEFAULT_MASTER_SEED)
    twin = TwinState(plant=plant, warm_start=False)
    for _ in range(60):
        twin.ingest_tick_frames(plant.step_tick())
    r_chip = twin.latest_r_chip
    checks.append(
        ValidationCheckItem(
            name="clean_run_residual_health_R",
            marker="calibration",
            passed=(r_chip is not None and r_chip.status == "Pass"),
            measured=f"R={r_chip.score:.3f} ({r_chip.status})" if r_chip and r_chip.score is not None else "n/a",
            target="R >= 0.70 (Pass)",
            note="Synthetic clean-run residual health verification over 60 ticks.",
        )
    )

    # 7. Baseline prediction interval coverage and MAE across repeated Monte Carlo vs held-out draws
    snap = make_default_snapshot()
    baseline_spec = ScenarioSpec(
        scenario_id="val_baseline",
        decision_type="speed_change",
        asset_id=ASSET_PRS1,
        horizon_hours=DEFAULT_HORIZON_HOURS,
    )
    ref_res = run_branch(
        snap, baseline_spec, n_runs=N_RUNS_FINAL, base_seed=DEFAULT_MASTER_SEED, use_pool=True
    )
    eval_res = run_branch(
        snap, baseline_spec, n_runs=N_RUNS_FINAL, base_seed=DEFAULT_MASTER_SEED + 1000, use_pool=True
    )
    kpis_ref = ref_res.kpis
    kpis_eval = eval_res.kpis
    mae_by_kpi = {
        "units_completed_p50": float(abs(kpis_eval.units_completed.p50 - kpis_ref.units_completed.p50)),
        "energy_cost_p50": float(abs(kpis_eval.energy_cost.p50 - kpis_ref.energy_cost.p50)),
        "energy_kwh_p50": float(abs(kpis_eval.energy_kwh.p50 - kpis_ref.energy_kwh.p50)),
        "on_time_probability": float(
            abs(kpis_eval.on_time_probability.value - kpis_ref.on_time_probability.value)
        ),
        "breakdown_probability": float(
            abs(kpis_eval.breakdown_probability.value - kpis_ref.breakdown_probability.value)
        ),
    }
    in_band_flags = [
        kpis_ref.units_completed.p10 <= kpis_eval.units_completed.p50 <= kpis_ref.units_completed.p90,
        kpis_ref.energy_cost.p10 <= kpis_eval.energy_cost.p50 <= kpis_ref.energy_cost.p90,
        kpis_ref.energy_kwh.p10 <= kpis_eval.energy_kwh.p50 <= kpis_ref.energy_kwh.p90,
        kpis_ref.unplanned_downtime_hours.p10
        <= kpis_eval.unplanned_downtime_hours.p50
        <= kpis_ref.unplanned_downtime_hours.p90,
    ]
    coverage_90_pct = float(100.0 * sum(1 for x in in_band_flags if x) / len(in_band_flags))

    checks.append(
        ValidationCheckItem(
            name="baseline_calibration_on_time_band",
            marker="calibration",
            passed=(0.75 <= ref_res.kpis.on_time_probability.value <= 0.95),
            measured=f"on_time={ref_res.kpis.on_time_probability.value:.2f}",
            target=f"0.75 to 0.95 (N={N_RUNS_FINAL})",
            note="Synthetic calibration target check (design constraint only).",
        )
    )
    notes.append(
        f"Measured P10-P90 interval band check at percentiles {PERCENTILE_P10:.0f}-{PERCENTILE_P90:.0f} "
        f"across held-out seed baseline KPIs: {coverage_90_pct:.1f}%."
    )

    sens_path = _resolve_repo_path("data/sensitivity.json")
    if sens_path.exists():
        sens = json.loads(sens_path.read_text(encoding="utf-8"))
        top = sens.get("ranked_results", [])
        if top:
            notes.append(
                f"Top +/-20% sensitivity driver: {top[0]['constant']} "
                f"(max |d_on_time|={top[0]['max_abs_delta_on_time_prob']:.2f})."
            )

    return ValidationResults(
        generated_at_tick=max(0, int(current_tick)),
        checks=checks,
        coverage_90_pct=coverage_90_pct,
        mae_by_kpi=mae_by_kpi,
        envelope_in_range_pass_rate=env_in_pass,
        envelope_out_of_range_block_rate=env_out_block,
        number_guard_valid_pass_rate=ng_valid_rate,
        number_guard_invalid_reject_rate=ng_invalid_rate,
        notes=notes,
    )
