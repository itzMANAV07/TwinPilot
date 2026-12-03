import { ApiClientError } from "../api/client";
import type { ProbabilityKPI } from "../types/api";

/**
 * Pure presentation formatters for TwinPilot UI.
 * Never computes simulation KPIs, trust scores, or safety verdicts; every
 * value formats numbers or labels already returned by the backend API.
 */

export const WAITING_FOR_DATA = "waiting for data";
export const API_COST_UNIT_LABEL = "cost units";

export function isFiniteNumber(
  value: number | null | undefined
): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

/** Group thousands and round whole integers using browser locale. */
export function formatGroupedInt(value: number | null | undefined): string {
  if (!isFiniteNumber(value)) return WAITING_FOR_DATA;
  return new Intl.NumberFormat(undefined, {
    maximumFractionDigits: 0,
  }).format(Math.round(value));
}

/** Format a floating number with fixed fraction digits using browser locale. */
export function formatFixedLocale(
  value: number | null | undefined,
  digits = 1
): string {
  if (!isFiniteNumber(value)) return WAITING_FOR_DATA;
  return new Intl.NumberFormat(undefined, {
    minimumFractionDigits: digits,
    maximumFractionDigits: digits,
  }).format(value);
}

/** Format hours with one decimal place using browser locale. */
export function formatHoursOneDec(hours: number | null | undefined): string {
  if (!isFiniteNumber(hours)) return WAITING_FOR_DATA;
  const num = new Intl.NumberFormat(undefined, {
    minimumFractionDigits: 1,
    maximumFractionDigits: 1,
  }).format(hours);
  return `${num} h`;
}

/** Format probability [0, 1] as whole percent without decimals. */
export function formatWholePct(prob: number | null | undefined): string {
  if (!isFiniteNumber(prob)) return WAITING_FOR_DATA;
  const pct = new Intl.NumberFormat(undefined, {
    maximumFractionDigits: 0,
  }).format(Math.round(prob * 100));
  return `${pct}%`;
}

/**
 * Format a ProbabilityKPI with its Wilson interval bounds, e.g.:
 * "82% on time, range 74 to 88%"
 */
export function formatProbabilityRange(
  kpi: ProbabilityKPI | null | undefined,
  shortLabel: string
): string {
  if (!kpi || !isFiniteNumber(kpi.value)) return WAITING_FOR_DATA;
  const point = Math.round(kpi.value * 100);
  const low = isFiniteNumber(kpi.wilson_low)
    ? Math.round(kpi.wilson_low * 100)
    : point;
  const high = isFiniteNumber(kpi.wilson_high)
    ? Math.round(kpi.wilson_high * 100)
    : point;
  const nf = new Intl.NumberFormat(undefined, { maximumFractionDigits: 0 });
  return `${nf.format(point)}% ${shortLabel}, range ${nf.format(low)} to ${nf.format(high)}%`;
}

/** Format energy cost value with explicit unit text derived from API cost metric. */
export function formatCostWithUnit(
  value: number | null | undefined,
  unitText = API_COST_UNIT_LABEL
): string {
  if (!isFiniteNumber(value)) return WAITING_FOR_DATA;
  return `${formatGroupedInt(value)} ${unitText}`;
}

/**
 * Format API `clock_minutes` (where t = 0 is Day 1 08:00 -> 480 min) as "Day N, HH:MM".
 */
export function formatSimulatedClock(
  clockMinutes: number | null | undefined
): string {
  if (!isFiniteNumber(clockMinutes) || clockMinutes < 0) {
    return WAITING_FOR_DATA;
  }
  const totalMins = Math.floor(clockMinutes);
  const day = Math.floor(totalMins / 1440) + 1;
  const minsInDay = totalMins % 1440;
  const hours = Math.floor(minsInDay / 60);
  const mins = minsInDay % 60;
  return `Day ${day}, ${String(hours).padStart(2, "0")}:${String(mins).padStart(2, "0")}`;
}

/** Format countdown from received tick and order_due_tick. */
export function formatDueRemaining(
  tick: number | null | undefined,
  dueTick: number | null | undefined
): string {
  if (!isFiniteNumber(tick) || !isFiniteNumber(dueTick)) {
    return WAITING_FOR_DATA;
  }
  const remMins = Math.max(0, Math.round(dueTick - tick));
  const hrs = Math.floor(remMins / 60);
  const mins = remMins % 60;
  return mins > 0
    ? `due in ${formatGroupedInt(hrs)} h ${mins} min`
    : `due in ${formatGroupedInt(hrs)} h`;
}

