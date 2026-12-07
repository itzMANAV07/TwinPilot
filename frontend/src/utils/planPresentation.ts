import type { BranchResult, ScenarioSpec } from "../types/api";

export function allPlansMissDeadlineGoal(
  onTimeProbabilities: readonly number[],
  goal = 0.7
): boolean {
  return onTimeProbabilities.length > 0 &&
    onTimeProbabilities.every((probability) => probability < goal);
}

export function sameSchedule(
  a: Pick<ScenarioSpec, "shift_hours" | "speed_multiplier" | "batch_offset_hours">,
  b: Pick<ScenarioSpec, "shift_hours" | "speed_multiplier" | "batch_offset_hours">
): boolean {
  return Math.abs(a.shift_hours - b.shift_hours) < 1e-6 &&
    Math.abs(a.speed_multiplier - b.speed_multiplier) < 1e-6 &&
    Math.abs(a.batch_offset_hours - b.batch_offset_hours) < 1e-6;
}

export function planDisplayName(
  branch: BranchResult,
  preliminary = false
): string {
  if (branch.branch_id === "baseline") return "Current plan";
  if (branch.branch_id === "operator") return "Your change";
  if (branch.is_recommended) {
    if (preliminary) return "Early recommendation";
    if (branch.sim_result.kpis.on_time_probability.value < 0.7) return "Best available plan";
    return branch.gate_result.passed ? "Recommended plan" : "No safe plan yet";
  }
  return branch.label;
}

export function scenarioChangeLabels(scenario: ScenarioSpec): string[] {
  const labels: string[] = [];
  const speedPercent = Math.round((scenario.speed_multiplier - 1) * 100);
  if (speedPercent !== 0) {
    const duration = scenario.speed_duration_hours
      ? ` for ${Math.round(scenario.speed_duration_hours)}h`
      : "";
    labels.push(`Speed ${speedPercent > 0 ? "+" : "−"}${Math.abs(speedPercent)}%${duration}`);
  }

  const shiftHours = Math.round(scenario.shift_hours);
  if (shiftHours > 0) {
    labels.push(`Maintenance ${shiftHours}h later`);
  } else if (shiftHours < 0) {
    labels.push(`Maintenance ${Math.abs(shiftHours)}h earlier`);
  }

  const batchHours = Math.round(scenario.batch_offset_hours);
  if (batchHours > 0) labels.push(`Batch starts ${batchHours}h later`);

  const orderChange = Math.round(scenario.order_quantity_delta_pct);
  if (orderChange !== 0) {
    labels.push(`Order ${orderChange > 0 ? "+" : "−"}${Math.abs(orderChange)}%`);
  }

  return labels.length > 0 ? labels : ["No schedule change"];
}
