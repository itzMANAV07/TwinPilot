import { ApiClientError } from "../api/client";
import type { ProbabilityKPI } from "../types/api";
import { displayAssetName, humanizeAssetReferences } from "./assetNames";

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

export function formatGateRuleName(ruleId: string): string {
  const names: Record<string, string> = {
    prs1_steady_state_temp: "Press temperature limit",
    breakdown_risk: "Press failure risk",
    speed_in_range: "Operating speed",
    reported_symptom_precaution: "Machine sound precaution",
  };
  return names[ruleId] ?? humanizeAssetReferences(ruleId.replaceAll("_", " "));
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

export interface LedgerEntryDetails {
  action: string;
  changes: Array<{ label: string; value: string }>;
  result: string;
}

function ledgerRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function ledgerText(value: unknown, fallback = ""): string {
  return typeof value === "string" ? value : fallback;
}

function ledgerNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function formatScenarioChanges(spec: Record<string, unknown> | null) {
  if (!spec) return [];
  const changes: Array<{ label: string; value: string }> = [];
  const speed = ledgerNumber(spec.speed_multiplier);
  const shift = ledgerNumber(spec.shift_hours);
  const batch = ledgerNumber(spec.batch_offset_hours);
  const order = ledgerNumber(spec.order_quantity_delta_pct);
  if (speed !== null && speed !== 1) {
    changes.push({ label: "Production speed", value: `${speed.toFixed(2)}×` });
  }
  if (shift !== null && shift !== 0) {
    changes.push({
      label: "Press maintenance",
      value: `${Math.abs(shift)} h ${shift > 0 ? "later" : "earlier"}`,
    });
  }
  if (batch !== null && batch !== 0) {
    changes.push({ label: "Batch start", value: `${batch} h later` });
  }
  if (order !== null && order !== 0) {
    changes.push({ label: "Order size", value: `${order > 0 ? "+" : ""}${order}%` });
  }
  return changes;
}

/** Convert stored event data into judge-friendly action, change, and result text. */
export function describeLedgerEntry(
  eventType: string,
  payload: Record<string, unknown>
): LedgerEntryDetails {
  if (eventType === "demo_setup") {
    const details = ledgerRecord(payload.details) ?? {};
    const wear = ledgerNumber(details.scenario_press_wear);
    const due = ledgerNumber(details.order_due_hours);
    const tariff = ledgerText(details.tariff_tier, "auto").replace("_", "-");
    return {
      action: "Set repeatable demo inputs.",
      changes: [
        ...(wear === null ? [] : [{ label: "Scenario press wear", value: `${Math.round(wear * 100)}%` }]),
        { label: "Tariff", value: tariff === "auto" ? "Clock based" : tariff },
        ...(due === null ? [] : [{ label: "Order due", value: `${due}h from setup` }]),
      ],
      result: "Plan comparisons use this press-wear assumption; live sensor readings are unchanged. The order was reset to 520 units.",
    };
  }
  if (eventType === "shock") {
    const shock = ledgerText(payload.shock_name, ledgerText(payload.shock, "unknown"));
    const details = ledgerRecord(payload.details) ?? {};
    if (shock === "rush_order") {
      const pct = ledgerNumber(details.delta_pct);
      const quantity = ledgerNumber(details.order_quantity);
      return {
        action: "Added a rush order to the simulated plant.",
        changes: [
          ...(pct === null ? [] : [{ label: "Order increase", value: `+${pct}%` }]),
          ...(quantity === null ? [] : [{ label: "New order size", value: `${formatGroupedInt(quantity)} units` }]),
        ],
        result: "The larger order is now included in plan comparisons.",
      };
    }
    if (shock === "peak_tariff") {
      return {
        action: "Changed the simulated energy tariff.",
        changes: [{ label: "Peak tariff", value: details.peak_tariff_active === false ? "Off" : "On" }],
        result: "Plan comparisons now include the higher-cost energy period.",
      };
    }
    if (shock === "inject_drift") {
      const bias = ledgerNumber(details.temperature_bias_change_c);
      const wear = ledgerNumber(details.wear_multiplier_factor);
      return {
        action: "Injected model drift into the simulated press.",
        changes: [
          ...(bias === null ? [] : [{ label: "Temperature bias", value: `+${bias.toFixed(1)} °C` }]),
          ...(wear === null ? [] : [{ label: "Wear multiplier", value: `×${wear.toFixed(1)}` }]),
        ],
        result: "Check model trust and recalibrate after drift is confirmed.",
      };
    }
    if (shock === "sensor_fault") {
      const cleared = details.cleared === true;
      const asset = displayAssetName(ledgerText(details.asset_id, "PRS1"));
      const tag = ledgerText(details.tag, "sensor");
      const fault = ledgerText(details.fault_type, "fault");
      return {
        action: cleared ? "Cleared the simulated sensor fault." : "Injected a simulated sensor fault.",
        changes: cleared
          ? [{ label: "Sensor status", value: "Fault cleared" }]
          : [
              { label: "Sensor", value: `${asset} ${tag}` },
              { label: "Fault", value: fault },
            ],
        result: cleared
          ? "Live readings can be checked again before recalibration."
          : "Approval and recalibration stay blocked until the sensor issue is cleared.",
      };
    }
  }

  if (eventType === "recalibrate") {
    const before = ledgerRecord(payload.previous_theta);
    const after = ledgerRecord(payload.new_theta);
    const changes: Array<{ label: string; value: string }> = [];
    const beforeBias = ledgerNumber(before?.temp_bias_c);
    const afterBias = ledgerNumber(after?.temp_bias_c);
    if (beforeBias !== null && afterBias !== null && Math.abs(beforeBias - afterBias) > 0.0005) {
      changes.push({ label: "Temperature model bias", value: `${beforeBias.toFixed(2)} → ${afterBias.toFixed(2)} °C` });
    }
    const beforeWear = ledgerNumber(before?.wear_multiplier);
    const afterWear = ledgerNumber(after?.wear_multiplier);
    if (beforeWear !== null && afterWear !== null && Math.abs(beforeWear - afterWear) > 0.0005) {
      changes.push({ label: "Press wear estimate", value: `${beforeWear.toFixed(2)} → ${afterWear.toFixed(2)}×` });
    }
    const accepted = payload.accepted === true;
    const improvement = ledgerNumber(payload.residual_improvement_pct);
    return {
      action: accepted ? "Updated the twin using recent plant readings." : "Checked whether the twin needed an update.",
      changes: changes.length ? changes : [{ label: "Model settings", value: "No changes applied" }],
      result: accepted
        ? `Calibration applied${improvement === null ? "." : `; temperature error improved ${improvement.toFixed(1)}%.`}`
        : payload.stage1_status === "drift_not_confirmed"
          ? "No update yet; waiting for a confirmed drift warning."
          : "Calibration was not applied; the existing model settings were kept.",
    };
  }

  if (eventType === "rollback") {
    const from = ledgerRecord(payload.replaced_theta);
    const to = ledgerRecord(payload.restored_theta);
    const changes: Array<{ label: string; value: string }> = [];
    const fromBias = ledgerNumber(from?.temp_bias_c);
    const toBias = ledgerNumber(to?.temp_bias_c);
    if (fromBias !== null && toBias !== null && Math.abs(fromBias - toBias) > 0.0005) {
      changes.push({ label: "Temperature model bias", value: `${fromBias.toFixed(2)} → ${toBias.toFixed(2)} °C` });
    }
    const fromWear = ledgerNumber(from?.wear_multiplier);
    const toWear = ledgerNumber(to?.wear_multiplier);
    if (fromWear !== null && toWear !== null && Math.abs(fromWear - toWear) > 0.0005) {
      changes.push({ label: "Press wear estimate", value: `${fromWear.toFixed(2)} → ${toWear.toFixed(2)}×` });
    }
    const rolledBack = payload.rolled_back === true;
    return {
      action: rolledBack ? "Restored the model settings from before calibration." : "Checked whether model settings could be restored.",
      changes: changes.length ? changes : [{ label: "Model settings", value: "Unchanged" }],
      result: rolledBack ? "The previous settings are active again." : "No earlier calibration was available to restore.",
    };
  }

  if (eventType === "compile") {
    const spec = ledgerRecord(payload.spec);
    const request = ledgerText(payload.text);
    return {
      action: "Turned the request into a plan to compare.",
      changes: [
        ...(request ? [{ label: "Request", value: request }] : []),
        ...formatScenarioChanges(spec),
      ],
      result: payload.valid === false ? "The request needs editing before it can be compared." : "Ready to compare against the current plan.",
    };
  }

  if (eventType === "run" || eventType === "optimize") {
    const branchIds = Array.isArray(payload.branch_ids) ? payload.branch_ids : [];
    const finalists = Array.isArray(payload.finalist_ids) ? payload.finalist_ids : [];
    const trust = ledgerRecord(payload.trust);
    const budgetExceeded = payload.budget_exceeded === true;
    return {
      action: eventType === "run" ? "Compared plans using the current plant snapshot." : "Searched for alternative plans.",
      changes: [
        ...(branchIds.length ? [{ label: "Plans compared", value: String(branchIds.length) }] : []),
        ...(finalists.length ? [{ label: "Options checked", value: String(finalists.length) }] : []),
        ...(typeof payload.snapshot_tick === "number" ? [{ label: "Plant snapshot", value: `Tick ${formatGroupedInt(payload.snapshot_tick)}` }] : []),
      ],
      result: budgetExceeded
        ? "The planner reached its time limit; treat this comparison as preliminary."
        : `Comparison complete${trust?.result_label ? ` · trust: ${String(trust.result_label)}` : ""}.`,
    };
  }

  if (eventType === "approve") {
    const scenario = ledgerRecord(payload.scenario);
    const workOrder = ledgerText(payload.work_order_id, "Work order");
    const branch = ledgerText(payload.branch_label, "selected");
    return {
      action: `Recorded the ${branch} plan as a work order.`,
      changes: [
        { label: "Work order", value: workOrder },
        { label: "Operator", value: ledgerText(payload.operator, "operator") },
        ...formatScenarioChanges(scenario),
      ],
      result: "Saved locally for review; no command was sent to factory equipment.",
    };
  }

  if (eventType === "telemetry_virtual") {
    const active = payload.virtual_sensor_active === true;
    return {
      action: active ? "Turned on the virtual sensor feed." : "Turned off the virtual sensor feed.",
      changes: [
        { label: "Sensor source", value: active ? "Virtual plant readings" : "Paused" },
        ...(typeof payload.sensor_healthy === "boolean" ? [{ label: "Sensor check", value: payload.sensor_healthy ? "Healthy" : "Needs review" }] : []),
      ],
      result: "The cockpit updates sensor health from the selected reading source.",
    };
  }

  return {
    action: `${eventType} recorded.`,
    changes: [],
    result: "This action is preserved in the audit history.",
  };
}

/** Build a short action sentence for the ledger table row. */
export function summarizeLedgerEntry(
  eventType: string,
  payload: Record<string, unknown>
): string {
  if (eventType === "demo_setup") {
    const details = ledgerRecord(payload.details) ?? {};
    const wear = ledgerNumber(details.scenario_press_wear);
    const due = ledgerNumber(details.order_due_hours);
    const tariff = ledgerText(details.tariff_tier, "auto").replace("_", "-");
    return `Demo setup · scenario wear ${wear === null ? "set" : `${Math.round(wear * 100)}%`} · ${tariff} tariff · due ${due ?? "?"}h`;
  }
  if (eventType === "shock") {
    const shock = ledgerText(payload.shock_name, ledgerText(payload.shock));
    const details = ledgerRecord(payload.details) ?? {};
    if (shock === "rush_order") {
      const pct = ledgerNumber(details.delta_pct);
      const qty = ledgerNumber(details.order_quantity);
      return `Rush order${pct === null ? " added" : ` +${pct}%`}${qty === null ? "" : ` · ${formatGroupedInt(qty)} units`}`;
    }
    if (shock === "peak_tariff") return "Peak energy tariff turned on";
    if (shock === "inject_drift") return "Drift injected into simulated press";
    if (shock === "sensor_fault") {
      return details.cleared === true
        ? "Simulated sensor fault cleared"
        : `${ledgerText(details.fault_type, "Sensor")} fault · ${displayAssetName(ledgerText(details.asset_id, "PRS1"))} ${ledgerText(details.tag, "sensor")}`;
    }
  }
  if (eventType === "approve") {
    const branch = ledgerText(payload.branch_label, "selected");
    return `Approved ${branch} plan · ${ledgerText(payload.work_order_id, "work order")}`;
  }
  if (eventType === "compile") {
    const spec = ledgerRecord(payload.spec);
    return ledgerText(spec?.source_text, "Scenario request prepared");
  }
  if (eventType === "run") {
    const count = Array.isArray(payload.branch_ids) ? payload.branch_ids.length : 0;
    return `Compared ${count || "several"} plans`;
  }
  if (eventType === "optimize") {
    const count = ledgerNumber(payload.n_trials);
    return `Searched ${count === null ? "for" : count} plan options`;
  }
  if (eventType === "recalibrate") {
    return payload.accepted === true ? "Twin calibration applied" : "No calibration applied";
  }
  if (eventType === "rollback") {
    return payload.rolled_back === true ? "Previous model settings restored" : "No earlier settings to restore";
  }
  if (eventType === "telemetry_virtual") {
    return payload.virtual_sensor_active === true ? "Virtual sensor turned on" : "Virtual sensor turned off";
  }
  return `${eventType} recorded`;
}
