import React, { useCallback, useEffect, useState } from "react";
import { ApiClientError, fetchValidationResults } from "../api/client";
import type { ValidationResults } from "../types/api";

function fmtRateOrUnmeasured(val: number | null | undefined, isPct = true): string {
  if (val === null || val === undefined || Number.isNaN(val)) {
    return "not measured yet";
  }
  return isPct ? `${(val * 100).toFixed(1)}%` : val.toFixed(2);
}

export const ValidationTab: React.FC = () => {
  const [data, setData] = useState<ValidationResults | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const loadValidation = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await fetchValidationResults();
      setData(res);
    } catch (err) {
      const msg =
        err instanceof ApiClientError ? `${err.code}: ${err.message}` : String(err);
      setError(msg);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadValidation();
  }, [loadValidation]);

  return (
    <section className="panel tab-panel" aria-label="Validation results">
      <div className="panel-header">
        <div>
          <h2>Validation &amp; Calibration Results</h2>
          <p className="muted-sm">
            Verification checks test physics/invariants; calibration checks reflect
            synthetic design constraints only.
          </p>
        </div>
        <button
          type="button"
          className="btn-secondary"
          disabled={loading}
          onClick={() => void loadValidation()}
        >
          {loading ? "Measuring..." : "Recompute / Refresh"}
        </button>
      </div>

      {error && (
        <div className="error-box" role="alert">
          {error}
        </div>
      )}

      {loading && !data && (
        <p className="muted-sm">Computing validation checks on backend...</p>
      )}

      {data && (
        <>
          <div className="metric-tiles">
            <div className="metric-tile">
              <span className="meta-caption">P10-P90 Interval Coverage</span>
              <strong>
                {data.coverage_90_pct !== null && data.coverage_90_pct !== undefined
                  ? `${data.coverage_90_pct.toFixed(1)}%`
                  : "not measured yet"}
              </strong>
            </div>
            <div className="metric-tile">
              <span className="meta-caption">Envelope In-Range Pass</span>
              <strong>
                {fmtRateOrUnmeasured(data.envelope_in_range_pass_rate)}
              </strong>
            </div>
            <div className="metric-tile">
              <span className="meta-caption">Envelope Out-Range Block</span>
              <strong>
                {fmtRateOrUnmeasured(data.envelope_out_of_range_block_rate)}
              </strong>
            </div>
            <div className="metric-tile">
              <span className="meta-caption">Number Guard Valid Pass</span>
              <strong>
                {fmtRateOrUnmeasured(data.number_guard_valid_pass_rate)}
              </strong>
            </div>
            <div className="metric-tile">
              <span className="meta-caption">Number Guard Reject Rate</span>
              <strong>
                {fmtRateOrUnmeasured(data.number_guard_invalid_reject_rate)}
              </strong>
            </div>
          </div>

          <div className="subpanel">
            <h3>KPI MAE vs Reference</h3>
            {Object.keys(data.mae_by_kpi).length === 0 ? (
              <p className="muted-sm">not measured yet</p>
            ) : (
              <div className="mae-grid">
                {Object.entries(data.mae_by_kpi).map(([k, v]) => (
                  <div key={k} className="mae-item">
                    <span>{k}</span>
                    <code>{v.toFixed(3)}</code>
                  </div>
                ))}
              </div>
            )}
          </div>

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
                    <td colSpan={6} className="muted-sm">
                      not measured yet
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
                          {chk.passed ? "PASS" : "FAIL"}
                        </span>
                      </td>
                      <td>
                        <code>{chk.measured || "not measured yet"}</code>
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

          {data.notes.length > 0 && (
            <ul className="notes-list">
              {data.notes.map((n) => (
                <li key={n}>{n}</li>
              ))}
            </ul>
          )}
        </>
      )}
    </section>
  );
};
