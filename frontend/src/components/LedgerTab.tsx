import React, { useCallback, useEffect, useState } from "react";
import { fetchLedger, verifyLedger } from "../api/client";
import type { LedgerListResponse, LedgerVerifyResponse } from "../types/api";
import {
  formatLocaleTimestamp,
  summarizeLedgerEntry,
  toFriendlyError,
  type FriendlyErrorInfo,
} from "../utils/format";
import { CardSkeleton, ErrorCard } from "./FeedbackUi";
import { StatusIcon } from "./StatusBadge";

interface LedgerTabProps {
  active?: boolean;
  verifyTriggerCount?: number;
}

export const LedgerTab: React.FC<LedgerTabProps> = ({
  active = false,
  verifyTriggerCount = 0,
}) => {
  const [ledgerData, setLedgerData] = useState<LedgerListResponse | null>(null);
  const [verifyResult, setVerifyResult] = useState<LedgerVerifyResponse | null>(
    null
  );
  const [eventFilter, setEventFilter] = useState<string>("");
  const [loading, setLoading] = useState(false);
  const [verifying, setVerifying] = useState(false);
  const [error, setError] = useState<FriendlyErrorInfo | null>(null);
  const [expandedPayloads, setExpandedPayloads] = useState<Record<number, boolean>>({});

  const loadEntries = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await fetchLedger(eventFilter || undefined);
      setLedgerData(res);
    } catch (err) {
      setError(toFriendlyError(err, "Unable to load ledger entries."));
    } finally {
      setLoading(false);
    }
  }, [eventFilter]);

  useEffect(() => {
    void loadEntries();
  }, [loadEntries]);

  useEffect(() => {
    if (active) {
      void loadEntries();
    }
  }, [active, loadEntries]);

  const handleVerify = useCallback(async () => {
    setVerifying(true);
    setError(null);
    try {
      const res = await verifyLedger();
      setVerifyResult(res);
    } catch (err) {
      setError(toFriendlyError(err, "Unable to verify audit ledger."));
    } finally {
      setVerifying(false);
    }
  }, []);

  useEffect(() => {
    if (verifyTriggerCount > 0) {
      void loadEntries();
      void handleVerify();
    }
  }, [verifyTriggerCount, loadEntries, handleVerify]);

  const togglePayload = (entryId: number) => {
    setExpandedPayloads((prev) => ({
      ...prev,
      [entryId]: !prev[entryId],
    }));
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
        <ErrorCard error={error} onRetry={() => void loadEntries()} />
      )}

      {verifyResult && (
        <div
          className={verifyResult.verified ? "success-box" : "error-box"}
          role="status"
        >
          <div className="success-head">
            <StatusIcon tone={verifyResult.verified ? "pass" : "block"} />
            <strong>
              {verifyResult.verified
                ? `CHAIN VERIFIED (${verifyResult.checked_entries}/${verifyResult.total_entries} entries)`
                : `CHAIN BROKEN at entry_id=${verifyResult.first_broken_entry_id ?? "?"}`}
            </strong>
          </div>
          <div className="muted-sm">{verifyResult.reason}</div>
          <div className="muted-sm">{verifyResult.security_note}</div>
        </div>
      )}

      {loading && !ledgerData ? (
        <CardSkeleton lines={4} label="Loading audit ledger" />
      ) : (
        <div className="table-scroll">
          <table className="data-table">
            <thead>
              <tr>
                <th>Time (Local)</th>
                <th>Event</th>
                <th>Summary</th>
                <th>Payload</th>
                <th>Prev Hash</th>
                <th>Hash</th>
              </tr>
            </thead>
            <tbody>
              {(ledgerData?.entries ?? []).length === 0 ? (
                <tr>
                  <td colSpan={6} className="waiting-data">
                    No decisions recorded yet
                  </td>
                </tr>
              ) : (
                [...(ledgerData?.entries ?? [])].reverse().map((entry) => {
                  const isOpen = Boolean(expandedPayloads[entry.entry_id]);
                  return (
                    <tr key={entry.entry_id}>
                      <td title={`Entry #${entry.entry_id} · UTC: ${entry.timestamp}`}>
                        {formatLocaleTimestamp(entry.timestamp)}
                      </td>
                      <td>
                        <span className="pill badge-neutral">{entry.event_type}</span>
                      </td>
                      <td>{summarizeLedgerEntry(entry.event_type, entry.payload)}</td>
                      <td>
                        <button
                          type="button"
                          className="btn-secondary btn-xs"
                          aria-expanded={isOpen}
                          onClick={() => togglePayload(entry.entry_id)}
                        >
                          {isOpen ? "Hide payload" : "Show payload"}
                        </button>
                        {isOpen && (
                          <pre className="json-pre-compact">
                            {JSON.stringify(entry.payload, null, 2)}
                          </pre>
                        )}
                      </td>
                      <td>
                        <code>{entry.prev_hash.slice(0, 12)}...</code>
                      </td>
                      <td>
                        <code>{entry.hash.slice(0, 12)}...</code>
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
};
