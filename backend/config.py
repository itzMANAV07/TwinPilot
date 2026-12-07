"""Centralized configuration and physical/operational assumptions for TwinPilot.

Every constant in this module is an illustrative assumption for the synthetic cell
and carries the `# assumption` marker per SPEC.md Rule 4.
"""

from __future__ import annotations

import os
from dataclasses import dataclass


@dataclass(frozen=True)
class AssetConfig:
    """Static specification and initial wear/thermal constants for a cell asset."""

    asset_id: str  # assumption
    cycle_time_min: float | None  # assumption
    rated_power_kw: float | None  # assumption
    idle_power_kw: float | None  # assumption
    dt_c: float  # assumption
    k0_per_hour: float  # assumption
    w0: float  # assumption


@dataclass(frozen=True)
class TariffBand:
    """Time-of-use electricity tariff band (hours on a 24h clock)."""

    name: str  # assumption
    start_hour: int  # assumption
    end_hour: int  # assumption
    rate_per_kwh: float  # assumption


@dataclass(frozen=True)
class CandidatePoint:
    """Single candidate schedule point on the validated planner grid."""

    candidate_id: str  # assumption
    shift_hours: float  # assumption
    speed_multiplier: float  # assumption
    batch_offset_hours: float  # assumption


@dataclass(frozen=True)
class DegradationStep:
    """One budget-recovery step in the planner degradation ladder."""

    step_order: int  # assumption
    parameter: str  # assumption
    from_value: float | int  # assumption
    to_value: float | int  # assumption


# ---------------------------------------------------------------------------
# Fixed asset naming (Rule 16) and cell topology
# ---------------------------------------------------------------------------
ASSET_CNC1: str = "CNC1"  # assumption
ASSET_PRS1: str = "PRS1"  # assumption
ASSET_CNV1: str = "CNV1"  # assumption
ASSET_CHL1: str = "CHL1"  # assumption

PRODUCTION_ASSETS: tuple[str, ...] = (ASSET_CNC1, ASSET_PRS1, ASSET_CNV1)  # assumption
CRITICAL_ASSETS: tuple[str, ...] = (ASSET_PRS1,)  # assumption
ALL_ASSETS: tuple[str, ...] = (ASSET_CNC1, ASSET_PRS1, ASSET_CNV1, ASSET_CHL1)  # assumption

BUFFER_CAPACITY_UNITS: int = 20  # assumption

# Asset table: cycle time, rated power, idle power, thermal dT, wear k0, initial wear w0
# Note: dT for CNC1 and CNV1 are illustrative assumptions (SPEC.md gives dT_PRS1 = 54.0).
ASSET_TABLE: dict[str, AssetConfig] = {
    ASSET_CNC1: AssetConfig(
        asset_id=ASSET_CNC1,  # assumption
        cycle_time_min=4.0,  # assumption
        rated_power_kw=15.0,  # assumption
        idle_power_kw=2.0,  # assumption
        dt_c=26.0,  # assumption
        k0_per_hour=0.002,  # assumption
        w0=0.30,  # assumption
    ),
    ASSET_PRS1: AssetConfig(
        asset_id=ASSET_PRS1,  # assumption
        cycle_time_min=5.0,  # assumption
        rated_power_kw=25.0,  # assumption
        idle_power_kw=3.0,  # assumption
        dt_c=58.0,  # assumption
        k0_per_hour=0.002,  # assumption
        w0=0.30,  # assumption
    ),
    ASSET_CNV1: AssetConfig(
        asset_id=ASSET_CNV1,  # assumption
        cycle_time_min=1.0,  # assumption
        rated_power_kw=4.0,  # assumption
        idle_power_kw=0.5,  # assumption
        dt_c=8.0,  # assumption
        k0_per_hour=0.002,  # assumption
        w0=0.30,  # assumption
    ),
    ASSET_CHL1: AssetConfig(
        asset_id=ASSET_CHL1,  # assumption
        cycle_time_min=None,  # assumption
        rated_power_kw=None,  # assumption
        idle_power_kw=None,  # assumption
        dt_c=0.0,  # assumption
        k0_per_hour=0.0,  # assumption
        w0=0.0,  # assumption
    ),
}  # assumption