/** Format an ISO timestamp in the browser's locale without throwing. */
export function formatLocaleTimestamp(iso: string | null | undefined): string {
  if (!iso) return WAITING_FOR_DATA;
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return new Intl.DateTimeFormat(undefined, {
    dateStyle: "medium",
    timeStyle: "medium",
  }).format(d);
}

export interface FriendlyErrorInfo {
  message: string;
  code: string;
}

/**
 * Convert raw thrown errors into a plain-language message + short error code
 * (hides stack traces and raw JSON from the main UI).
 */
export function toFriendlyError(
  err: unknown,
  fallbackMessage = "Unable to complete request."
): FriendlyErrorInfo {
  if (err instanceof ApiClientError) {
    const rawMsg = err.message.trim();
    const looksLikeJsonOrStack =
      rawMsg.startsWith("{") ||
      rawMsg.startsWith("[") ||
      rawMsg.includes("\n    at ");
    const cleanMsg = looksLikeJsonOrStack ? fallbackMessage : rawMsg || fallbackMessage;
    return {
      message:
        err.code === "NETWORK_ERROR"
          ? "Cannot reach the TwinPilot API server. Check that the backend is running."
          : cleanMsg,
      code: err.code || `HTTP_${err.status}`,
    };
  }
  const raw = err instanceof Error ? err.message : String(err ?? "");
  if (!raw || raw.startsWith("{") || raw.includes("\n    at ")) {
    return { message: fallbackMessage, code: "CLIENT_ERROR" };
  }
  return { message: raw, code: "CLIENT_ERROR" };
}

/** Build a short readable summary from a stored ledger event payload. */
export function summarizeLedgerEntry(
  eventType: string,
  payload: Record<string, unknown>
): string {
  if (eventType === "approve") {
    const wo = typeof payload.work_order_id === "string" ? payload.work_order_id : "work order";
    const br = typeof payload.branch_label === "string" ? payload.branch_label : "";
    const op = typeof payload.operator === "string" ? payload.operator : "";
    return [wo, br, op].filter(Boolean).join(" · ");
  }
  if (eventType === "compile") {
    const path = typeof payload.compile_path === "string" ? payload.compile_path : "";
    const spec =
      payload.scenario && typeof payload.scenario === "object"
        ? (payload.scenario as Record<string, unknown>)
        : null;
    const text = spec && typeof spec.source_text === "string" ? spec.source_text : "";
    const summary = text ? `"${text.slice(0, 48)}${text.length > 48 ? "…" : ""}"` : "";
    return [path ? `path: ${path}` : "", summary].filter(Boolean).join(" · ") || "Scenario compiled";
  }
  if (eventType === "run" || eventType === "optimize") {
    const sid = typeof payload.scenario_id === "string" ? payload.scenario_id : "";
    const cached = payload.offline_cached === true ? "cached example" : "live simulation";
    return [sid, cached].filter(Boolean).join(" · ") || `${eventType} completed`;
  }
  if (eventType === "shock") {
    const shock = typeof payload.shock === "string" ? payload.shock : "shock";
    const tick = typeof payload.tick === "number" ? `tick ${formatGroupedInt(payload.tick)}` : "";
    return [shock, tick].filter(Boolean).join(" · ");
  }
  if (eventType === "recalibrate") {
    const before = typeof payload.temp_residual_before === "number" ? payload.temp_residual_before : null;
    const after = typeof payload.temp_residual_after === "number" ? payload.temp_residual_after : null;
    if (before !== null && after !== null) {
      return `Residual ${before.toFixed(2)} → ${after.toFixed(2)} °C`;
    }
    return typeof payload.stage1_status === "string" ? payload.stage1_status : "Recalibration";
  }
  if (eventType === "rollback") {
    const reason = typeof payload.reason === "string" ? payload.reason : "";
    return reason || "Parameters rolled back";
  }
  const firstStr = Object.entries(payload)
    .slice(0, 2)
    .map(([k, v]) => `${k}: ${String(v)}`)
    .join(" · ");
  return firstStr || eventType;
}
