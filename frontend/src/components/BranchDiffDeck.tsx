import React, { useEffect, useState } from "react";
import {
  CartesianGrid,
  ResponsiveContainer,
  ReferenceArea,
  ReferenceLine,
  Scatter,
  ScatterChart,
  Tooltip,
  XAxis,
  YAxis,
  ZAxis,
} from "recharts";
import type {
  BranchResult,
  CompileResponse,
  ProgressResponse,
  RunResponse,
} from "../types/api";
import {
  formatCostWithUnit,
  formatGroupedInt,
  formatWholePct,
  type FriendlyErrorInfo,
} from "../utils/format";
import { allPlansMissDeadlineGoal, planDisplayName, sameSchedule, scenarioChangeLabels } from "../utils/planPresentation";
import { ErrorCard, SpreadRangeBar } from "./FeedbackUi";
import { humanizeAssetReferences } from "../utils/assetNames";
import { FadeContent } from "./FadeContent";
import { StatusIcon } from "./StatusBadge";
import { statusToTone } from "./statusUtils";

interface BranchDiffDeckProps {
  expanded: boolean;
  onExpand: () => void;
  runResponse: RunResponse | null;
  compileResult: CompileResponse | null;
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

const DELIVERY_GOAL = 0.7;

function gateVerdictWord(status: string): string {
  if (status === "green") return "Safe";
  if (status === "amber") return "Caution";
  return "High risk";
}

function explainBlockingRules(branch: BranchResult): string[] {
  const gate = branch.gate_result;
  const failedRules = (gate?.rules_checked ?? [])
    .filter((rule) => rule.blocking && !rule.passed)
    .map((rule) => {
      if (rule.rule_id === "prs1_steady_state_temp" && rule.value !== null && rule.threshold !== null) {
        return `At this speed, modeled press temperature reaches ${rule.value.toFixed(1)}°C, above the ${rule.threshold.toFixed(0)}°C limit.`;
      }
      if (rule.rule_id === "breakdown_risk" && rule.value !== null && rule.threshold !== null) {
        return `Press-failure risk is ${Math.round(rule.value * 100)}%, above the ${Math.round(rule.threshold * 100)}% limit.`;
      }
      if (rule.rule_id === "reported_symptom_precaution") {
        return "A reported machine sound requires reduced speed and earlier maintenance before this plan can be approved.";
      }
      if (rule.rule_id === "speed_in_range") {
        return "The requested speed is outside the validated range.";
      }
      return humanizeAssetReferences(rule.message || rule.description);
    });

  if (failedRules.length > 0) return failedRules;

  // Keep the reason visible with older or reduced backend responses that only
  // include the gate's human-readable violations, not its per-rule details.
  const violationReasons = (gate?.violations ?? []).map((violation) => {
    const temperature = violation.match(/temp=([\d.]+)\s*C\s*>\s*([\d.]+)\s*C/i);
    if (violation.startsWith("prs1_steady_state_temp") && temperature) {
      return `At this speed, modeled press temperature reaches ${Number(temperature[1]).toFixed(1)}°C, above the ${Number(temperature[2]).toFixed(0)}°C limit.`;
    }

    const breakdown = violation.match(/breakdown_prob=([\d.]+)\s*>\s*([\d.]+)/i);
    if (violation.startsWith("breakdown_risk") && breakdown) {
      return `Press-failure risk is ${Math.round(Number(breakdown[1]) * 100)}%, above the ${Math.round(Number(breakdown[2]) * 100)}% limit.`;
    }

    if (violation.startsWith("reported_symptom_precaution")) {
      return "A reported machine sound requires reduced speed and earlier maintenance before this plan can be approved.";
    }
    if (violation.startsWith("speed_in_range")) {
      return "The requested speed is outside the validated range.";
    }
    return violation.replace(/^[^:]+:\s*(?:BLOCK:\s*)?/, "");
  });

  if (violationReasons.length > 0) return violationReasons;
  return gate?.passed === false ? ["A required safety check failed. Review the plan before approving it."] : [];
}

function buildRecommendationNote(
  runResponse: RunResponse,
  unsupportedMessage?: string,
  operatorGuidance?: string
): string {
  if (unsupportedMessage) {
    return "This request could not be simulated. Current settings are shown for reference.";
  }
  if (operatorGuidance) {
    return `${operatorGuidance} The comparison shows schedule outcomes; it cannot diagnose machine sounds.`;
  }
  if (runResponse.partial || runResponse.budget_exceeded) {
    return "Early results. The recommendation may change while more options are checked.";
  }
  const recommendationIsSafe = runResponse.recommended_plan.gate_result.passed;
  const selectionReason = recommendationIsSafe
    ? "Prioritizes safe output; within 1% of the best, favors 14% press risk."
    : "No verified plan passes safety. This option is closest to passing; approval is blocked.";
  if (sameSchedule(runResponse.recommended_plan.scenario, runResponse.operator_plan.scenario)) {
    return `${selectionReason} Your change is the recommendation.`;
  }
  const delta = runResponse.deltas.recommended_vs_operator;
  const units = Math.round(delta.units_completed_p50_delta);
  const deadline = Math.round(delta.on_time_probability_delta * 100);
  const risk = Math.round(delta.breakdown_probability_delta * 100);
  const energy = Math.round(delta.energy_cost_p50_delta);
  const unitsText = units === 0 ? "units unchanged" : `${units > 0 ? "+" : "−"}${formatGroupedInt(Math.abs(units))} units`;
  const deadlineText = deadline === 0
    ? "on-time chance unchanged"
    : `on-time chance ${deadline > 0 ? "+" : "−"}${formatGroupedInt(Math.abs(deadline))} pts`;
  const riskText = risk === 0 ? "risk unchanged" : `risk ${risk > 0 ? "+" : "−"}${formatGroupedInt(Math.abs(risk))} pts`;
  const energyText = energy === 0
    ? "energy unchanged"
    : `energy ${energy > 0 ? "+" : "−"}${formatGroupedInt(Math.abs(energy))} units`;
  return `${selectionReason} Vs your change: ${unitsText} · ${deadlineText} · ${riskText} · ${energyText}.`;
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
    compileResult,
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
    const [runElapsedSeconds, setRunElapsedSeconds] = useState(0);

    useEffect(() => {
      if (!running) {
        setRunElapsedSeconds(0);
        return;
      }
      const startedAt = Date.now();
      const timer = window.setInterval(() => setRunElapsedSeconds((Date.now() - startedAt) / 1000), 100);
      return () => window.clearInterval(timer);
    }, [running]);

    const requestNotSupported = Boolean(runResponse && !runResponse.request_supported);
    const sameCurrentAndUserSchedule = Boolean(runResponse &&
      sameSchedule(runResponse.baseline.scenario, runResponse.operator_plan.scenario));
    const recommendationMatchesOperator = Boolean(runResponse &&
      sameSchedule(runResponse.recommended_plan.scenario, runResponse.operator_plan.scenario));

    const headlineBranches: BranchResult[] = runResponse
      ? requestNotSupported
        ? [runResponse.baseline]
        : [
            runResponse.baseline,
            runResponse.operator_plan,
            ...(recommendationMatchesOperator ? [] : [runResponse.recommended_plan]),
          ]
      : (progress?.partial_branches ?? []);

    const progressPct =
      progress && progress.runs_total > 0
        ? Math.min(100, Math.round((progress.runs_done / progress.runs_total) * 100))
        : 0;
    const progressTitle = progress?.phase ?? "Starting comparison";

    const selectedBranch =
      headlineBranches.find((b) => b.branch_id === selectedBranchId) ??
      runResponse?.alternatives.find((a) => a.branch_id === selectedBranchId) ??
      runResponse?.recommended_plan ??
      null;

    const stepSummary =
      runResponse && selectedBranch
        ? `Selected: ${planDisplayName(selectedBranch, Boolean(runResponse?.partial))} · median ${formatGroupedInt(Math.round(selectedBranch.sim_result.kpis.units_completed.p50))} units · ${formatWholePct(selectedBranch.sim_result.kpis.on_time_probability.value)} full-order chance`
        : running
          ? `Comparing plans (${progressPct}%)`
          : "Choose a change above to compare plans";

    const scatterPass: ScatterPoint[] = [];
    const scatterWarnOrBlock: ScatterPoint[] = [];

    if (runResponse) {
      for (const br of runResponse.branches) {
        if (requestNotSupported && br.branch_id === "operator") continue;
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

    const safePareto = scatterPass.filter((point) =>
      !scatterPass.some((other) => other.branchId !== point.branchId &&
        other.cost <= point.cost && other.onTimePct >= point.onTimePct &&
        (other.cost < point.cost || other.onTimePct > point.onTimePct))
    ).sort((a, b) => a.cost - b.cost);
    const counterfactual = runResponse?.counterfactual;
    const counterfactualBranch = counterfactual?.scenario
      ? runResponse?.branches.find((branch) =>
          Math.abs(branch.scenario.shift_hours - counterfactual.scenario!.shift_hours) < 1e-6 &&
          Math.abs(branch.scenario.speed_multiplier - counterfactual.scenario!.speed_multiplier) < 1e-6 &&
          Math.abs(branch.scenario.batch_offset_hours - counterfactual.scenario!.batch_offset_hours) < 1e-6 &&
          Math.abs(branch.scenario.order_quantity_delta_pct - counterfactual.scenario!.order_quantity_delta_pct) < 1e-6
        ) ?? null
      : null;
    const counterfactualLevers = counterfactual?.scenario && runResponse
      ? [
          counterfactual.scenario.shift_hours === runResponse.operator_plan.scenario.shift_hours
            ? "Keep scheduled maintenance"
            : `Maintenance ${counterfactual.scenario.shift_hours > runResponse.operator_plan.scenario.shift_hours ? "+" : "−"}${Math.abs(counterfactual.scenario.shift_hours - runResponse.operator_plan.scenario.shift_hours)}h`,
          ...(counterfactual.scenario.speed_multiplier !== runResponse.operator_plan.scenario.speed_multiplier
            ? [`Speed ${Math.round((counterfactual.scenario.speed_multiplier - runResponse.operator_plan.scenario.speed_multiplier) * 100) > 0 ? "+" : "−"}${Math.abs(Math.round((counterfactual.scenario.speed_multiplier - runResponse.operator_plan.scenario.speed_multiplier) * 100))}%`]
            : []),
          ...(counterfactual.scenario.batch_offset_hours !== runResponse.operator_plan.scenario.batch_offset_hours
            ? [`Batch ${counterfactual.scenario.batch_offset_hours > runResponse.operator_plan.scenario.batch_offset_hours ? "+" : "−"}${Math.abs(counterfactual.scenario.batch_offset_hours - runResponse.operator_plan.scenario.batch_offset_hours)}h`]
            : []),
        ]
      : [];

    const selectScatterPoint = (payload: unknown) => {
      if (!payload || typeof payload !== "object") return;
      const candidate = payload as Partial<ScatterPoint> & { payload?: Partial<ScatterPoint> };
      const point = candidate.branchId ? candidate : candidate.payload;
      if (point?.branchId) onSelectBranch(point.branchId);
    };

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
                    <code className="compute-progress-readout">{progressTitle} · {formatGroupedInt(progress?.runs_done ?? 0)} / {formatGroupedInt(progress?.runs_total ?? 0)} SimPy runs · {runElapsedSeconds.toFixed(1)}s</code>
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
              <div className="active-run-status" role="status"><span className="compute-pulse" />Preparing baseline and your plan… <code>{runElapsedSeconds.toFixed(1)}s</code></div>
            )}

            {!runResponse && !running && headlineBranches.length === 0 && !cancelNotice && (
              <div className="compare-empty-state">
                <strong>Live cell ready</strong><p>Choose a scenario above to see how the current, changed and suggested plans compare.</p>
              </div>
            )}

            {runResponse &&
              runResponse.offline_cached &&
              runResponse.degradation_applied.includes("cached_golden_result") && (
                <div className="saved-example-note" role="status">
                  <StatusIcon tone="neutral" size={15} />
                  <span><strong>Offline fallback</strong> · A saved example is shown because the live comparison could not complete.</span>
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
                  <h3>Compare the plans</h3>
                  <p>Same order. Compare units delivered, press risk and energy for the current plan, your change and the recommendation.</p>
                  {runResponse && runResponse.operator_plan.scenario.order_quantity_delta_pct !== 0 && (
                    <span className="shared-demand-note">
                      Order +{Math.round(runResponse.operator_plan.scenario.order_quantity_delta_pct)}% applies to all plans. {sameCurrentAndUserSchedule ? "Current and Your change match because the machine schedule did not change." : `${runResponse.order_target_units === null ? "Same order" : `${formatGroupedInt(runResponse.order_target_units)} units due`} for each plan.`}
                    </span>
                  )}
                </div>
                {runResponse && (
                  <div className={`decision-takeaway ${runResponse.partial || !runResponse.recommended_plan.gate_result.passed ? "needs-review" : "is-clear"}`} role="status">
                    <strong>{requestNotSupported ? "No plan simulated" : `${planDisplayName(runResponse.recommended_plan, Boolean(runResponse.partial))}${runResponse.recommended_plan.gate_result.passed ? " · Safety checks pass" : " · Safety review needed"}`}</strong>
                    <span>{buildRecommendationNote(
                      runResponse,
                      requestNotSupported ? humanizeAssetReferences(runResponse.request_message || compileResult?.message || "") : undefined,
                      !requestNotSupported ? humanizeAssetReferences(runResponse.operator_guidance || compileResult?.operator_guidance || "") : undefined
                    )}</span>
                  </div>
                )}
                {runResponse && !requestNotSupported && !runResponse.offline_cached && !runResponse.partial && runResponse.order_target_units !== null && (() => {
                  const allPlansMissGoal = allPlansMissDeadlineGoal(
                    headlineBranches.map((branch) => branch.sim_result.kpis.on_time_probability.value)
                  );
                  if (!allPlansMissGoal) return null;
                  return (
                    <p className="demand-feasibility-note">
                      <strong>Full-order deadline goal not met.</strong> None of the plans reaches the 70% target.
                    </p>
                  );
                })()}
                <div className="plan-review-list">
                {headlineBranches.map((branch) => {
                  const k = branch.sim_result.kpis;
                  const isRecommendedChoice = branch.is_recommended || (
                    branch.branch_id === "operator" && recommendationMatchesOperator
                  );
                  const isSelected = branch.branch_id === selectedBranchId || (
                    branch.branch_id === "operator" &&
                    recommendationMatchesOperator &&
                    selectedBranchId === "recommended"
                  );
                  const isPreliminary = Boolean(runResponse?.partial && branch.is_recommended);
                  const cardTitle = planDisplayName(branch, isPreliminary);
                  const failurePercent = Math.round(k.breakdown_probability.value * 100);
                  const baselineKpis = runResponse?.baseline.sim_result.kpis;
                  const failureDelta = baselineKpis
                    ? Math.round((k.breakdown_probability.value - baselineKpis.breakdown_probability.value) * 100)
                    : 0;
                  const energyDelta = baselineKpis
                    ? Math.round(k.energy_cost.p50 - baselineKpis.energy_cost.p50)
                    : 0;
                  const failureGate = branch.gate_result.rules_checked.find(
                    (rule) => rule.rule_id === "breakdown_risk"
                  );
                  const failureGatePct = Math.max(0, Math.min(100, (failureGate?.threshold ?? 0.15) * 100));
                  const blockingReasons = explainBlockingRules(branch);
                  const riskTone = !branch.gate_result.passed && failureGate && !failureGate.passed
                    ? "bad"
                    : failurePercent >= failureGatePct * 0.8
                      ? "caution"
                      : "good";
                  const sharedOrderContext = Boolean(
                    runResponse &&
                    branch.scenario.order_quantity_delta_pct ===
                    runResponse.baseline.scenario.order_quantity_delta_pct
                  );
                  const targetUnits = runResponse?.order_target_units ?? null;
                  const medianUnits = Math.max(0, Math.round(k.units_completed.p50));
                  const unitsByDeadlinePercent = targetUnits && targetUnits > 0
                    ? Math.max(0, Math.min(100, Math.round((medianUnits / targetUnits) * 100)))
                    : null;
                  const unitsTone = unitsByDeadlinePercent === null || unitsByDeadlinePercent >= 100
                    ? "good"
                    : unitsByDeadlinePercent >= 70
                      ? "caution"
                      : "bad";
                  const changeLabels = scenarioChangeLabels(
                    sharedOrderContext
                      ? { ...branch.scenario, order_quantity_delta_pct: 0 }
                      : branch.scenario
                  );
                  const meetsDeadlineGoal = k.on_time_probability.value >= DELIVERY_GOAL;
                  const planStatus = requestNotSupported
                    ? "Reference only"
                    : !branch.gate_result.passed
                      ? "Safety blocked"
                      : isRecommendedChoice
                        ? meetsDeadlineGoal ? "Recommended" : "Best available"
                      : branch.branch_id === "operator" && sameCurrentAndUserSchedule
                        ? "Same schedule as current"
                        : branch.branch_id === "baseline" ? "Current plan" : "Your change";

                  if (branch.branch_id === "operator" && sameCurrentAndUserSchedule) {
                    return (
                      <article
                        className="same-plan-row"
                        data-status={recommendationMatchesOperator && branch.gate_result.passed ? "recommended" : "safe"}
                        key={branch.branch_id}
                      >
                        <div className="plan-row-header">
                          <div className="plan-review-name">
                            <strong>Your change</strong>
                            <span>No speed, maintenance or batch change</span>
                          </div>
                          <span className={`plan-state-tag ${recommendationMatchesOperator ? "suggested" : ""}`}>
                            {recommendationMatchesOperator ? "Recommended · same as current" : "Same as current"}
                          </span>
                          {branch.gate_result.passed && (
                            <button
                              type="button"
                              className={isSelected ? "btn-primary btn-xs" : "btn-secondary btn-xs"}
                              aria-label={`${isSelected ? "Selected" : "Choose"} your unchanged plan`}
                              onClick={() => onSelectBranch(branch.branch_id)}
                            >
                              {isSelected ? "Selected" : "Choose"}
                            </button>
                          )}
                        </div>
                        <p>
                          {recommendationMatchesOperator
                            ? "The current schedule is also the recommended choice."
                            : runResponse?.operator_plan.scenario.order_quantity_delta_pct
                            ? `The +${Math.round(runResponse.operator_plan.scenario.order_quantity_delta_pct)}% order changes demand for every plan, not the machine schedule. The results match Current plan.`
                            : "No machine setting changed, so the results match Current plan."}
                        </p>
                      </article>
                    );
                  }

                  return (
                    <React.Fragment key={branch.branch_id}>
                    <article
                      className={`plan-review-row ${isSelected ? "selected" : ""}`}
                      data-status={!branch.gate_result.passed ? "block" : isRecommendedChoice ? "recommended" : "safe"}
                    >
                      <div className="plan-row-header">
                        <div className="plan-review-name">
                          <strong>{cardTitle}</strong>
                          <span>{changeLabels.join(" · ")}</span>
                        </div>
                        <span className={`plan-state-tag ${requestNotSupported || !branch.gate_result.passed ? "blocked" : isRecommendedChoice ? "suggested" : ""}`}>{planStatus}</span>
                        {!requestNotSupported && branch.gate_result.passed && (
                          <button
                            type="button"
                            className={isSelected ? "btn-primary btn-xs" : "btn-secondary btn-xs"}
                            aria-label={`${isSelected ? "Selected" : "Choose"} ${cardTitle}`}
                            onClick={() => onSelectBranch(branch.branch_id)}
                          >
                            {isSelected ? "Selected" : "Choose"}
                          </button>
                        )}
                      </div>

                      <div className="plan-review-metrics simple-plan-metrics">
                        <div className={`simple-plan-metric units-output ${unitsTone}`}>
                          <div>
                            <span>Units by deadline</span>
                            <strong>
                              {targetUnits !== null
                                ? `${formatGroupedInt(medianUnits)} / ${formatGroupedInt(targetUnits)}`
                                : `${formatGroupedInt(medianUnits)} units`}
                            </strong>
                          </div>
                          {unitsByDeadlinePercent !== null && (
                            <div
                              className="simple-meter"
                              role="img"
                              aria-label={`${formatGroupedInt(medianUnits)} of ${formatGroupedInt(targetUnits!)} units expected by the deadline; ${unitsByDeadlinePercent}% of the order`}
                            >
                              <i className="units-target" aria-hidden="true" />
                              <span style={{ width: `${unitsByDeadlinePercent}%` }} />
                            </div>
                          )}
                          <small>
                            {unitsByDeadlinePercent !== null
                              ? `${unitsByDeadlinePercent}% of order · median output`
                              : "Median units completed"}
                          </small>
                        </div>
                        <div className={`simple-plan-metric press-risk ${riskTone}`}>
                          <div><span>Press risk</span><strong>{failurePercent}%</strong></div>
                          <div className="simple-meter" role="img" aria-label={`${failurePercent}% press failure risk; limit ${Math.round(failureGatePct)}%`}>
                            <i className="risk-target" style={{ left: `${failureGatePct}%` }} aria-hidden="true" />
                            <span style={{ width: `${failurePercent}%` }} />
                          </div>
                          <small>{Math.round(failureGatePct)}% limit{branch.branch_id === "baseline" ? "" : ` · ${failureDelta > 0 ? "+" : failureDelta < 0 ? "−" : ""}${Math.abs(failureDelta)} pts vs current`}</small>
                        </div>
                        <div className="simple-plan-metric energy-cost">
                          <div><span>Energy cost</span><strong>{formatGroupedInt(k.energy_cost.p50)}</strong></div>
                          <small>{branch.branch_id === "baseline" ? "Current cost" : `${energyDelta > 0 ? "+" : energyDelta < 0 ? "−" : ""}${formatGroupedInt(Math.abs(energyDelta))} vs current`} · demo units</small>
                        </div>
                      </div>

                      {blockingReasons.length > 0 && (
                        <p className="plan-block-reason">
                          <strong>Why blocked:</strong> {blockingReasons.join(" ")}
                        </p>
                      )}

                      {requestNotSupported && (
                        <p className="simple-delivery-note">
                          Request not simulated: {humanizeAssetReferences(runResponse?.request_message || compileResult?.message || "")}
                        </p>
                      )}
                    </article>
                    </React.Fragment>
                  );
                })}
                {running && !runResponse && headlineBranches.length >= 2 && (
                  <article className="plan-review-row recommended-verifying-card" aria-live="polite">
                    <div className="plan-review-name"><strong>Recommended plan</strong><span>Checking the safest finalists</span></div>
                    <div className="recommended-compute-state">
                      <strong>{progressTitle}</strong>
                      <code>{formatGroupedInt(progress?.runs_done ?? 0)} / {formatGroupedInt(progress?.runs_total ?? 0)} SimPy runs · {runElapsedSeconds.toFixed(1)}s</code>
                      <div className="progress-track"><div className="progress-fill" style={{ width: `${progressPct}%` }} /></div>
                    </div>
                    <span className="verifying-pill">Verifying</span>
                  </article>
                )}
              </div>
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

                    {/* Alternatives scatter & table */}
                    <div className="alternatives-panel">
                      <h3>Cost and deadline chance</h3>
                      {counterfactual?.available && counterfactual.scenario && counterfactual.sim_result && (
                        <div className="counterfactual-jump">
                          <strong>Nearest safe alternative</strong>
                          <span>{counterfactualLevers.join(" · ")} · press risk {Math.round((runResponse?.operator_plan.sim_result.kpis.breakdown_probability.value ?? 0) * 100)}% → {Math.round(counterfactual.sim_result.kpis.breakdown_probability.value * 100)}%</span>
                          {counterfactualBranch && <button type="button" className="btn-secondary btn-xs" onClick={() => onSelectBranch(counterfactualBranch.branch_id)}>Preview this plan</button>}
                        </div>
                      )}
                      <div className="alt-split">
                        <div className="alt-chart-box">
                          <ResponsiveContainer width="100%" height={220}>
                            <ScatterChart
                              margin={{ top: 10, right: 16, bottom: 10, left: 0 }}
                            >
                              <CartesianGrid strokeDasharray="3 3" stroke="#1e293b" />
                              <ReferenceArea y1={0} y2={70} fill="#dc2626" fillOpacity={0.08} />
                              <ReferenceLine y={70} stroke="#b91c1c" strokeDasharray="5 4" label={{ value: "70% deadline goal", fill: "#fecaca", fontSize: 12, position: "insideTopRight" }} />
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
                                onClick={selectScatterPoint}
                                cursor="pointer"
                                isAnimationActive={false}
                              />
                              <Scatter
                                name="Gate Blocked"
                                data={scatterWarnOrBlock}
                                fill="none"
                                stroke="#dc2626"
                                strokeWidth={2}
                                shape="cross"
                                onClick={selectScatterPoint}
                                cursor="pointer"
                                isAnimationActive={false}
                              />
                              <Scatter
                                name="Safe Pareto frontier"
                                data={safePareto}
                                fill="#15803d"
                                line={{ stroke: "#15803d", strokeWidth: 1.5 }}
                                lineType="joint"
                                isAnimationActive={false}
                                onClick={selectScatterPoint}
                                cursor="pointer"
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