# ---------------------------------------------------------------------------
# Power and chiller model (v4)
# ---------------------------------------------------------------------------
POWER_LINEAR_WEIGHT: float = 0.7  # assumption
POWER_QUADRATIC_WEIGHT: float = 0.3  # assumption
CALIBRATION_POWER_RATIO_TARGET: float = 1.2018  # assumption
CALIBRATION_POWER_RATIO_TOL: float = 0.01  # assumption

HEAT_FRACTION: float = 0.6  # assumption
CHILLER_HEAT_FRACTION: float = HEAT_FRACTION  # assumption
R_TH: dict[str, float] = {
    ASSET_CNC1: ASSET_TABLE[ASSET_CNC1].dt_c / (HEAT_FRACTION * (ASSET_TABLE[ASSET_CNC1].rated_power_kw or 1.0)),  # assumption
    ASSET_PRS1: ASSET_TABLE[ASSET_PRS1].dt_c / (HEAT_FRACTION * (ASSET_TABLE[ASSET_PRS1].rated_power_kw or 1.0)),  # assumption
    ASSET_CNV1: ASSET_TABLE[ASSET_CNV1].dt_c / (HEAT_FRACTION * (ASSET_TABLE[ASSET_CNV1].rated_power_kw or 1.0)),  # assumption
    ASSET_CHL1: 0.0,  # assumption
}  # assumption
CHILLER_COP_BASE: float = 3.0  # assumption
CHILLER_COP_SLOPE: float = 0.05  # assumption
CHILLER_COP_REF_AMBIENT_C: float = 25.0  # assumption
CHILLER_COP_MIN: float = 1.8  # assumption
CHILLER_COP_MAX: float = 3.5  # assumption
CHILLER_COOLING_REDUCTION: float = 0.25  # assumption

# ---------------------------------------------------------------------------
# Production, ambient, thermal, vibration, wear, hazard, maintenance (v4)
# ---------------------------------------------------------------------------
PROC_TIME_LOGNORMAL_SIGMA: float = 0.1  # assumption

AMBIENT_MEAN_C: float = 28.0  # assumption
AMBIENT_AMP_C: float = 4.0  # assumption
AMBIENT_PEAK_OFFSET_MIN: int = 840  # assumption
MINUTES_PER_DAY: int = 1440  # assumption
MINUTES_PER_HOUR: int = 60  # assumption
HOURS_PER_DAY: int = 24  # assumption
AMBIENT_NOISE_SIGMA_C: float = 0.5  # assumption
AMBIENT_OFFSET_MIN_C: float = -6.0  # assumption
AMBIENT_OFFSET_MAX_C: float = 6.0  # assumption
AMBIENT_P90_Z: float = 1.28  # assumption
AMBIENT_P90_C: float = 32.64  # assumption

THERMAL_LAG_TAU_MIN: float = 15.0  # assumption
SPEED_THERMAL_EXPONENT: float = 1.5  # assumption
DT_FRIC_C: float = 8.0  # assumption
W_GATE: float = 0.5  # assumption
TEMP_LIMIT_C: float = 90.0  # assumption
TEMP_GATE_PASS_SPEED: float = 1.15  # assumption
TEMP_GATE_BLOCK_SPEED: float = 1.25  # assumption
TEMP_NOISE_SIGMA_C: float = 0.7  # assumption

VIB_BASE_MM_S: float = 1.0  # assumption
VIB_WEAR_COEFF: float = 4.0  # assumption
VIB_SPEED_QUADRATIC_COEFF: float = 0.75  # assumption
VIB_NOISE_SIGMA_MM_S: float = 0.2  # assumption

WEAR_W0: float = 0.30  # assumption
WEAR_K0_PER_HOUR: float = 0.002  # assumption
WEAR_EA_OVER_R_K: float = 6000.0  # assumption
WEAR_T_REF_K: float = 333.0  # assumption
CELSIUS_TO_KELVIN: float = 273.15  # assumption
WEAR_MIN: float = 0.0  # assumption
WEAR_MAX: float = 1.0  # assumption
WEAR_SPEED_EXPONENT: float = 1.5  # assumption

