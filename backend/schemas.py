"""Single source of truth for every TwinPilot Pydantic v2 data schema.

Rule 2: Never rename or remove a field. Adding an optional field requires
approval and a line in CHANGELOG.md.
"""

from __future__ import annotations

from enum import Enum
from typing import Any, Literal

from pydantic import BaseModel, ConfigDict, Field, field_validator

from backend.config import (
    AMBIENT_OFFSET_MAX_C,
    AMBIENT_OFFSET_MIN_C,
    BATCH_OFFSET_MAX_HOURS,
    BATCH_OFFSET_MIN_HOURS,
    BUFFER_CAPACITY_UNITS,
    DEFAULT_HORIZON_HOURS,
    HORIZON_MAX_HOURS,
    HORIZON_MIN_HOURS,
    ORDER_DELTA_MAX_PCT,
    ORDER_DELTA_MIN_PCT,
    SHIFT_MAX_HOURS,
    SHIFT_MIN_HOURS,
    SPEED_MAX,
    SPEED_MIN,
)

AssetId = Literal["CNC1", "PRS1", "CNV1", "CHL1"]
DecisionType = Literal[
    "maintenance_shift",
    "tariff_shift",
    "speed_change",
    "combined",
]
ChipName = Literal["R", "E", "D"]
ChipStatus = Literal["Pass", "Warn", "Block", "n/a"]
OverallTrustStatus = Literal["Pass", "Warn", "Block"]
TrustResultLabel = Literal["Normal", "Caution", "UNVERIFIED, advisory only"]
GateStatus = Literal["green", "amber", "red"]
CompilePath = Literal["llm", "rules", "form"]


class TrustPolicyDecision(str, Enum):
    """Backend-enforced approval policy derived from overall trust."""

    ALLOW = "allow"
    ALLOW_WITH_ACKNOWLEDGEMENT = "allow_with_acknowledgement"
    REFUSE = "refuse"


class ShockName(str, Enum):
    """Supported scenario shock injections."""

    RUSH_ORDER = "rush_order"
    PEAK_TARIFF = "peak_tariff"
    INJECT_DRIFT = "inject_drift"
    SENSOR_FAULT = "sensor_fault"


def _validate_range(value: float, low: float, high: float, field_name: str) -> float:
    """Validate that a numeric field lies within [low, high] with a clear error."""
    if value < low or value > high:
        raise ValueError(
            f"{field_name} must be between {low} and {high}, got {value}."
        )
    return value


