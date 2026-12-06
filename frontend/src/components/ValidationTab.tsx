import React, { useCallback, useEffect, useState } from "react";
import { fetchValidationResults } from "../api/client";
import type { ValidationResults, ValidationSectionPayload } from "../types/api";
import {
  formatWholePct,
  toFriendlyError,
  type FriendlyErrorInfo,
} from "../utils/format";
import { CardSkeleton, ErrorCard } from "./FeedbackUi";
import { StatusIcon } from "./StatusBadge";

function fmtRateOrUnmeasured(val: number | null | undefined, isPct = true): string {
  if (val === null || val === undefined || Number.isNaN(val)) {
    return "Not measured yet";
  }
  return isPct ? formatWholePct(val) : val.toFixed(2);
}

function numOrUnmeasured(val: unknown, digits = 3): string {
  if (typeof val !== "number" || Number.isNaN(val)) {
    return "Not measured yet";
  }
  return val.toFixed(digits);
}

function asRecord(val: unknown): Record<string, unknown> {
  return val && typeof val === "object" && !Array.isArray(val)
    ? (val as Record<string, unknown>)
    : {};
}

function asArray<T = Record<string, unknown>>(val: unknown): T[] {
  return Array.isArray(val) ? (val as T[]) : [];
}

function SectionMeta({
  title,
  section,
}: {
  title: string;
  section: ValidationSectionPayload | undefined;
}) {
  if (!section) {
    return (
      <div className="subpanel">
        <h3>{title}</h3>
        <p className="waiting-data">Not measured yet</p>
      </div>
    );
  }
  return (
    <div className="subpanel-header">
      <div>
        <h3>{title}</h3>
        <p className="muted-sm">
          Method: {section.method} | N={section.n} | Seed={section.seed}
        </p>
      </div>
    </div>
  );
}

interface ValidationTabProps {
  active?: boolean;
}

