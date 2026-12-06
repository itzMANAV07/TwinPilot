import schemasJson from "../schemas.json";

export const SCHEMA_BUNDLE_TITLE: string = schemasJson.title;
export const SHOCK_ENUM_VALUES: readonly string[] = schemasJson.enums.ShockName;
export const TRUST_POLICY_DECISION_VALUES: readonly string[] =
  schemasJson.enums.TrustPolicyDecision;

export type AssetId = "CNC1" | "PRS1" | "CNV1" | "CHL1";
export type DecisionType =
  | "maintenance_shift"
  | "tariff_shift"
  | "speed_change"
  | "combined";
export type ChipName = "R" | "E" | "D";
export type ChipStatus = "Pass" | "Warn" | "Block" | "n/a";
export type OverallTrustStatus = "Pass" | "Warn" | "Block";
export type TrustResultLabel =
  | "Normal"
  | "Caution"
  | "UNVERIFIED, advisory only";
export type GateStatus = "green" | "amber" | "red";
export type CompilePath = "llm" | "rules" | "form";
export type ShockName =
  | "rush_order"
  | "peak_tariff"
  | "inject_drift"
  | "sensor_fault";
export type TrustPolicyDecision =
  | "allow"
  | "allow_with_acknowledgement"
  | "refuse";

export const SCENARIO_BOUNDS = {
  shift_hours: { min: -12, max: 72, step: 1, defaultValue: 0 },
  speed_multiplier: { min: 0.8, max: 1.3, step: 0.01, defaultValue: 1.0 },
  speed_duration_hours: { min: 1, max: 168 },
  batch_offset_hours: { min: 0, max: 24, step: 1, defaultValue: 0 },
  order_quantity_delta_pct: { min: -50, max: 200, step: 5, defaultValue: 0 },
  horizon_hours: { min: 1, max: 168, step: 1, defaultValue: 72 },
} as const;

export const ASSET_NAMES: readonly AssetId[] =
  schemasJson.models.AssetState.properties.asset_id.enum as AssetId[];

export interface ScenarioSpec {
  scenario_id: string;
  decision_type: DecisionType;
  asset_id: AssetId;
  shift_hours: number;
  speed_multiplier: number;
  speed_duration_hours?: number | null;
  batch_offset_hours: number;
  order_quantity_delta_pct: number;
  horizon_hours: number;
  ambient_offset_c?: number | null;
  reported_issue?: string | null;
  source_text: string;
}

export interface TwinParameters {
  wear_multiplier: number;
  temp_bias_c: number;
  cycle_time_factor: number;
}

export interface AssetState {
  asset_id: AssetId;
  temp_c: number;
  wear: number;
  vibration_mm_s: number;
  power_kw: number;
  running: boolean;
  under_maintenance: boolean;
  under_repair: boolean;
  remaining_downtime_ticks: number;
}

export interface TwinSnapshot {
  snapshot_id: string;
  tick: number;
  clock_minutes: number;
  ambient_temp_c: number;
  ambient_offset_c: number;
  assets: Record<AssetId, AssetState>;
  buffer_cnc_to_prs: number;
  buffer_prs_to_cnv: number;
  order_quantity: number;
  order_due_tick: number;
  order_completed_units: number;
  maintenance_start_tick: number;
  batch_start_tick: number;
  batch_offset_hours: number;
  chiller_on: boolean;
  twin_params: TwinParameters;
  last_telemetry_tick: number;
  drift_active: boolean;
  drift_injected_tick: number | null;
  peak_tariff_active: boolean;
  tariff_override: "off_peak" | "mid" | "peak" | null;
  sensor_fault_active: boolean;
}

export interface KPIBand {
  p10: number;
  p50: number;
  p90: number;
}

export interface ProbabilityKPI {
  value: number;
  wilson_low: number;
  wilson_high: number;
}

export interface SimKPIs {
  units_completed: KPIBand;
  on_time_probability: ProbabilityKPI;
  energy_cost: KPIBand;
  energy_kwh: KPIBand;
  breakdown_probability: ProbabilityKPI;
  unplanned_downtime_hours: KPIBand;
}

export interface SimResult {
  scenario_id: string;
  snapshot_tick: number;
  seed_set_id: string;
  path_used: string;
  n_runs: number;
  horizon_hours: number;
  kpis: SimKPIs;
  wall_time_ms: number;
  consistency_passed: boolean;
  consistency_errors: string[];
}

export interface GateRuleCheck {
  rule_id: string;
  description: string;
  passed: boolean;
  blocking: boolean;
  borderline: boolean;
  value: number | null;
  threshold: number | null;
  message: string;
}

export interface GateResult {
  passed: boolean;
  status: GateStatus;
  rules_checked: GateRuleCheck[];
  violations: string[];
  borderline_rules: string[];
}

