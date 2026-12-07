import React, { useEffect, useState } from "react";
import type {
  BranchResult,
  DemoSetupRequest,
  DemoSetupResponse,
  OverallTrustStatus,
  RecalibrateResponse,
  RollbackResponse,
  ShockResponse,
  WorkOrder,
} from "../types/api";
import {
  formatGroupedInt,
  formatLocaleTimestamp,
  type FriendlyErrorInfo,
} from "../utils/format";
import { planDisplayName, scenarioChangeLabels } from "../utils/planPresentation";
import { ErrorCard } from "./FeedbackUi";
import { StatusIcon } from "./StatusBadge";
import { humanizeAssetReferences } from "../utils/assetNames";

const TRUST_ORDER: Record<OverallTrustStatus, number> = {
  Pass: 0,
  Warn: 1,
  Block: 2,
};

function friendlyGateBlockReason(branch: BranchResult): string {
  const failedRule = branch.gate_result.rules_checked.find(
    (rule) => rule.blocking && !rule.passed
  );
  if (failedRule?.rule_id === "breakdown_risk") {
    const risk = failedRule.value === null ? "high" : `${Math.round(failedRule.value * 100)}%`;
    const limit = failedRule.threshold === null ? "the safety limit" : `${Math.round(failedRule.threshold * 100)}%`;
    return `Press-failure risk is ${risk}, above the ${limit} limit. Approval is paused.`;
  }
  if (failedRule?.rule_id === "prs1_steady_state_temp") {
    return "The press could exceed its temperature limit. Approval is paused.";
  }
  if (failedRule?.rule_id === "speed_in_range") {
    return "The speed change is outside the checked range. Approval is paused.";
  }
  if (failedRule?.rule_id === "reported_symptom_precaution") {
    return "A reported unusual sound needs reduced speed and earlier maintenance before approval.";
  }
  return "This plan did not pass a safety check. Review the plan before approving.";
}

interface ApprovePanelProps {
  expanded: boolean;
  onExpand: () => void;
  selectedBranch: BranchResult | null;
  requestSupported: boolean;
  running: boolean;
  telemetryStale: boolean;
  liveTrustStatus: OverallTrustStatus;
  liveTrustReason: string;
  approveBusy: boolean;
  approvedOrder: WorkOrder | null;
  approveError: FriendlyErrorInfo | null;
  onApprove: (operatorName: string, acknowledgedWarnings: boolean) => void;
  onVerifyLedger: () => void;
}