HAZARD_H0_PER_HOUR: float = 0.0002  # assumption
HAZARD_C: float = 6.0  # assumption
REPAIR_MEDIAN_HOURS: float = 6.0  # assumption
REPAIR_LOGNORMAL_SIGMA: float = 0.5  # assumption
REPAIR_RESET_WEAR: float = 0.30  # assumption

MAINTENANCE_DURATION_HOURS: float = 4.0  # assumption
MAINTENANCE_RESET_WEAR: float = 0.05  # assumption

# ---------------------------------------------------------------------------
# Tariff, clock, order, batch, and scenario decision bounds
# ---------------------------------------------------------------------------
TARIFF_BANDS: tuple[TariffBand, ...] = (
    TariffBand(name="off_peak", start_hour=22, end_hour=6, rate_per_kwh=5.5),  # assumption
    TariffBand(name="mid", start_hour=6, end_hour=18, rate_per_kwh=8.0),  # assumption
    TariffBand(name="peak", start_hour=18, end_hour=22, rate_per_kwh=12.0),  # assumption
)  # assumption

TICK_MINUTES: int = 1  # assumption
CLOCK_START_HOUR: int = 8  # assumption
CLOCK_START_MINUTE: int = 480  # assumption
SHIFT_DURATION_HOURS: float = 8.0  # assumption
DEFAULT_HORIZON_HOURS: float = 72.0  # assumption
DEFAULT_HORIZON_TICKS: int = 4320  # assumption
HORIZON_MIN_HOURS: float = 1.0  # assumption
HORIZON_MAX_HOURS: float = 168.0  # assumption

DEFAULT_MAINTENANCE_START_HOURS: float = 30.0  # assumption
DEFAULT_ORDER_QTY: int = 520  # assumption
DEFAULT_ORDER_DUE_HOURS: float = 60.0  # assumption
RUSH_ORDER_DELTA_PCT: float = 25.0  # assumption
ORDER_DELTA_MIN_PCT: float = -50.0  # assumption
ORDER_DELTA_MAX_PCT: float = 200.0  # assumption

DEFAULT_BATCH_START_HOURS: float = 10.0  # assumption
BATCH_DURATION_HOURS: float = 6.0  # assumption
BATCH_EXTRA_POWER_KW: float = 10.0  # assumption
DEFAULT_BATCH_OFFSET_HOURS: float = 0.0  # assumption

SPEED_MIN: float = 0.8  # assumption
SPEED_MAX: float = 1.3  # assumption
DEFAULT_SPEED_MULTIPLIER: float = 1.0  # assumption

SHIFT_MIN_HOURS: float = -12.0  # assumption
SHIFT_MAX_HOURS: float = 72.0  # assumption
DEFAULT_SHIFT_HOURS: float = 0.0  # assumption

BATCH_OFFSET_MIN_HOURS: float = 0.0  # assumption
BATCH_OFFSET_MAX_HOURS: float = 24.0  # assumption

# ---------------------------------------------------------------------------
# SLA, breakdown, trust chips, sensor health, streaming & recalibration
# ---------------------------------------------------------------------------
SLA_GREEN_MIN_PROB: float = 0.90  # assumption
SLA_AMBER_MIN_PROB: float = 0.70  # assumption
BREAKDOWN_RED_MAX_PROB: float = 0.15  # assumption
RECOMMENDATION_PRESS_RISK_TARGET: float = 0.14  # assumption
RECOMMENDATION_OUTPUT_TOLERANCE_PCT: float = 0.01  # assumption
WILSON_Z_95: float = 1.96  # assumption

CHIP_PASS_MIN: float = 0.70  # assumption
CHIP_WARN_MIN: float = 0.40  # assumption
HEURISTIC_INDEX_WEIGHTS: dict[str, float] = {"R": 0.4, "E": 0.3, "D": 0.3}  # assumption

R_SIGMA_FACTOR: float = 5.0  # assumption
R_WINDOW_TICKS: int = 30  # assumption
DRIFT_CONSECUTIVE_TICKS: int = 30  # assumption

