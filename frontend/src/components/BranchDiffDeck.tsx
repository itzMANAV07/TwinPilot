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
  ProgressResponse,
  RunResponse,
} from "../types/api";
import {
  formatCostWithUnit,
  formatGroupedInt,
  formatProbabilityRange,
  formatWholePct,
  type FriendlyErrorInfo,
} from "../utils/format";
import { CardSkeleton, ErrorCard, SpreadRangeBar } from "./FeedbackUi";
import { StatusIcon } from "./StatusBadge";
import { statusToTone } from "./statusUtils";

interface BranchDiffDeckProps {
  expanded: boolean;
  onExpand: () => void;
  runResponse: RunResponse | null;
  progress: ProgressResponse | null;
  running: boolean;
  runElapsedMs: number;
  cancelNotice: string | null;
  runError?: FriendlyErrorInfo | null;
  onCancelRun: () => void;
  onRetryRun?: () => void;
  selectedBranchId: string;
  onSelectBranch: (branchId: string) => void;
}

function gatePillClass(status: string): string {
  if (status === "green") return "badge-pass";
  if (status === "amber") return "badge-warn";
  return "badge-block";
}

function cardTitleForBranch(branch: BranchResult): string {
  return branch.branch_id === "operator" ? "Your plan" : branch.label;
}

