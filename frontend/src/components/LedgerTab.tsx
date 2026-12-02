import React, { useCallback, useEffect, useState } from "react";
import { ApiClientError, fetchLedger, verifyLedger } from "../api/client";
import type { LedgerListResponse, LedgerVerifyResponse } from "../types/api";

export const LedgerTab: React.FC = () => {
  const [ledgerData, setLedgerData] = useState<LedgerListResponse | null>(null);
  const [verifyResult, setVerifyResult] = useState<LedgerVerifyResponse | null>(
    null
  );
  const [eventFilter, setEventFilter] = useState<string>("");
  const [loading, setLoading] = useState(false);
  const [verifying, setVerifying] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const loadEntries = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await fetchLedger(eventFilter || undefined);
      setLedgerData(res);
    } catch (err) {
      const msg =
        err instanceof ApiClientError ? `${err.code}: ${err.message}` : String(err);
      setError(msg);
    } finally {
      setLoading(false);
    }
  }, [eventFilter]);

  useEffect(() => {
    void loadEntries();
  }, [loadEntries]);

  const handleVerify = async () => {
    setVerifying(true);
    setError(null);
    try {
      const res = await verifyLedger();
      setVerifyResult(res);
    } catch (err) {
      const msg =
        err instanceof ApiClientError ? `${err.code}: ${err.message}` : String(err);
      setError(msg);
    } finally {
      setVerifying(false);
    }
  };

  return (
    <section className="panel tab-panel" aria-label="Audit Ledger">
      <div className="panel-header">
        <div>
          <h2>Audit Ledger</h2>
          <p className="muted-sm">
            {ledgerData?.security_note ??
              "Tamper-evident SHA-256 hash chain within the application threat model (not tamper-proof)."}
          </p>
        </div>
        <div className="btn-row">
          <select
            value={eventFilter}
            onChange={(e) => setEventFilter(e.target.value)}
            aria-label="Filter ledger by event type"
          >
            <option value="">All events</option>
            <option value="compile">compile</option>
            <option value="run">run</option>
            <option value="shock">shock</option>
            <option value="recalibrate">recalibrate</option>
            <option value="rollback">rollback</option>
            <option value="approve">approve</option>
            <option value="optimize">optimize</option>
          </select>
          <button
            type="button"
            className="btn-secondary"
            disabled={loading}
            onClick={() => void loadEntries()}
          >
            {loading ? "Loading..." : "Refresh"}
          </button>
          <button
            type="button"
            className="btn-primary"
            disabled={verifying}
            onClick={() => void handleVerify()}
          >
            {verifying ? "Verifying Chain..." : "Verify"}
          </button>
        </div>
      </div>

      {error && (
        <div className="error-box" role="alert">
          {error}
        </div>
      )}

      {verifyResult && (
        <div
          className={verifyResult.verified ? "success-box" : "error-box"}
          role="status"
        >
          <strong>
            {verifyResult.verified
              ? `CHAIN VERIFIED (${verifyResult.checked_entries}/${verifyResult.total_entries} entries)`
              : `CHAIN BROKEN at entry_id=${verifyResult.first_broken_entry_id ?? "?"}`}
          </strong>
          <div className="muted-sm">{verifyResult.reason}</div>
          <div className="muted-sm">{verifyResult.security_note}</div>
        </div>
      )}

      <div className="table-scroll">
        <table className="data-table">
          <thead>
            <tr>
              <th>ID</th>
              <th>Timestamp (UTC)</th>
              <th>Event</th>
              <th>Payload</th>
              <th>Prev Hash</th>
              <th>Hash</th>
            </tr>
          </thead>
          <tbody>
            {(ledgerData?.entries ?? []).length === 0 ? (
              <tr>
                <td colSpan={6} className="muted-sm">
                  {loading ? "Loading ledger..." : "No ledger entries recorded yet."}
                </td>
              </tr>
            ) : (
              [...(ledgerData?.entries ?? [])].reverse().map((entry) => (
                <tr key={entry.entry_id}>
                  <td>{entry.entry_id}</td>
                  <td>
                    <code>{entry.timestamp}</code>
                  </td>
                  <td>
                    <span className="pill badge-neutral">{entry.event_type}</span>
                  </td>
                  <td>
                    <details>
                      <summary className="muted-sm">Inspect JSON</summary>
                      <pre className="json-pre-compact">
                        {JSON.stringify(entry.payload, null, 2)}
                      </pre>
                    </details>
                  </td>
                  <td>
                    <code>{entry.prev_hash.slice(0, 12)}...</code>
                  </td>
                  <td>
                    <code>{entry.hash.slice(0, 12)}...</code>
                  </td>
                </tr>
              ))
            )}
          </tbody>
        </table>
      </div>
    </section>
  );
};