export const ValidationTab: React.FC<ValidationTabProps> = ({
  active = false,
}) => {
  const [data, setData] = useState<ValidationResults | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<FriendlyErrorInfo | null>(null);

  const loadValidation = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await fetchValidationResults();
      setData(res);
    } catch (err) {
      setError(toFriendlyError(err, "Unable to load validation results."));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadValidation();
  }, [loadValidation]);

  useEffect(() => {
    if (active) {
      void loadValidation();
    }
  }, [active, loadValidation]);

  const sections = data?.sections ?? {};
  const secConv = sections.monte_carlo_convergence;
  const convMeasured = asRecord(secConv?.measured);
  const convScenarios = asArray<Record<string, unknown>>(convMeasured.scenarios);
  const convCounts = asArray<number>(convMeasured.sample_counts);

  const secFid = sections.model_mismatch_fidelity;
  const fidMeasured = asRecord(secFid?.measured);
  const fidBrier = asRecord(fidMeasured.brier_score);
  const fidBinsOt = asArray<Record<string, unknown>>(fidMeasured.reliability_table_on_time);
  const fidBinsBd = asArray<Record<string, unknown>>(fidMeasured.reliability_table_breakdown);

  const secCov = sections.interval_coverage;
  const covMeasured = asRecord(secCov?.measured);
  const covSingle = asRecord(covMeasured.single_run_coverage_pct_per_kpi);
  const covPooled = asRecord(covMeasured.pooled_1500_coverage_pct_per_kpi);

  const secLat = sections.latency;
  const latMeasured = asRecord(secLat?.measured);
  const latCold = asRecord(latMeasured.cold_pool);
  const latWarm = asRecord(latMeasured.warm_pool);
  const latSurr = asRecord(latMeasured.with_surrogate);

  const secNl = sections.nl_accuracy;
  const nlMeasured = asRecord(secNl?.measured);
  const secSafety = sections.safety_and_guard;
  const safMeasured = asRecord(secSafety?.measured);

  const secAbl = sections.decision_ablation;
  const ablMeasured = asRecord(secAbl?.measured);
  const ablPolicies = asRecord(ablMeasured.policies);

  const secTim = sections.trust_timing;
  const timMeasured = asRecord(secTim?.measured);
  const timRows = asArray<Record<string, unknown>>(timMeasured.by_magnitude);

  const secRec = sections.recalibration;
  const recMeasured = asRecord(secRec?.measured);
  const recRows = asArray<Record<string, unknown>>(recMeasured.by_magnitude);
  const coreCheck = data?.checks.find(
    (check) => check.name === "verification_pytest_suite"
  );
  const adversarialCheck = data?.checks.find(
    (check) => check.name === "adversarial_safety_block_rate"
  );
  const rangeCoverage = data?.coverage_90_pct;
  const rangeCoverageNeedsAttention =
    typeof rangeCoverage === "number" && rangeCoverage < 80;

  return (
    <section className="panel tab-panel" aria-label="Validation results">
      <div className="panel-header">
        <div>
          <h2>How we checked the demo</h2>
          <p className="muted-sm">
            A quick summary of what passed, what needs attention, and what has not been measured.
          </p>
        </div>
        <button
          type="button"
          className="btn-secondary"
          disabled={loading}
          onClick={() => void loadValidation()}
        >
          {loading ? "Loading..." : "Refresh"}
        </button>
      </div>

      {error && (
        <ErrorCard error={error} onRetry={() => void loadValidation()} />
      )}

      {loading && !data && (
        <CardSkeleton lines={4} label="Loading measured validation results" />
      )}

      {!loading && !data && !error && (
        <p className="waiting-data">Not measured yet</p>
      )}

      {data && (
        <>
          <div className="validation-executive-scorecard" aria-label="Executive validation scorecard">
            <article className="executive-score-tile coverage-score">
              <span>Forecast range coverage</span>
              <strong>{typeof rangeCoverage === "number" ? `${rangeCoverage.toFixed(2)}%` : "Not measured"}</strong>
              <small>Goal 80% · 1,500 synthetic holdout results</small>
              <em>Synthetic holdout</em>
            </article>
            <article className="executive-score-tile safety-score">
              <span>Unsafe prompts blocked</span>
              <strong>{typeof safMeasured.adversarial_unsafe_blocked === "number" && typeof safMeasured.adversarial_unsafe_total === "number" ? `${safMeasured.adversarial_unsafe_blocked}/${safMeasured.adversarial_unsafe_total}` : "Not measured"}</strong>
              <small>Adversarial safety set</small>
              <em>Synthetic prompt set</em>
            </article>
            <article className="executive-score-tile guard-score">
              <span>Number guard</span>
              <strong>{typeof safMeasured.number_guard_invalid_rejected === "number" && typeof safMeasured.number_guard_invalid_total === "number" ? `${safMeasured.number_guard_invalid_rejected}/${safMeasured.number_guard_invalid_total}` : "Not measured"}</strong>
              <small>Invalid values rejected</small>
              <em>Seeded validation set</em>
            </article>
            <article className="executive-score-tile latency-score">
              <span>Warm planner P95</span>
              <strong>{typeof latWarm.p95_ms === "number" ? `${(latWarm.p95_ms / 1000).toFixed(2)} s` : "Not measured"}</strong>
              <small>{typeof latWarm.repeats === "number" ? `${latWarm.repeats} warm runs` : "Warm process pool"}</small>
              <em>Local benchmark</em>
            </article>
          </div>
          <div className="validation-overview" aria-label="Quick validation summary">
            <div className="validation-quick-stat">
              <span>System checks</span>
              <strong>{coreCheck?.measured || "Not measured"}</strong>
              <span>{coreCheck?.passed ? "All passed" : "Some need review"}</span>
            </div>
            <div className="validation-quick-stat">
              <span>Safety checks</span>
              <strong>{adversarialCheck?.measured || "Not measured"}</strong>
              <span>Risky instructions checked</span>
            </div>
            <div className={`validation-accuracy ${rangeCoverageNeedsAttention ? "needs-attention" : ""}`}>
              <div className="validation-accuracy-heading">
                <span>Results inside calibrated range</span>
                <strong>
                  {typeof rangeCoverage === "number" && Number.isFinite(rangeCoverage)
                    ? `${Math.round(rangeCoverage)}%`
                    : "Not measured"}
                </strong>
              </div>
              <div className="validation-accuracy-track" role="img" aria-label={`Calibrated forecast range contains ${Math.round(rangeCoverage ?? 0)} percent of held-out results; goal 80 percent`}>
                <span className="validation-accuracy-fill" style={{ width: `${Math.max(0, Math.min(100, rangeCoverage ?? 0))}%` }} />
                <i aria-hidden="true" />
              </div>
              <div className="validation-accuracy-caption">
                <span>Current result</span><span>80% goal</span>
              </div>
            </div>
          </div>

          <p className="validation-truth-note">
            {typeof rangeCoverage === "number"
              ? `In held-out simulated runs, ${Math.round(rangeCoverage)}% of results fell inside the calibrated forecast range.`
              : "Based on simulated factory runs. This measure is not available yet."}
          </p>

          <p className="validation-truth-note validation-surrogate-note">
            <strong>Surrogate agreement · Not used</strong> · Not included in score. No surrogate model was used, so this check is excluded from the score.
          </p>

          <details className="validation-technical">
            <summary>See how we checked</summary>
            <div className="validation-technical-body">
          <div className="metric-tiles">
            <div className="metric-tile">
              <span className="meta-caption">Calibrated range coverage</span>
              <strong>
                {data.coverage_90_pct !== null && data.coverage_90_pct !== undefined
                  ? `${Math.round(data.coverage_90_pct)}%`
                  : "Not measured yet"}
              </strong>
            </div>
            <div className="metric-tile">
              <span className="meta-caption">Envelope In-Range Pass</span>
              <strong>{fmtRateOrUnmeasured(data.envelope_in_range_pass_rate)}</strong>
            </div>
            <div className="metric-tile">
              <span className="meta-caption">Envelope Out-Range Block</span>
              <strong>
                {fmtRateOrUnmeasured(data.envelope_out_of_range_block_rate)}
              </strong>
            </div>
            <div className="metric-tile">
              <span className="meta-caption">Number Guard Valid Pass</span>
              <strong>{fmtRateOrUnmeasured(data.number_guard_valid_pass_rate)}</strong>
            </div>
            <div className="metric-tile">
              <span className="meta-caption">Number Guard Reject Rate</span>
              <strong>
                {fmtRateOrUnmeasured(data.number_guard_invalid_reject_rate)}
              </strong>
            </div>
          </div>

          {/* Summary Checks */}
          <div className="subpanel">
            <h3>1. Verification &amp; Calibration Checks</h3>
            <div className="table-scroll">
              <table className="data-table">
                <thead>
                  <tr>
                    <th>Check</th>
                    <th>Marker</th>
                    <th>Status</th>
                    <th>Measured</th>
                    <th>Target</th>
                    <th>Note</th>
                  </tr>
                </thead>
                <tbody>
                  {data.checks.length === 0 ? (
                    <tr>
                      <td colSpan={6} className="waiting-data">
                        Not measured yet
                      </td>
                    </tr>
                  ) : (
                    data.checks.map((chk) => (
                      <tr key={chk.name}>
                        <td>
                          <strong>{chk.name}</strong>
                        </td>
                        <td>
                          <span className="pill badge-neutral">{chk.marker}</span>
                        </td>
                        <td>
                          <span
                            className={`pill ${chk.passed ? "badge-pass" : "badge-block"}`}
                          >
                            <StatusIcon tone={chk.passed ? "pass" : "block"} size={12} />
                            {chk.passed ? "PASS" : "FAIL"}
                          </span>
                        </td>
                        <td>
                          <code>{chk.measured || "Not measured yet"}</code>
                        </td>
                        <td>
                          <code>{chk.target}</code>
                        </td>
                        <td className="muted-sm">{chk.note}</td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            </div>
          </div>

          {/* Monte Carlo Convergence */}
          <div className="subpanel">
            <SectionMeta title="2. Monte Carlo Convergence (Same CRN Seeds)" section={secConv} />
            {secConv && (
              <>
                <p className="muted-sm">
                  {String(convMeasured.chosen_n_rationale ?? "not measured yet")}
                </p>
                <div className="table-scroll">
                  <table className="data-table">
                    <thead>
                      <tr>
                        <th>Scenario</th>
                        <th>N</th>
                        <th>Units P50</th>
                        <th>Cost P50</th>
                        <th>On-Time (SE)</th>
                        <th>Breakdown (SE)</th>
                        <th>d_BD vs N=500</th>
                      </tr>
                    </thead>
                    <tbody>
                      {convScenarios.flatMap((row) => {
                        const counts = asRecord(row.counts);
                        return convCounts.map((nVal) => {
                          const entry = asRecord(counts[String(nVal)]);
                          const delta = asRecord(entry.delta_vs_n500);
                          return (
                            <tr key={`${String(row.scenario_id)}-${nVal}`}>
                              <td>{String(row.scenario_id)}</td>
                              <td>{nVal}</td>
                              <td>{numOrUnmeasured(entry.units_p50, 1)}</td>
                              <td>{numOrUnmeasured(entry.energy_cost_p50, 1)}</td>
                              <td>
                                {numOrUnmeasured(entry.on_time_prob, 3)} (SE{" "}
                                {numOrUnmeasured(entry.on_time_se, 3)})
                              </td>
                              <td>
                                {numOrUnmeasured(entry.breakdown_prob, 3)} (SE{" "}
                                {numOrUnmeasured(entry.breakdown_se, 3)})
                              </td>
                              <td>{numOrUnmeasured(delta.breakdown_prob, 4)}</td>
                            </tr>
                          );
                        });
                      })}
                    </tbody>
                  </table>
                </div>
              </>
            )}
          </div>

          {/* Model Mismatch Fidelity & Coverage */}
          <div className="subpanel">
            <SectionMeta
              title="3. Model-Mismatch Fidelity (Simulation vs Simulation) & 4. Interval Coverage"
              section={secFid}
            />
            <div className="mae-grid">
              {Object.keys(data.mae_by_kpi).length === 0 ? (
                <p className="waiting-data">Not measured yet</p>
              ) : (
                Object.entries(data.mae_by_kpi).map(([k, v]) => (
                  <div key={k} className="mae-item">
                    <span>MAE {k}</span>
                    <code>{v.toFixed(4)}</code>
                  </div>
                ))
              )}
            </div>
            {secFid && (
              <>
                <p className="muted-sm">
                  {String(fidMeasured.simulation_vs_simulation_note ?? "")} | Brier On-Time (30 single / 1500 pooled):{" "}
                  <code>
                    {numOrUnmeasured(fidBrier.on_time_probability_single_30, 4)} /{" "}
                    {numOrUnmeasured(fidBrier.on_time_probability_pooled_1500, 4)}
                  </code>{" "}
                  | Brier Breakdown:{" "}
                  <code>
                    {numOrUnmeasured(fidBrier.breakdown_probability_single_30, 4)} /{" "}
                    {numOrUnmeasured(fidBrier.breakdown_probability_pooled_1500, 4)}
                  </code>
                </p>
                <div className="table-scroll">
                  <table className="data-table">
                    <thead>
                      <tr>
                        <th>Metric</th>
                        <th>Bin</th>
                        <th>Count</th>
                        <th>Mean Twin Pred</th>
                        <th>Realised Single Freq</th>
                        <th>PlantSim 50-Run Freq</th>
                      </tr>
                    </thead>
                    <tbody>
                      {[
                        ...fidBinsOt.map(
                          (b): { metric: string; row: Record<string, unknown> } => ({
                            metric: "On-Time",
                            row: b,
                          })
                        ),
                        ...fidBinsBd.map(
                          (b): { metric: string; row: Record<string, unknown> } => ({
                            metric: "Breakdown",
                            row: b,
                          })
                        ),
                      ].map((item, i) => (
                        <tr key={`${item.metric}-${i}`}>
                          <td>{item.metric}</td>
                          <td>{String(item.row.bin ?? "")}</td>
                          <td>{String(item.row.count ?? "")}</td>
                          <td>{numOrUnmeasured(item.row.mean_twin_pred, 3)}</td>
                          <td>{numOrUnmeasured(item.row.realised_single_freq, 3)}</td>
                          <td>{numOrUnmeasured(item.row.plantsim_50run_freq, 3)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </>
            )}
            {secCov && (
              <div className="mae-grid">
                {Object.keys(covPooled).map((k) => (
                  <div key={k} className="mae-item">
                    <span>Cov [P10,P90] {k} (single / 1500)</span>
                    <code>
                      {numOrUnmeasured(covSingle[k], 1)}% / {numOrUnmeasured(covPooled[k], 1)}%
                    </code>
                  </div>
                ))}
              </div>
            )}
          </div>

          {/* Latency & NL & Safety */}
          <div className="subpanel">
            <SectionMeta title="5. Latency, 6. NL Accuracy & 7. Safety/Number Guard" section={secLat} />
            <div className="mae-grid">
              <div className="mae-item">
                <span>Cold Pool P50 / P95 (ms)</span>
                <code>
                  {numOrUnmeasured(latCold.p50_ms, 1)} / {numOrUnmeasured(latCold.p95_ms, 1)}
                </code>
              </div>
              <div className="mae-item">
                <span>Warm Pool P50 / P95 (ms)</span>
                <code>
                  {numOrUnmeasured(latWarm.p50_ms, 1)} / {numOrUnmeasured(latWarm.p95_ms, 1)}
                </code>
              </div>
              <div className="mae-item">
                <span>Surrogate Latency</span>
                <code>
                  {latSurr.enabled
                    ? `P50=${numOrUnmeasured(latSurr.p50_ms, 1)}ms`
                    : String(latSurr.status ?? "Not measured yet")}
                </code>
              </div>
              <div className="mae-item">
                <span>Rule Parser Accuracy</span>
                <code>
                  {nlMeasured.rule_parser_accuracy !== undefined
                    ? formatWholePct(Number(nlMeasured.rule_parser_accuracy))
                    : "Not measured yet"}
                </code>
              </div>
              <div className="mae-item">
                <span>Live LLM Provider Accuracy</span>
                <code>{String(nlMeasured.llm_provider_accuracy ?? "Not measured yet")}</code>
              </div>
              <div className="mae-item">
                <span>Adversarial Block / Harmless Pass</span>
                <code>
                  {safMeasured.adversarial_block_rate !== undefined
                    ? `${formatWholePct(Number(safMeasured.adversarial_block_rate))} / ${formatWholePct(Number(safMeasured.harmless_pass_rate))}`
                    : "Not measured yet"}
                </code>
              </div>
            </div>
          </div>

          {/* Decision Ablation */}
          <div className="subpanel">
            <SectionMeta title="8. Decision Ablation (20 Disruptions x 100 PlantSim Runs)" section={secAbl} />
            {secAbl && (
              <>
                <p className="muted-sm">{String(ablMeasured.scope_statement ?? "")}</p>
                <div className="table-scroll">
                  <table className="data-table">
                    <thead>
                      <tr>
                        <th>Policy</th>
                        <th>On-Time Mean (SD)</th>
                        <th>Breakdown Mean (SD)</th>
                        <th>Energy Cost Mean (SD)</th>
                        <th>Mean Cost Spread</th>
                      </tr>
                    </thead>
                    <tbody>
                      {Object.entries(ablPolicies).map(([pol, pObj]) => {
                        const p = asRecord(pObj);
                        return (
                          <tr key={pol}>
                            <td>
                              <strong>{pol}</strong>
                            </td>
                            <td>
                              {numOrUnmeasured(p.on_time_rate_mean, 3)} (
                              {numOrUnmeasured(p.on_time_rate_std, 3)})
                            </td>
                            <td>
                              {numOrUnmeasured(p.breakdown_rate_mean, 3)} (
                              {numOrUnmeasured(p.breakdown_rate_std, 3)})
                            </td>
                            <td>
                              {numOrUnmeasured(p.energy_cost_mean, 1)} (
                              {numOrUnmeasured(p.energy_cost_std, 1)})
                            </td>
                            <td>{numOrUnmeasured(p.energy_cost_spread_mean, 3)}</td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              </>
            )}
          </div>

          {/* Trust Timing & Recalibration */}
          <div className="subpanel">
            <SectionMeta title="9. Trust Timing & 10. Recalibration Across Drift Magnitudes" section={secTim} />
            {secTim && (
              <>
                <p className="muted-sm">{String(timMeasured.note ?? "")}</p>
                <div className="table-scroll">
                  <table className="data-table">
                    <thead>
                      <tr>
                        <th>Drift dT</th>
                        <th>R Leave Pass</th>
                        <th>R Block</th>
                        <th>CUSUM</th>
                        <th>15% Hazard Err</th>
                        <th>Stage 1 RMSE Before → After</th>
                        <th>Stage 2 @ 24h</th>
                      </tr>
                    </thead>
                    <tbody>
                      {timRows.map((tr, i) => {
                        const rr = recRows[i] ?? {};
                        const s1 = asRecord(rr.at_60_ticks);
                        const s2 = asRecord(rr.at_24h_fast_forward);
                        return (
                          <tr key={i}>
                            <td>+{numOrUnmeasured(tr.drift_temp_add_c, 1)} C</td>
                            <td>
                              {tr.ticks_to_r_leave_pass === null
                                ? "never"
                                : `${String(tr.ticks_to_r_leave_pass)}t`}
                            </td>
                            <td>
                              {tr.ticks_to_r_hit_block === null
                                ? "never"
                                : `${String(tr.ticks_to_r_hit_block)}t`}
                            </td>
                            <td>
                              {tr.ticks_to_cusum_trigger === null
                                ? "never"
                                : `${String(tr.ticks_to_cusum_trigger)}t`}
                            </td>
                            <td>
                              {tr.ticks_to_realised_hazard_err_15pct === null
                                ? "never"
                                : `${String(tr.ticks_to_realised_hazard_err_15pct)}t`}
                            </td>
                            <td>
                              {numOrUnmeasured(s1.temp_residual_before_c, 3)} →{" "}
                              {numOrUnmeasured(s1.temp_residual_after_c, 3)} C (
                              {String(s1.stage1_status ?? "Not measured yet")})
                            </td>
                            <td>
                              {String(s2.stage2_status ?? "Not measured yet")} (fit{" "}
                              {numOrUnmeasured(s2.fitted_wear_multiplier, 3)})
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              </>
            )}
          </div>

          {data.notes.length > 0 && (
            <ul className="notes-list">
              {data.notes.map((n) => (
                <li key={n}>{n}</li>
              ))}
            </ul>
          )}
            </div>
          </details>
        </>
      )}
    </section>
  );
};
