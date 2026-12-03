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
  BranchResult,
  KPIBand,
  ProgressResponse,
  RunResponse,
} from "../types/api";
import { StatusIcon } from "./StatusBadge";
import { statusToTone } from "./statusUtils";

interface BranchDiffDeckProps {
  expanded: boolean;
  onExpand: () => void;
  runResponse: RunResponse | null;
  progress: ProgressResponse | null;
  running: boolean;
  selectedBranchId: string;
  onSelectBranch: (branchId: string) => void;
}

function gatePillClass(status: string): string {
  if (status === "green") return "badge-pass";
  if (status === "amber") return "badge-warn";
  return "badge-block";
}

function pctStr(val: number): string {
  return `${(val * 100).toFixed(1)}%`;
}

function cardTitleForBranch(branch: BranchResult): string {
  return branch.branch_id === "operator" ? "Your plan" : branch.label;
}

/**
 * Assemble a plain-language verdict strictly from fields returned by RunResponse
 * (gate statuses/violations, code-computed deltas, display_facts). Never computes KPIs.
 */
function buildVerdictSentence(runResponse: RunResponse): string {
  const op = runResponse.operator_plan;
  const rec = runResponse.recommended_plan;
  const d = runResponse.deltas.recommended_vs_operator;

  const opVerdict = op.gate_result.status.toUpperCase();
  const recVerdict = rec.gate_result.status.toUpperCase();

  let lead = "";
  if (!op.gate_result.passed && rec.gate_result.passed) {
    const firstViolation = op.gate_result.violations[0];
    lead = firstViolation
      ? `Your plan is blocked (${opVerdict}: ${firstViolation}), while Recommended passes (${recVerdict}).`
      : `Your plan is blocked (${opVerdict}), while Recommended passes (${recVerdict}).`;
  } else if (rec.branch_id === op.branch_id) {
    lead = rec.gate_result.passed
      ? `Your plan matches Recommended and passes deterministic checks (${recVerdict}).`
      : `Your plan matches Recommended (${recVerdict}).`;
  } else {
    lead = `Recommended passes (${recVerdict}) compared with Your plan (${opVerdict}).`;
  }

  const onTimeSigned = `${d.on_time_probability_delta >= 0 ? "+" : ""}${(
    d.on_time_probability_delta * 100
  ).toFixed(1)}%`;
  const costSigned = `${d.energy_cost_p50_delta >= 0 ? "+" : ""}${d.energy_cost_p50_delta.toFixed(1)}`;
  const breakdownSigned = `${d.breakdown_probability_delta >= 0 ? "+" : ""}${(
    d.breakdown_probability_delta * 100
  ).toFixed(1)}%`;

  return `${lead} Recommended vs Your plan: on-time ${onTimeSigned}, energy cost ${costSigned}, breakdown ${breakdownSigned}.`;
}

interface RangeBarProps {
  label: string;
  band: KPIBand;
  unit: string;
  digits?: number;
}

const RangeBar: React.FC<RangeBarProps> = ({ label, band, unit, digits = 0 }) => {
  const span = band.p90 - band.p10;
  const p50Pos = span > 1e-9 ? ((band.p50 - band.p10) / span) * 100 : 50;
  const clampedPos = Math.max(4, Math.min(96, p50Pos));
  return (
    <div className="range-bar-wrap">
      <div className="range-values">
        <span>{label}</span>
        <span>P10: {band.p10.toFixed(digits)}</span>
        <strong>
          P50: {band.p50.toFixed(digits)}
          {unit}
        </strong>
        <span>P90: {band.p90.toFixed(digits)}</span>
      </div>
      <div className="range-track" aria-hidden="true">
        <div className="range-fill" />
        <div className="range-p50-dot" style={{ left: `${clampedPos}%` }} />
      </div>
    </div>
  );
};

interface ScatterPoint {
  name: string;
  branchId: string;
  cost: number;
  onTimePct: number;
  breakdownPct: number;
  gateStatus: string;
}

