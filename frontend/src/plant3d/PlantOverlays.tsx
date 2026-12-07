import React from "react";
import type {
  AssetId,
  BranchResult,
  GateResult,
  OverallTrustStatus,
  RunResponse,
  SensorHealth,
  SnapshotSummary,
  TelemetryFrame,
  TwinSnapshot,
} from "../types/api";
import {
  formatGroupedInt,
  formatWholePct,
  WAITING_FOR_DATA,
} from "../utils/format";
import { scenarioChangeLabels } from "../utils/planPresentation";
import { getTrustGuidance } from "../utils/trustPresentation";
import type { SelectableTarget } from "./GlbMachine";
import {
  tariffTierToColor,
  tempToColor,
  trustToRingColor,
  verdictToColor,
} from "./mapping";
import { ASSET_IDENTITY } from "./sceneTheme";

export interface ForkEntry {
  key: string;
  displayLabel: string;
  branch: BranchResult;
}

export interface PlantOverlaysProps {
  frames: Partial<Record<AssetId, TelemetryFrame>>;
  snapshot: TwinSnapshot | null;
  summary: SnapshotSummary | null;
  overallTrustStatus: OverallTrustStatus;
  trustPolicyReason: string;
  sensorHealth: SensorHealth | null;
  activeGateResult: GateResult | null;
  runResponse: RunResponse | null;
  forkEntries: readonly ForkEntry[];
  tempLimitC: number;
  selectedTarget: SelectableTarget | null;
  onCloseInspector?: () => void;
  usingPrimitiveFallback: boolean;
}

function fmtReceived(
  value: number | null | undefined,
  digits: number,
  suffix = ""
): React.ReactNode {
  if (value === null || value === undefined || !Number.isFinite(value)) {
    return <span className="waiting-data-dark">{WAITING_FOR_DATA}</span>;
  }
  return `${value.toFixed(digits)}${suffix}`;
}

