import { describe, expect, it } from "vitest";
import { allPlansMissDeadlineGoal, sameSchedule } from "./planPresentation";

describe("deadline goal summary", () => {
  it("shows the miss message only when every shown plan is below the goal", () => {
    expect(allPlansMissDeadlineGoal([0, 0.42, 0.69])).toBe(true);
    expect(allPlansMissDeadlineGoal([0, 0.7, 0.69])).toBe(false);
  });

  it("does not claim a result when there are no plans", () => {
    expect(allPlansMissDeadlineGoal([])).toBe(false);
  });
});

describe("schedule identity", () => {
  const original = { shift_hours: 36, speed_multiplier: 1.15, batch_offset_hours: 6 };

  it("recognizes identical schedules even when simulation IDs differ", () => {
    expect(sameSchedule(original, { ...original })).toBe(true);
  });

  it("does not merge schedules with a meaningful lever change", () => {
    expect(sameSchedule(original, { ...original, shift_hours: 48 })).toBe(false);
  });
});