class ScenarioSpec(BaseModel):
    """Validated specification for a what-if decision scenario.

    Validation strictly rejects out-of-range parameters; clamping is handled
    separately downstream when converting untrusted inputs.
    """

    model_config = ConfigDict(extra="forbid")

    scenario_id: str = Field(..., min_length=1, description="Unique scenario identifier.")
    decision_type: DecisionType = Field(
        ..., description="Category of operator decision."
    )
    asset_id: AssetId = Field(..., description="Target cell asset identifier.")
    shift_hours: float = Field(
        default=0.0,
        description="Shift applied to scheduled maintenance start in hours.",
    )
    speed_multiplier: float = Field(
        default=1.0,
        description="Production speed multiplier applied to the cell.",
    )
    speed_duration_hours: float | None = Field(
        default=None,
        description="Optional duration of a temporary production speed change; then speed returns to baseline.",
    )
    batch_offset_hours: float = Field(
        default=0.0,
        description="Deferrable batch offset from default 18:00 start in hours.",
    )
    order_quantity_delta_pct: float = Field(
        default=0.0,
        description="Percentage change applied to default order quantity.",
    )
    horizon_hours: float = Field(
        default=DEFAULT_HORIZON_HOURS,
        description="Simulation look-ahead horizon in hours.",
    )
    ambient_offset_c: float | None = Field(
        default=None,
        ge=AMBIENT_OFFSET_MIN_C,
        le=AMBIENT_OFFSET_MAX_C,
        description="Optional modeled ambient temperature baseline change, in Celsius.",
    )
    reported_issue: Literal["unusual_sound"] | None = Field(
        default=None,
        max_length=80,
        description="Short tag for an operator-reported machine symptom; not sensor-confirmed.",
    )
    source_text: str = Field(
        default="",
        description="Original operator prompt or form summary.",
    )

    @field_validator("shift_hours")
    @classmethod
    def check_shift_hours(cls, value: float) -> float:
        """Ensure shift_hours stays within validated config bounds."""
        return _validate_range(value, SHIFT_MIN_HOURS, SHIFT_MAX_HOURS, "shift_hours")

    @field_validator("speed_multiplier")
    @classmethod
    def check_speed_multiplier(cls, value: float) -> float:
        """Ensure speed_multiplier stays within validated config bounds."""
        return _validate_range(value, SPEED_MIN, SPEED_MAX, "speed_multiplier")

    @field_validator("speed_duration_hours")
    @classmethod
    def check_speed_duration_hours(cls, value: float | None) -> float | None:
        """Require a positive, bounded duration when a temporary speed is requested."""
        if value is None:
            return None
        if value <= 0.0 or value > HORIZON_MAX_HOURS:
            raise ValueError(
                f"speed_duration_hours must be between 0 and {HORIZON_MAX_HOURS}, got {value}."
            )
        return value

    @field_validator("batch_offset_hours")
    @classmethod
    def check_batch_offset_hours(cls, value: float) -> float:
        """Ensure batch_offset_hours stays within validated config bounds."""
        return _validate_range(
            value, BATCH_OFFSET_MIN_HOURS, BATCH_OFFSET_MAX_HOURS, "batch_offset_hours"
        )

    @field_validator("order_quantity_delta_pct")
    @classmethod
    def check_order_quantity_delta_pct(cls, value: float) -> float:
        """Ensure order_quantity_delta_pct stays within validated config bounds."""
        return _validate_range(
            value,
            ORDER_DELTA_MIN_PCT,
            ORDER_DELTA_MAX_PCT,
            "order_quantity_delta_pct",
        )

    @field_validator("horizon_hours")
    @classmethod
    def check_horizon_hours(cls, value: float) -> float:
        """Ensure horizon_hours is strictly positive and within validated bounds."""
        if value <= 0.0:
            raise ValueError(f"horizon_hours must be positive, got {value}.")
        return _validate_range(
            value, HORIZON_MIN_HOURS, HORIZON_MAX_HOURS, "horizon_hours"
        )


class TwinParameters(BaseModel):
    """Current model parameters believed by TwinModel."""

    wear_multiplier: float = Field(..., ge=0.0)
    temp_bias_c: float = Field(...)
    cycle_time_factor: float = Field(..., gt=0.0)


class AssetState(BaseModel):
    """Point-in-time operational state of a single cell asset."""

    asset_id: AssetId
    temp_c: float
    wear: float = Field(..., ge=0.0, le=1.0)
    vibration_mm_s: float = Field(..., ge=0.0)
    power_kw: float = Field(..., ge=0.0)
    running: bool
    under_maintenance: bool = False
    under_repair: bool = False
    remaining_downtime_ticks: int = Field(default=0, ge=0)


class TwinSnapshot(BaseModel):
    """Immutable tick-stamped snapshot used as the common fork point for branches."""

    model_config = ConfigDict(frozen=True)

    snapshot_id: str = Field(..., min_length=1)
    tick: int = Field(..., ge=0)
    clock_minutes: int = Field(..., ge=0)
    ambient_temp_c: float
    ambient_offset_c: float = Field(
        default=0.0,
        ge=AMBIENT_OFFSET_MIN_C,
        le=AMBIENT_OFFSET_MAX_C,
    )
    assets: dict[AssetId, AssetState]
    buffer_cnc_to_prs: int = Field(..., ge=0, le=BUFFER_CAPACITY_UNITS)
    buffer_prs_to_cnv: int = Field(..., ge=0, le=BUFFER_CAPACITY_UNITS)
    order_quantity: int = Field(..., ge=1)
    order_due_tick: int = Field(..., ge=0)
    order_completed_units: int = Field(..., ge=0)
    maintenance_start_tick: int = Field(..., ge=0)
    batch_start_tick: int = Field(..., ge=0)
    batch_offset_hours: float = Field(
        default=0.0,
        ge=BATCH_OFFSET_MIN_HOURS,
        le=BATCH_OFFSET_MAX_HOURS,
    )
    chiller_on: bool = True
    twin_params: TwinParameters
    last_telemetry_tick: int = Field(..., ge=0)
    drift_active: bool = False
    drift_injected_tick: int | None = Field(default=None, ge=0)
    peak_tariff_active: bool = False
    tariff_override: Literal["off_peak", "mid", "peak"] | None = None
    sensor_fault_active: bool = False


