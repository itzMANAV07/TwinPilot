import React, { useCallback, useEffect, useState } from "react";
import { fetchLedger, verifyLedger } from "../api/client";
import type { LedgerListResponse, LedgerVerifyResponse } from "../types/api";
import {
  describeLedgerEntry,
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
  const [expandedDetails, setExpandedDetails] = useState<Record<number, boolean>>({});
  const [copyNotice, setCopyNotice] = useState("");
  const [chainSweepKey, setChainSweepKey] = useState(0);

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
      if (res.verified) setChainSweepKey((key) => key + 1);
    } catch (err) {
      setError(toFriendlyError(err, "Unable to verify audit ledger."));
    } finally {
      setVerifying(false);
    }
  }, []);

  const copyHash = useCallback(async (hash: string) => {
    try {
      await navigator.clipboard.writeText(hash);
      setCopyNotice("Hash copied");
      window.setTimeout(() => setCopyNotice(""), 1400);
    } catch {
      setCopyNotice("Copy unavailable in this browser");
      window.setTimeout(() => setCopyNotice(""), 1800);
    }
  }, []);

  useEffect(() => {
    if (verifyTriggerCount > 0) {
      void loadEntries();
      void handleVerify();
    }
  }, [verifyTriggerCount, loadEntries, handleVerify]);

  const toggleDetails = (entryId: number) => {
    setExpandedDetails((prev) => ({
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
      {copyNotice && <span className="sr-only" role="status">{copyNotice}</span>}

      {loading && !ledgerData ? (
        <CardSkeleton lines={4} label="Loading audit ledger" />
      ) : (
        <div className="table-scroll">
          <table className="data-table">
            <thead>
              <tr>
                <th>Chain</th>
                <th>Time (Local)</th>
                <th>Event</th>
                <th>Action taken</th>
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
                [...(ledgerData?.entries ?? [])].reverse().map((entry, index, reversedEntries) => {
                  const isOpen = Boolean(expandedDetails[entry.entry_id]);
                  const details = describeLedgerEntry(entry.event_type, entry.payload);
                  const chainIntact = Boolean(verifyResult?.verified);
                  const sweepDelay = reversedEntries.length > 1 ? (index / (reversedEntries.length - 1)) * 350 : 0;
                  return (
                    <React.Fragment key={entry.entry_id}>
                      <tr key={`chain-${entry.entry_id}-${chainSweepKey}`} className={`ledger-chain-row ${chainIntact ? "chain-intact" : ""}`} style={{ "--chain-delay": `${sweepDelay}ms` } as React.CSSProperties}>
                        <td className="ledger-chain-cell"><span className="ledger-chain-link" role="img" aria-label={chainIntact ? "Chain intact" : "Not verified"} title={chainIntact ? "Chain intact" : "Verify the ledger chain"}><i /></span></td>
                        <td title={`Entry #${entry.entry_id} · UTC: ${entry.timestamp}`}>
                          {formatLocaleTimestamp(entry.timestamp)}
                        </td>
                        <td>
                          <span className="pill badge-neutral">{entry.event_type}</span>
                        </td>
                        <td>
                          <div className="ledger-action-cell">
                            <span>{summarizeLedgerEntry(entry.event_type, entry.payload)}</span>
                            <button
                              type="button"
                              className="btn-secondary btn-xs"
                              aria-expanded={isOpen}
                              onClick={() => toggleDetails(entry.entry_id)}
                            >
                              {isOpen ? "Hide details" : "Show details"}
                            </button>
                          </div>
                        </td>
                        <td><span className="hash-copy-cell"><code title={entry.prev_hash}>{entry.prev_hash.slice(0, 12)}...</code><button type="button" className="hash-copy-btn" aria-label={`Copy previous hash for entry ${entry.entry_id}`} onClick={() => void copyHash(entry.prev_hash)}>⧉</button></span></td>
                        <td><span className="hash-copy-cell"><code title={entry.hash}>{entry.hash.slice(0, 12)}...</code><button type="button" className="hash-copy-btn" aria-label={`Copy hash for entry ${entry.entry_id}`} onClick={() => void copyHash(entry.hash)}>⧉</button></span></td>
                      </tr>
                      {isOpen && (
                        <tr className="ledger-detail-row">
                          <td colSpan={6}>
                            <div className="ledger-detail-panel">
                              <section>
                                <h4>What happened</h4>
                                <p>{details.action}</p>
                              </section>
                              <section>
                                <h4>What changed</h4>
                                {details.changes.length ? (
                                  <dl>
                                    {details.changes.map((change) => (
                                      <div key={`${change.label}-${change.value}`}>
                                        <dt>{change.label}</dt><dd>{change.value}</dd>
                                      </div>
                                    ))}
                                  </dl>
                                ) : <p>No settings were changed.</p>}
                              </section>
                              <section>
                                <h4>Result</h4>
                                <p>{details.result}</p>
                              </section>
                            </div>
                          </td>
                        </tr>
                      )}
                    </React.Fragment>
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
