import React, { useEffect, useState } from "react";
import type {
  CompilePath,
  HealthResponse,
  OverallTrustStatus,
  ResidualPoint,
  SensorHealth,
  TrustChip,
} from "../types/api";
import { SCHEMA_BUNDLE_TITLE } from "../types/api";
import { formatGroupedInt, WAITING_FOR_DATA } from "../utils/format";
import { ResidualHistoryChart } from "./ResidualHistoryChart";
import { StatusIcon } from "./StatusBadge";
import { statusToClass, statusToTone } from "./statusUtils";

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
  rHistory: ResidualPoint[];
  lastCompilePath: CompilePath | null;
  offlineCached: boolean;
  onRefreshState: () => void;
}

function trustPillDisplayText(status: OverallTrustStatus): string {
  if (status === "Block") return "Unverified";
  if (status === "Warn") return "Caution";
  return "Model verified";
}

export const HeaderTrust: React.FC<HeaderTrustProps> = React.memo(
  ({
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
    rHistory,
    lastCompilePath,
    offlineCached,
    onRefreshState,
  }) => {
    const [drawerOpen, setDrawerOpen] = useState(false);

    useEffect(() => {
      if (!drawerOpen) return;
      const onKey = (e: KeyboardEvent) => {
        if (e.key === "Escape") {
          setDrawerOpen(false);
        }
      };
      window.addEventListener("keydown", onKey);
      return () => window.removeEventListener("keydown", onKey);
    }, [drawerOpen]);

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

    const sensorOk = sensorHealth
      ? sensorHealth.healthy
      : (health?.sensor_healthy ?? true);
    const sensorTitle = sensorHealth
      ? sensorHealth.reasons.join("; ")
      : WAITING_FOR_DATA;

    const overallTone = statusToTone(overallStatus);
    const trustPillText = trustPillDisplayText(overallStatus);

    return (
      <header className="cockpit-header">
        <div className="header-top-row">
          <div className="brand-nav-group">
            <h1 className="brand-title" title={`Contract: ${SCHEMA_BUNDLE_TITLE}`}>
              TwinPilot <span className="brand-title-sub">Cockpit</span>
            </h1>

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
            </nav>
          </div>

          <div className="header-right-cluster">
            <div className="status-pills">
              <span
                className={`pill pill-subtle ${statusToClass(health?.status ?? "na")}`}
                title={
                  health?.pool_status
                    ? `Pool: ${health.pool_status} | Surrogate: ${health.surrogate_status ?? "disabled"}`
                    : undefined
                }
              >
                <StatusIcon tone={statusToTone(health?.status ?? "na")} />
                API: {health?.status ?? "connecting"}
              </span>

              <span
                className={`pill pill-subtle ${wsConnected ? "badge-pass" : "badge-warn"}`}
                role="status"
                aria-label={
                  wsConnected
                    ? "Telemetry stream connected"
                    : "Reconnecting to telemetry stream"
                }
              >
                <StatusIcon tone={wsConnected ? "pass" : "warn"} />
                {wsConnected ? "WS: LIVE" : "WS: Reconnecting"}
              </span>

              <span className="pill badge-neutral">
                Tick{" "}
                {health?.tick !== undefined ? (
                  formatGroupedInt(health.tick)
                ) : (
                  <span className="waiting-data">{WAITING_FOR_DATA}</span>
                )}
              </span>
            </div>

            <div className="overall-trust-box">
              <button
                type="button"
                className={`pill trust-trigger-pill ${statusToClass(overallStatus)}`}
                data-trust-status={overallStatus}
                aria-label={`Model trust: ${trustPillText} (${overallStatus} — ${resultLabel})`}
                aria-expanded={drawerOpen}
                aria-controls="model-health-drawer"
                onClick={() => setDrawerOpen((v) => !v)}
              >
                <StatusIcon tone={overallTone} />
                <span>{trustPillText}</span>
                <span className="drawer-caret" aria-hidden="true">
                  {drawerOpen ? "▴" : "▾"}
                </span>
              </button>
            </div>
          </div>
        </div>

        {drawerOpen && (
          <div
            id="model-health-drawer"
            className="trust-strip model-health-drawer"
            role="region"
            aria-label="Trust assessment panel"
          >
            <div className="drawer-head-row">
              <div className="drawer-head-left">
                <h2 className="drawer-heading">Model health</h2>
                <button
                  type="button"
                  className="btn-secondary btn-sm"
                  onClick={onRefreshState}
                  title="Refresh live state snapshot"
                >
                  Sync
                </button>
              </div>
              <div className="status-pills flag-group">
                <span
                  className={`pill ${driftFlag ? "badge-block" : "badge-pass"}`}
                  title={`Consecutive Warn/Block ticks: ${consecutiveNonPassTicks}`}
                >
                  <StatusIcon tone={driftFlag ? "block" : "pass"} />
                  {driftFlag ? "DRIFT FLAG ACTIVE" : "No Drift"}
                </span>
                <span
                  className={`pill ${sensorOk ? "badge-pass" : "badge-block"}`}
                  title={sensorTitle}
                >
                  <StatusIcon tone={sensorOk ? "pass" : "block"} />
                  Sensor: {sensorOk ? "Healthy" : "Fault / Unhealthy"}
                </span>
                <span className="pill badge-neutral" title="Active LLM backend mode">
                  LLM: {providerLabel}
                </span>
                {llmFallback && (
                  <span
                    className="pill badge-warn"
                    title="Live LLM unreachable or returned invalid JSON; offline rules fallback active"
                  >
                    <StatusIcon tone="warn" />
                    LLM FALLBACK: RULES
                  </span>
                )}
                {isOffline && (
                  <span
                    className="pill badge-offline"
                    title="OFFLINE_MODE=true is active on the backend"
                  >
                    OFFLINE
                  </span>
                )}
                {offlineCached && (
                  <span
                    className="pill badge-warn"
                    title="Response served under OFFLINE_MODE fallback"
                  >
                    <StatusIcon tone="warn" />
                    Cached example, not live
                  </span>
                )}
                {health?.ledger_verified === false && (
                  <span
                    className="pill badge-block"
                    title={
                      health.ledger_verify_reason ??
                      "Audit ledger integrity check failed"
                    }
                  >
                    <StatusIcon tone="block" />
                    LEDGER INTEGRITY FAILED
                  </span>
                )}
              </div>
            </div>

            <div className="drawer-chips-meta">
              <div className="trust-chips-row">
                {trustChips.map((chip) => (
                  <div
                    key={chip.name}
                    className={`trust-chip ${statusToClass(chip.status)}`}
                    title={chip.reason}
                    tabIndex={0}
                  >
                    <span className="chip-code">{chip.name}</span>
                    <div className="chip-body">
                      <div className="chip-head">
                        <strong>{chip.label}</strong>
                        <span className={`pill chip-status-pill ${statusToClass(chip.status)}`}>
                          <StatusIcon tone={statusToTone(chip.status)} size={12} />
                          {chip.status}
                        </span>
                      </div>
                      <div className="chip-score-line">
                        {chip.score !== null ? chip.score.toFixed(2) : "n/a"}
                      </div>
                      <div className="chip-reason-line">{chip.reason}</div>
                    </div>
                    <div className="chip-tooltip" role="tooltip">
                      {chip.reason}
                    </div>
                  </div>
                ))}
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
            </div>

            <div className="drawer-r-chart-wrap">
              <ResidualHistoryChart rHistory={rHistory} compact />
            </div>
          </div>
        )}

        {overallStatus === "Block" && (
          <div className="unverified-banner" role="alert">
            <StatusIcon tone="block" size={16} />
            <strong>UNVERIFIED, advisory only</strong>
            <span>
              Next step:{" "}
              {policyReason ||
                "Resolve residual drift, sensor faults, or envelope checks before approval."}
            </span>
          </div>
        )}
      </header>
    );
  }
);

HeaderTrust.displayName = "HeaderTrust";
