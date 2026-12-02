import React from "react";
import type {
  CompilePath,
  HealthResponse,
  OverallTrustStatus,
  SensorHealth,
  TrustChip,
} from "../types/api";
import { SCHEMA_BUNDLE_TITLE } from "../types/api";

interface HeaderTrustProps {
  health: HealthResponse | null;
  wsConnected: boolean;
  activeTab: "cockpit" | "ledger" | "validation";
  onSelectTab: (tab: "cockpit" | "ledger" | "validation") => void;
  trustChips: TrustChip[];
  overallStatus: OverallTrustStatus;
  resultLabel: string;
  heuristicIndex: number;
  heuristicLabel: string;
  policyReason: string;
  driftFlag: boolean;
  consecutiveNonPassTicks: number;
  sensorHealth: SensorHealth | null;
  lastCompilePath: CompilePath | null;
  offlineCached: boolean;
  onRefreshState: () => void;
}

function statusClass(status: string): string {
  if (status === "Pass" || status === "green" || status === "ok") {
    return "badge-pass";
  }
  if (status === "Warn" || status === "amber") {
    return "badge-warn";
  }
  if (status === "Block" || status === "red") {
    return "badge-block";
  }
  return "badge-na";
}

export const HeaderTrust: React.FC<HeaderTrustProps> = ({
  health,
  wsConnected,
  activeTab,
  onSelectTab,
  trustChips,
  overallStatus,
  resultLabel,
  heuristicIndex,
  heuristicLabel,
  policyReason,
  driftFlag,
  consecutiveNonPassTicks,
  sensorHealth,
  lastCompilePath,
  offlineCached,
  onRefreshState,
}) => {
  const isOffline = Boolean(health?.offline_mode);
  const llmFallback =
    Boolean(health?.llm_fallback_active) ||
    (!isOffline && lastCompilePath === "rules");
  const providerLabel = isOffline
    ? "MOCK (OFFLINE_MODE)"
    : health?.llm_provider
      ? `${health.llm_provider}${health.llm_model ? ` (${health.llm_model})` : ""}`
      : lastCompilePath === "rules"
        ? "Offline Rules Fallback"
        : lastCompilePath === "form"
          ? "Structured Form"
          : "Configured Provider";

  const sensorOk = sensorHealth ? sensorHealth.healthy : (health?.sensor_healthy ?? true);
  const sensorTitle = sensorHealth
    ? sensorHealth.reasons.join("; ")
    : "Waiting for telemetry";

  return (
    <header className="cockpit-header">
      <div className="header-top-row">
        <div className="brand-group">
          <div className="brand-title-wrap">
            <h1 className="brand-title">TwinPilot Cockpit</h1>
            <span className="schema-pill" title={`Frozen contract: ${SCHEMA_BUNDLE_TITLE}`}>
              {SCHEMA_BUNDLE_TITLE}
            </span>
          </div>
          <div className="status-pills">
            <span
              className={`pill ${statusClass(health?.status ?? "na")}`}
              title={
                health?.pool_status
                  ? `Pool: ${health.pool_status} | Surrogate: ${health.surrogate_status ?? "disabled"}`
                  : undefined
              }
            >
              API: {health?.status ?? "connecting"}
            </span>
            <span className={`pill ${wsConnected ? "badge-pass" : "badge-warn"}`}>
              WS: {wsConnected ? "LIVE" : "RECONNECTING"}
            </span>
            <span className="pill badge-neutral">
              Tick {health?.tick ?? "--"}
            </span>
            <span className="pill badge-neutral" title="Active LLM backend mode">
              LLM: {providerLabel}
            </span>
            {llmFallback && (
              <span
                className="pill badge-warn"
                title="Live LLM unreachable or returned invalid JSON; offline rules fallback active"
              >
                LLM FALLBACK: RULES
              </span>
            )}
            {isOffline && (
              <span className="pill badge-offline" title="OFFLINE_MODE=true is active on the backend">
                OFFLINE
              </span>
            )}
            {offlineCached && (
              <span className="pill badge-warn" title="Response served under OFFLINE_MODE fallback">
                OFFLINE CACHED
              </span>
            )}
            {health?.ledger_verified === false && (
              <span
                className="pill badge-block"
                title={health.ledger_verify_reason ?? "Audit ledger integrity check failed"}
              >
                LEDGER INTEGRITY FAILED
              </span>
            )}
          </div>
        </div>

        <nav className="tab-nav" aria-label="Main sections">
          <button
            type="button"
            className={`tab-btn ${activeTab === "cockpit" ? "active" : ""}`}
            onClick={() => onSelectTab("cockpit")}
          >
            Cockpit
          </button>
          <button
            type="button"
            className={`tab-btn ${activeTab === "ledger" ? "active" : ""}`}
            onClick={() => onSelectTab("ledger")}
          >
            Ledger
          </button>
          <button
            type="button"
            className={`tab-btn ${activeTab === "validation" ? "active" : ""}`}
            onClick={() => onSelectTab("validation")}
          >
            Validation
          </button>
          <button
            type="button"
            className="btn-secondary btn-xs"
            onClick={onRefreshState}
            title="Refresh live state snapshot"
          >
            Sync
          </button>
        </nav>
      </div>

      <div className="trust-strip" role="region" aria-label="Trust assessment panel">
        <div className="trust-chips-row">
          {trustChips.map((chip) => (
            <div
              key={chip.name}
              className={`trust-chip ${statusClass(chip.status)}`}
              title={chip.reason}
              tabIndex={0}
            >
              <span className="chip-code">{chip.name}</span>
              <div className="chip-body">
                <div className="chip-head">
                  <strong>{chip.label}</strong>
                  <span className="chip-status-text">{chip.status}</span>
                </div>
                <div className="chip-score-line">
                  {chip.score !== null ? chip.score.toFixed(2) : "n/a"}
                </div>
              </div>
              <div className="chip-tooltip" role="tooltip">
                {chip.reason}
              </div>
            </div>
          ))}
        </div>

        <div className="trust-meta-row">
          <div className="overall-trust-box">
            <span className="meta-caption">Overall Trust</span>
            <span className={`pill ${statusClass(overallStatus)}`}>
              {overallStatus} — {resultLabel}
            </span>
          </div>

          <div
            className="heuristic-box"
            title="Heuristic weighted index over active R/E/D chips — advisory only, not calibrated"
          >
            <span className="heuristic-value">{heuristicIndex.toFixed(1)}</span>
            <span className="heuristic-label">
              {heuristicLabel.includes("not calibrated")
                ? "heuristic, not calibrated"
                : heuristicLabel}
            </span>
          </div>

          <div className="flag-group">
            <span
              className={`pill ${driftFlag ? "badge-block" : "badge-pass"}`}
              title={`Consecutive Warn/Block ticks: ${consecutiveNonPassTicks}`}
            >
              {driftFlag ? "DRIFT FLAG ACTIVE" : "No Drift"}
            </span>
            <span
              className={`pill ${sensorOk ? "badge-pass" : "badge-block"}`}
              title={sensorTitle}
            >
              Sensor: {sensorOk ? "Healthy" : "Fault / Unhealthy"}
            </span>
          </div>
        </div>
      </div>

      {overallStatus === "Block" && (
        <div className="unverified-banner" role="alert">
          <strong>UNVERIFIED, advisory only</strong>
          <span>
            {policyReason ||
              "Overall trust is Block; resolve residual drift, sensor faults, or envelope checks before approval."}
          </span>
        </div>
      )}
    </header>
  );
};
