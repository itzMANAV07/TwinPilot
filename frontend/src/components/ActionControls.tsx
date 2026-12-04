import React, { useEffect, useState } from "react";
import type {
  BranchResult,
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
import { planDisplayName } from "../utils/planPresentation";
import { ErrorCard } from "./FeedbackUi";
import { StatusIcon } from "./StatusBadge";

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
  return "This plan did not pass a safety check. Review the plan before approving.";
}

interface ApprovePanelProps {
  expanded: boolean;
  onExpand: () => void;
  selectedBranch: BranchResult | null;
  liveTrustStatus: OverallTrustStatus;
  liveTrustReason: string;
  offlineCached?: boolean;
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
    liveTrustStatus,
    liveTrustReason,
    offlineCached = false,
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
    } else if (!selectedBranch) {
      disableReason = "Run a comparison to choose a plan first.";
    } else if (gateBlocked) {
      disableReason = friendlyGateBlockReason(selectedBranch);
    } else if (trustBlocked) {
      disableReason =
        TRUST_ORDER[liveTrustStatus] >= TRUST_ORDER[branchTrustStatus]
          ? liveTrustReason || "Live trust is Block (recalibrate or fix sensor fault)."
          : `${selectedBranch.trust_result.policy_reason} Re-run scenario if drift was just recalibrated.`;
    } else if (needsWarningAck && !ackWarnings) {
      disableReason =
        'Trust is Caution: tick "I have read the trust warnings" before approving.';
    } else if (!operatorName.trim()) {
      disableReason = "Enter an operator name before approving.";
    }

    const approveDisabled =
      approveBusy ||
      alreadyApproved ||
      !operatorName.trim() ||
      !selectedBranch ||
      gateBlocked ||
      trustBlocked ||
      (needsWarningAck && !ackWarnings);

    const summaryText = approvedOrder
      ? `Approved ${approvedOrder.work_order_id} (${approvedOrder.branch_label})`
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
            <span
              className={`step-badge ${
                approvedOrder
                  ? "step-badge-done"
                  : !selectedBranch
                    ? "step-badge-pending"
                    : expanded
                      ? "step-badge-active"
                      : "step-badge-pending"
              }`}
            >
              {approvedOrder ? "✓" : "3"}
            </span>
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
                {selectedBranch && offlineCached && (
                  <span className="pill badge-warn">
                    <StatusIcon tone="warn" size={12} />
                    Cached example, not live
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
                disabled={!selectedBranch || alreadyApproved}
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
                className="btn-approve"
                disabled={approveDisabled}
                onClick={() => onApprove(operatorName.trim(), ackWarnings)}
              >
                {approveBusy
                  ? "Issuing Work Order..."
                  : alreadyApproved
                    ? "Work Order Issued"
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
                <div className="btn-row">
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
    const [open, setOpen] = useState(false);
    const [showDevPanel, setShowDevPanel] = useState(false);
    const [faultType, setFaultType] = useState<"dropout" | "stuck" | "spike">(
      "dropout"
    );

    useEffect(() => {
      const onKeyDown = (e: KeyboardEvent) => {
        if (e.ctrlKey && e.shiftKey && e.key.toLowerCase() === "d") {
          e.preventDefault();
          setOpen(true);
          setShowDevPanel((prev) => !prev);
        }
      };
      window.addEventListener("keydown", onKeyDown);
      return () => window.removeEventListener("keydown", onKeyDown);
    }, []);

    return (
      <section className="panel dock-panel" aria-label="Demo controls">
        <button
          type="button"
          className="dock-toggle"
          aria-expanded={open}
          onClick={() => setOpen((v) => !v)}
        >
          <span className="dock-toggle-left">
            <span className="dock-title">Demo controls</span>
            <span className="muted-sm">
              Shocks, twin recalibration, rollback, and sensor controls
            </span>
          </span>
          <span className="dock-chevron" aria-hidden="true">
            {open ? "Hide ▴" : "Show ▾"}
          </span>
        </button>

        {open && (
          <div className="dock-body">
            <div className="controls-grid">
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
                    {shockBusy === "peak_tariff" ? "Applying..." : "Peak Tariff"}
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
                    Applied shock <strong>{shockResult.shock}</strong> at tick{" "}
                    {shockResult.tick} (Order: {shockResult.snapshot_summary.order_quantity})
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
                    className="btn-primary"
                    disabled={recalBusy}
                    onClick={onRecalibrate}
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
                      Temperature error before / after:{" "}
                      <code>
                        {recalResult.temp_residual_before.toFixed(3)} →{" "}
                        {recalResult.temp_residual_after.toFixed(3)} °C
                      </code>{" "}
                      ({recalResult.residual_improvement_pct.toFixed(1)}% improvement)
                    </div>
                    <div>
                      Wear estimate:{" "}
                      <span
                        className={`pill ${
                          recalResult.stage2_status === "accepted"
                            ? "badge-pass"
                            : "badge-warn"
                        }`}
                      >
                        <StatusIcon
                          tone={
                            recalResult.stage2_status === "accepted" ? "pass" : "warn"
                          }
                        />
                        {recalResult.stage2_status === "accepted"
                          ? "Updated"
                          : "More readings needed"}
                      </span>
                      {" · "}Temperature fit: {" "}
                      {recalResult.stage1_status === "accepted"
                        ? "Updated"
                        : recalResult.stage1_status === "drift_not_confirmed"
                          ? "Waiting for drift warning"
                          : recalResult.stage1_status ===
                              "rejected_insufficient_improvement"
                            ? "Not enough improvement"
                            : recalResult.stage1_status === "at_bound"
                              ? "Adjustment limit reached"
                              : recalResult.stage1_status}
                    </div>
                    <div className="muted-sm">{recalResult.reason}</div>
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
                  <span>Dev Sensor Fault (PRS1):</span>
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
        )}
      </section>
    );
  }
);
DemoControlsDock.displayName = "DemoControlsDock";
