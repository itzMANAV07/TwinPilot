import React, { useState } from "react";
import type { GateResult, ResidualPoint, RunResponse } from "../types/api";
import { ResidualHistoryChart } from "./ResidualHistoryChart";
import { StatusIcon } from "./StatusBadge";
import { statusToTone } from "./statusUtils";

interface DetailsDockProps {
  activeGateResult: GateResult | null;
  gateSourceLabel: string;
  rHistory: ResidualPoint[];
  runResponse: RunResponse | null;
  running: boolean;
  runElapsedMs: number;
  lastRunWallMs: number | null;
}

function gateBadgeClass(
  passed: boolean,
  borderline: boolean,
  blocking: boolean
): string {
  if (!passed && blocking) return "badge-block";
  if (!passed || borderline) return "badge-warn";
  return "badge-pass";
}

export const DetailsDock: React.FC<DetailsDockProps> = React.memo(
  ({
    activeGateResult,
    gateSourceLabel,
    rHistory,
    runResponse,
    running,
    runElapsedMs,
    lastRunWallMs,
  }) => {
    const [open, setOpen] = useState(false);

    return (
      <section className="panel dock-panel" aria-label="Details">
        <button
          type="button"
          className="dock-toggle"
          aria-expanded={open}
          onClick={() => setOpen((v) => !v)}
        >
          <span className="dock-toggle-left">
            <span className="dock-title">Details</span>
            <span className="muted-sm">
              Gate rules (measured vs limit), residual chart, and run timing
            </span>
          </span>
          <span className="dock-chevron" aria-hidden="true">
            {open ? "Hide ▴" : "Show ▾"}
          </span>
        </button>

        {open && (
          <div className="dock-body">
            <div className="subpanel">
              <div className="subpanel-header">
                <h3>Run Timing &amp; Trace</h3>
                <div className="timer-group">
                  {running && (
                    <span className="pill badge-warn">
                      <StatusIcon tone="warn" />
                      Running: {(runElapsedMs / 1000).toFixed(1)}s
                    </span>
                  )}
                  {!running && lastRunWallMs !== null && (
                    <span className="pill badge-neutral">
                      Last run: {(lastRunWallMs / 1000).toFixed(2)}s
                    </span>
                  )}
                  {runResponse && (
                    <span className="pill badge-neutral">
                      Tick {runResponse.snapshot_tick} · Seed{" "}
                      <code>{runResponse.recommended_plan.sim_result.seed_set_id}</code>{" "}
                      (N={runResponse.recommended_plan.sim_result.n_runs})
                    </span>
                  )}
                </div>
              </div>
              {!runResponse && !running && (
                <p className="muted-sm">
                  No completed scenario run yet; run timing and snapshot seed ID appear after running a plan.
                </p>
              )}
            </div>

            <div className="gate-panel" aria-label="Safety Gate rules">
              <div className="subpanel-header">
                <h3>Deterministic Safety Gate ({gateSourceLabel})</h3>
                {activeGateResult ? (
                  <span
                    className={`pill ${
                      activeGateResult.status === "green"
                        ? "badge-pass"
                        : activeGateResult.status === "amber"
                          ? "badge-warn"
                          : "badge-block"
                    }`}
                  >
                    <StatusIcon tone={statusToTone(activeGateResult.status)} />
                    {activeGateResult.status.toUpperCase()} (
                    {activeGateResult.passed ? "PASS" : "BLOCKED"})
                  </span>
                ) : (
                  <span className="muted-sm">Compile or run a plan to inspect gate checks</span>
                )}
              </div>

              {activeGateResult && (
                <div className="gate-rules-list">
                  {activeGateResult.rules_checked.map((rule) => {
                    const pillCls = gateBadgeClass(
                      rule.passed,
                      rule.borderline,
                      rule.blocking
                    );
                    const tone =
                      pillCls === "badge-block"
                        ? "block"
                        : pillCls === "badge-warn"
                          ? "warn"
                          : "pass";
                    return (
                      <div key={rule.rule_id} className="gate-rule-row">
                        <div className="gate-rule-main">
                          <span className={`pill ${pillCls}`}>
                            <StatusIcon tone={tone} />
                            {rule.passed ? "PASS" : rule.blocking ? "BLOCK" : "WARN"}
                          </span>
                          <strong>{rule.rule_id}</strong>
                          {rule.borderline && (
                            <span className="pill badge-warn">
                              <StatusIcon tone="warn" />
                              borderline
                            </span>
                          )}
                          <span className="muted-sm">{rule.description}</span>
                        </div>
                        <div className="gate-rule-measure">
                          <span>
                            Measured:{" "}
                            <code>
                              {rule.value !== null ? rule.value.toFixed(3) : "--"}
                            </code>{" "}
                            vs Limit:{" "}
                            <code>
                              {rule.threshold !== null ? rule.threshold.toFixed(3) : "--"}
                            </code>
                          </span>
                          <span className="muted-sm">{rule.message}</span>
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>

            <ResidualHistoryChart rHistory={rHistory} />
          </div>
        )}
      </section>
    );
  }
);

DetailsDock.displayName = "DetailsDock";