export const PlantOverlays: React.FC<PlantOverlaysProps> = ({
  frames,
  snapshot,
  summary,
  overallTrustStatus,
  trustPolicyReason,
  sensorHealth,
  activeGateResult,
  runResponse,
  forkEntries,
  tempLimitC,
  selectedTarget,
  onCloseInspector,
  usingPrimitiveFallback,
}) => {
  const selectedAssetId =
    selectedTarget?.kind === "asset" ? selectedTarget.id : null;
  const selectedFork =
    selectedTarget?.kind === "ghost"
      ? forkEntries.find((f) => f.key === selectedTarget.key) ?? null
      : null;

  const latestRunGate =
    activeGateResult ??
    runResponse?.recommended_plan.gate_result ??
    runResponse?.operator_plan.gate_result ??
    null;
  const prs1GateRule =
    latestRunGate?.rules_checked.find(
      (r) => r.rule_id === "prs1_steady_state_temp"
    ) ??
    latestRunGate?.rules_checked.find((r) => r.rule_id === "breakdown_risk") ??
    null;
  const trustGuidance = getTrustGuidance(sensorHealth, trustPolicyReason);

  const tempRampCss = `linear-gradient(90deg, ${tempToColor(
    tempLimitC * 0.25,
    tempLimitC
  )}, ${tempToColor(tempLimitC * 0.625, tempLimitC)}, ${tempToColor(
    tempLimitC,
    tempLimitC
  )})`;

  const renderAssetInspector = (assetId: AssetId) => {
    const meta = ASSET_IDENTITY[assetId];
    const frame = frames[assetId];
    const queueVal =
      frame?.queue_length !== undefined
        ? frame.queue_length
        : assetId === "PRS1"
          ? snapshot?.buffer_cnc_to_prs
          : assetId === "CNV1"
            ? snapshot?.buffer_prs_to_cnv
            : undefined;
    const tempVal = frame?.temperature;
    const tempPct =
      tempVal !== null &&
      tempVal !== undefined &&
      Number.isFinite(tempVal) &&
      tempLimitC > 0
        ? Math.min(100, Math.max(0, (tempVal / tempLimitC) * 100))
        : 0;
    const barColor = tempToColor(tempVal, tempLimitC);

    const hasAssetFault =
      Boolean(
        frame &&
          (frame.temperature === null ||
            frame.vibration === null ||
            frame.power_kw === null)
      ) ||
      Boolean(
        sensorHealth &&
          !sensorHealth.healthy &&
          (sensorHealth.fault_tags.length === 0
            ? assetId === "PRS1"
            : sensorHealth.fault_tags.some((t) => t.startsWith(assetId)))
      );

    return (
      <aside
        className="plant3d-inspector"
        data-testid="plant3d-inspector"
        role="region"
        aria-label={`${meta.displayName} inspector`}
      >
        <div className="plant3d-inspector-head-row">
          <div
            className="plant3d-inspector-head"
            style={{ borderLeftColor: meta.color }}
          >
            <span
              className="plant3d-inspector-id"
              style={{ color: meta.color }}
            >
              {meta.displayName}
            </span>
            <span className="plant3d-inspector-role">{meta.roleText}</span>
          </div>
          {onCloseInspector && (
            <button
              type="button"
              className="plant3d-inspector-close"
              aria-label={`Close ${meta.displayName} inspector`}
              onClick={onCloseInspector}
            >
              ✕
            </button>
          )}
        </div>

        <dl className="plant3d-inspector-grid">
          <div>
            <dt>Temperature</dt>
            <dd data-testid="inspector-temp">
              {fmtReceived(frame?.temperature, 1, " °C")}
            </dd>
          </div>
          <div>
            <dt>Vibration</dt>
            <dd>{fmtReceived(frame?.vibration, 2, " mm/s")}</dd>
          </div>
          <div>
            <dt>Power</dt>
            <dd data-testid="inspector-power">
              {fmtReceived(frame?.power_kw, 1, " kW")}
            </dd>
          </div>
          <div>
            <dt>Wear</dt>
            <dd>{fmtReceived(frame?.wear_index, 3)}</dd>
          </div>
          <div>
            <dt>Queue</dt>
            <dd>
              {queueVal !== undefined && Number.isFinite(queueVal) ? (
                formatGroupedInt(queueVal)
              ) : (
                <span className="waiting-data-dark">{WAITING_FOR_DATA}</span>
              )}
            </dd>
          </div>
          <div>
            <dt>Speed mult</dt>
            <dd>{fmtReceived(frame?.rpm_multiplier, 2, "x")}</dd>
          </div>
        </dl>

        <div className="plant3d-temp-bar-wrap">
          <div className="plant3d-temp-bar-meta">
            <span>Thermal vs limit</span>
            <span>
              {fmtReceived(frame?.temperature, 1, " °C")} /{" "}
              {tempLimitC.toFixed(0)} °C
            </span>
          </div>
          <div className="plant3d-temp-track">
            <div
              className="plant3d-temp-fill"
              style={{ width: `${tempPct}%`, backgroundColor: barColor }}
            />
          </div>
        </div>

        <div className="plant3d-inspector-status">
          <span>
            Sensor:{" "}
            <strong
              className={
                hasAssetFault || (sensorHealth && !sensorHealth.healthy)
                  ? "plant3d-text-fault"
                  : "plant3d-text-ok"
              }
            >
              {hasAssetFault
                ? "Fault suspected"
                : sensorHealth
                  ? sensorHealth.healthy
                    ? "Healthy"
                    : sensorHealth.reasons[0] || "Fault"
                  : WAITING_FOR_DATA}
            </strong>
          </span>
          {summary && assetId === "PRS1" && (
            <span>
              Press snapshot: {fmtReceived(summary.prs1_temp_c, 1, " °C")}
            </span>
          )}
        </div>

        {assetId === "PRS1" && runResponse && prs1GateRule && (
          <div
            className="plant3d-inspector-gate"
            data-testid="inspector-prs1-gate"
          >
            <div>
              <strong>Press safety check:</strong>{" "}
              {prs1GateRule.value !== null
                ? prs1GateRule.value.toFixed(2)
                : WAITING_FOR_DATA}{" "}
              vs limit{" "}
              {prs1GateRule.threshold !== null
                ? prs1GateRule.threshold.toFixed(2)
                : WAITING_FOR_DATA}
            </div>
          </div>
        )}
      </aside>
    );
  };

  const renderForkInspector = (entry: ForkEntry) => {
    const verdictHex = verdictToColor(entry.branch.gate_result.status);
    const k = entry.branch.sim_result.kpis;
    const changes = scenarioChangeLabels(entry.branch.scenario);
    const prsRule =
      entry.branch.gate_result.rules_checked.find(
        (r) => r.rule_id === "prs1_steady_state_temp"
      ) ??
      entry.branch.gate_result.rules_checked.find(
        (r) => r.rule_id === "breakdown_risk"
      ) ??
      null;
    return (
      <aside
        className="plant3d-inspector"
        data-testid="plant3d-inspector"
        role="region"
        aria-label={`${entry.displayLabel} ghost press inspector`}
      >
        <div className="plant3d-inspector-head-row">
          <div
            className="plant3d-inspector-head"
            style={{ borderLeftColor: verdictHex }}
          >
            <span
              className="plant3d-inspector-id"
              style={{ color: verdictHex }}
            >
              {entry.displayLabel}
            </span>
            <span className="plant3d-inspector-role">
              Press plan · {entry.branch.gate_result.passed ? "Passes checks" : "Needs review"}
            </span>
          </div>
          {onCloseInspector && (
            <button
              type="button"
              className="plant3d-inspector-close"
              aria-label={`Close ${entry.displayLabel} inspector`}
              onClick={onCloseInspector}
            >
              ✕
            </button>
          )}
        </div>

        <dl className="plant3d-inspector-grid">
          <div className="plant3d-inspector-changes">
            <dt>What changes</dt>
            <dd>{changes.join(" · ")}</dd>
          </div>
          <div>
            <dt>Full-order on-time chance</dt>
            <dd>{formatWholePct(k.on_time_probability.value)}</dd>
          </div>
          <div>
            <dt>Press failure risk</dt>
            <dd>{formatWholePct(k.breakdown_probability.value)}</dd>
          </div>
          <div>
            <dt>Median units delivered</dt>
            <dd>{formatGroupedInt(k.units_completed.p50)}</dd>
          </div>
          <div>
            <dt>Energy cost</dt>
            <dd>{formatGroupedInt(k.energy_cost.p50)} demo units</dd>
          </div>
        </dl>

        {prsRule && (
          <div className="plant3d-inspector-gate">
            <strong>{prsRule.rule_id}:</strong>{" "}
            {prsRule.value !== null ? prsRule.value.toFixed(2) : WAITING_FOR_DATA}{" "}
            vs limit{" "}
            {prsRule.threshold !== null
              ? prsRule.threshold.toFixed(2)
              : WAITING_FOR_DATA}
          </div>
        )}
      </aside>
    );
  };

  return (
    <>
      <div className="plant3d-status-stack">
        {overallTrustStatus === "Block" && (
          <div
            className="plant3d-unverified"
            role="status"
            data-testid="plant3d-unverified-overlay"
          >
            {trustGuidance.headline} — {trustGuidance.message}
          </div>
        )}
        {usingPrimitiveFallback && (
          <div
            className="plant3d-model-fallback"
            role="status"
            data-testid="plant3d-primitive-notice"
          >
            Primitive geometry fallback active (model asset unavailable)
          </div>
        )}
      </div>

      {selectedAssetId && renderAssetInspector(selectedAssetId)}
      {!selectedAssetId && selectedFork && renderForkInspector(selectedFork)}

      <div className="plant3d-legend" data-testid="plant3d-legend">
        <div className="plant3d-legend-item">
          <span>Temp:</span>
          <span
            className="plant3d-ramp-bar"
            style={{ background: tempRampCss }}
            aria-hidden="true"
          />
          <span>Limit {tempLimitC.toFixed(0)} °C</span>
        </div>

        <div className="plant3d-legend-item">
          <span>Trust:</span>
          {(["Pass", "Warn", "Block"] as const).map((status) => (
            <span key={status} className="plant3d-swatch-label">
              <i
                className="plant3d-swatch"
                style={{ backgroundColor: trustToRingColor(status) }}
              />
              {status}
            </span>
          ))}
        </div>

        <div className="plant3d-legend-item">
          <span>Tariff:</span>
          {(
            [
              ["off_peak", "Off-peak"],
              ["mid", "Mid"],
              ["peak", "Peak"],
            ] as const
          ).map(([tier, label]) => (
            <span key={tier} className="plant3d-swatch-label">
              <i
                className="plant3d-swatch"
                style={{ backgroundColor: tariffTierToColor(tier) }}
              />
              {label}
            </span>
          ))}
        </div>
      </div>
    </>
  );
};
