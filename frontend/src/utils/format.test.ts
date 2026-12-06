import { describe, expect, it } from "vitest";
import { ApiClientError } from "../api/client";
import {
  WAITING_FOR_DATA,
  formatCostWithUnit,
  formatDueRemaining,
  formatGroupedInt,
  formatHoursOneDec,
  formatProbabilityRange,
  formatSimulatedClock,
  formatWholePct,
  summarizeLedgerEntry,
  toFriendlyError,
} from "./format";

describe("format utilities", () => {
  it("returns waiting for data instead of dash placeholders when missing", () => {
    expect(formatGroupedInt(null)).toBe(WAITING_FOR_DATA);
    expect(formatGroupedInt(undefined)).toBe(WAITING_FOR_DATA);
    expect(formatHoursOneDec(NaN)).toBe(WAITING_FOR_DATA);
    expect(formatWholePct(undefined)).toBe(WAITING_FOR_DATA);
    expect(formatCostWithUnit(null)).toBe(WAITING_FOR_DATA);
    expect(formatSimulatedClock(undefined)).toBe(WAITING_FOR_DATA);
    expect(formatDueRemaining(100, undefined)).toBe(WAITING_FOR_DATA);
  });

  it("formats thousands, 1-decimal hours, 0-decimal percents, and intervals", () => {
    expect(formatGroupedInt(1250)).toContain("1");
    expect(formatHoursOneDec(5.36)).toBe("5.4 h");
    expect(formatWholePct(0.824)).toBe("82%");
    expect(
      formatProbabilityRange(
        { value: 0.82, wilson_low: 0.74, wilson_high: 0.88 },
        "on time"
      )
    ).toBe("82% on time, range 74 to 88%");
  });

  it("formats simulated clock days and due countdown", () => {
    // 480 + 380 = 860 -> Day 1, 14:20
    expect(formatSimulatedClock(860)).toBe("Day 1, 14:20");
    // 1440 + 480 = 1920 -> Day 2, 08:00
    expect(formatSimulatedClock(1920)).toBe("Day 2, 08:00");
    expect(formatDueRemaining(20, 3600)).toBe("due in 59 h 40 min");
  });

  it("sanitizes stack traces / raw JSON into friendly errors and summarizes ledger entries", () => {
    const raw = new ApiClientError(500, "INTERNAL", '{"traceback":"line 1\n    at foo"}');
    const info = toFriendlyError(raw, "Run failed.");
    expect(info.code).toBe("INTERNAL");
    expect(info.message).toBe("Run failed.");

    expect(
      summarizeLedgerEntry("approve", {
        work_order_id: "wo_123",
        branch_label: "Recommended",
        operator: "alice",
      })
    ).toBe("Approved Recommended plan · wo_123");
  });
});