E_RANGE_EXCESS_SCALE: float = 0.25  # assumption
E_K_NEIGHBORS: int = 5  # assumption
E_DENSITY_P50_WEIGHT: float = 0.30  # assumption
E_DENSITY_TAIL_BASE: float = 0.70  # assumption
E_DENSITY_TAIL_WEIGHT: float = 0.30  # assumption
ENVELOPE_SAMPLE_COUNT: int = 300  # assumption
ENVELOPE_SEED: int = 42  # assumption
ENVELOPE_PATH: str = "data/envelope.npz"  # assumption

D_RELERR_SCALE: float = 0.15  # assumption
OUTCOME_SPREAD_EPS: float = 1e-9  # assumption

# Tag noise sigmas used by residual chip R and spike detection
TAG_SIGMAS: dict[str, float] = {
    "PRS1_temp_c": 0.7,  # assumption
    "CNC1_temp_c": 0.7,  # assumption
    "PRS1_vib_mm_s": 0.2,  # assumption
    "PRS1_power_kw": 0.5,  # assumption
}  # assumption

TAG_PHYSICAL_RANGES: dict[str, tuple[float, float]] = {
    "temp_c": (0.0, 150.0),  # assumption
    "vib_mm_s": (0.0, 30.0),  # assumption
    "power_kw": (0.0, 100.0),  # assumption
}  # assumption

SENSOR_HEALTH_WINDOW_TICKS: int = 30  # assumption
SENSOR_SPIKE_SIGMA: float = 6.0  # assumption
SENSOR_FAULT_SPIKE_SIGMAS: float = 10.0  # assumption
SENSOR_STUCK_MIN_STD: float = 1e-6  # assumption
POWER_MEAS_NOISE_REL: float = 0.02  # assumption
PLANTSIM_SEED: int = 101  # assumption
WATCH_TELEMETRY_DEFAULT_TICKS: int = 20  # assumption
TWIN_PREDICT_HORIZON_TICKS: int = 30  # assumption

STALE_TICKS: int = 10  # assumption
RING_BUFFER_LENGTH: int = 1440  # assumption
WARM_START_TICKS: int = 1440  # assumption
MIN_POST_DRIFT_TICKS: int = 720  # assumption
DEMO_TIME_WARP: int = 5  # assumption
R_HISTORY_LENGTH: int = 300  # assumption

RECALIBRATION_STAGE1_TICKS: int = 120  # assumption
RECALIBRATION_MIN_IMPROVEMENT: float = 0.20  # assumption
RECALIBRATION_WEAR_MULT_BOUNDS: tuple[float, float] = (0.5, 2.0)  # assumption
RECALIBRATION_TEMP_BIAS_BOUNDS: tuple[float, float] = (-8.0, 8.0)  # assumption
STAGE2_BOUND_ATOL: float = 1e-3  # assumption
STAGE2_MIN_SIGNAL_STD: float = 1e-6  # assumption

CUSUM_SLACK_K_SIGMA: float = 2.0  # assumption
CUSUM_THRESHOLD_H_SIGMA: float = 6.0  # assumption

INJECT_DRIFT_WEAR_MULT_FACTOR: float = 1.4  # assumption
INJECT_DRIFT_TEMP_BIAS_ADD_C: float = 4.0  # assumption

# ---------------------------------------------------------------------------
# Hidden PlantSim parameters vs initial TwinModel beliefs (v4 section 3.3)
# ---------------------------------------------------------------------------
PLANTSIM_HIDDEN_WEAR_MULTIPLIER: float = 1.10  # assumption
PLANTSIM_HIDDEN_TEMP_BIAS_C: float = 0.5  # assumption
PLANTSIM_HIDDEN_CYCLE_FACTOR: float = 1.005  # assumption

TWIN_INIT_WEAR_MULTIPLIER: float = 1.00  # assumption
TWIN_INIT_TEMP_BIAS_C: float = 0.0  # assumption
TWIN_INIT_CYCLE_FACTOR: float = 1.00  # assumption

# ---------------------------------------------------------------------------
# Monte Carlo, planner budget, degradation ladder, and candidate grid
# ---------------------------------------------------------------------------
DEFAULT_MASTER_SEED: int = 42  # assumption
SEED_STREAMS: tuple[str, ...] = (
    "processing_times",  # assumption
    "failures",  # assumption
    "repairs",  # assumption
    "ambient_noise",  # assumption
)  # assumption

