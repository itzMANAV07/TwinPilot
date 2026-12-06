import { describe, expect, it } from "vitest";
import { allPlansMissDeadlineGoal } from "./planPresentation";

describe("deadline goal summary", () => {
  it("shows the miss message only when every shown plan is below the goal", () => {
    expect(allPlansMissDeadlineGoal([0, 0.42, 0.69])).toBe(true);
    expect(allPlansMissDeadlineGoal([0, 0.7, 0.69])).toBe(false);
  });

  it("does not claim a result when there are no plans", () => {
    expect(allPlansMissDeadlineGoal([])).toBe(false);
  });
});