export const ApprovePanel: React.FC<ApprovePanelProps> = React.memo(
  ({
    expanded,
    onExpand,
    selectedBranch,
    requestSupported,
    running,
    telemetryStale,
    liveTrustStatus,
    liveTrustReason,
    approveBusy,
    approvedOrder,
    approveError,
    onApprove,
    onVerifyLedger,
  }) => {
    const [operatorName, setOperatorName] = useState("operator");
    const [ackWarnings, setAckWarnings] = useState(false);

    useEffect(() => {
      setAckWarnings(false);
    }, [selectedBranch?.branch_id, liveTrustStatus]);

    const branchTrustStatus: OverallTrustStatus =
      selectedBranch?.trust_result.status ?? liveTrustStatus;
    const effectiveTrustStatus: OverallTrustStatus =
      TRUST_ORDER[liveTrustStatus] >= TRUST_ORDER[branchTrustStatus]
        ? liveTrustStatus
        : branchTrustStatus;

    const gateBlocked = selectedBranch ? !selectedBranch.gate_result.passed : false;
    const trustBlocked = effectiveTrustStatus === "Block";
    const needsWarningAck = effectiveTrustStatus === "Warn";
    const alreadyApproved = approvedOrder !== null;

    let disableReason = "";
    if (alreadyApproved && approvedOrder) {
      disableReason = `Already approved (${approvedOrder.work_order_id}): Approve cannot be pressed twice for this run.`;
    } else if (telemetryStale) {
      disableReason = "Telemetry is more than 10 ticks old. Approval is locked until fresh readings return.";
    } else if (running) {
      disableReason = "Finalist verification is still running.";
    } else if (!requestSupported) {
      disableReason = "This idea was not simulated, so it cannot be approved as a work order.";
    } else if (!selectedBranch) {
      disableReason = "Run a comparison to choose a plan first.";
    } else if (gateBlocked) {
      disableReason = friendlyGateBlockReason(selectedBranch);
    } else if (trustBlocked) {
      disableReason =
        TRUST_ORDER[liveTrustStatus] >= TRUST_ORDER[branchTrustStatus]
          ? liveTrustReason || "Live trust is Block (recalibrate or fix sensor fault)."
          : `${humanizeAssetReferences(selectedBranch.trust_result.policy_reason)} Re-run scenario if drift was just recalibrated.`;
    } else if (needsWarningAck && !ackWarnings) {
      disableReason =
        'Trust is Caution: tick "I have read the trust warnings" before approving.';
    } else if (!operatorName.trim()) {
      disableReason = "Enter an operator name before approving.";
    }

    const approveDisabled =
      approveBusy ||
      running ||
      telemetryStale ||
      alreadyApproved ||
      !requestSupported ||
      !operatorName.trim() ||
      !selectedBranch ||
      gateBlocked ||
      trustBlocked ||
      (needsWarningAck && !ackWarnings);

    const summaryText = approvedOrder
      ? `Approved ${approvedOrder.work_order_id} (${approvedOrder.branch_label})`
      : !requestSupported
        ? "Request not simulated · approval paused"
      : telemetryStale
        ? "Telemetry stale · approval locked"
      : running
        ? "Verifying finalists…"
      : selectedBranch
        ? gateBlocked
          ? `${planDisplayName(selectedBranch)} · review required`
          : `Ready for ${planDisplayName(selectedBranch)}${disableReason ? " · blocked" : ""}`
        : "Disabled until a simulation run completes";

    return (
      <section
        className={`panel step-card approve-panel ${
          expanded ? "step-active" : "step-collapsed"
        } ${!selectedBranch ? "step-disabled" : ""}`}
        aria-label="Approve"
      >
        <button
          type="button"
          className="step-header"
          aria-expanded={expanded}
          onClick={onExpand}
        >
          <span className="step-title-group">
            <span className="step-heading">Decide</span>
          </span>
          {!expanded && <span className="step-summary">{summaryText}</span>}
          <span className="step-chevron" aria-hidden="true">
            {!selectedBranch ? "Waiting for run" : expanded ? "▾" : "▸"}
          </span>
        </button>

        {expanded && (
          <div className="step-body">
            <div className="subpanel-header">
              <span className="muted-sm">
                Creates a work order. Nothing is sent to the machines.
              </span>
              <div className="inline-badges">
                {selectedBranch && (
                  <span className="pill badge-neutral">
                    Plan: {planDisplayName(selectedBranch)}
                  </span>
                )}
              </div>
            </div>

            <div className="approve-form-row">
              <label htmlFor="operator-name-input" className="field-label">
                Operator name:
              </label>
              <input
                id="operator-name-input"
                type="text"
                className="text-input-sm"
                value={operatorName}
                disabled={!selectedBranch || alreadyApproved || running || telemetryStale}
                onChange={(e) => setOperatorName(e.target.value)}
              />
            </div>

            {needsWarningAck &&
              selectedBranch &&
              !gateBlocked &&
              !trustBlocked &&
              !alreadyApproved && (
                <label className="warn-ack-checkbox">
                  <input
                    type="checkbox"
                    checked={ackWarnings}
                    onChange={(e) => setAckWarnings(e.target.checked)}
                  />
                  <span>I have read the trust warnings</span>
                </label>
              )}

            <div className="btn-row">
              <button
                type="button"
                className={`btn-approve ${running ? "approval-verifying" : ""}`}
                disabled={approveDisabled}
                onClick={() => onApprove(operatorName.trim(), ackWarnings)}
              >
                {approveBusy
                  ? "Issuing Work Order..."
                  : alreadyApproved
                    ? "Work Order Issued"
                    : running
                      ? "Verifying finalists…"
                      : "Approve"}
              </button>
            </div>

            {disableReason && (
              <p className="approve-disabled-reason" role="status">
                Approve disabled: {disableReason}
              </p>
            )}

            {approveError && (
              <ErrorCard
                error={approveError}
                onRetry={
                  !approveDisabled
                    ? () => onApprove(operatorName.trim(), ackWarnings)
                    : undefined
                }
              />
            )}

            {approvedOrder && (
              <div className="success-box" role="status">
                <div className="success-head">
                  <StatusIcon tone="pass" />
                  <strong>Work Order Created: {approvedOrder.work_order_id}</strong>
                </div>
                <div className="muted-sm">
                  Branch: {approvedOrder.branch_label} · Operator:{" "}
                  {approvedOrder.operator} · Tick:{" "}
                  {formatGroupedInt(approvedOrder.snapshot_tick)} ·{" "}
                  {formatLocaleTimestamp(approvedOrder.timestamp)}
                </div>
                <div className="hash-line">
                  Hash: <code>{approvedOrder.hash.slice(0, 16)}...</code>
                </div>
                <article className="printable-brief" data-print-brief>
                  <p className="print-brief-kicker">TwinPilot · Shift decision brief</p>
                  <h2>{approvedOrder.branch_label}</h2>
                  <p>Approved by {approvedOrder.operator} · {formatLocaleTimestamp(approvedOrder.timestamp)}</p>
                  <h3>Chosen schedule</h3>
                  <p>{scenarioChangeLabels(approvedOrder.scenario).join(" · ") || "No schedule change"}</p>
                  <h3>Expected outcome</h3>
                  <p>{Math.round(approvedOrder.kpi_summary.on_time_probability.value * 100)}% chance to meet the deadline · {Math.round(approvedOrder.kpi_summary.breakdown_probability.value * 100)}% press-failure risk · {formatGroupedInt(approvedOrder.kpi_summary.energy_cost.p50)} demo energy-cost units</p>
                  <h3>Operating envelope</h3>
                  <p>{approvedOrder.trust_snapshot.status} · {approvedOrder.gate_result.passed ? "All required plan checks passed" : "Plan checks require review"}</p>
                  <h3>Shapley risk drivers</h3>
                  {selectedBranch?.risk_attributions.length ? (
                    <>
                      <p>Screening-level estimate from {selectedBranch.risk_attributions[0].screening_runs} seeded runs. Advisory only; approval uses the full verified result.</p>
                      <ul>{[...selectedBranch.risk_attributions].sort((a, b) => Math.abs(b.contribution) - Math.abs(a.contribution)).map((driver) => <li key={driver.driver}>{driver.driver}: {driver.contribution > 0 ? "+" : ""}{(driver.contribution * 100).toFixed(1)} percentage points of press-failure risk</li>)}</ul>
                    </>
                  ) : (
                    <p>Attribution unavailable for this plan’s settings. The safety checks below show the measured limits used for approval.</p>
                  )}
                  <h3>Safety factors checked</h3>
                  <ul>{approvedOrder.gate_result.rules_checked.slice(0, 5).map((rule) => <li key={rule.rule_id}>{humanizeAssetReferences(rule.description)}: {rule.passed ? "within limit" : "outside limit"}{rule.value !== null && rule.threshold !== null ? ` (${rule.value.toFixed(2)} / ${rule.threshold.toFixed(2)})` : ""}</li>)}</ul>
                  <h3>Audit receipt</h3>
                  <p>Work order {approvedOrder.work_order_id} · SHA-256 ledger hash</p>
                  <code className="print-hash">{approvedOrder.hash}</code>
                </article>
                <div className="btn-row">
                  <button
                    type="button"
                    className="btn-secondary btn-sm"
                    onClick={() => window.print()}
                  >
                    Print decision brief
                  </button>
                  <button
                    type="button"
                    className="btn-secondary btn-sm"
                    onClick={onVerifyLedger}
                  >
                    Verify ledger
                  </button>
                </div>
              </div>
            )}
          </div>
        )}
      </section>
    );
  }
);
ApprovePanel.displayName = "ApprovePanel";

