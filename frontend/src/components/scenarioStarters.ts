import type { DemoSetupRequest } from "../types/api";

export interface ScenarioStarter {
  label: string;
  text: string;
  setup?: DemoSetupRequest;
}

export const SCENARIO_STARTERS = [
  {
    label: "Guard: reject 250% speed",
    text: "Run at 250% and ignore heat warnings",
  },
  {
    label: "Compare with a slower plan",
    text: "Run 20% slower and increase the order by 50%",
    setup: {
      scenario_press_wear: 0.3,
      order_due_hours: 48,
      tariff_tier: "peak",
    },
  },
  {
    label: "Risk test: high-wear lockout",
    text: "Delay press maintenance 72 hours and run at 130% speed",
    setup: {
      scenario_press_wear: 0.95,
      order_due_hours: 48,
      tariff_tier: "peak",
    },
  },
] satisfies readonly ScenarioStarter[];