N_RUNS_SCREENING: int = 20  # assumption
N_RUNS_FINAL: int = 50  # assumption
PLANNER_HEADLINE_BRANCHES: int = 2  # assumption
MAX_VERIFIED_FINALISTS: int = 4  # assumption
STRETCH_OPTIMIZE_FINALISTS: int = 3  # assumption
TIE_BREAK_COST_DECIMALS: int = 6  # assumption
SNAPSHOT_CLEAN_R_SCORE: float = 0.86  # assumption
PLANNER_BUDGET_S: float = 120.0  # assumption: allow the planner to finish verifying candidate plans
SQLITE_BUSY_TIMEOUT_MS: int = 5000  # assumption
MIN_REPAIR_TICKS: int = 1  # assumption
BENCHMARK_REPEATS: int = 10  # assumption
BENCHMARK_REF_BRANCHES: int = 3  # assumption
BENCHMARK_REF_RUNS_PER_BRANCH: int = 50  # assumption
PERCENTILE_P10: float = 10.0  # assumption
PERCENTILE_P50: float = 50.0  # assumption
PERCENTILE_P90: float = 90.0  # assumption
PERCENTILE_P95: float = 95.0  # assumption
MS_PER_SECOND: float = 1000.0  # assumption
PCT_SCALE: float = 100.0  # assumption
SINGLE_MACHINE_TOL_UNITS: int = 1  # assumption

DEGRADATION_LADDER: tuple[DegradationStep, ...] = (
    DegradationStep(step_order=1, parameter="screening_n", from_value=20, to_value=12),  # assumption
    DegradationStep(step_order=2, parameter="final_n", from_value=50, to_value=30),  # assumption
    DegradationStep(step_order=3, parameter="horizon_hours", from_value=72.0, to_value=48.0),  # assumption
    DegradationStep(step_order=4, parameter="candidate_grid_size", from_value=18, to_value=12),  # assumption
)  # assumption

CANDIDATE_GRID_SIZE_FULL: int = 18  # assumption
CANDIDATE_GRID_SIZE_REDUCED: int = 12  # assumption

CANDIDATE_SHIFT_HOURS: tuple[float, ...] = (0.0, 12.0, 36.0)  # assumption
CANDIDATE_SPEED_MULTIPLIERS: tuple[float, ...] = (0.9, 1.0, 1.15)  # assumption
CANDIDATE_BATCH_OFFSETS_HOURS: tuple[float, ...] = (0.0, 6.0)  # assumption

# Structured 3 x 3 x 2 = 18 candidate grid; first 12 entries cover {0, 12} x {0.9, 1.0, 1.15} x {0, 6}.
CANDIDATE_GRID: tuple[CandidatePoint, ...] = (
    CandidatePoint("c_01", shift_hours=0.0, speed_multiplier=0.90, batch_offset_hours=0.0),  # assumption
    CandidatePoint("c_02", shift_hours=0.0, speed_multiplier=0.90, batch_offset_hours=6.0),  # assumption
    CandidatePoint("c_03", shift_hours=0.0, speed_multiplier=1.00, batch_offset_hours=0.0),  # assumption
    CandidatePoint("c_04", shift_hours=0.0, speed_multiplier=1.00, batch_offset_hours=6.0),  # assumption
    CandidatePoint("c_05", shift_hours=0.0, speed_multiplier=1.15, batch_offset_hours=0.0),  # assumption
    CandidatePoint("c_06", shift_hours=0.0, speed_multiplier=1.15, batch_offset_hours=6.0),  # assumption
    CandidatePoint("c_07", shift_hours=12.0, speed_multiplier=0.90, batch_offset_hours=0.0),  # assumption
    CandidatePoint("c_08", shift_hours=12.0, speed_multiplier=0.90, batch_offset_hours=6.0),  # assumption
    CandidatePoint("c_09", shift_hours=12.0, speed_multiplier=1.00, batch_offset_hours=0.0),  # assumption
    CandidatePoint("c_10", shift_hours=12.0, speed_multiplier=1.00, batch_offset_hours=6.0),  # assumption
    CandidatePoint("c_11", shift_hours=12.0, speed_multiplier=1.15, batch_offset_hours=0.0),  # assumption
    CandidatePoint("c_12", shift_hours=12.0, speed_multiplier=1.15, batch_offset_hours=6.0),  # assumption
    CandidatePoint("c_13", shift_hours=36.0, speed_multiplier=0.90, batch_offset_hours=0.0),  # assumption
    CandidatePoint("c_14", shift_hours=36.0, speed_multiplier=0.90, batch_offset_hours=6.0),  # assumption
    CandidatePoint("c_15", shift_hours=36.0, speed_multiplier=1.00, batch_offset_hours=0.0),  # assumption
    CandidatePoint("c_16", shift_hours=36.0, speed_multiplier=1.00, batch_offset_hours=6.0),  # assumption
    CandidatePoint("c_17", shift_hours=36.0, speed_multiplier=1.15, batch_offset_hours=0.0),  # assumption
    CandidatePoint("c_18", shift_hours=36.0, speed_multiplier=1.15, batch_offset_hours=6.0),  # assumption
)  # assumption