interface DemoControlsDockProps {
  open: boolean;
  onToggleOpen: () => void;
  setupBusy: boolean;
  setupResult: DemoSetupResponse | null;
  setupError: FriendlyErrorInfo | null;
  onApplyDemoSetup: (setup: DemoSetupRequest) => void;
  driftFlag: boolean;
  sensorHealthy: boolean;
  virtualSensorActive: boolean;
  virtualBusy: boolean;
  virtualError: FriendlyErrorInfo | null;
  shockBusy: string | null;
  shockResult: ShockResponse | null;
  shockError: FriendlyErrorInfo | null;
  recalBusy: boolean;
  recalResult: RecalibrateResponse | null;
  recalError: FriendlyErrorInfo | null;
  rollbackBusy: boolean;
  rollbackAvailable: boolean;
  rollbackResult: RollbackResponse | null;
  rollbackError: FriendlyErrorInfo | null;
  onTriggerShock: (
    name: "rush_order" | "peak_tariff" | "inject_drift" | "sensor_fault",
    faultOpts?: {
      fault_type?: "stuck" | "dropout" | "spike";
      clear?: boolean;
    }
  ) => void;
  onRecalibrate: () => void;
  onRollback: () => void;
  onToggleVirtualSensor: (enabled: boolean) => void;
}