export interface SensorHealth {
  healthy: boolean;
  stale_ticks: number;
  is_stale: boolean;
  stuck: boolean;
  missing_frames: boolean;
  out_of_range: boolean;
  spike_detected: boolean;
  fault_tags: string[];
  reasons: string[];
  checked_at_tick: number;
}

export interface TrustChip {
  name: ChipName;
  label: string;
  status: ChipStatus;
  score: number | null;
  reason: string;
  active: boolean;
}

export interface TrustResult {
  gates: GateResult;
  chips: TrustChip[];
  status: OverallTrustStatus;
  result_label: TrustResultLabel;
  index: number;
  index_label: string;
  outcome_spread: Record<string, number>;
  policy_decision: TrustPolicyDecision;
  policy_reason: string;
  sensor_health: SensorHealth;
}

export interface KPIDelta {
  units_completed_p50_delta: number;
  on_time_probability_delta: number;
  energy_cost_p50_delta: number;
  energy_kwh_p50_delta: number;
  breakdown_probability_delta: number;
  unplanned_downtime_hours_p50_delta: number;
}

export interface Deltas {
  operator_vs_baseline: KPIDelta;
  recommended_vs_baseline: KPIDelta;
  recommended_vs_operator: KPIDelta;
}

export interface Counterfactual {
  available: boolean;
  scenario: ScenarioSpec | null;
  sim_result: SimResult | null;
  gate_result: GateResult | null;
  normalised_distance: number | null;
  summary: string;
}

export interface BranchResult {
  branch_id: string;
  label: string;
  scenario: ScenarioSpec;
  sim_result: SimResult;
  gate_result: GateResult;
  trust_result: TrustResult;
  is_recommended: boolean;
  is_in_envelope: boolean;
  hourly_trajectory: HourlyTrajectoryPoint[];
  risk_attributions: RiskAttribution[];
}

export interface RiskAttribution {
  driver: "Maintenance timing" | "Production speed" | "Batch timing";
  contribution: number;
  screening_runs: number;
}

export interface HourlyTrajectoryPoint {
  hour: number;
  prs1_temperature_c: number;
  prs1_wear: number;
  cumulative_units: number;
  buffer_cnc_to_prs: number;
  buffer_prs_to_cnv: number;
  cumulative_failure_risk: number;
  tariff_tier: "off_peak" | "mid" | "peak";
}

export interface RunResponse {
  scenario_id: string;
  snapshot_tick: number;
  request_supported: boolean;
  request_message: string;
  operator_guidance: string;
  order_target_units: number | null;
  order_hours_available: number | null;
  baseline: BranchResult;
  operator_plan: BranchResult;
  recommended_plan: BranchResult;
  alternatives: BranchResult[];
  branches: BranchResult[];
  deltas: Deltas;
  counterfactual: Counterfactual | null;
  display_facts: string[];
  trust_summary: TrustResult;
  budget_exceeded: boolean;
  partial: boolean;
  offline_cached: boolean;
  degradation_applied: string[];
  explanation: string[];
  explanation_source: "llm" | "template";
}

export interface ProgressResponse {
  scenario_id: string;
  phase: string;
  runs_done: number;
  runs_total: number;
  completed: boolean;
  budget_exceeded: boolean;
  partial_branches: BranchResult[];
}

export interface CompileResponse {
  scenario: ScenarioSpec | null;
  compile_path: CompilePath;
  valid: boolean;
  request_supported: boolean;
  operator_guidance: string;
  clamped: boolean;
  clamp_notes: string[];
  gate_precheck: GateResult | null;
  message: string;
}

export interface ApproveRequest {
  scenario_id: string;
  branch_id: string;
  operator: string;
  acknowledged_warnings: boolean;
  notes?: string;
}

export interface WorkOrder {
  work_order_id: string;
  scenario: ScenarioSpec;
  branch_id: string;
  branch_label: string;
  snapshot_tick: number;
  kpi_summary: SimKPIs;
  gate_result: GateResult;
  trust_snapshot: TrustResult;
  acknowledged_warnings: boolean;
  operator: string;
  timestamp: string;
  prev_hash: string;
  hash: string;
}

export interface ResidualPoint {
  tick: number;
  r_value: number;
  status: OverallTrustStatus;
  event_marker: string | null;
  tag_errors: Record<string, number>;
}

export interface ValidationCheckItem {
  name: string;
  marker: "verification" | "calibration";
  passed: boolean;
  measured: string;
  target: string;
  note: string;
}

export interface ValidationSectionPayload {
  method: string;
  n: number;
  seed: number;
  measured: Record<string, unknown>;
}

export interface ValidationResults {
  generated_at_tick: number;
  checks: ValidationCheckItem[];
  coverage_90_pct: number | null;
  mae_by_kpi: Record<string, number>;
  envelope_in_range_pass_rate: number | null;
  envelope_out_of_range_block_rate: number | null;
  number_guard_valid_pass_rate: number | null;
  number_guard_invalid_reject_rate: number | null;
  notes: string[];
  sections?: Record<string, ValidationSectionPayload>;
  limitations?: string[];
}