function gateVerdictWord(status: string): string {
  if (status === "green") return "Safe";
  if (status === "amber") return "Caution";
  return "High risk";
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

  const onTimeSigned = `${d.on_time_probability_delta >= 0 ? "+" : ""}${Math.round(
    d.on_time_probability_delta * 100
  )}%`;
  const costSigned = `${d.energy_cost_p50_delta >= 0 ? "+" : ""}${formatGroupedInt(
    d.energy_cost_p50_delta
  )}`;
  const breakdownSigned = `${
    d.breakdown_probability_delta >= 0 ? "+" : ""
  }${Math.round(d.breakdown_probability_delta * 100)}%`;

  return `${lead} Recommended vs Your plan: on-time ${onTimeSigned}, cost ${costSigned}, breakdown ${breakdownSigned}.`;
}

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
    runElapsedMs,
    cancelNotice,
    runError = null,
    onCancelRun,
    onRetryRun,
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

    const isCachedResult = Boolean(
      runResponse &&
        (runResponse.offline_cached ||
          runResponse.degradation_applied.includes("cached_golden_result"))
    );

    const progressPct =
      progress && progress.runs_total > 0
        ? Math.min(100, Math.round((progress.runs_done / progress.runs_total) * 100))
        : 0;

    const selectedBranch =
      headlineBranches.find((b) => b.branch_id === selectedBranchId) ??
      runResponse?.alternatives.find((a) => a.branch_id === selectedBranchId) ??
      runResponse?.recommended_plan ??
      null;

    const stepSummary =
      runResponse && selectedBranch
        ? `Selected: ${cardTitleForBranch(selectedBranch)} · ${gateVerdictWord(selectedBranch.gate_result.status)} · ${formatWholePct(selectedBranch.sim_result.kpis.on_time_probability.value)} on time`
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
          onTimePct: Math.round(br.sim_result.kpis.on_time_probability.value * 100),
          breakdownPct: Math.round(
            br.sim_result.kpis.breakdown_probability.value * 100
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
            <span className="step-heading">Compare</span>
          </span>
          {!expanded && <span className="step-summary">{stepSummary}</span>}
          <span className="step-chevron" aria-hidden="true">
            {expanded ? "▾" : "▸"}
          </span>
        </button>

        {expanded && (
          <div className="step-body" aria-live="polite">
            {(running || (progress && !progress.completed)) && (
              <div
                className="progress-banner"
                role="progressbar"
                aria-label="Planner simulation progress"
                aria-valuenow={progressPct}
                aria-valuemin={0}
                aria-valuemax={100}
              >
                <div className="progress-top">
                  <strong>
                    {progress &&
                    !progress.completed &&
                    progress.partial_branches.length >= 2
                      ? "Phase A / Phase B — Screening finalists"
                      : progress?.phase || "Phase A"}
                  </strong>
                  <span className="progress-meta-right">
                    <span>
                      {(runElapsedMs / 1000).toFixed(1)}s ·{" "}
                      {formatGroupedInt(progress?.runs_done ?? 0)} /{" "}
                      {formatGroupedInt(progress?.runs_total ?? 0)} runs ({progressPct}%)
                    </span>
                    <button
                      type="button"
                      className="btn-secondary btn-xs"
                      data-testid="cancel-run-btn"
                      title="Stop waiting in browser (does not change backend state)"
                      onClick={onCancelRun}
                    >
                      Cancel
                    </button>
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

            {cancelNotice && !running && (
              <div className="notice-info" role="status">
                {cancelNotice}
              </div>
            )}

            {runError && (
              <ErrorCard error={runError} onRetry={onRetryRun} />
            )}

            {running && headlineBranches.length === 0 && (
              <CardSkeleton lines={3} label="Running Phase A simulations" />
            )}

            {!runResponse && !running && headlineBranches.length === 0 && !cancelNotice && (
              <p className="muted-sm">
                Compile and run a scenario in Step 1 to compare Baseline, Your plan,
                and Recommended side-by-side from identical snapshot and CRN seeds.
              </p>
            )}

            {runResponse &&
              runResponse.degradation_applied.includes("cached_golden_result") && (
                <div className="error-card" role="status">
                  <div className="error-card-body">
                    <StatusIcon tone="warn" size={16} />
                    <div className="error-card-copy">
                      <p className="error-card-message">
                        <strong>Cached example, not live:</strong> planner exceeded budget in offline demo mode and loaded precomputed results.
                      </p>
                      <p className="error-card-code">
                        Code:{" "}
                        <code>
                          {runResponse.degradation_applied.join(", ")}
                        </code>
                      </p>
                    </div>
                  </div>
                </div>
              )}

            {runResponse &&
              (runResponse.budget_exceeded || runResponse.partial) &&
              !runResponse.degradation_applied.includes("cached_golden_result") && (
                <div className="error-card" role="status">
                  <div className="error-card-body">
                    <StatusIcon tone="warn" size={16} />
                    <div className="error-card-copy">
                      <p className="error-card-message">
                        Partial results shown because the planner hit its time budget.
                      </p>
                      <p className="error-card-code">
                        Code:{" "}
                        <code>
                          {runResponse.degradation_applied.join(", ") ||
                            "budget_exceeded"}
                        </code>
                      </p>
                    </div>
                  </div>
                </div>
              )}

            {runResponse && (
              <div className="verdict-banner" role="status">
                <div className="verdict-banner-row">
                  <span>
                    <strong>Verdict:</strong> {buildVerdictSentence(runResponse)}
                  </span>
                  {isCachedResult && (
                    <div className="inline-badges">
                      <span className="pill badge-warn">
                        <StatusIcon tone="warn" size={12} />
                        Cached example, not live
                      </span>
                      <span className="pill badge-warn">
                        Cached Golden / Offline Fallback
                      </span>
                    </div>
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
                  const gateWord = gateVerdictWord(branch.gate_result.status);
                  const onTimeShort = `${formatWholePct(
                    k.on_time_probability.value
                  )} on time`;
                  const onTimeRange = formatProbabilityRange(
                    k.on_time_probability,
                    "on time"
                  );
                  const breakdownRange = formatProbabilityRange(
                    k.breakdown_probability,
                    "breakdown risk"
                  );
                  const rowTooltip = `${cardTitle} — shift ${branch.scenario.shift_hours.toFixed(0)}h, speed ${branch.scenario.speed_multiplier.toFixed(2)}x, batch +${branch.scenario.batch_offset_hours.toFixed(0)}h · ${onTimeRange} · ${breakdownRange} · Units by due time (P50): ${formatGroupedInt(k.units_completed.p50)} · Cost (P50): ${formatCostWithUnit(k.energy_cost.p50)}`;

                  return (
                    <article
                      key={branch.branch_id}
                      className={`branch-card gate-${branch.gate_result.status} ${
                        isSelected ? "selected-branch" : ""
                      }`}
                      title={rowTooltip}
                    >
                      <div className="branch-row-main">
                        <h3 className="branch-row-name">{cardTitle}</h3>
                        <span
                          className="branch-ontime-nowrap"
                          title="Chance of meeting the due time (on_time_probability)"
                        >
                          {onTimeShort}
                        </span>
                        <span
                          className={`pill branch-verdict-nowrap ${gatePillClass(
                            branch.gate_result.status
                          )}`}
                          title={`Safety gate status from API: ${gateVerdictLabel}`}
                        >
                          <StatusIcon
                            tone={statusToTone(branch.gate_result.status)}
                          />
                          {gateWord}
                        </span>
                      </div>

                      <div className="branch-prob-lines">
                        <span
                          className="branch-prob-item"
                          title="Chance of meeting the due time (technical: on_time_probability, Wilson 95% interval)"
                        >
                          {onTimeRange}
                        </span>
                        <span
                          className="branch-prob-item"
                          title="Chance of an unplanned press failure (technical: breakdown_probability, Wilson 95% interval)"
                        >
                          {breakdownRange}
                        </span>
                      </div>

                      <div className="branch-spread-bars">
                        <SpreadRangeBar
                          label="Units by due time"
                          tooltip="Typical count completed by due time (technical: units_completed P10 / P50 / P90)"
                          band={k.units_completed}
                          mode="int"
                        />
                        <SpreadRangeBar
                          label="Energy cost"
                          tooltip="Total simulated energy tariff cost (technical: energy_cost P10 / P50 / P90)"
                          band={k.energy_cost}
                          mode="cost"
                          unitSuffix=" cost units"
                        />
                      </div>

                      <div className="branch-row-sub">
                        <div className="branch-sub-meta">
                          <span
                            className="branch-gate-code"
                            title="Raw API gate code"
                          >
                            {gateVerdictLabel}
                          </span>
                          {branch.is_recommended && (
                            <span className="pill badge-pass">
                              <StatusIcon tone="pass" size={11} />
                              RECOMMENDED
                            </span>
                          )}
                          {isBorderline && (
                            <span className="pill badge-warn">
                              <StatusIcon tone="warn" size={11} />
                              Borderline
                            </span>
                          )}
                          {isCachedResult && (
                            <span className="pill badge-warn">
                              <StatusIcon tone="warn" size={11} />
                              Cached example, not live
                            </span>
                          )}
                        </div>
                        <button
                          type="button"
                          className={
                            isSelected ? "btn-primary btn-xs" : "btn-secondary btn-xs"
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
                            <SpreadRangeBar
                              label="Units by due time"
                              band={k.units_completed}
                              mode="int"
                            />
                            <SpreadRangeBar
                              label="Energy cost"
                              band={k.energy_cost}
                              mode="cost"
                              unitSuffix=" cost units"
                            />
                            <SpreadRangeBar
                              label="Energy"
                              band={k.energy_kwh}
                              mode="int"
                              unitSuffix=" kWh"
                            />
                            <SpreadRangeBar
                              label="Downtime"
                              band={k.unplanned_downtime_hours}
                              mode="hours"
                            />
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
                                fill="#1f8a5b"
                                isAnimationActive={false}
                              />
                              <Scatter
                                name="Gate Blocked"
                                data={scatterWarnOrBlock}
                                fill="#c0392b"
                                isAnimationActive={false}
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
                                <th>On-time</th>
                                <th>Breakdown risk</th>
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
                                    {alt.scenario.shift_hours.toFixed(0)} h /{" "}
                                    {alt.scenario.speed_multiplier.toFixed(2)}x / +
                                    {alt.scenario.batch_offset_hours.toFixed(0)} h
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
                                      className={`pill ${gatePillClass(
                                        alt.gate_result.status
                                      )}`}
                                    >
                                      <StatusIcon
                                        tone={statusToTone(alt.gate_result.status)}
                                      />
                                      {gateVerdictWord(alt.gate_result.status)}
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
