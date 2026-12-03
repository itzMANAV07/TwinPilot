import { describe, expect, it } from "vitest";
import {
  classifyIndicatorState,
  computeBeltSpeed,
  computeHeatRatio,
  computeStructureHeatStyle,
  deriveMachineOperationalState,
  enqueuePulsePacket,
  queueToUnitCount,
  shouldPulse,
  statusToIndicatorColor,
  tariffTierToColor,
  tempToBodySteelTint,
  tempToColor,
  trustToRingColor,
  verdictToColor,
  wearToBarHeight,
  type TelemetryPulsePacket,
} from "./mapping";

function parseHexRgb(hex: string): { r: number; g: number; b: number } {
  expect(hex).toMatch(/^#[0-9a-f]{6}$/i);
  return {
    r: parseInt(hex.slice(1, 3), 16),
    g: parseInt(hex.slice(3, 5), 16),
    b: parseInt(hex.slice(5, 7), 16),
  };
}

describe("plant3d pure visual mapping", () => {
  it("maps tempToColor from cool blue to hot red and clamps above limit", () => {
    const limit = 90;
    const coldHex = tempToColor(20, limit);
    const nominalHex = tempToColor(56.25, limit);
    const atLimitHex = tempToColor(90, limit);
    const aboveLimitHex = tempToColor(125, limit);

    const coldRgb = parseHexRgb(coldHex);
    const nominalRgb = parseHexRgb(nominalHex);
    const atLimitRgb = parseHexRgb(atLimitHex);

    expect(coldRgb.b).toBeGreaterThan(coldRgb.r);
    expect(nominalHex).not.toBe(coldHex);
    expect(nominalHex).not.toBe(atLimitHex);
    expect(nominalRgb.r).toBeGreaterThan(coldRgb.r);
    expect(atLimitRgb.r).toBeGreaterThan(atLimitRgb.b);
    expect(aboveLimitHex).toBe(atLimitHex);
    expect(tempToColor(null, limit)).toMatch(/^#[0-9a-f]{6}$/i);
  });

  it("maps queueToUnitCount for zero, full, and above capacity", () => {
    const capacity = 20;
    const maxBoxes = 10;

    expect(queueToUnitCount(0, capacity, maxBoxes)).toBe(0);
    expect(queueToUnitCount(-3, capacity, maxBoxes)).toBe(0);
    expect(queueToUnitCount(10, capacity, maxBoxes)).toBe(5);
    expect(queueToUnitCount(capacity, capacity, maxBoxes)).toBe(maxBoxes);
    expect(queueToUnitCount(35, capacity, maxBoxes)).toBe(maxBoxes);
    expect(Number.isInteger(queueToUnitCount(7, capacity, maxBoxes))).toBe(true);
  });

  it("maps trustToRingColor distinctly for Pass, Warn, and Block", () => {
    const passColor = trustToRingColor("Pass");
    const warnColor = trustToRingColor("Warn");
    const blockColor = trustToRingColor("Block");

    expect(passColor).not.toBe(warnColor);
    expect(warnColor).not.toBe(blockColor);
    expect(passColor).not.toBe(blockColor);
    expect(parseHexRgb(passColor).g).toBeGreaterThan(parseHexRgb(passColor).r);
    expect(parseHexRgb(blockColor).r).toBeGreaterThan(parseHexRgb(blockColor).g);
  });

  it("maps verdictToColor for pass, warning, and blocked", () => {
    const passColor = verdictToColor("pass");
    const warnColor = verdictToColor("warning");
    const blockedColor = verdictToColor("blocked");

    expect(passColor).toBe(verdictToColor("green"));
    expect(warnColor).toBe(verdictToColor("amber"));
    expect(blockedColor).toBe(verdictToColor("red"));
    expect(new Set([passColor, warnColor, blockedColor]).size).toBe(3);
  });

  it("maps tariffTierToColor distinctly for off_peak, mid, and peak", () => {
    const offPeak = tariffTierToColor("off_peak");
    const mid = tariffTierToColor("mid");
    const peak = tariffTierToColor("peak");

    expect(new Set([offPeak, mid, peak]).size).toBe(3);
    expect(parseHexRgb(offPeak).g).toBeGreaterThan(parseHexRgb(offPeak).r);
    expect(parseHexRgb(peak).r).toBeGreaterThan(parseHexRgb(peak).g);
  });

  it("evaluates shouldPulse accurately at 79, 80, and 100 percent", () => {
    const capacity = 100;
    const threshold = 0.8;

    expect(shouldPulse(79, capacity, threshold)).toBe(false);
    expect(shouldPulse(80, capacity, threshold)).toBe(true);
    expect(shouldPulse(100, capacity, threshold)).toBe(true);
    expect(shouldPulse(15, 20, threshold)).toBe(false);
    expect(shouldPulse(16, 20, threshold)).toBe(true);
  });

  it("scales wearToBarHeight across [0, 1]", () => {
    expect(wearToBarHeight(0)).toBe(0);
    expect(wearToBarHeight(0.5)).toBe(0.5);
    expect(wearToBarHeight(1)).toBe(1);
    expect(wearToBarHeight(-0.2)).toBe(0);
    expect(wearToBarHeight(1.7)).toBe(1);
  });

  it("computes 45/55 structure heat blend and emissive glow from temperature over limit", () => {
    const baseSteel = "#4e5c61";
    const cold = computeStructureHeatStyle(30, 90, baseSteel);
    const hot = computeStructureHeatStyle(90, 90, baseSteel);
    const missing = computeStructureHeatStyle(null, 90, baseSteel);

    expect(computeHeatRatio(45, 90)).toBeCloseTo(0.5, 4);
    expect(computeHeatRatio(120, 90)).toBe(1);
    expect(computeHeatRatio(null, 90)).toBe(0);

    expect(cold.heatRatio).toBeCloseTo(30 / 90, 4);
    expect(cold.emissiveIntensity).toBeCloseTo(0.05 + 0.25 * (30 / 90), 4);
    expect(hot.heatRatio).toBe(1);
    expect(hot.emissiveIntensity).toBeCloseTo(0.3, 4);
    expect(parseHexRgb(hot.colorHex).r).toBeGreaterThan(parseHexRgb(baseSteel).r);
    expect(parseHexRgb(hot.colorHex).r).toBeLessThan(parseHexRgb(tempToColor(90, 90)).r);
    expect(missing.emissiveIntensity).toBeCloseTo(0.05, 4);
  });

  it("maps indicator state across normal, warm, hot, and fault", () => {
    expect(classifyIndicatorState(55, 90, false)).toBe("normal");
    expect(classifyIndicatorState(72, 90, false)).toBe("warm");
    expect(classifyIndicatorState(84, 90, false)).toBe("hot");
    expect(classifyIndicatorState(55, 90, true)).toBe("fault");
    expect(classifyIndicatorState(null, 90, false)).toBe("fault");
  });

  it("computes belt speed from rpm_multiplier and stops when no frame arrives", () => {
    expect(computeBeltSpeed(1.15, true)).toBeCloseTo(1.15, 4);
    expect(computeBeltSpeed(1.15, false)).toBe(0);
    expect(computeBeltSpeed(null, true)).toBe(0);
    expect(computeBeltSpeed(0, true)).toBe(0);
  });

  it("caps live telemetry pulse pool strictly at maxLive = 8", () => {
    let pool: TelemetryPulsePacket[] = [];
    for (let i = 1; i <= 14; i += 1) {
      pool = enqueuePulsePacket(
        pool,
        { id: i, source: [0, 1, 0], startedAtMs: i * 50, colorHex: "#4fa5c1" },
        8
      );
    }
    expect(pool).toHaveLength(8);
    expect(pool[0].id).toBe(7);
    expect(pool[7].id).toBe(14);
  });

  it("derives operational state and indicator colors for running, idle, down, and no data", () => {
    const runState = deriveMachineOperationalState({
      hasFrame: true,
      rpmMultiplier: 1.0,
      temperature: 62,
      vibration: 2.1,
      powerKw: 18,
      snapshotRunning: true,
    });
    expect(runState).toBe("running");
    expect(statusToIndicatorColor(runState).light).toBe("green");

    const maintState = deriveMachineOperationalState({
      hasFrame: true,
      rpmMultiplier: 0,
      temperature: 40,
      vibration: 1.0,
      powerKw: 3,
      underMaintenance: true,
    });
    expect(maintState).toBe("idle");
    expect(statusToIndicatorColor(maintState).light).toBe("yellow");

    const downState = deriveMachineOperationalState({
      hasFrame: true,
      rpmMultiplier: 1.0,
      temperature: null,
      vibration: 2.0,
      powerKw: 15,
    });
    expect(downState).toBe("down");
    expect(statusToIndicatorColor(downState).light).toBe("red");

    const missingState = deriveMachineOperationalState({
      hasFrame: false,
    });
    expect(missingState).toBe("no_data");
    expect(statusToIndicatorColor(missingState).light).toBe("dim");
  });

  it("tints only body_steel toward #c0392b and leaves missing temperature untinted", () => {
    const baseHex = "#4e5c61";
    const hotHex = "#c0392b";

    const noTemp = tempToBodySteelTint(null, 90, baseHex, hotHex);
    expect(noTemp.tinted).toBe(false);
    expect(noTemp.colorHex).toBe(baseHex);
    expect(noTemp.heatRatio).toBe(0);

    const warm = tempToBodySteelTint(65, 90, baseHex, hotHex);
    expect(warm.tinted).toBe(true);
    expect(warm.heatRatio).toBeGreaterThan(0);
    expect(warm.heatRatio).toBeLessThan(1);

    const atLimit = tempToBodySteelTint(90, 90, baseHex, hotHex);
    expect(atLimit.heatRatio).toBe(1);
    expect(atLimit.colorHex).toBe(hotHex);
  });
});
