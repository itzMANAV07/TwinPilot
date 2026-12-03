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
import type { SelectableTarget } from "./GlbMachine";
import {
  tariffTierToColor,
  tempToColor,
  trustToRingColor,
  verdictToColor,
} from "./mapping";
import { ASSET_IDENTITY, ASSET_ORDER } from "./sceneTheme";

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
  autoRotatePref: boolean;
  prefersReducedMotion: boolean;
  usingPrimitiveFallback: boolean;
  onSelectAssetChip: (id: AssetId) => void;
  onToggleAutoRotate: () => void;
  onResetView: () => void;
}

function fmtReceived(
  value: number | null | undefined,
  digits: number,
  suffix = ""
): string {
  if (value === null || value === undefined || !Number.isFinite(value)) {
    return "-";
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
  autoRotatePref,
  prefersReducedMotion,
  usingPrimitiveFallback,
  onSelectAssetChip,
  onToggleAutoRotate,
  onResetView,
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
        aria-label={`${assetId} inspector`}
      >
        <div
          className="plant3d-inspector-head"
          style={{ borderLeftColor: meta.color }}
        >
          <span
            className="plant3d-inspector-id"
            style={{ color: meta.color }}
          >
            {assetId}
          </span>
          <span className="plant3d-inspector-role">{meta.roleText}</span>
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
              {queueVal !== undefined && Number.isFinite(queueVal)
                ? `${queueVal}`
                : "-"}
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
                  : "Waiting"}
            </strong>
          </span>
          {summary && assetId === "PRS1" && (
            <span>
              Snapshot PRS1: {fmtReceived(summary.prs1_temp_c, 1, " °C")}
            </span>
          )}
        </div>

        {assetId === "PRS1" && runResponse && prs1GateRule && (
          <div
            className="plant3d-inspector-gate"
            data-testid="inspector-prs1-gate"
          >
            <div>
              <strong>Gate ({prs1GateRule.rule_id}):</strong>{" "}
              {prs1GateRule.value !== null ? prs1GateRule.value.toFixed(2) : "-"} vs
              limit{" "}
              {prs1GateRule.threshold !== null
                ? prs1GateRule.threshold.toFixed(2)
                : "-"}
            </div>
          </div>
        )}
      </aside>
    );
  };

  const renderForkInspector = (entry: ForkEntry) => {
    const verdictHex = verdictToColor(entry.branch.gate_result.status);
    const k = entry.branch.sim_result.kpis;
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
            Branch PRS1 Ghost · Gate {entry.branch.gate_result.status.toUpperCase()}
          </span>
        </div>

        <dl className="plant3d-inspector-grid">
          <div>
            <dt>On-time</dt>
            <dd>{(k.on_time_probability.value * 100).toFixed(1)}%</dd>
          </div>
          <div>
            <dt>Breakdown</dt>
            <dd>{(k.breakdown_probability.value * 100).toFixed(1)}%</dd>
          </div>
          <div>
            <dt>Units P50</dt>
            <dd>{k.units_completed.p50.toFixed(0)}</dd>
          </div>
          <div>
            <dt>Cost P50</dt>
            <dd>{k.energy_cost.p50.toFixed(0)}</dd>
          </div>
          <div>
            <dt>Shift</dt>
            <dd>{entry.branch.scenario.shift_hours.toFixed(0)}h</dd>
          </div>
          <div>
            <dt>Speed</dt>
            <dd>{entry.branch.scenario.speed_multiplier.toFixed(2)}x</dd>
          </div>
        </dl>

        {prsRule && (
          <div className="plant3d-inspector-gate">
            <strong>{prsRule.rule_id}:</strong>{" "}
            {prsRule.value !== null ? prsRule.value.toFixed(2) : "-"} vs limit{" "}
            {prsRule.threshold !== null ? prsRule.threshold.toFixed(2) : "-"}
          </div>
        )}
      </aside>
    );
  };

  return (
    <>
      <div className="plant3d-hud">
        <div
          className="plant3d-selector-chips"
          role="group"
          aria-label="Inspect plant machine"
        >
          {ASSET_ORDER.map((id) => {
            const meta = ASSET_IDENTITY[id];
            const active = selectedAssetId === id;
            return (
              <button
                key={id}
                type="button"
                className={`plant3d-chip ${active ? "active" : ""}`}
                style={{
                  borderColor: active ? meta.color : undefined,
                }}
                aria-pressed={active}
                aria-label={`Inspect ${id} (${meta.roleText})`}
                data-testid={`plant3d-chip-${id}`}
                onClick={() => onSelectAssetChip(id)}
              >
                <span
                  className="plant3d-chip-dot"
                  style={{ backgroundColor: meta.color }}
                  aria-hidden="true"
                />
                {id}
              </button>
            );
          })}
        </div>

        <div className="plant3d-hud-actions">
          <button
            type="button"
            className={`plant3d-btn ${autoRotatePref && !prefersReducedMotion ? "active" : ""}`}
            aria-pressed={autoRotatePref && !prefersReducedMotion}
            disabled={prefersReducedMotion}
            title={
              prefersReducedMotion
                ? "Auto-rotate disabled by reduced-motion preference"
                : "Toggle idle orbit auto-rotate"
            }
            data-testid="plant3d-autorotate-btn"
            onClick={onToggleAutoRotate}
          >
            Auto-rotate
          </button>

          <button
            type="button"
            className="plant3d-btn"
            aria-label="Reset view — Reset Camera"
            data-testid="plant3d-reset-btn"
            onClick={onResetView}
          >
            Reset view
          </button>
        </div>
      </div>

      <div className="plant3d-status-stack">
        {overallTrustStatus === "Block" && (
          <div
            className="plant3d-unverified"
            role="status"
            data-testid="plant3d-unverified-overlay"
          >
            UNVERIFIED, advisory only
            {trustPolicyReason ? ` — ${trustPolicyReason}` : ""}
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

        <div className="plant3d-legend-item">pulse = telemetry frame</div>
      </div>
    </>
  );
};