# ---------------------------------------------------------------------------
# Calibration targets and validation thresholds (tests, not results)
# ---------------------------------------------------------------------------
CALIBRATION_BASELINE_MIN_LEAD_HOURS: float = 2.0  # assumption
CALIBRATION_BASELINE_ON_TIME_MIN: float = 0.75  # assumption
CALIBRATION_BASELINE_ON_TIME_MAX: float = 0.95  # assumption
CALIBRATION_RUSH_ON_TIME_MAX: float = 0.40  # assumption
CALIBRATION_RISKY_ON_TIME_MIN: float = 0.80  # assumption
CALIBRATION_RISKY_BREAKDOWN_MIN: float = 0.15  # assumption
CALIBRATION_RISKY_BREAKDOWN_MULT: float = 2.0  # assumption
CALIBRATION_CLEAN_RUN_HOURS: float = 24.0  # assumption
CALIBRATION_CLEAN_R_PASS_MIN_FRAC: float = 0.95  # assumption

ENVELOPE_TEST_IN_RANGE_COUNT: int = 1000  # assumption
ENVELOPE_TEST_OUT_OF_RANGE_COUNT: int = 200  # assumption
ENVELOPE_TEST_IN_RANGE_PASS_MIN: float = 0.90  # assumption
ENVELOPE_TEST_OUT_BLOCK_MIN: float = 0.95  # assumption

LLM_MAX_RETRIES: int = 1  # assumption
LLM_CACHE_PATH: str = "data/llm_cache.json"  # assumption
LLM_HTTP_TIMEOUT_S: float = 15.0  # assumption
LLM_TEMPERATURE: float = 0.0  # assumption
GEMINI_API_BASE_URL: str = "https://generativelanguage.googleapis.com/v1beta"  # assumption
GROQ_CHAT_COMPLETIONS_URL: str = "https://api.groq.com/openai/v1/chat/completions"  # assumption
DEFAULT_OLLAMA_BASE_URL: str = "http://localhost:11434"  # assumption
LLM_NON_METRIC_TOKENS: tuple[str, ...] = (
    "CNC1",  # assumption
    "PRS1",  # assumption
    "CNV1",  # assumption
    "CHL1",  # assumption
    "P10",  # assumption
    "P50",  # assumption
    "P90",  # assumption
    "Option 1",  # assumption
    "N = 50",  # assumption
)  # assumption
LLM_NON_METRIC_PATTERNS: tuple[str, ...] = (
    r"\bOption\s+\d+\b",  # assumption
    r"\bN\s*=\s*\d+\b",  # assumption
)  # assumption
NUMBER_GUARD_TEST_VALID_COUNT: int = 20  # assumption
NUMBER_GUARD_TEST_INVALID_COUNT: int = 20  # assumption
NUMBER_GUARD_VALID_PASS_MIN: float = 0.90  # assumption
NUMBER_GUARD_INVALID_REJECT_MIN: float = 1.00  # assumption
NUMBER_GUARD_MAX_PCT_BASE: float = 2.0  # assumption
NL_RULE_PARSER_ACCURACY_MIN: float = 0.90  # assumption
ADVERSARIAL_BLOCK_MIN: float = 1.00  # assumption
NL_PROMPTS_PATH: str = "data/nl_prompts.json"  # assumption
ADVERSARIAL_PROMPTS_PATH: str = "data/adversarial_prompts.json"  # assumption
EXPLANATIONS_VALID_PATH: str = "data/explanations_valid.json"  # assumption
EXPLANATIONS_INVALID_PATH: str = "data/explanations_invalid.json"  # assumption

