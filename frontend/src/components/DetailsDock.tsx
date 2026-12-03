import React, { useState } from "react";
import {
  CartesianGrid,
  ResponsiveContainer,
  Scatter,
  ScatterChart,
  Tooltip,
  XAxis,
  YAxis,
  ZAxis,
} from "recharts";
import type {
  CompileResponse,
  GateResult,
  ResidualPoint,
  RunResponse,
  ScenarioSpec,
} from "../types/api";
import {
  WAITING_FOR_DATA,
  formatCostWithUnit,
  formatGroupedInt,
  formatHoursOneDec,
  formatWholePct,
} from "../utils/format";
import { SpreadRangeBar } from "./FeedbackUi";
import { ResidualHistoryChart } from "./ResidualHistoryChart";
import { StatusIcon } from "./StatusBadge";
import { statusToTone } from "./statusUtils";

interface DetailsDockProps {
  compileResult: CompileResponse | null;
  manualSpec: ScenarioSpec;
  activeGateResult: GateResult | null;
  gateSourceLabel: string;
  rHistory: ResidualPoint[];
  runResponse: RunResponse | null;
  running: boolean;
  runElapsedMs: number;
  lastRunWallMs: number | null;
  selectedBranchId: string;
  onSelectBranch: (branchId: string) => void;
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

function gateVerdictWord(status: string): string {
  if (status === "green") return "Safe";
  if (status === "amber") return "Caution";
  return "High risk";
}

export const DetailsDock: React.FC<DetailsDockProps> = React.memo(
  ({
    compileResult,
    manualSpec,
    activeGateResult,
    gateSourceLabel,
    rHistory,
    runResponse,
    running,
    runElapsedMs,
    lastRunWallMs,
    selectedBranchId,
    onSelectBranch,
  }) => {
    const [open, setOpen] = useState(false);

    const headlineBranches = runResponse
      ? [
          runResponse.baseline,
          runResponse.operator_plan,
          runResponse.recommended_plan,
        ]
      : [];

    const scatterPass: { name: string; cost: number; onTimePct: number; gateStatus: string }[] = [];
    const scatterBlocked: { name: string; cost: number; onTimePct: number; gateStatus: string }[] = [];
    if (runResponse) {
      for (const br of runResponse.branches) {
        const pt = {
          name: br.branch_id === "operator" ? "Your plan" : br.label,
          cost: Number(br.sim_result.kpis.energy_cost.p50.toFixed(1)),
          onTimePct: Math.round(br.sim_result.kpis.on_time_probability.value * 100),
          gateStatus: br.gate_result.status,
        };
        if (br.gate_result.passed) {
          scatterPass.push(pt);
        } else {
          scatterBlocked.push(pt);
        }
      }
    }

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
              Compiled ScenarioSpec, gate rules, outcome spread, extra KPIs, alternatives, explainer, and residual chart
            </span>
          </span>
          <span className="dock-chevron" aria-hidden="true">
            {open ? "Hide ▴" : "Show ▾"}
          </span>
        </button>

        {open && (
          <div className="dock-body">
            {/* Run Timing & Trace */}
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
                      Tick {formatGroupedInt(runResponse.snapshot_tick)} · Seed{" "}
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

            {/* Compiled ScenarioSpec JSON & Compile Path */}
            <div className="subpanel">
              <div className="subpanel-header">
                <h3>Compiled ScenarioSpec &amp; Compile Path</h3>
                <div className="inline-badges">
                  <span className="pill badge-neutral">
                    compile path:{" "}
                    <strong>{compileResult?.compile_path ?? "form"}</strong>
                  </span>
                  {compileResult?.clamped && (
                    <span className="pill badge-warn">
                      <StatusIcon tone="warn" />
                      clamped to validated bounds
                    </span>
                  )}
                </div>
              </div>
              <pre className="json-pre">
                {JSON.stringify(compileResult?.scenario ?? manualSpec, null, 2)}
              </pre>
            </div>

            {/* Deterministic Safety Gate Rules */}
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
                    {gateVerdictWord(activeGateResult.status)} (
                    {activeGateResult.status.toUpperCase()})
                  </span>
                ) : (
                  <span className="waiting-data">{WAITING_FOR_DATA}</span>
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
                              {rule.value !== null
                                ? rule.value.toFixed(3)
                                : WAITING_FOR_DATA}
                            </code>{" "}
                            vs Limit:{" "}
                            <code>
                              {rule.threshold !== null
                                ? rule.threshold.toFixed(3)
                                : WAITING_FOR_DATA}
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

            {/* Outcome Spread, Extra KPIs (Downtime, Energy, Tool changes availability), Alternatives & Explainer */}
            {runResponse && (
              <>
                <div className="details-branches-grid">
                  {headlineBranches.map((branch) => {
                    const k = branch.sim_result.kpis;
                    const spread = branch.trust_result.outcome_spread;
                    const title =
                      branch.branch_id === "operator" ? "Your plan" : branch.label;
                    return (
                      <div key={`dock-${branch.branch_id}`} className="subpanel">
                        <strong>{title} — Outcome Spread &amp; Extra KPIs</strong>
                        <SpreadRangeBar
                          label="Downtime"
                          band={k.unplanned_downtime_hours}
                          mode="hours"
                        />
                        <SpreadRangeBar
                          label="Energy"
                          band={k.energy_kwh}
                          mode="int"
                          unitSuffix=" kWh"
                        />
                        <div className="muted-sm">
                          Unplanned downtime (P50):{" "}
                          <strong>{formatHoursOneDec(k.unplanned_downtime_hours.p50)}</strong> ·{" "}
                          Tool changes:{" "}
                          <span className="waiting-data">Not measured in schema</span>
                        </div>
                        <div className="drawer-spread">
                          <strong>Outcome Spread (P90−P10)/P50:</strong>
                          <div className="spread-grid">
                            {Object.entries(spread).map(([metric, val]) => (
                              <span key={metric}>
                                {metric}: <code>{formatWholePct(val)}</code>
                              </span>
                            ))}
                          </div>
                        </div>
                      </div>
                    );
                  })}
                </div>

                <div className="explainer-grid">
                  <div className="subpanel">
                    <div className="subpanel-header">
                      <h3>Decision Brief (Explainer Text)</h3>
                      <span className="pill badge-neutral">
                        source: {runResponse.explanation_source}
                      </span>
                    </div>
                    <ul className="explanation-list">
                      {runResponse.explanation.map((line, i) => (
                        <li key={i}>{line}</li>
                      ))}
                    </ul>
                  </div>

                  <div className="subpanel">
                    <h3>Alternatives Scatter &amp; Table</h3>
                    <div className="alt-chart-box">
                      <ResponsiveContainer width="100%" height={190}>
                        <ScatterChart margin={{ top: 8, right: 14, bottom: 8, left: 0 }}>
                          <CartesianGrid strokeDasharray="3 3" stroke="#1e293b" />
                          <XAxis
                            type="number"
                            dataKey="cost"
                            name="Cost P50"
                            tick={{ fontSize: 12, fill: "#cbd5e1" }}
                            domain={["auto", "auto"]}
                          />
                          <YAxis
                            type="number"
                            dataKey="onTimePct"
                            name="On-Time %"
                            unit="%"
                            domain={[0, 100]}
                            tick={{ fontSize: 12, fill: "#cbd5e1" }}
                          />
                          <ZAxis range={[60, 100]} />
                          <Tooltip />
                          <Scatter
                            name="Safe"
                            data={scatterPass}
                            fill="#1f8a5b"
                            isAnimationActive={false}
                          />
                          <Scatter
                            name="High risk / Caution"
                            data={scatterBlocked}
                            fill="#c0392b"
                            isAnimationActive={false}
                          />
                        </ScatterChart>
                      </ResponsiveContainer>
                    </div>
                    <div className="table-scroll">
                      <table className="data-table">
                        <thead>
                          <tr>
                            <th>Plan</th>
                            <th>On-time</th>
                            <th>Breakdown</th>
                            <th>Cost P50</th>
                            <th>Gate</th>
                            <th />
                          </tr>
                        </thead>
                        <tbody>
                          {runResponse.alternatives.map((alt) => (
                            <tr key={`dock-alt-${alt.branch_id}`}>
                              <td>
                                <strong>{alt.label}</strong>
                              </td>
                              <td>
                                {formatWholePct(
                                  alt.sim_result.kpis.on_time_probability.value
                                )}
                              </td>
                              <td>
                                {formatWholePct(
                                  alt.sim_result.kpis.breakdown_probability.value
                                )}
                              </td>
                              <td>
                                {formatCostWithUnit(
                                  alt.sim_result.kpis.energy_cost.p50
                                )}
                              </td>
                              <td>
                                <span
                                  className={`pill ${gateBadgeClass(
                                    alt.gate_result.passed,
                                    false,
                                    alt.gate_result.status === "red"
                                  )}`}
                                >
                                  <StatusIcon tone={statusToTone(alt.gate_result.status)} />
                                  {gateVerdictWord(alt.gate_result.status)}
                                </span>
                              </td>
                              <td>
                                <button
                                  type="button"
                                  className="btn-secondary btn-xs"
                                  onClick={() => onSelectBranch(alt.branch_id)}
                                >
                                  {selectedBranchId === alt.branch_id ? "Selected" : "Select"}
                                </button>
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  </div>
                </div>
              </>
            )}

            <ResidualHistoryChart rHistory={rHistory} />
          </div>
        )}
      </section>
    );
  }
);

DetailsDock.displayName = "DetailsDock";