class KPIBand(BaseModel):
    """Quantile summary across Monte Carlo runs."""

    p10: float
    p50: float
    p90: float


class ProbabilityKPI(BaseModel):
    """Point-estimate probability with a 95% Wilson score interval."""

    value: float = Field(..., ge=0.0, le=1.0)
    wilson_low: float = Field(..., ge=0.0, le=1.0)
    wilson_high: float = Field(..., ge=0.0, le=1.0)


class SimKPIs(BaseModel):
    """Full set of simulation KPIs reported for a branch."""

    units_completed: KPIBand
    on_time_probability: ProbabilityKPI
    energy_cost: KPIBand
    energy_kwh: KPIBand
    breakdown_probability: ProbabilityKPI
    unplanned_downtime_hours: KPIBand


class SimResult(BaseModel):
    """Output from executing a branch in the SimPy Monte Carlo simulator."""

    scenario_id: str = Field(..., min_length=1)
    snapshot_tick: int = Field(..., ge=0)
    seed_set_id: str = Field(..., min_length=1)
    path_used: str = Field(..., min_length=1)
    n_runs: int = Field(..., ge=1)
    horizon_hours: float = Field(..., gt=0.0)
    kpis: SimKPIs
    wall_time_ms: float = Field(..., ge=0.0)
    consistency_passed: bool = True
    consistency_errors: list[str] = Field(default_factory=list)


class HourlyTrajectoryPoint(BaseModel):
    """Hourly state sample from one seeded SimPy trajectory."""

    hour: int = Field(..., ge=0)
    prs1_temperature_c: float
    prs1_wear: float = Field(..., ge=0.0, le=1.0)
    cumulative_units: int = Field(..., ge=0)
    buffer_cnc_to_prs: int = Field(..., ge=0)
    buffer_prs_to_cnv: int = Field(..., ge=0)
    cumulative_failure_risk: float = Field(..., ge=0.0, le=1.0)
    tariff_tier: Literal["off_peak", "mid", "peak"]


class RiskAttribution(BaseModel):
    """Screening-level Shapley contribution to press-failure probability."""

    driver: Literal["Maintenance timing", "Production speed", "Batch timing"]
    contribution: float = Field(..., ge=-1.0, le=1.0)
    screening_runs: int = Field(..., ge=1)


class GateRuleCheck(BaseModel):
    """Evaluation outcome for a single deterministic gate rule."""

    rule_id: str = Field(..., min_length=1)
    description: str
    passed: bool
    blocking: bool = True
    borderline: bool = False
    value: float | None = None
    threshold: float | None = None
    message: str = ""


class GateResult(BaseModel):
    """Aggregated deterministic gate check results for a plan or scenario."""

    passed: bool
    status: GateStatus
    rules_checked: list[GateRuleCheck] = Field(default_factory=list)
    violations: list[str] = Field(default_factory=list)
    borderline_rules: list[str] = Field(default_factory=list)


class SensorHealth(BaseModel):
    """Sensor integrity status across the 30-tick evaluation window."""

    healthy: bool
    stale_ticks: int = Field(..., ge=0)
    is_stale: bool
    stuck: bool
    missing_frames: bool
    out_of_range: bool
    spike_detected: bool
    fault_tags: list[str] = Field(default_factory=list)
    reasons: list[str] = Field(default_factory=list)
    checked_at_tick: int = Field(..., ge=0)