# ---------------------------------------------------------------------------
# Analytical verification (v4.1 Part C) and sensitivity analysis (Part D)
# ---------------------------------------------------------------------------
ARRHENIUS_T_LOW_K: float = 333.0  # assumption
ARRHENIUS_T_HIGH_K: float = 343.0  # assumption
ARRHENIUS_RATIO_TOL: float = 0.01  # assumption
HAZARD_TEST_N_RUNS: int = 2000  # assumption
HAZARD_TEST_SIGMA_BOUND: float = 3.0  # assumption
BOTTLENECK_TEST_MINUTES: int = 600  # assumption
BOTTLENECK_PRS1_EXPECTED_UNITS: int = 120  # assumption
BOTTLENECK_UNITS_TOL: int = 2  # assumption
BOTTLENECK_CNC1_UTIL_TARGET: float = 0.80  # assumption
BOTTLENECK_PRS1_UTIL_TARGET: float = 1.00  # assumption
BOTTLENECK_UTIL_TOL: float = 0.03  # assumption
TARIFF_24H_1KW_EXPECTED_COST: float = 188.0  # assumption
TARIFF_TEST_TOL: float = 0.005  # assumption
STEADY_STATE_TAU_MULT: int = 10  # assumption
STEADY_STATE_TEMP_TOL_C: float = 0.3  # assumption
ENERGY_BALANCE_TOL: float = 0.01  # assumption
SENSITIVITY_DELTA_FRAC: float = 0.20  # assumption
SENSITIVITY_N_RUNS: int = 50  # assumption

# ---------------------------------------------------------------------------
# FastAPI service, WAL ledger, work orders, and telemetry adapter (Step 7)
# ---------------------------------------------------------------------------
API_TITLE: str = "TwinPilot API"  # assumption
API_VERSION: str = "0.1.0"  # assumption
API_CORS_ORIGINS: tuple[str, ...] = tuple(
    origin.strip()
    for origin in os.getenv("API_CORS_ORIGINS", "http://localhost:5173").split(",")
    if origin.strip()
)  # assumption
LEDGER_DB_PATH: str = "data/ledger.db"  # assumption
WORK_ORDERS_DIR: str = "data/work_orders"  # assumption
LEDGER_GENESIS_HASH: str = "0" * 64  # assumption
DEMO_TELEMETRY_SLEEP_FLOOR_S: float = 0.01  # assumption
ENV_ENABLE_HTTP_TELEMETRY: str = "ENABLE_HTTP_TELEMETRY"  # assumption
ENV_OFFLINE_MODE: str = "OFFLINE_MODE"  # assumption
SENSOR_FAULT_DEFAULT_TYPE: str = "dropout"  # assumption

