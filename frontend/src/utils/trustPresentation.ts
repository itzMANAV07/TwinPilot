import type { SensorHealth } from "../types/api";

export interface TrustGuidance {
  label: string;
  headline: string;
  message: string;
}

export function getTrustGuidance(
  sensorHealth: SensorHealth | null,
  policyReason: string
): TrustGuidance {
  if (sensorHealth && !sensorHealth.healthy) {
    if (sensorHealth.missing_frames) {
      const pressTemperatureMissing = sensorHealth.reasons.some((reason) =>
        reason.toLowerCase().includes("prs1_temp_c")
      );
      return {
        label: "Needs review",
        headline: pressTemperatureMissing
          ? "Press sensor needs attention"
          : "Sensor readings are missing",
        message: pressTemperatureMissing
          ? "Press temperature readings are missing. Check the sensor feed. Approval is paused until reliable readings return."
          : "Some factory sensor readings are missing. Check the sensor feed before approving.",
      };
    }
    if (sensorHealth.is_stale) {
      return {
        label: "Needs review",
        headline: "Live readings have stopped",
        message: "Reconnect the sensor feed. Approval is paused until fresh readings return.",
      };
    }
    if (sensorHealth.stuck) {
      return {
        label: "Needs review",
        headline: "A sensor reading is not changing",
        message: "Check the sensor before relying on this forecast or approving a plan.",
      };
    }
    if (sensorHealth.out_of_range || sensorHealth.spike_detected) {
      return {
        label: "Needs review",
        headline: "A sensor reading looks unusual",
        message: "Check the sensor before relying on this forecast or approving a plan.",
      };
    }
  }

  const reason = policyReason.toLowerCase();
  if (reason.includes("residual health")) {
    return {
      label: "Needs review",
      headline: "Factory readings and forecasts do not line up",
      message: "Check the sensors and model before approving a plan.",
    };
  }
  if (reason.includes("envelope coverage")) {
    return {
      label: "Needs review",
      headline: "This plan is outside the checked range",
      message: "Review another plan before approving.",
    };
  }

  return {
    label: "Needs review",
    headline: "Checks need attention",
    message: "Review the plan and safety checks before approving.",
  };
}