class TrustChip(BaseModel):
    """Individual trust chip status (R, E, or D)."""

    name: ChipName
    label: str
    status: ChipStatus
    score: float | None = Field(default=None, ge=0.0, le=1.0)
    reason: str
    active: bool = True


class TrustResult(BaseModel):
    """Complete trust assessment and backend approval policy decision."""

    gates: GateResult
    chips: list[TrustChip]
    status: OverallTrustStatus
    result_label: TrustResultLabel
    index: float = Field(..., ge=0.0, le=100.0)
    index_label: str = Field(default="heuristic index, not calibrated")
    outcome_spread: dict[str, float] = Field(default_factory=dict)
    policy_decision: TrustPolicyDecision
    policy_reason: str = ""
    sensor_health: SensorHealth


class KPIDelta(BaseModel):
    """Code-computed KPI differences between two simulation branches."""

    units_completed_p50_delta: float
    on_time_probability_delta: float
    energy_cost_p50_delta: float
    energy_kwh_p50_delta: float
    breakdown_probability_delta: float
    unplanned_downtime_hours_p50_delta: float


class Deltas(BaseModel):
    """Pairwise code-computed deltas across baseline, operator, and recommended plans."""

    operator_vs_baseline: KPIDelta
    recommended_vs_baseline: KPIDelta
    recommended_vs_operator: KPIDelta


class Counterfactual(BaseModel):
    """Closest gate-passing candidate to the operator plan."""

    available: bool
    scenario: ScenarioSpec | None = None
    sim_result: SimResult | None = None
    gate_result: GateResult | None = None
    normalised_distance: float | None = Field(default=None, ge=0.0)
    summary: str = ""


class BranchResult(BaseModel):
    """Evaluated branch combining scenario, simulation KPIs, gates, and trust."""

    branch_id: str = Field(..., min_length=1)
    label: str = Field(..., min_length=1)
    scenario: ScenarioSpec
    sim_result: SimResult
    gate_result: GateResult
    trust_result: TrustResult
    is_recommended: bool = False
    is_in_envelope: bool = True
    hourly_trajectory: list[HourlyTrajectoryPoint] = Field(default_factory=list)
    risk_attributions: list[RiskAttribution] = Field(default_factory=list)


class RunResponse(BaseModel):
    """Full response payload returned by POST /scenario/run."""

    scenario_id: str = Field(..., min_length=1)
    snapshot_tick: int = Field(..., ge=0)
    request_supported: bool = True
    request_message: str = Field(default="", max_length=500)
    operator_guidance: str = Field(default="", max_length=500)
    order_target_units: int | None = Field(
        default=None,
        ge=0,
        description="Order units the branch plans must complete before the active deadline.",
    )
    order_hours_available: float | None = Field(
        default=None,
        ge=0.0,
        description="Hours remaining until the active order deadline at comparison start.",
    )
    baseline: BranchResult
    operator_plan: BranchResult
    recommended_plan: BranchResult
    alternatives: list[BranchResult] = Field(default_factory=list)
    branches: list[BranchResult]
    deltas: Deltas
    counterfactual: Counterfactual | None = None
    display_facts: list[str] = Field(default_factory=list)
    trust_summary: TrustResult
    budget_exceeded: bool = False
    partial: bool = False
    offline_cached: bool = False
    degradation_applied: list[str] = Field(default_factory=list)
    explanation: list[str] = Field(default_factory=list)
    explanation_source: Literal["llm", "template"] = "template"


class ProgressResponse(BaseModel):
    """Incremental simulation progress reported by GET /scenario/progress/{scenario_id}."""

    scenario_id: str = Field(..., min_length=1)
    phase: str = Field(..., min_length=1)
    runs_done: int = Field(..., ge=0)
    runs_total: int = Field(..., ge=0)
    completed: bool
    budget_exceeded: bool = False
    partial_branches: list[BranchResult] = Field(default_factory=list)


class ApproveRequest(BaseModel):
    """Request payload for POST /approve."""

    scenario_id: str = Field(..., min_length=1)
    branch_id: str = Field(..., min_length=1)
    operator: str = Field(..., min_length=1)
    acknowledged_warnings: bool = False
    notes: str = ""


