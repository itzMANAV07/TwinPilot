import React, { useEffect, useState } from "react";
import type {
  BranchResult,
  OverallTrustStatus,
  RecalibrateResponse,
  RollbackResponse,
  ShockResponse,
  WorkOrder,
} from "../types/api";

interface ActionControlsProps {
  selectedBranch: BranchResult | null;
  liveTrustStatus: OverallTrustStatus;
  liveTrustReason: string;
  driftFlag: boolean;
  sensorHealthy: boolean;
  virtualSensorActive: boolean;
  virtualBusy: boolean;
  virtualError: string | null;
  shockBusy: string | null;
  shockResult: ShockResponse | null;
  shockError: string | null;
  recalBusy: boolean;
  recalResult: RecalibrateResponse | null;
  recalError: string | null;
  rollbackBusy: boolean;
  rollbackResult: RollbackResponse | null;
  rollbackError: string | null;
  approveBusy: boolean;
  approvedOrder: WorkOrder | null;
  approveError: string | null;
  onTriggerShock: (
    name: "rush_order" | "peak_tariff" | "inject_drift" | "sensor_fault",
    faultOpts?: {
      fault_type?: "stuck" | "dropout" | "spike";
      clear?: boolean;
    }
  ) => void;
  onRecalibrate: () => void;
  onRollback: () => void;
  onApprove: (operatorName: string, acknowledgedWarnings: boolean) => void;
  onToggleVirtualSensor: (enabled: boolean) => void;
}

const TRUST_ORDER: Record<OverallTrustStatus, number> = {
  Pass: 0,
  Warn: 1,
  Block: 2,
};