export const BranchDiffDeck: React.FC<BranchDiffDeckProps> = React.memo(
  ({
    expanded,
    onExpand,
    runResponse,
    progress,
    running,
    selectedBranchId,
    onSelectBranch,
  }) => {
    const [detailsOpen, setDetailsOpen] = useState(false);

    const headlineBranches: BranchResult[] = runResponse
      ? [
          runResponse.baseline,
          runResponse.operator_plan,
          runResponse.recommended_plan,
        ]
      : (progress?.partial_branches ?? []);

    const progressPct =
      progress && progress.runs_total > 0
        ? Math.min(100, Math.round((progress.runs_done / progress.runs_total) * 100))
        : 0;

    const selectedBranch =
      headlineBranches.find((b) => b.branch_id === selectedBranchId) ??
      runResponse?.alternatives.find((a) => a.branch_id === selectedBranchId) ??
      runResponse?.recommended_plan ??
      null;

    const stepSummary = runResponse && selectedBranch
      ? `Selected: ${cardTitleForBranch(selectedBranch)} · Gate ${selectedBranch.gate_result.status.toUpperCase()} · On-time ${pctStr(selectedBranch.sim_result.kpis.on_time_probability.value)}`
      : running
        ? `Running simulations (${progressPct}%)`
        : "Run a scenario in Step 1 to compare plans side by side";

    const scatterPass: ScatterPoint[] = [];
    const scatterWarnOrBlock: ScatterPoint[] = [];

    if (runResponse) {
      for (const br of runResponse.branches) {
        const pt: ScatterPoint = {
          name: cardTitleForBranch(br),
          branchId: br.branch_id,
          cost: Number(br.sim_result.kpis.energy_cost.p50.toFixed(1)),
          onTimePct: Number(
            (br.sim_result.kpis.on_time_probability.value * 100).toFixed(1)
          ),
          breakdownPct: Number(
            (br.sim_result.kpis.breakdown_probability.value * 100).toFixed(1)
          ),
          gateStatus: br.gate_result.status,
        };
        if (br.gate_result.passed) {
          scatterPass.push(pt);
        } else {
          scatterWarnOrBlock.push(pt);
        }
      }
    }

    return (
      <section
        className={`panel step-card diff-deck-panel ${
          expanded ? "step-active" : "step-collapsed"
        }`}
        aria-label="Compare plans"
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
                runResponse && !expanded
                  ? "step-badge-done"
                  : expanded
                    ? "step-badge-active"
                    : "step-badge-pending"
              }`}
            >
              {runResponse && !expanded ? "✓" : "2"}
            </span>
            <span className="step-heading">Compare plans</span>
          </span>
          {!expanded && <span className="step-summary">{stepSummary}</span>}
          <span className="step-chevron" aria-hidden="true">
            {expanded ? "Active ▾" : "Open ▸"}
          </span>
        </button>

        {expanded && (
          <div className="step-body">
            {(running || (progress && !progress.completed)) && (
              <div
                className="progress-banner"
                role="progressbar"
                aria-valuenow={progressPct}
                aria-valuemin={0}
                aria-valuemax={100}
              >
                <div className="progress-top">
                  <strong>
                    {progress &&
                    !progress.completed &&
                    progress.partial_branches.length >= 2
                      ? "Phase B (screening & verifying candidates — Phase A ready)"
                      : (progress?.phase ?? "Phase A")}
                  </strong>
                  <span>
                    {progress?.runs_done ?? 0} / {progress?.runs_total ?? 0} runs (
                    {progressPct}%)
                  </span>
                </div>
                <div className="progress-track">
                  <div
                    className="progress-fill"
                    style={{ width: `${progressPct}%` }}
                  />
                </div>
              </div>
            )}

            {!runResponse && !running && headlineBranches.length === 0 && (
              <p className="muted-sm">
                Compile and run a scenario in Step 1 to compare Baseline, Your plan,
                and Recommended side-by-side from identical snapshot and CRN seeds.
              </p>
            )}

            {runResponse &&
              runResponse.degradation_applied.includes("cached_golden_result") && (
                <div className="error-box" role="status">
                  <strong>CACHED GOLDEN RESULT (OFFLINE_MODE fallback):</strong> Live SimPy
                  exceeded the planner budget; displaying precomputed SimPy Monte Carlo
                  cached baseline ({runResponse.degradation_applied.join(", ")}). Approve
                  still verifies live sensor and drift trust.
                </div>
              )}

            {runResponse &&
              (runResponse.budget_exceeded || runResponse.partial) &&
              !runResponse.degradation_applied.includes("cached_golden_result") && (
                <div className="error-box" role="status">
                  <strong>Partial results — planner budget exceeded:</strong> degraded
                  execution (
                  {runResponse.degradation_applied.join(", ") || "budget_exceeded"}).
                </div>
              )}

            {runResponse && (
              <div className="verdict-banner" role="status">
                <div className="verdict-banner-row">
                  <span>
                    <strong>Verdict:</strong> {buildVerdictSentence(runResponse)}
                  </span>
                  {runResponse.offline_cached && (
                    <span className="pill badge-warn">
                      Cached Golden / Offline Fallback
                    </span>
                  )}
                </div>
              </div>
            )}

            {headlineBranches.length > 0 && (
              <div className="branch-cards-grid">
                {headlineBranches.map((branch) => {
                  const k = branch.sim_result.kpis;
                  const isSelected = branch.branch_id === selectedBranchId;
                  const bdRule = branch.gate_result.rules_checked.find(
                    (r) => r.rule_id === "breakdown_risk"
                  );
                  const slaRule = branch.gate_result.rules_checked.find(
                    (r) => r.rule_id === "sla_on_time"
                  );
                  const isBorderline =
                    Boolean(bdRule?.borderline) ||
                    Boolean(slaRule?.borderline) ||
                    branch.gate_result.borderline_rules.length > 0;
                  const cardTitle = cardTitleForBranch(branch);
                  const gateVerdictLabel = branch.gate_result.status.toUpperCase();

                  return (
                    <article
                      key={branch.branch_id}
                      className={`branch-card gate-${branch.gate_result.status} ${
                        isSelected ? "selected-branch" : ""
                      }`}
                    >
                      <div className="branch-card-head">
                        <div>
                          <h3>{cardTitle}</h3>
                          <div className="branch-sched">
                            shift {branch.scenario.shift_hours.toFixed(0)}h · speed{" "}
                            {branch.scenario.speed_multiplier.toFixed(2)}x · batch +
                            {branch.scenario.batch_offset_hours.toFixed(0)}h
                          </div>
                        </div>
                        <div className="branch-flags">
                          <span
                            className={`pill ${gatePillClass(branch.gate_result.status)}`}
                          >
                            <StatusIcon tone={statusToTone(branch.gate_result.status)} />
                            {gateVerdictLabel}
                          </span>
                          {branch.is_recommended && (
                            <span className="pill badge-pass">
                              <StatusIcon tone="pass" />
                              RECOMMENDED
                            </span>
                          )}
                          {isBorderline && (
                            <span className="pill badge-warn">
                              <StatusIcon tone="warn" />
                              Borderline
                            </span>
                          )}
                        </div>
                      </div>

                      <div className="card-kpis-grid">
                        <div className="kpi-cell">
                          <span className="kpi-title">On-time chance</span>
                          <strong className="kpi-numeral">
                            {pctStr(k.on_time_probability.value)}
                          </strong>
                          <span className="muted-sm">
                            CI [{pctStr(k.on_time_probability.wilson_low)},{" "}
                            {pctStr(k.on_time_probability.wilson_high)}]
                          </span>
                        </div>

                        <div className="kpi-cell">
                          <span className="kpi-title">Units completed</span>
                          <strong className="kpi-numeral">
                            {k.units_completed.p50.toFixed(0)}
                          </strong>
                          <span className="muted-sm">P50 by due time</span>
                        </div>

                        <div className="kpi-cell">
                          <span className="kpi-title">Energy cost</span>
                          <strong className="kpi-numeral">
                            {k.energy_cost.p50.toFixed(0)}
                          </strong>
                          <span className="muted-sm">P50 cost</span>
                        </div>

                        <div className="kpi-cell">
                          <span className="kpi-title">Breakdown risk</span>
                          <strong className="kpi-numeral">
                            {pctStr(k.breakdown_probability.value)}
                          </strong>
                          <span className="muted-sm">
                            CI [{pctStr(k.breakdown_probability.wilson_low)},{" "}
                            {pctStr(k.breakdown_probability.wilson_high)}]
                          </span>
                        </div>
                      </div>

                      <div className="branch-card-actions">
                        <button
                          type="button"
                          className={
                            isSelected ? "btn-primary btn-sm" : "btn-secondary btn-sm"
                          }
                          onClick={() => onSelectBranch(branch.branch_id)}
                        >
                          {isSelected ? "Selected for Approve" : "Select for Approve"}
                        </button>
                      </div>
                    </article>
                  );
                })}
              </div>
            )}

            {runResponse && (
              <div className="disclosure-group">
                <div className="disclosure-triggers">
                  <button
                    type="button"
                    className="disclosure-btn"
                    aria-expanded={detailsOpen}
                    onClick={() => setDetailsOpen((v) => !v)}
                  >
                    <span>Details</span>
                    <span aria-hidden="true">{detailsOpen ? "▴" : "▾"}</span>
                  </button>
                </div>

                {detailsOpen && (
                  <div className="disclosure-panel compare-details-drawer">
                    {/* P10/P50/P90 range bars, extra KPIs, Outcome Spread */}
                    <div className="details-branches-grid">
                      {headlineBranches.map((branch) => {
                        const k = branch.sim_result.kpis;
                        const spread = branch.trust_result.outcome_spread;
                        return (
                          <div key={`detail-${branch.branch_id}`} className="subpanel">
                            <strong>{cardTitleForBranch(branch)} — Bands &amp; Spread</strong>
                            <RangeBar
                              label="Units"
                              band={k.units_completed}
                              unit=""
                              digits={0}
                            />
                            <RangeBar
                              label="Cost"
                              band={k.energy_cost}
                              unit=""
                              digits={0}
                            />
                            <RangeBar
                              label="Energy"
                              band={k.energy_kwh}
                              unit=" kWh"
                              digits={0}
                            />
                            <RangeBar
                              label="Downtime"
                              band={k.unplanned_downtime_hours}
                              unit=" h"
                              digits={1}
                            />
                            <div className="drawer-spread">
                              <strong>Outcome Spread (P90−P10)/P50:</strong>
                              <div className="spread-grid">
                                {Object.entries(spread).map(([metric, val]) => (
                                  <span key={metric}>
                                    {metric}: <code>{(val * 100).toFixed(1)}%</code>
                                  </span>
                                ))}
                              </div>
                            </div>
                          </div>
                        );
                      })}
                    </div>

                    {/* Explanation, display_facts & Counterfactual */}
                    <div className="explainer-grid">
                      <div className="subpanel">
                        <div className="subpanel-header">
                          <h3>Decision Brief</h3>
                          <span className="pill badge-neutral">
                            source: {runResponse.explanation_source}
                          </span>
                        </div>
                        <ul className="explanation-list">
                          {runResponse.explanation.slice(0, 3).map((line, i) => (
                            <li key={i}>{line}</li>
                          ))}
                        </ul>
                        {runResponse.operator_plan.gate_result.violations.length >
                          0 && (
                          <div className="risk-callout">
                            <strong>Your Plan Gate Risks:</strong>
                            <ul>
                              {runResponse.operator_plan.gate_result.violations.map(
                                (v) => (
                                  <li key={v}>{v}</li>
                                )
                              )}
                            </ul>
                          </div>
                        )}
                      </div>

                      <div className="subpanel">
                        <h3>Closest Safe Counterfactual &amp; Verified Facts</h3>
                        <p className="counterfactual-line">
                          {runResponse.counterfactual?.summary ??
                            runResponse.explanation[3] ??
                            "Compare Recommended against the closest gate-passing counterfactual."}
                        </p>
                        {runResponse.display_facts.length > 0 && (
                          <ul className="explanation-list">
                            {runResponse.display_facts.map((fact, idx) => (
                              <li key={idx}>{fact}</li>
                            ))}
                          </ul>
                        )}
                      </div>
                    </div>

                    {/* Alternatives scatter & table */}
                    <div className="alternatives-panel">
                      <h3>Alternatives Explorer (Max Throughput, Min Energy, Balanced Safe)</h3>
                      <div className="alt-split">
                        <div className="alt-chart-box">
                          <ResponsiveContainer width="100%" height={220}>
                            <ScatterChart
                              margin={{ top: 10, right: 16, bottom: 10, left: 0 }}
                            >
                              <CartesianGrid strokeDasharray="3 3" stroke="#1e293b" />
                              <XAxis
                                type="number"
                                dataKey="cost"
                                name="Energy Cost P50"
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
                              <ZAxis range={[65, 110]} />
                              <Tooltip
                                cursor={{ strokeDasharray: "3 3" }}
                                contentStyle={{
                                  backgroundColor: "#0f172a",
                                  borderColor: "#334155",
                                  color: "#f8fafc",
                                  fontSize: "12px",
                                }}
                                formatter={(val: unknown, name: unknown) => [
                                  String(val),
                                  String(name),
                                ]}
                                labelFormatter={(_lbl, payload) => {
                                  const pt = payload?.[0]?.payload as
                                    | ScatterPoint
                                    | undefined;
                                  return pt
                                    ? `${pt.name} (Gate: ${pt.gateStatus.toUpperCase()})`
                                    : "";
                                }}
                              />
                              <Scatter
                                name="Gate Passed"
                                data={scatterPass}
                                fill="#22c55e"
                              />
                              <Scatter
                                name="Gate Blocked"
                                data={scatterWarnOrBlock}
                                fill="#ef4444"
                              />
                            </ScatterChart>
                          </ResponsiveContainer>
                        </div>

                        <div className="alt-table-wrap table-scroll">
                          <table className="data-table">
                            <thead>
                              <tr>
                                <th>Plan</th>
                                <th>Schedule</th>
                                <th>On-Time</th>
                                <th>Breakdown</th>
                                <th>Cost P50</th>
                                <th>Gate</th>
                                <th />
                              </tr>
                            </thead>
                            <tbody>
                              {runResponse.alternatives.map((alt) => (
                                <tr key={alt.branch_id}>
                                  <td>
                                    <strong>{alt.label}</strong>
                                  </td>
                                  <td>
                                    {alt.scenario.shift_hours.toFixed(0)}h /{" "}
                                    {alt.scenario.speed_multiplier.toFixed(2)}x / +
                                    {alt.scenario.batch_offset_hours.toFixed(0)}h
                                  </td>
                                  <td>
                                    {pctStr(
                                      alt.sim_result.kpis.on_time_probability.value
                                    )}
                                  </td>
                                  <td>
                                    {pctStr(
                                      alt.sim_result.kpis.breakdown_probability.value
                                    )}
                                  </td>
                                  <td>{alt.sim_result.kpis.energy_cost.p50.toFixed(0)}</td>
                                  <td>
                                    <span
                                      className={`pill ${gatePillClass(
                                        alt.gate_result.status
                                      )}`}
                                    >
                                      <StatusIcon
                                        tone={statusToTone(alt.gate_result.status)}
                                      />
                                      {alt.gate_result.status}
                                    </span>
                                  </td>
                                  <td>
                                    <button
                                      type="button"
                                      className="btn-secondary btn-xs"
                                      onClick={() => onSelectBranch(alt.branch_id)}
                                    >
                                      {selectedBranchId === alt.branch_id
                                        ? "Selected"
                                        : "Select"}
                                    </button>
                                  </td>
                                </tr>
                              ))}
                            </tbody>
                          </table>
                        </div>
                      </div>
                    </div>
                  </div>
                )}
              </div>
            )}
          </div>
        )}
      </section>
    );
  }
);

BranchDiffDeck.displayName = "BranchDiffDeck";