export interface TelemetryFrame {
  tick: number;
  asset_id: AssetId;
  rpm_multiplier: number;
  temperature: number | null;
  vibration: number | null;
  power_kw: number | null;
  wear_index: number;
  queue_length: number;
  tariff_tier: string;
  ambient_temp_c: number;
}

export interface SnapshotSummary {
  snapshot_id: string;
  tick: number;
  clock_minutes: number;
  ambient_temp_c: number;
  order_quantity: number;
  order_due_tick: number;
  maintenance_start_tick: number;
  batch_start_tick: number;
  chiller_on: boolean;
  drift_active: boolean;
  peak_tariff_active: boolean;
  tariff_override: "off_peak" | "mid" | "peak" | null;
  sensor_fault_active: boolean;
  prs1_temp_c: number;
  prs1_wear: number;
  prs1_vib_mm_s: number;
  cnc1_temp_c: number;
  twin_params: TwinParameters;
}

export interface HealthResponse {
  status: string;
  tick: number;
  pool_active: boolean;
  pool_workers: number;
  pool_status?: string;
  ledger_journal_mode: string;
  ledger_verified?: boolean;
  ledger_verify_reason?: string;
  offline_mode: boolean;
  http_telemetry_enabled: boolean;
  virtual_sensor_active?: boolean;
  stale_ticks?: number;
  drift_flag: boolean;
  sensor_healthy: boolean;
  security_note: string;
  llm_provider?: string;
  llm_model?: string;
  llm_fallback_active?: boolean;
  llm_fallback_reason?: string;
  surrogate_enabled?: boolean;
  surrogate_status?: string;
  log_file?: string;
}

export interface VirtualSensorResponse {
  virtual_sensor_active: boolean;
  tick: number;
  missed_telemetry_ticks: number;
  stale_ticks: number;
  sensor_healthy: boolean;
  r_chip: TrustChip | null;
}

export interface StateResponse {
  tick: number;
  snapshot_summary: SnapshotSummary;
  snapshot: TwinSnapshot;
  latest_frames: Partial<Record<AssetId, TelemetryFrame>>;
  trust_chips: TrustChip[];
  trust_status: OverallTrustStatus;
  trust_result_label: TrustResultLabel;
  trust_index: number;
  trust_index_label: string;
  trust_policy_decision: TrustPolicyDecision;
  trust_policy_reason: string;
  drift_flag: boolean;
  consecutive_non_pass_ticks: number;
  sensor_health: SensorHealth;
  virtual_sensor_active?: boolean;
  r_history: ResidualPoint[];
  active_scenario_id: string | null;
}

export interface WsTelemetryMessage {
  tick: number;
  frame_tick: number;
  tariff_tier: string;
  ambient_temp_c: number;
  drift_flag: boolean;
  sensor_healthy: boolean;
  r_chip: TrustChip | null;
  frames: Partial<Record<AssetId, TelemetryFrame>>;
}

export interface ShockResponse {
  status: string;
  shock: string;
  tick: number;
  details: Record<string, unknown>;
  snapshot_summary: SnapshotSummary;
}

export interface DemoSetupRequest {
  scenario_press_wear: number;
  order_due_hours: number;
  tariff_tier: "auto" | "off_peak" | "mid" | "peak";
}

export interface DemoSetupResponse {
  status: string;
  tick: number;
  details: DemoSetupRequest & { order_due_tick: number };
  snapshot_summary: SnapshotSummary;
}

export interface RecalibrateResponse {
  accepted: boolean;
  stage1_status: string;
  stage2_status: string;
  reason: string;
  previous_theta: TwinParameters;
  new_theta: TwinParameters;
  fitted_temp_bias_c: number | null;
  fitted_wear_multiplier: number | null;
  temp_residual_before: number;
  temp_residual_after: number;
  residual_improvement_pct: number;
  post_drift_ticks: number;
  at_bound: boolean;
  sensor_healthy: boolean;
  drift_flag: boolean;
  r_history: ResidualPoint[];
}

export interface RollbackResponse {
  rolled_back: boolean;
  reason: string;
  restored_theta: TwinParameters;
  replaced_theta: TwinParameters;
}

export interface LedgerEntryRecord {
  entry_id: number;
  timestamp: string;
  event_type: string;
  payload: Record<string, unknown>;
  prev_hash: string;
  hash: string;
}

export interface LedgerListResponse {
  entries: LedgerEntryRecord[];
  count: number;
  security_note: string;
}

export interface LedgerVerifyResponse {
  verified: boolean;
  valid: boolean;
  checked_entries: number;
  total_entries: number;
  first_broken_entry_id: number | null;
  reason: string;
  head_hash: string;
  security_note: string;
}
