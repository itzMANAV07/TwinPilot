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
import { getTrustGuidance } from "../utils/trustPresentation";
import { humanizeAssetReferences } from "../utils/assetNames";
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
  trustReady: boolean;
  heuristicIndex: number;
  heuristicLabel: string;
  policyReason: string;
  driftFlag: boolean;
  consecutiveNonPassTicks: number;
  sensorHealth: SensorHealth | null;
  rHistory: ResidualPoint[];
  lastCompilePath: CompilePath | null;
  onRefreshState: () => void;
  onToggleDemoDock: () => void;
}

function trustPillDisplayText(status: OverallTrustStatus, ready: boolean): string {
  if (!ready) return "Checking envelope";
  if (status === "Block") return "Envelope Lockout · Approval Blocked";
  if (status === "Warn") return "Advisory Caution · Sign-off Required";
  return "Nominal Envelope";
}

export const HeaderTrust: React.FC<HeaderTrustProps> = React.memo(
  ({
    health,
    wsConnected,
    activeTab,
    onSelectTab,
    trustChips,
    overallStatus,
    trustReady,
    heuristicIndex,
    heuristicLabel,
    policyReason,
    driftFlag,
    consecutiveNonPassTicks,
    sensorHealth,
    rHistory,
    lastCompilePath,
    onRefreshState,
    onToggleDemoDock,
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
    const llmFallback = Boolean(health?.llm_fallback_active);
    const providerLabel = isOffline
      ? "Demo mode"
      : health?.llm_provider === "GROQ"
        ? "Groq"
        : health?.llm_provider === "GEMINI"
          ? "Gemini"
          : health?.llm_provider === "OLLAMA"
            ? "Ollama"
            : lastCompilePath === "form"
              ? "Form input"
              : "Configured";

    const sensorOk = sensorHealth
      ? sensorHealth.healthy
      : (health?.sensor_healthy ?? true);
    const sensorTitle = sensorHealth
      ? humanizeAssetReferences(sensorHealth.reasons.join("; "))
      : WAITING_FOR_DATA;
    const trustGuidance = getTrustGuidance(sensorHealth, policyReason);

    const shownStatus = overallStatus;
    const overallTone = trustReady ? statusToTone(shownStatus) : "neutral";
    const trustPillText = trustPillDisplayText(shownStatus, trustReady);
    const visibleChips = trustChips;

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
            <span className="pill badge-neutral cell-id-pill">CELL-01</span>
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
              {(health?.stale_ticks ?? 0) > 10 && (
                <span className="pill telemetry-stale-pill" role="alert" title={`${health?.stale_ticks} simulation ticks since the last sensor reading`}>
                  <StatusIcon tone="block" /> TELEMETRY STALE · {health?.stale_ticks} TICKS · APPROVAL LOCKED
                </span>
              )}
            </div>

            <div className="overall-trust-box">
              <div className="envelope-mini-chips" aria-label="Trust signal summary">
                {visibleChips.map((chip) => (
                  <span
                    key={`mini-${chip.name}`}
                    className={`envelope-mini-chip ${statusToClass(chip.status)}`}
                    title={humanizeAssetReferences(`${chip.label}: ${chip.reason}`)}
                    aria-label={`${chip.name}: ${chip.label}, ${chip.score === null ? "not used" : chip.score.toFixed(2)}`}
                  >
                    <b>{chip.name}</b>
                    <span>{chip.score === null ? "n/a" : chip.score.toFixed(2)}</span>
                  </span>
                ))}
              </div>
              <button
                type="button"
                className={`pill trust-trigger-pill ${trustReady ? statusToClass(shownStatus) : "badge-neutral"}`}
                data-trust-status={trustReady ? shownStatus : "Checking"}
                aria-label={`Operating envelope: ${trustPillText}`}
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
            <button type="button" className="demo-dock-icon" onClick={onToggleDemoDock} aria-label="Open scenario simulator dock" aria-keyshortcuts="Shift+D" title="Scenario simulator · Shift+D">
              <svg viewBox="0 0 20 20" aria-hidden="true"><path d="M3 5h14M3 10h14M3 15h14"/><circle cx="7" cy="5" r="1.8"/><circle cx="13" cy="10" r="1.8"/><circle cx="9" cy="15" r="1.8"/></svg>
            </button>
          </div>
        </div>

        {drawerOpen && (
          <div
            id="model-health-drawer"
            className="trust-strip model-health-drawer"
            role="region"
            aria-label="Operating envelope monitor"
          >
            <div className="drawer-head-row">
              <div className="drawer-head-left">
                <h2 className="drawer-heading">Operating envelope monitor</h2>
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
                <span
                  className="pill badge-neutral"
                  title={
                    isOffline
                      ? "Offline demo mode is active; external AI calls are disabled."
                      : `Configured provider: ${health?.llm_provider ?? "provider unavailable"}${
                            health?.llm_model ? ` · ${health.llm_model}` : ""
                          }`
                  }
                >
                  AI: {providerLabel}
                </span>
                {llmFallback && (
                  <span
                    className="pill badge-warn"
                    title={health?.llm_fallback_reason || "The AI response could not be used; TwinPilot used its checked planner summary."}
                  >
                    <StatusIcon tone="warn" />
                    Built-in backup used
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
                {visibleChips.map((chip) => (
                  (() => {
                    const inactiveSurrogate = chip.name === "D" && !chip.active;
                    const statusText = inactiveSurrogate ? "Not used" : chip.status;
                    const reasonText = inactiveSurrogate
                      ? "No surrogate model was used, so this check is excluded from the score."
                      : humanizeAssetReferences(chip.reason);
                    const reasonTitle = inactiveSurrogate
                      ? health?.surrogate_enabled === false
                        ? "The optional surrogate is disabled. D is not part of the trust score."
                        : "No surrogate was used for this result. D is not part of the trust score."
                      : humanizeAssetReferences(chip.reason);

                    return (
                      <div
                        key={chip.name}
                        className={`trust-chip ${statusToClass(chip.status)}${
                          inactiveSurrogate ? " trust-chip-inactive" : ""
                        }`}
                        title={reasonTitle}
                        tabIndex={0}
                      >
                        <span className="chip-code">{chip.name}</span>
                        <div className="chip-body">
                          <div className="chip-head">
                            <strong>{chip.label}</strong>
                            <span className={`pill chip-status-pill ${statusToClass(chip.status)}`}>
                              <StatusIcon tone={statusToTone(chip.status)} size={12} />
                              {statusText}
                            </span>
                          </div>
                          <div className="chip-score-line">
                            {inactiveSurrogate
                              ? "Not included in score"
                              : chip.score !== null
                                ? chip.score.toFixed(2)
                                : "n/a"}
                          </div>
                          <div className="chip-reason-line">{reasonText}</div>
                        </div>
                      </div>
                    );
                  })()
                ))}
              </div>

              <div
                className="heuristic-box"
                title="A guidance score based on the checks in use. It is not a probability."
              >
                <span className="heuristic-value">{heuristicIndex.toFixed(1)}</span>
                <span className="heuristic-label">
                  {heuristicLabel.includes("not calibrated")
                    ? "guidance score · not a probability"
                    : heuristicLabel}
                </span>
              </div>
            </div>

            <div className="drawer-r-chart-wrap">
              <ResidualHistoryChart rHistory={rHistory} compact />
            </div>
          </div>
        )}

        {trustReady && shownStatus === "Block" && (
          <div className="unverified-banner" role="alert">
            <StatusIcon tone="block" size={16} />
            <strong>{trustGuidance.headline}</strong>
            <span>{trustGuidance.message}</span>
          </div>
        )}
      </header>
    );
  }
);

HeaderTrust.displayName = "HeaderTrust";
