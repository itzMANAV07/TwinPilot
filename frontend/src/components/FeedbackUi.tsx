import React from "react";
import type { KPIBand } from "../types/api";
import {
  formatFixedLocale,
  formatGroupedInt,
  formatHoursOneDec,
  isFiniteNumber,
  WAITING_FOR_DATA,
  type FriendlyErrorInfo,
} from "../utils/format";
import { StatusIcon } from "./StatusBadge";
import type { SemanticTone } from "./statusUtils";

export interface ToastItem {
  id: number;
  tone: SemanticTone;
  title: string;
  detail?: string;
}

export const WaitingText: React.FC<{ label?: string }> = ({
  label = WAITING_FOR_DATA,
}) => <span className="waiting-data">{label}</span>;

export const CardSkeleton: React.FC<{
  lines?: number;
  label?: string;
}> = ({ lines = 3, label = "Loading data..." }) => (
  <div className="skeleton-stack" role="status" aria-label={label}>
    {Array.from({ length: lines }).map((_, idx) => (
      <div
        key={idx}
        className={`skeleton-line ${idx === 0 ? "skeleton-wide" : idx === lines - 1 ? "skeleton-short" : ""}`}
        aria-hidden="true"
      />
    ))}
    <span className="sr-only">{label}</span>
  </div>
);

export const ErrorCard: React.FC<{
  error: FriendlyErrorInfo;
  onRetry?: () => void;
  retryLabel?: string;
}> = ({ error, onRetry, retryLabel = "Retry" }) => (
  <div className="error-card" role="alert">
    <div className="error-card-body">
      <StatusIcon tone="block" size={16} />
      <div className="error-card-copy">
        <p className="error-card-message">{error.message}</p>
        <p className="error-card-code">
          Code: <code>{error.code}</code>
        </p>
      </div>
    </div>
    {onRetry && (
      <button
        type="button"
        className="btn-secondary btn-sm error-retry-btn"
        onClick={onRetry}
      >
        {retryLabel}
      </button>
    )}
  </div>
);

export const ToastRegion: React.FC<{
  toasts: ToastItem[];
  onDismiss: (id: number) => void;
}> = ({ toasts, onDismiss }) => {
  if (toasts.length === 0) return null;
  return (
    <div
      className="toast-region"
      role="region"
      aria-label="Live action notifications"
      aria-live="polite"
    >
      {toasts.map((toast) => (
        <div
          key={toast.id}
          className={`toast-card toast-${toast.tone}`}
          role="status"
          data-testid="toast-item"
        >
          <StatusIcon tone={toast.tone} size={16} />
          <div className="toast-copy">
            <strong className="toast-title">{toast.title}</strong>
            {toast.detail && <span className="toast-detail">{toast.detail}</span>}
          </div>
          <button
            type="button"
            className="toast-close-btn"
            aria-label={`Dismiss ${toast.title}`}
            onClick={() => onDismiss(toast.id)}
          >
            ✕
          </button>
        </div>
      ))}
    </div>
  );
};

export const SpreadRangeBar: React.FC<{
  label: string;
  tooltip?: string;
  band: KPIBand;
  mode: "int" | "cost" | "hours";
  unitSuffix?: string;
}> = ({ label, tooltip, band, mode, unitSuffix = "" }) => {
  const fmt = (v: number): string => {
    if (!isFiniteNumber(v)) return WAITING_FOR_DATA;
    if (mode === "hours") return formatHoursOneDec(v);
    if (mode === "cost") return formatFixedLocale(v, 0);
    return formatGroupedInt(v);
  };
  const span = band.p90 - band.p10;
  const p50Pos = span > 1e-9 ? ((band.p50 - band.p10) / span) * 100 : 50;
  const clampedPos = Math.max(5, Math.min(95, p50Pos));

  return (
    <div className="range-bar-wrap" title={tooltip}>
      <div className="range-values">
        <span className="range-label">{label}</span>
        <span className="range-metrics">
          <span>P10 {fmt(band.p10)}</span>
          <strong>
            P50 {fmt(band.p50)}
            {unitSuffix}
          </strong>
          <span>P90 {fmt(band.p90)}</span>
        </span>
      </div>
      <div
        className="range-track"
        role="img"
        aria-label={`${label}: P10 ${fmt(band.p10)}, P50 ${fmt(band.p50)}${unitSuffix}, P90 ${fmt(band.p90)}`}
      >
        <div className="range-fill" />
        <div className="range-p50-dot" style={{ left: `${clampedPos}%` }} />
      </div>
    </div>
  );
};