export const ActionControls: React.FC<ActionControlsProps> = ({
  selectedBranch,
  liveTrustStatus,
  liveTrustReason,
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
  rollbackResult,
  rollbackError,
  approveBusy,
  approvedOrder,
  approveError,
  onTriggerShock,
  onRecalibrate,
  onRollback,
  onApprove,
  onToggleVirtualSensor,
}) => {
  const [operatorName, setOperatorName] = useState("operator");
  const [ackWarnings, setAckWarnings] = useState(false);
  const [showDevPanel, setShowDevPanel] = useState(false);
  const [faultType, setFaultType] = useState<"dropout" | "stuck" | "spike">(
    "dropout"
  );

  // Reset warning acknowledgement checkbox whenever selected branch or trust status shifts
  useEffect(() => {
    setAckWarnings(false);
  }, [selectedBranch?.branch_id, liveTrustStatus]);

  // Allow keyboard toggle Ctrl+Shift+D for hidden dev-only sensor fault control
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.ctrlKey && e.shiftKey && e.key.toLowerCase() === "d") {
        e.preventDefault();
        setShowDevPanel((prev) => !prev);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  const branchTrustStatus: OverallTrustStatus =
    selectedBranch?.trust_result.status ?? liveTrustStatus;
  const effectiveTrustStatus: OverallTrustStatus =
    TRUST_ORDER[liveTrustStatus] >= TRUST_ORDER[branchTrustStatus]
      ? liveTrustStatus
      : branchTrustStatus;

  const gateBlocked = selectedBranch ? !selectedBranch.gate_result.passed : false;
  const trustBlocked = effectiveTrustStatus === "Block";
  const needsWarningAck = effectiveTrustStatus === "Warn";

  let disableReason = "";
  if (!selectedBranch) {
    disableReason = "Run a scenario first to select a branch for approval.";
  } else if (gateBlocked) {
    disableReason =
      selectedBranch.gate_result.violations.join("; ") ||
      "Safety gate blocked this branch.";
  } else if (trustBlocked) {
    disableReason =
      TRUST_ORDER[liveTrustStatus] >= TRUST_ORDER[branchTrustStatus]
        ? liveTrustReason || "Live trust is Block (recalibrate or fix sensor fault)."
        : `${selectedBranch.trust_result.policy_reason} Re-run scenario if drift was just recalibrated.`;
  } else if (needsWarningAck && !ackWarnings) {
    disableReason =
      'Trust is Warn: tick "I have read the trust warnings" before approving.';
  }

  const approveDisabled =
    approveBusy ||
    !operatorName.trim() ||
    !selectedBranch ||
    gateBlocked ||
    trustBlocked ||
    (needsWarningAck && !ackWarnings);

  return (
    <section className="panel controls-panel" aria-label="Shocks, calibration, and approval">
      <div className="controls-grid">
        {/* Shocks */}
        <div className="subpanel">
          <div className="subpanel-header">
            <h3>Scenario Shocks</h3>
            {driftFlag && <span className="pill badge-block">Drift Active</span>}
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
          {shockError && (
            <div className="error-box" role="alert">
              {shockError}
            </div>
          )}
        </div>

        {/* Twin Recalibration & Rollback */}
        <div className="subpanel">
          <div className="subpanel-header">
            <h3>Drift Recovery</h3>
            {!sensorHealthy && (
              <span className="pill badge-block">Sensor Fault</span>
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
              disabled={rollbackBusy}
              onClick={onRollback}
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
          {virtualError && (
            <div className="error-box" role="alert">
              {virtualError}
            </div>
          )}
          {recalResult && (
            <div className="recal-readout">
              <div>
                Before / After Residual:{" "}
                <code>
                  {recalResult.temp_residual_before.toFixed(3)} →{" "}
                  {recalResult.temp_residual_after.toFixed(3)} °C
                </code>{" "}
                ({recalResult.residual_improvement_pct.toFixed(1)}% improvement)
              </div>
              <div>
                Stage 2 Status:{" "}
                <span
                  className={`pill ${
                    recalResult.stage2_status === "accepted"
                      ? "badge-pass"
                      : "badge-warn"
                  }`}
                >
                  {recalResult.stage2_status}
                </span>
                {" · "}Stage 1: <code>{recalResult.stage1_status}</code>
              </div>
              <div className="muted-sm">{recalResult.reason}</div>
            </div>
          )}
          {recalError && (
            <div className="error-box" role="alert">
              {recalError}
            </div>
          )}
          {rollbackResult && (
            <p className="muted-sm">
              Rollback complete: bias restored to{" "}
              <code>{rollbackResult.restored_theta.temp_bias_c.toFixed(3)} °C</code>,
              wear mult{" "}
              <code>
                {rollbackResult.restored_theta.wear_multiplier.toFixed(3)}
              </code>
              .
            </p>
          )}
          {rollbackError && (
            <div className="error-box" role="alert">
              {rollbackError}
            </div>
          )}
        </div>

        {/* Work Order Approval */}
        <div className="subpanel approve-panel">
          <div className="subpanel-header">
            <h3>Work Order Sign-Off</h3>
            {selectedBranch && (
              <span className="pill badge-neutral">
                Branch: {selectedBranch.label}
              </span>
            )}
          </div>

          <div className="approve-form-row">
            <label htmlFor="operator-name-input" className="field-label">
              Operator (plain text):
            </label>
            <input
              id="operator-name-input"
              type="text"
              className="text-input-sm"
              value={operatorName}
              onChange={(e) => setOperatorName(e.target.value)}
            />
          </div>

          {needsWarningAck && selectedBranch && !gateBlocked && !trustBlocked && (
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
              {approveBusy ? "Issuing Work Order..." : "Approve"}
            </button>
          </div>

          {disableReason && (
            <p className="approve-disabled-reason" role="status">
              Approve disabled: {disableReason}
            </p>
          )}
          {approveError && (
            <div className="error-box" role="alert">
              Backend refused approval: {approveError}
            </div>
          )}
          {approvedOrder && (
            <div className="success-box" role="status">
              <strong>Work Order Created: {approvedOrder.work_order_id}</strong>
              <div className="muted-sm">
                Branch: {approvedOrder.branch_label} · Operator:{" "}
                {approvedOrder.operator} · Tick: {approvedOrder.snapshot_tick}
              </div>
              <div className="hash-line">
                Hash: <code>{approvedOrder.hash.slice(0, 16)}...</code>
              </div>
            </div>
          )}
        </div>
      </div>

      {/* Hidden dev-only sensor_fault control */}
      <div className="dev-toggle-bar">
        <button
          type="button"
          className="btn-link-muted"
          onClick={() => setShowDevPanel((v) => !v)}
          title="Hidden dev control (Ctrl+Shift+D)"
        >
          {showDevPanel ? "Hide Dev Controls" : "Dev Tools"}
        </button>
        {showDevPanel && (
          <div className="dev-panel" role="region" aria-label="Developer sensor fault injection">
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
    </section>
  );
};
