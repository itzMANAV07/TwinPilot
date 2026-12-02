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

interface BranchDiffDeckProps {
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

interface RangeBarProps {
  band: KPIBand;
  unit: string;
  digits?: number;
}

const RangeBar: React.FC<RangeBarProps> = ({ band, unit, digits = 0 }) => {
  const span = band.p90 - band.p10;
  const p50Pos = span > 1e-9 ? ((band.p50 - band.p10) / span) * 100 : 50;
  const clampedPos = Math.max(4, Math.min(96, p50Pos));
  return (
    <div className="range-bar-wrap">
      <div className="range-values">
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

export const BranchDiffDeck: React.FC<BranchDiffDeckProps> = ({
  runResponse,
  progress,
  running,
  selectedBranchId,
  onSelectBranch,
}) => {
  const [openDrawerIds, setOpenDrawerIds] = useState<Record<string, boolean>>({});

  const toggleDrawer = (id: string) => {
    setOpenDrawerIds((prev) => ({ ...prev, [id]: !prev[id] }));
  };

  // Phase A partial branches render immediately while Phase B completes
  const headlineBranches: BranchResult[] = runResponse
    ? [
        runResponse.baseline,
        runResponse.operator_plan,
        runResponse.recommended_plan,
      ]
    : progress?.partial_branches ?? [];

  const progressPct =
    progress && progress.runs_total > 0
      ? Math.min(100, Math.round((progress.runs_done / progress.runs_total) * 100))
      : 0;

  if (!runResponse && !running && headlineBranches.length === 0) {
    return (
      <section className="panel diff-deck-panel">
        <div className="panel-header">
          <h2>Branch Comparison Deck</h2>
        </div>
        <p className="muted-sm">
          Compile a query or adjust the scenario sliders above and click Run to
          compare Baseline, Operator Plan, Recommended, and Alternative plans
          side-by-side from identical snapshot &amp; CRN seeds.
        </p>
      </section>
    );
  }

  const scatterPass: ScatterPoint[] = [];
  const scatterWarnOrBlock: ScatterPoint[] = [];

  if (runResponse) {
    for (const br of runResponse.branches) {
      const pt: ScatterPoint = {
        name: br.label,
        branchId: br.branch_id,
        cost: Number(br.sim_result.kpis.energy_cost.p50.toFixed(1)),
        onTimePct: Number((br.sim_result.kpis.on_time_probability.value * 100).toFixed(1)),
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
    <section className="panel diff-deck-panel" aria-label="Branch comparison results">
      <div className="panel-header">
        <h2>Branch Diff Cards</h2>
        {runResponse && (
          <span className="muted-sm">
            Snapshot tick {runResponse.snapshot_tick} · Seed{" "}
            <code>{runResponse.recommended_plan.sim_result.seed_set_id}</code> (N=
            {runResponse.recommended_plan.sim_result.n_runs})
          </span>
        )}
      </div>

      {(running || (progress && !progress.completed)) && (
        <div className="progress-banner" role="progressbar" aria-valuenow={progressPct} aria-valuemin={0} aria-valuemax={100}>
          <div className="progress-top">
            <strong>
              {progress && !progress.completed && progress.partial_branches.length >= 2
                ? "Phase B (screening & verifying candidates — Phase A ready)"
                : (progress?.phase ?? "Phase A")}
            </strong>
            <span>
              {progress?.runs_done ?? 0} / {progress?.runs_total ?? 0} runs ({progressPct}%)
            </span>
          </div>
          <div className="progress-track">
            <div className="progress-fill" style={{ width: `${progressPct}%` }} />
          </div>
        </div>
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
          const drawerOpen = Boolean(openDrawerIds[branch.branch_id]);
          const spread = branch.trust_result.outcome_spread;

          return (
            <article
              key={branch.branch_id}
              className={`branch-card gate-${branch.gate_result.status} ${
                isSelected ? "selected-branch" : ""
              }`}
            >
              <div className="branch-card-head">
                <div>
                  <h3>{branch.label}</h3>
                  <div className="branch-sched">
                    shift {branch.scenario.shift_hours.toFixed(0)}h · speed{" "}
                    {branch.scenario.speed_multiplier.toFixed(2)}x · batch +
                    {branch.scenario.batch_offset_hours.toFixed(0)}h
                  </div>
                </div>
                <div className="branch-flags">
                  <span className={`pill ${gatePillClass(branch.gate_result.status)}`}>
                    {branch.gate_result.status.toUpperCase()}
                  </span>
                  {branch.is_recommended && (
                    <span className="pill badge-pass">RECOMMENDED</span>
                  )}
                </div>
              </div>

              <div className="kpi-block">
                <div className="kpi-label-row">
                  <span>Units by due time</span>
                </div>
                <RangeBar band={k.units_completed} unit="" digits={0} />
              </div>

              <div className="kpi-block">
                <div className="kpi-label-row">
                  <span>Energy cost</span>
                </div>
                <RangeBar band={k.energy_cost} unit="" digits={0} />
              </div>

              <div className="kpi-block">
                <div className="kpi-label-row">
                  <span>Breakdown probability</span>
                  <span
                    className={`pill ${
                      k.breakdown_probability.value > 0.15
                        ? "badge-block"
                        : bdRule?.borderline
                          ? "badge-warn"
                          : "badge-pass"
                    }`}
                  >
                    {k.breakdown_probability.value > 0.15 ? "RED (>15%)" : "GREEN"}
                  </span>
                </div>
                <div className="prob-row">
                  <strong>{pctStr(k.breakdown_probability.value)}</strong>
                  <span className="muted-sm">
                    95% Wilson [{pctStr(k.breakdown_probability.wilson_low)},{" "}
                    {pctStr(k.breakdown_probability.wilson_high)}]
                  </span>
                </div>
              </div>

              <div className="kpi-block">
                <div className="kpi-label-row">
                  <span>On-time probability</span>
                  <span
                    className={`pill ${
                      k.on_time_probability.value >= 0.9
                        ? "badge-pass"
                        : k.on_time_probability.value >= 0.7
                          ? "badge-warn"
                          : "badge-block"
                    }`}
                  >
                    {k.on_time_probability.value >= 0.9
                      ? "GREEN"
                      : k.on_time_probability.value >= 0.7
                        ? "AMBER"
                        : "RED"}
                  </span>
                </div>
                <div className="prob-row">
                  <strong>{pctStr(k.on_time_probability.value)}</strong>
                  <span className="muted-sm">
                    95% Wilson [{pctStr(k.on_time_probability.wilson_low)},{" "}
                    {pctStr(k.on_time_probability.wilson_high)}]
                    {slaRule?.borderline ? " · borderline" : ""}
                  </span>
                </div>
              </div>

              <div className="branch-card-actions">
                <button
                  type="button"
                  className={isSelected ? "btn-primary btn-xs" : "btn-secondary btn-xs"}
                  onClick={() => onSelectBranch(branch.branch_id)}
                >
                  {isSelected ? "Selected for Approve" : "Select for Approve"}
                </button>
                <button
                  type="button"
                  className="btn-ghost btn-xs"
                  onClick={() => toggleDrawer(branch.branch_id)}
                >
                  {drawerOpen ? "Hide Extra & Spread" : "Extra KPIs & Spread"}
                </button>
              </div>

              {drawerOpen && (
                <div className="extra-drawer">
                  <div className="drawer-row">
                    <span>Energy kWh (P10/P50/P90):</span>
                    <code>
                      {k.energy_kwh.p10.toFixed(0)} / {k.energy_kwh.p50.toFixed(0)} /{" "}
                      {k.energy_kwh.p90.toFixed(0)} kWh
                    </code>
                  </div>
                  <div className="drawer-row">
                    <span>Unplanned Downtime:</span>
                    <code>
                      {k.unplanned_downtime_hours.p10.toFixed(1)} /{" "}
                      {k.unplanned_downtime_hours.p50.toFixed(1)} /{" "}
                      {k.unplanned_downtime_hours.p90.toFixed(1)} h
                    </code>
                  </div>
                  <div className="drawer-spread">
                    <strong>Outcome Spread (P90-P10)/P50:</strong>
                    <div className="spread-grid">
                      {Object.entries(spread).map(([metric, val]) => (
                        <span key={metric}>
                          {metric}: <code>{(val * 100).toFixed(1)}%</code>
                        </span>
                      ))}
                    </div>
                  </div>
                </div>
              )}
            </article>
          );
        })}
      </div>

      {runResponse && (
        <>
          <div className="deltas-bar">
            <strong>Recommended vs Operator (code-computed):</strong>
            <span>
              On-Time{" "}
              <code>
                {runResponse.deltas.recommended_vs_operator.on_time_probability_delta >= 0
                  ? "+"
                  : ""}
                {(
                  runResponse.deltas.recommended_vs_operator.on_time_probability_delta *
                  100
                ).toFixed(1)}
                %
              </code>
            </span>
            <span>
              Cost P50{" "}
              <code>
                {runResponse.deltas.recommended_vs_operator.energy_cost_p50_delta >= 0
                  ? "+"
                  : ""}
                {runResponse.deltas.recommended_vs_operator.energy_cost_p50_delta.toFixed(1)}
              </code>
            </span>
            <span>
              Breakdown{" "}
              <code>
                {runResponse.deltas.recommended_vs_operator.breakdown_probability_delta >= 0
                  ? "+"
                  : ""}
                {(
                  runResponse.deltas.recommended_vs_operator
                    .breakdown_probability_delta * 100
                ).toFixed(1)}
                %
              </code>
            </span>
          </div>

          <div className="explainer-grid">
            <div className="subpanel">
              <div className="subpanel-header">
                <h3>What Could Go Wrong &amp; Decision Brief</h3>
                <span className="pill badge-neutral">
                  source: {runResponse.explanation_source}
                </span>
              </div>
              <ul className="explanation-list">
                {runResponse.explanation.slice(0, 3).map((line, i) => (
                  <li key={i}>{line}</li>
                ))}
              </ul>
              {runResponse.operator_plan.gate_result.violations.length > 0 && (
                <div className="risk-callout">
                  <strong>Operator Gate Risks:</strong>
                  <ul>
                    {runResponse.operator_plan.gate_result.violations.map((v) => (
                      <li key={v}>{v}</li>
                    ))}
                  </ul>
                </div>
              )}
            </div>

            <div className="subpanel">
              <h3>
                Why Recommended Beats Yours &amp; What Would Make Yours Acceptable
              </h3>
              <p className="counterfactual-line">
                {runResponse.explanation[3] ??
                  runResponse.counterfactual?.summary ??
                  "Compare Recommended against the closest gate-passing counterfactual."}
              </p>
              {runResponse.counterfactual && (
                <p className="muted-sm">{runResponse.counterfactual.summary}</p>
              )}
            </div>
          </div>

          <div className="alternatives-panel">
            <h3>Alternatives Explorer (Max Throughput, Min Energy, Balanced Safe)</h3>
            <div className="alt-split">
              <div className="alt-chart-box">
                <ResponsiveContainer width="100%" height={220}>
                  <ScatterChart margin={{ top: 10, right: 16, bottom: 10, left: 0 }}>
                    <CartesianGrid strokeDasharray="3 3" stroke="#1e293b" />
                    <XAxis
                      type="number"
                      dataKey="cost"
                      name="Energy Cost P50"
                      tick={{ fontSize: 10, fill: "#94a3b8" }}
                      domain={["auto", "auto"]}
                    />
                    <YAxis
                      type="number"
                      dataKey="onTimePct"
                      name="On-Time %"
                      unit="%"
                      domain={[0, 100]}
                      tick={{ fontSize: 10, fill: "#94a3b8" }}
                    />
                    <ZAxis range={[65, 110]} />
                    <Tooltip
                      cursor={{ strokeDasharray: "3 3" }}
                      contentStyle={{
                        backgroundColor: "#0f172a",
                        borderColor: "#334155",
                        fontSize: "12px",
                      }}
                      formatter={(val: unknown, name: unknown) => [
                        String(val),
                        String(name),
                      ]}
                      labelFormatter={(_lbl, payload) => {
                        const pt = payload?.[0]?.payload as ScatterPoint | undefined;
                        return pt
                          ? `${pt.name} (Gate: ${pt.gateStatus.toUpperCase()})`
                          : "";
                      }}
                    />
                    <Scatter name="Gate Passed" data={scatterPass} fill="#22c55e" />
                    <Scatter
                      name="Gate Blocked"
                      data={scatterWarnOrBlock}
                      fill="#ef4444"
                    />
                  </ScatterChart>
                </ResponsiveContainer>
              </div>

              <div className="alt-table-wrap">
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
                          {pctStr(alt.sim_result.kpis.on_time_probability.value)}
                        </td>
                        <td>
                          {pctStr(alt.sim_result.kpis.breakdown_probability.value)}
                        </td>
                        <td>{alt.sim_result.kpis.energy_cost.p50.toFixed(0)}</td>
                        <td>
                          <span className={`pill ${gatePillClass(alt.gate_result.status)}`}>
                            {alt.gate_result.status}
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
    </section>
  );
};
