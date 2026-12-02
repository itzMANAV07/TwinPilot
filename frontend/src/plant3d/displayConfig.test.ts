import { describe, expect, it } from "vitest";
import type { GateResult } from "../types/api";
import {
  BUFFER_CNC_TO_PRS_CAPACITY,
  BUFFER_PRS_TO_CNV_CAPACITY,
  TEMP_LIMIT_C_MIRROR,
  resolveTemperatureLimitC,
} from "./displayConfig";

async function readBackendConfigText(): Promise<string> {
  const fsSpecifier = "node:fs";
  const fsMod = (await import(/* @vite-ignore */ fsSpecifier)) as {
    readFileSync: (fileUrl: URL, encoding: string) => string;
  };
  const configUrl = new URL("../../../backend/config.py", import.meta.url);
  return fsMod.readFileSync(configUrl, "utf8");
}

describe("displayConfig read-only mirror parity with backend/config.py", () => {
  it("matches TEMP_LIMIT_C in backend/config.py and fails loudly if unparseable", async () => {
    const raw = await readBackendConfigText();
    const match = raw.match(
      /^TEMP_LIMIT_C\s*(?::\s*float)?\s*=\s*([0-9]+(?:\.[0-9]+)?)/m
    );
    if (!match) {
      throw new Error(
        "Unable to parse TEMP_LIMIT_C from backend/config.py; mirror check cannot verify parity."
      );
    }
    const backendTempLimit = Number(match[1]);
    expect(Number.isFinite(backendTempLimit)).toBe(true);
    expect(TEMP_LIMIT_C_MIRROR).toBe(backendTempLimit);
  });

  it("matches BUFFER_CAPACITY_UNITS from schemas.json with backend/config.py", async () => {
    const raw = await readBackendConfigText();
    const match = raw.match(
      /^BUFFER_CAPACITY_UNITS\s*(?::\s*int)?\s*=\s*([0-9]+)/m
    );
    if (!match) {
      throw new Error(
        "Unable to parse BUFFER_CAPACITY_UNITS from backend/config.py."
      );
    }
    const backendCap = Number(match[1]);
    expect(BUFFER_CNC_TO_PRS_CAPACITY).toBe(backendCap);
    expect(BUFFER_PRS_TO_CNV_CAPACITY).toBe(backendCap);
  });

  it("overrides the temperature mirror whenever live GateResult supplies prs1_steady_state_temp", () => {
    expect(resolveTemperatureLimitC(null)).toBe(TEMP_LIMIT_C_MIRROR);

    const sampleGate: GateResult = {
      passed: true,
      status: "green",
      rules_checked: [
        {
          rule_id: "prs1_steady_state_temp",
          description: "Steady state temp",
          passed: true,
          blocking: true,
          borderline: false,
          value: 78.4,
          threshold: 95.5,
          message: "PASS",
        },
      ],
      violations: [],
      borderline_rules: [],
    };
    expect(resolveTemperatureLimitC(sampleGate)).toBe(95.5);
  });
});
