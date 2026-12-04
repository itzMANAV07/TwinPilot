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
  formatWholePct,
  type FriendlyErrorInfo,
} from "../utils/format";
import { planDisplayName, scenarioChangeLabels } from "../utils/planPresentation";
import { CardSkeleton, ErrorCard, SpreadRangeBar } from "./FeedbackUi";
import { FadeContent } from "./FadeContent";
import { StatusIcon } from "./StatusBadge";
import { statusToTone } from "./statusUtils";

interface BranchDiffDeckProps {
  expanded: boolean;
  onExpand: () => void;
  runResponse: RunResponse | null;
  progress: ProgressResponse | null;
  running: boolean;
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

function gateVerdictWord(status: string): string {
  if (status === "green") return "Safe";
  if (status === "amber") return "Caution";
  return "High risk";
}

function buildRecommendationNote(runResponse: RunResponse): string {
  if (runResponse.partial || runResponse.budget_exceeded) {
    const current = runResponse.baseline;
    const userPlan = runResponse.operator_plan;
    const currentKpis = current.sim_result.kpis;
    const userKpis = userPlan.sim_result.kpis;
    const settingsMatch =
      current.scenario.shift_hours === userPlan.scenario.shift_hours &&
      current.scenario.speed_multiplier === userPlan.scenario.speed_multiplier &&
      current.scenario.batch_offset_hours === userPlan.scenario.batch_offset_hours &&
      current.scenario.order_quantity_delta_pct === userPlan.scenario.order_quantity_delta_pct;
    const sameResults =
      runResponse.deltas.operator_vs_baseline.on_time_probability_delta === 0 &&
      runResponse.deltas.operator_vs_baseline.breakdown_probability_delta === 0 &&
      runResponse.deltas.operator_vs_baseline.energy_cost_p50_delta === 0;

    const countOnTime = (value: number, total: number) =>
      `${Math.round(value * total)} of ${total}`;
    const onTimeSummary = sameResults
      ? `${countOnTime(currentKpis.on_time_probability.value, current.sim_result.n_runs)} simulated runs met the deadline for both plans.`
      : `On-time results: current ${countOnTime(currentKpis.on_time_probability.value, current.sim_result.n_runs)}; your change ${countOnTime(userKpis.on_time_probability.value, userPlan.sim_result.n_runs)} simulated runs.`;

    const breakdownRule = userPlan.gate_result.rules_checked.find(
      (rule) => rule.rule_id === "breakdown_risk"
    );
    const failurePct = Math.round(userKpis.breakdown_probability.value * 100);
    const failureLimitPct = Math.round((breakdownRule?.threshold ?? 0.15) * 100);
    const blockedSummary = !userPlan.gate_result.passed
      ? `${settingsMatch && !current.gate_result.passed ? "Both plans are" : "Your change is"} blocked because press-failure risk is ${failurePct}%, above the ${failureLimitPct}% safety limit.`
      : "Your change passes the safety checks.";
    const orderIncrease = userPlan.scenario.order_quantity_delta_pct;
    const sharedOrderNote =
      settingsMatch && orderIncrease > 0
        ? `The +${formatGroupedInt(orderIncrease)}% rush order applies to both plans, so their results match.`
        : sameResults
          ? "The current plan and your change have the same results so far."
          : "";

    return [
      "The planner hit its time limit before it finished checking every option, so this comparison is preliminary.",
      sharedOrderNote,
      onTimeSummary,
      blockedSummary,
    ].filter(Boolean).join(" ");
  }

  const op = runResponse.operator_plan;
  const rec = runResponse.recommended_plan;
  const headlinePlans = [runResponse.baseline, op, rec];
  const allMissDeadline = headlinePlans.every(
    (branch) => branch.sim_result.kpis.on_time_probability.value === 0
  );
  const deadlineContext = allMissDeadline
    ? `None of the ${runResponse.baseline.sim_result.n_runs} simulated runs met the order deadline.`
    : "";
  const blockedPlans = headlinePlans.filter((branch) => !branch.gate_result.passed);
  const failedBreakdownRules = blockedPlans.map((branch) =>
    branch.gate_result.rules_checked.find((rule) => rule.rule_id === "breakdown_risk")
  );
  const allBlockedByBreakdown =
    blockedPlans.length > 0 &&
    failedBreakdownRules.every((rule) => rule && !rule.passed);
  const breakdownValues = failedBreakdownRules.flatMap((rule) =>
    rule && rule.value !== null ? [Math.round(rule.value * 100)] : []
  );
  const breakdownLimit = failedBreakdownRules[0]?.threshold;
  const safetyContext =
    allBlockedByBreakdown && breakdownValues.length > 0 && breakdownLimit !== null && breakdownLimit !== undefined
      ? `Blocked: press-failure risk is ${Math.min(...breakdownValues)}%–${Math.max(...breakdownValues)}%, above the ${Math.round(breakdownLimit * 100)}% safety limit.`
      : "";
  const outcomeContext = [deadlineContext, safetyContext].filter(Boolean).join(" ");
  if (rec.branch_id === op.branch_id) {
    return rec.gate_result.passed
      ? `Your change is also the recommended plan and passes the checks. ${outcomeContext}`.trim()
      : `Your change is recommended, but still needs review. ${outcomeContext}`.trim();
  }

  const describeChange = (delta: typeof runResponse.deltas.recommended_vs_operator) => {
    const reasons: string[] = [];
    const onTimePoints = Math.round(delta.on_time_probability_delta * 100);
    if (onTimePoints > 0) reasons.push(`deadline chance +${onTimePoints} points`);
    else if (onTimePoints < 0) reasons.push(`deadline chance −${Math.abs(onTimePoints)} points`);
    else if (delta.on_time_probability_delta === 0) reasons.push("deadline chance unchanged");
    const failurePoints = Math.round(delta.breakdown_probability_delta * 100);
    if (failurePoints > 0) reasons.push(`press-failure risk +${failurePoints} points`);
    else if (failurePoints < 0) reasons.push(`press-failure risk −${Math.abs(failurePoints)} points`);
    else if (delta.breakdown_probability_delta === 0) reasons.push("press-failure risk unchanged");
    const costDelta = Math.round(delta.energy_cost_p50_delta);
    if (costDelta > 0) reasons.push(`energy cost +${formatGroupedInt(costDelta)} demo units`);
    else if (costDelta < 0) reasons.push(`energy cost −${formatGroupedInt(Math.abs(costDelta))} demo units`);
    if (reasons.length === 0) return "similar results";
    return reasons.join("; ");
  };
  const operatorComparison = describeChange(runResponse.deltas.recommended_vs_operator);
  const currentComparison = describeChange(runResponse.deltas.recommended_vs_baseline);
  const currentMatchesYourChange =
    runResponse.deltas.operator_vs_baseline.on_time_probability_delta === 0 &&
    runResponse.deltas.operator_vs_baseline.breakdown_probability_delta === 0 &&
    runResponse.deltas.operator_vs_baseline.energy_cost_p50_delta === 0;
  const anyPassingPlan = runResponse.branches.some((branch) => branch.gate_result.passed);
  const gateText = rec.gate_result.passed
    ? op.gate_result.passed
      ? "Both plans pass checks."
      : "The recommended plan passes checks; your change needs review."
    : anyPassingPlan
      ? "This option does not pass safety checks; review the option marked as passing."
      : "None of these options pass safety checks yet; adjust the change before choosing.";
  if (currentMatchesYourChange) {
    const optionName = rec.gate_result.passed ? "recommended plan" : "lowest-cost option";
    const orderIncrease = op.scenario.order_quantity_delta_pct;
    const sharedScenario =
      orderIncrease > 0 &&
      runResponse.baseline.scenario.order_quantity_delta_pct === orderIncrease
        ? `The +${formatGroupedInt(orderIncrease)}% rush order applies to both plans, so their results match.`
        : "The current plan and your change have the same results.";
    return `${sharedScenario} The ${optionName}: ${operatorComparison}. ${gateText} ${outcomeContext}`.trim();
  }
  const optionName = rec.gate_result.passed ? "The recommended plan" : "The lowest-cost option";
  return `${optionName} vs your change: ${operatorComparison}. Vs the current plan: ${currentComparison}. ${gateText} ${outcomeContext}`.trim();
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

    const progressPct =
      progress && progress.runs_total > 0
        ? Math.min(100, Math.round((progress.runs_done / progress.runs_total) * 100))
        : 0;
    const progressTitle = progress?.phase.toLowerCase().includes("b")
      ? "Comparing safer options"
      : "Checking your plan";

    const selectedBranch =
      headlineBranches.find((b) => b.branch_id === selectedBranchId) ??
      runResponse?.alternatives.find((a) => a.branch_id === selectedBranchId) ??
      runResponse?.recommended_plan ??
      null;

    const stepSummary =
      runResponse && selectedBranch
        ? `Selected: ${planDisplayName(selectedBranch, Boolean(runResponse?.partial))} · ${formatWholePct(selectedBranch.sim_result.kpis.on_time_probability.value)} on time`
        : running
          ? `Comparing plans (${progressPct}%)`
          : "Choose a change above to compare plans";

    const scatterPass: ScatterPoint[] = [];
    const scatterWarnOrBlock: ScatterPoint[] = [];

    if (runResponse) {
      for (const br of runResponse.branches) {
        const pt: ScatterPoint = {
          name: planDisplayName(br, Boolean(runResponse.partial)),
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
                      ? progressTitle
                      : "Preparing your comparison"}
                  </strong>
                  <span className="progress-meta-right">
                    <span>{progressPct}% complete</span>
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
              <CardSkeleton lines={3} label="Comparing plan options" />
            )}

            {!runResponse && !running && headlineBranches.length === 0 && !cancelNotice && (
              <p className="muted-sm">
                Choose an example above to compare the current plan, your change, and the recommended plan.
              </p>
            )}

            {runResponse &&
              runResponse.degradation_applied.includes("cached_golden_result") && (
                <div className="error-card" role="status">
                  <div className="error-card-body">
                    <StatusIcon tone="warn" size={16} />
                    <div className="error-card-copy">
                      <p className="error-card-message">
                        <strong>Saved example results.</strong> This result was not calculated for the current plant state.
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
                        <strong>Early results.</strong> The comparison stopped before every option was checked.
                      </p>
                    </div>
                  </div>
                </div>
              )}

            {headlineBranches.length > 0 && (
              <FadeContent key={runResponse?.scenario_id ?? "plan-progress"} className="plan-review-reveal">
              <section className="plan-review" aria-label="Plan review">
                <div className="plan-review-heading">
                  <h3>What each plan means</h3>
                  <p>Compare the changes, delivery chance, and press-failure risk.</p>
                </div>
                <div className="plan-review-list">
                {headlineBranches.map((branch) => {
                  const k = branch.sim_result.kpis;
                  const isSelected = branch.branch_id === selectedBranchId;
                  const isPreliminary = Boolean(runResponse?.partial && branch.is_recommended);
                  const cardTitle = planDisplayName(branch, isPreliminary);
                  const gateWord = gateVerdictWord(branch.gate_result.status);
                  const onTimePercent = Math.round(k.on_time_probability.value * 100);
                  const failurePercent = Math.round(k.breakdown_probability.value * 100);
                  const changeLabels = scenarioChangeLabels(branch.scenario);

                  return (
                    <article
                      key={branch.branch_id}
                      className={`plan-review-row ${isSelected ? "selected" : ""}`}
                      data-status={branch.gate_result.status}
                    >
                      <div className="plan-review-name">
                        <div className="plan-review-titleline">
                          <strong>{cardTitle}</strong>
                        </div>
                        <span>{changeLabels.join(" · ")}</span>
                      </div>

                      <div className="plan-review-metrics">
                        <div className="plan-review-metric">
                          <div><span>Chance to meet deadline</span><strong>{onTimePercent}%</strong></div>
                          <div
                            className="plan-review-track delivery"
                            role="img"
                            aria-label={`${onTimePercent}% chance to meet deadline`}
                          >
                            <span style={{ width: `${Math.max(0, Math.min(100, onTimePercent))}%` }} />
                          </div>
                        </div>
                        <div className="plan-review-metric">
                          <div><span>Press failure</span><strong>{failurePercent}%</strong></div>
                          <div
                            className="plan-review-track risk"
                            role="img"
                            aria-label={`${failurePercent}% press failure risk`}
                          >
                            <span style={{ width: `${Math.max(0, Math.min(100, failurePercent))}%` }} />
                          </div>
                        </div>
                      </div>

                      <div className="plan-review-cost" title="Simulated cost, in demo units">
                        <span>Energy cost</span>
                        <strong>{formatGroupedInt(k.energy_cost.p50)}</strong>
                        <small>demo units</small>
                      </div>

                      <div className={`plan-review-status ${branch.gate_result.passed ? "pass" : "review"}`}>
                        <StatusIcon tone={statusToTone(branch.gate_result.status)} size={14} />
                        {branch.gate_result.passed ? "Passes checks" : gateWord === "Caution" ? "Review" : "Blocked"}
                      </div>

                      <div className="plan-review-action">
                        <button
                          type="button"
                          className={
                            isSelected ? "btn-primary btn-xs" : "btn-secondary btn-xs"
                          }
                          onClick={() => onSelectBranch(branch.branch_id)}
                        >
                          {isSelected ? "Chosen" : "Choose"}
                        </button>
                      </div>
                    </article>
                  );
                })}
              </div>
                {runResponse && (
                  <div className={`recommendation-note ${runResponse.partial ? "preliminary" : ""}`} role="status">
                    <strong>
                      {runResponse.partial
                        ? "Early view"
                        : runResponse.recommended_plan.gate_result.passed
                          ? "Why this plan?"
                          : "What to know"}
                    </strong>
                    <span>{buildRecommendationNote(runResponse)}</span>
                  </div>
                )}
              </section>
              </FadeContent>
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
                            <strong>{planDisplayName(branch, Boolean(runResponse.partial))} — result range</strong>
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