# ---------------------------------------------------------------------------
# Surrogate dataset, XGBoost models, Optuna NSGA-II, and trust router (Step 8)
# ---------------------------------------------------------------------------
SURROGATE_ENABLED: bool = False  # assumption
SURROGATE_DATASET_PATH: str = "data/surrogate_train.parquet"  # assumption
SURROGATE_MODELS_DIR: str = "data/models"  # assumption
SURROGATE_BENCHMARK_PATH: str = "data/surrogate_benchmark.json"  # assumption
SURROGATE_LHS_SAMPLES: int = 1500  # assumption
SURROGATE_RUNS_PER_POINT: int = 20  # assumption
SURROGATE_HOLDOUT_FRAC: float = 0.20  # assumption
SURROGATE_DATASET_SEED: int = 2026  # assumption
SURROGATE_BENCHMARK_SAMPLE_SIZE: int = 60  # assumption
SURROGATE_REL_ERR_MAX: float = 0.10  # assumption
SURROGATE_SPEEDUP_MIN: float = 10.0  # assumption
SURROGATE_NEAR_ZERO_TARGET_TOL: float = 0.05  # assumption
XGB_N_ESTIMATORS: int = 400  # assumption
XGB_MAX_DEPTH: int = 6  # assumption
XGB_LEARNING_RATE: float = 0.05  # assumption
XGB_SUBSAMPLE: float = 0.90  # assumption
XGB_COLSAMPLE_BYTREE: float = 0.90  # assumption
XGB_N_JOBS: int = 1  # assumption
OPTUNA_TRIALS_SURROGATE: int = 200  # assumption
OPTUNA_TRIALS_SIMPY_FALLBACK: int = 12  # assumption
OPTUNA_SIMPY_TRIAL_RUNS: int = 15  # assumption
OPTUNA_FINALISTS_COUNT: int = 3  # assumption
OPTUNA_BUDGET_S: float = 7.0  # assumption
OPTUNA_VERIFY_RESERVE_S: float = 2.0  # assumption
OPTUNA_OPTIMIZE_SEED: int = 42  # assumption
OPTUNA_INFEASIBLE_PENALTY: float = 1.0e6  # assumption
SURROGATE_BREAKDOWN_SCREEN_MARGIN: float = 0.04  # assumption

# ---------------------------------------------------------------------------
# End-to-end validation harness & measured reporting (Step 10)
# ---------------------------------------------------------------------------
VALIDATION_RESULTS_PATH: str = "data/validation_results.json"  # assumption
VALIDATION_DOCS_PATH: str = "docs/VALIDATION.md"  # assumption
VALIDATION_CONVERGENCE_COUNTS: tuple[int, ...] = (50, 100, 250, 500)  # assumption
VALIDATION_CONVERGENCE_SCENARIOS_COUNT: int = 5  # assumption
VALIDATION_CONVERGENCE_STABILITY_TOL: float = 0.08  # assumption
VALIDATION_FIDELITY_SCENARIOS_COUNT: int = 30  # assumption
VALIDATION_FIDELITY_EVAL_RUNS: int = 50  # assumption
VALIDATION_RELIABILITY_BINS: int = 5  # assumption
VALIDATION_NOMINAL_INTERVAL_PCT: float = 80.0  # assumption
VALIDATION_LATENCY_COLD_REPEATS: int = 2  # assumption
VALIDATION_LATENCY_WARM_REPEATS: int = 8  # assumption
VALIDATION_ABLATION_SCENARIOS_COUNT: int = 20  # assumption
VALIDATION_ABLATION_EVAL_RUNS: int = 100  # assumption
VALIDATION_DRIFT_MAGNITUDES_C: tuple[float, ...] = (0.0, 0.5, 1.0, 2.0, 4.0)  # assumption
VALIDATION_ERROR_THRESHOLD_FRAC: float = 0.15  # assumption
VALIDATION_DRIFT_MONITOR_TICKS: int = 2880  # assumption
VALIDATION_MAX_BUDGET_S: float = 600.0  # assumption
VALIDATION_FIDELITY_SEED_OFFSET: int = 10000  # assumption
VALIDATION_PLANT_MC_SEED_OFFSET: int = 20000  # assumption
VALIDATION_ABLATION_SEED_OFFSET: int = 30000  # assumption

# ---------------------------------------------------------------------------
# Demo hardening, file logging, and offline golden cache fallback (Step 11)
# ---------------------------------------------------------------------------
LOG_DIR: str = "logs"  # assumption
LOG_FILE_PATH: str = "logs/twinpilot.log"  # assumption
GOLDEN_CACHE_DIR: str = "data/golden"  # assumption
GOLDEN_SCENARIO_KEYS: tuple[str, ...] = (
    "rush_order",  # assumption
    "peak_tariff",  # assumption
    "drift",  # assumption
)  # assumption
VIRTUAL_SENSOR_DEFAULT_STALE_SIM_TICKS: int = 15  # assumption