export const DemoControlsDock: React.FC<DemoControlsDockProps> = React.memo(
  ({
    open,
    onToggleOpen,
    setupBusy,
    setupResult,
    setupError,
    onApplyDemoSetup,
    driftFlag,
    sensorHealthy,
    virtualSensorActive,
    virtualBusy,
    virtualError,
    shockBusy,
    shockResult,
    shockError,
    recalBusy,
    recalResult,
    recalError,
    rollbackBusy,
    rollbackAvailable,
    rollbackResult,
    rollbackError,
    onTriggerShock,
    onRecalibrate,
    onRollback,
    onToggleVirtualSensor,
  }) => {
    const [showDevPanel, setShowDevPanel] = useState(false);
    const [faultType, setFaultType] = useState<"dropout" | "stuck" | "spike">(
      "dropout"
    );
    const [pressWearPct, setPressWearPct] = useState(30);
    const [orderDueHours, setOrderDueHours] = useState(48);
    const [tariffTier, setTariffTier] = useState<DemoSetupRequest["tariff_tier"]>("auto");

    useEffect(() => {
      const onKeyDown = (e: KeyboardEvent) => {
        if (e.ctrlKey && e.shiftKey && e.key.toLowerCase() === "d") {
          e.preventDefault();
          onToggleOpen();
          setShowDevPanel((prev) => !prev);
        } else if (e.shiftKey && !e.ctrlKey && !e.altKey && e.key.toLowerCase() === "d") {
          e.preventDefault();
          onToggleOpen();
        }
      };
      window.addEventListener("keydown", onKeyDown);
      return () => window.removeEventListener("keydown", onKeyDown);
    }, [onToggleOpen]);

    return (
      <section className="panel dock-panel scenario-simulator-dock" aria-label="Scenario simulator dock" hidden={!open}>
        <div className="dock-open-heading"><strong>Scenario simulator</strong><span>Demo setup, drift, and sensor controls</span><button type="button" className="dock-close" onClick={onToggleOpen} aria-label="Close scenario simulator">×</button></div>
        {
          <div className="dock-body">
            <div className="controls-grid">
              <div className="subpanel demo-setup-panel">
                <div className="subpanel-header">
                  <h3>Set up a repeatable demo</h3>
                  <span className="demo-setup-tag">Demo inputs</span>
                </div>
                  <p className="muted-sm">
                  Set a press-wear assumption for plan comparisons; live sensor readings stay unchanged and the simulator calculates risk. Choose the tariff period to start from, then set when the 520-unit order is due.
                </p>
                <div className="demo-setup-fields">
                  <label className="demo-range-control">
                      <span><b>Scenario press wear</b><strong>{pressWearPct}%</strong></span>
                    <input
                      type="range"
                      min={5}
                      max={95}
                      step={5}
                      value={pressWearPct}
                      onChange={(event) => setPressWearPct(Number(event.target.value))}
                      aria-label="Simulated press wear percent"
                    />
                  </label>
                  <label className="demo-range-control">
                    <span><b>Order due in</b><strong>{orderDueHours}h</strong></span>
                    <input
                      type="range"
                      min={6}
                      max={72}
                      step={6}
                      value={orderDueHours}
                      onChange={(event) => setOrderDueHours(Number(event.target.value))}
                      aria-label="Hours until the order is due"
                    />
                  </label>
                  <label className="demo-select-control">
                      <span>Start tariff schedule at</span>
                    <select
                      value={tariffTier}
                      onChange={(event) => setTariffTier(event.target.value as DemoSetupRequest["tariff_tier"])}
                    >
                      <option value="auto">Current simulated time</option>
                      <option value="off_peak">Off-peak window</option>
                      <option value="mid">Mid-rate window</option>
                      <option value="peak">Peak-rate window</option>
                    </select>
                  </label>
                  <button
                    type="button"
                    className="btn-primary"
                    disabled={setupBusy}
                    onClick={() => onApplyDemoSetup({
                      scenario_press_wear: pressWearPct / 100,
                      order_due_hours: orderDueHours,
                      tariff_tier: tariffTier,
                    })}
                  >
                    {setupBusy ? "Applying setup…" : "Apply demo setup"}
                  </button>
                </div>
                {setupResult && (
                  <p className="demo-setup-result" role="status">
                    Ready: comparison wear {Math.round(setupResult.details.scenario_press_wear * 100)}%, {setupResult.details.tariff_tier === "auto" ? "current clock schedule" : `starting at ${setupResult.details.tariff_tier.replace("_", "-")}`}, due in {setupResult.details.order_due_hours}h. The order is reset to 520 units; live sensors are unchanged.
                  </p>
                )}
                {setupError && <ErrorCard error={setupError} />}
              </div>

              <div className="subpanel">
                <div className="subpanel-header">
                  <h3>Plant Shocks</h3>
                  {driftFlag && (
                    <span className="pill badge-block">
                      <StatusIcon tone="block" />
                      Drift Active
                    </span>
                  )}
                </div>
                <div className="btn-row">
                  <button
                    type="button"
                    className="btn-secondary"
                    disabled={shockBusy !== null}
                    onClick={() => onTriggerShock("rush_order")}
                  >
                    {shockBusy === "rush_order" ? "Applying..." : "Rush Order"}
                  </button>
                  <button
                    type="button"
                    className="btn-secondary"
                    disabled={shockBusy !== null}
                    onClick={() => onTriggerShock("peak_tariff")}
                  >
                    {shockBusy === "peak_tariff" ? "Comparing..." : "Peak Tariff"}
                  </button>
                  <button
                    type="button"
                    className="btn-danger-outline"
                    disabled={shockBusy !== null}
                    onClick={() => onTriggerShock("inject_drift")}
                  >
                    {shockBusy === "inject_drift" ? "Injecting..." : "Inject Drift"}
                  </button>
                </div>
                {shockResult && (
                  <p className="muted-sm">
                    {shockResult.shock === "peak_tariff" ? (
                      "Peak tariff scenario active. Comparing a 6-hour batch shift to off-peak."
                    ) : (
                      <>
                        Applied shock <strong>{shockResult.shock}</strong> at tick{" "}
                        {shockResult.tick} (Order:{" "}
                        {shockResult.snapshot_summary.order_quantity})
                      </>
                    )}
                  </p>
                )}
                {shockError && <ErrorCard error={shockError} />}
              </div>

              <div className="subpanel">
                <div className="subpanel-header">
                  <h3>Drift Recovery &amp; Sensors</h3>
                  {!sensorHealthy && (
                    <span className="pill badge-block">
                      <StatusIcon tone="block" />
                      Sensor Fault
                    </span>
                  )}
                </div>
                <div className="btn-row">
                  <button
                    type="button"
                    className={`btn-primary ${!sensorHealthy ? "recal-disabled" : ""}`}
                    disabled={recalBusy || !sensorHealthy}
                    onClick={onRecalibrate}
                    title={!sensorHealthy ? "Recalibration is locked while sensor health is abnormal" : undefined}
                  >
                    {recalBusy ? "Recalibrating..." : "Recalibrate Twin"}
                  </button>
                  <button
                    type="button"
                    className="btn-secondary"
                    disabled={rollbackBusy || !rollbackAvailable}
                    onClick={onRollback}
                    title={
                      rollbackAvailable
                        ? "Restore the twin parameters from before the last successful recalibration"
                        : "Available after a successful recalibration"
                    }
                  >
                    {rollbackBusy ? "Rolling back..." : "Rollback"}
                  </button>
                  <button
                    type="button"
                    className="btn-secondary"
                    disabled={virtualBusy}
                    onClick={() => onToggleVirtualSensor(!virtualSensorActive)}
                    title="Toggle virtual PlantSim sensor feed when no ESP32 hardware is attached"
                  >
                    {virtualBusy
                      ? "Switching..."
                      : virtualSensorActive
                        ? "Virtual Sensor: ON"
                        : "Switch to Virtual Sensor (ON)"}
                  </button>
                </div>
                {!sensorHealthy && (
                  <p className="recal-lock-message" role="status">
                    <StatusIcon tone="block" /> Sensor fault suspected: recalibration is paused so bad readings cannot be fitted.
                  </p>
                )}
                {!rollbackAvailable && (
                  <p className="muted-sm">
                    Rollback becomes available after a successful recalibration.
                  </p>
                )}

                {virtualError && (
                  <ErrorCard
                    error={virtualError}
                    onRetry={() => onToggleVirtualSensor(!virtualSensorActive)}
                  />
                )}

                {recalResult && (
                  <div className="recal-readout">
                    <strong>
                      {recalResult.accepted
                        ? "Twin updated"
                        : "No model changes made"}
                    </strong>
                    <div>
                      Error: <code>{recalResult.temp_residual_before.toFixed(2)}°C → {recalResult.temp_residual_after.toFixed(2)}°C</code>
                      <span className="recal-delta">{recalResult.residual_improvement_pct.toFixed(1)}% lower</span>
                    </div>
                    <div>Temperature bias: <code>{recalResult.previous_theta.temp_bias_c.toFixed(3)}°C → {recalResult.new_theta.temp_bias_c.toFixed(3)}°C</code></div>
                    <div className="stage-readiness">
                      <span>Wear model readiness</span>
                      <strong>{Math.min(720, recalResult.post_drift_ticks)} / 720 post-drift ticks</strong>
                      <div className="stage-readiness-track" role="progressbar" aria-label="Wear calibration readiness" aria-valuemin={0} aria-valuemax={720} aria-valuenow={Math.min(720, recalResult.post_drift_ticks)}>
                        <span style={{ width: `${Math.min(100, recalResult.post_drift_ticks / 7.2)}%` }} />
                      </div>
                      <small>{recalResult.stage2_status === "accepted" ? "Ready · updated" : recalResult.post_drift_ticks < 720 ? "Collecting enough post-drift readings" : "Not identifiable from these readings"}</small>
                      <span className="recal-stage-one">Temperature fit: {recalResult.stage1_status === "accepted" ? "Updated" : recalResult.stage1_status === "drift_not_confirmed" ? "Waiting for drift warning" : recalResult.stage1_status === "rejected_insufficient_improvement" ? "Needs a stronger fit" : recalResult.stage1_status === "at_bound" ? "Adjustment limit reached" : "Review needed"}</span>
                    </div>
                    <div className="muted-sm">
                      {recalResult.accepted
                        ? recalResult.stage2_status === "accepted"
                          ? "The model update passed its checks. Rollback is available if you need to restore the prior fit."
                          : "The temperature fit improved. Wear calibration is still collecting enough post-drift readings."
                        : !recalResult.sensor_healthy
                          ? "No model changes were made because the sensor feed needs attention."
                          : recalResult.post_drift_ticks < 720
                            ? "No wear update yet. Keep collecting clean readings after the drift before fitting wear."
                            : "No model changes were made because the fit did not meet the improvement check."}
                    </div>
                  </div>
                )}

                {recalError && (
                  <ErrorCard error={recalError} onRetry={onRecalibrate} />
                )}

                {rollbackResult && (
                  <p className="muted-sm">
                    Rollback complete: bias restored to{" "}
                    <code>
                      {rollbackResult.restored_theta.temp_bias_c.toFixed(3)} °C
                    </code>
                    , wear mult{" "}
                    <code>
                      {rollbackResult.restored_theta.wear_multiplier.toFixed(3)}
                    </code>
                    .
                  </p>
                )}

                {rollbackError && (
                  <ErrorCard error={rollbackError} onRetry={onRollback} />
                )}
              </div>
            </div>

            <div className="dev-toggle-bar">
              <button
                type="button"
                className="btn-link-muted"
                onClick={() => setShowDevPanel((v) => !v)}
                title="Hidden sensor fault injection control (Ctrl+Shift+D)"
              >
                {showDevPanel ? "Hide Dev Controls" : "Dev Tools"}
              </button>
              {showDevPanel && (
                <div
                  className="dev-panel"
                  role="region"
                  aria-label="Developer sensor fault injection"
                >
                  <span>Demo press sensor fault:</span>
                  <select
                    value={faultType}
                    onChange={(e) =>
                      setFaultType(e.target.value as "dropout" | "stuck" | "spike")
                    }
                  >
                    <option value="dropout">dropout</option>
                    <option value="stuck">stuck</option>
                    <option value="spike">spike</option>
                  </select>
                  <button
                    type="button"
                    className="btn-danger-outline btn-xs"
                    disabled={shockBusy !== null}
                    onClick={() =>
                      onTriggerShock("sensor_fault", { fault_type: faultType })
                    }
                  >
                    Trigger sensor_fault
                  </button>
                  <button
                    type="button"
                    className="btn-secondary btn-xs"
                    disabled={shockBusy !== null}
                    onClick={() => onTriggerShock("sensor_fault", { clear: true })}
                  >
                    Clear sensor_fault
                  </button>
                </div>
              )}
            </div>
          </div>
        }
      </section>
    );
  }
);
DemoControlsDock.displayName = "DemoControlsDock";