class WorkOrder(BaseModel):
    """Read-only work order produced upon backend-approved plan sign-off."""

    work_order_id: str = Field(..., min_length=1)
    scenario: ScenarioSpec
    branch_id: str = Field(..., min_length=1)
    branch_label: str = Field(..., min_length=1)
    snapshot_tick: int = Field(..., ge=0)
    kpi_summary: SimKPIs
    gate_result: GateResult
    trust_snapshot: TrustResult
    acknowledged_warnings: bool
    operator: str = Field(..., min_length=1)
    timestamp: str = Field(..., min_length=1)
    prev_hash: str = Field(..., min_length=1)
    hash: str = Field(..., min_length=1)


class LedgerEntry(BaseModel):
    """Hash-chained audit ledger record stored in SQLite."""

    entry_id: int = Field(..., ge=1)
    work_order: WorkOrder
    prev_hash: str = Field(..., min_length=1)
    hash: str = Field(..., min_length=1)
    created_at: str = Field(..., min_length=1)


class CompileResponse(BaseModel):
    """Response payload for POST /scenario/compile."""

    scenario: ScenarioSpec | None = None
    compile_path: CompilePath
    valid: bool
    request_supported: bool = True
    operator_guidance: str = Field(default="", max_length=500)
    clamped: bool = False
    clamp_notes: list[str] = Field(default_factory=list)
    gate_precheck: GateResult | None = None
    message: str = ""


class RunRequest(BaseModel):
    """Request payload for POST /scenario/run."""

    scenario: ScenarioSpec
    use_surrogate: bool = False
    n_runs: int | None = Field(default=None, ge=1)
    request_supported: bool = True
    request_message: str = Field(default="", max_length=500)
    operator_guidance: str = Field(default="", max_length=500)


class ResidualPoint(BaseModel):
    """Single tick entry in the residual health R history."""

    tick: int = Field(..., ge=0)
    r_value: float = Field(..., ge=0.0, le=1.0)
    status: OverallTrustStatus
    event_marker: str | None = None
    tag_errors: dict[str, float] = Field(default_factory=dict)


class ValidationCheckItem(BaseModel):
    """Single verification or calibration check entry for validation reporting."""

    name: str = Field(..., min_length=1)
    marker: Literal["verification", "calibration"]
    passed: bool
    measured: str
    target: str
    note: str = ""


class ValidationResults(BaseModel):
    """Measured validation and calibration summary for GET /validation/results."""

    generated_at_tick: int = Field(..., ge=0)
    checks: list[ValidationCheckItem] = Field(default_factory=list)
    coverage_90_pct: float | None = None
    mae_by_kpi: dict[str, float] = Field(default_factory=dict)
    envelope_in_range_pass_rate: float | None = None
    envelope_out_of_range_block_rate: float | None = None
    number_guard_valid_pass_rate: float | None = None
    number_guard_invalid_reject_rate: float | None = None
    notes: list[str] = Field(default_factory=list)
    sections: dict[str, Any] = Field(default_factory=dict)
    limitations: list[str] = Field(default_factory=list)


class OptimizeRequest(BaseModel):
    """Request payload for POST /optimize."""

    scenario: ScenarioSpec
    n_runs: int | None = Field(default=None, ge=1)
    base_seed: int | None = None


class OptimizeResponse(BaseModel):
    """Response payload for POST /optimize returning three SimPy-verified finalists."""

    scenario_id: str = Field(..., min_length=1)
    snapshot_tick: int = Field(..., ge=0)
    finalists: list[BranchResult] = Field(..., min_length=1)
    path_used: Literal["surrogate_nsga2", "simpy_nsga2"]
    surrogate_enabled: bool
    surrogate_used: bool
    n_trials: int = Field(..., ge=1)
    warnings: list[str] = Field(default_factory=list)
    trust_result: TrustResult
    surrogate_rel_err: float | None = Field(default=None, ge=0.0)
    wall_time_ms: float = Field(..., ge=0.0)

