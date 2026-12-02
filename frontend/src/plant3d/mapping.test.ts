import { describe, expect, it } from "vitest";
import {
  queueToUnitCount,
  shouldPulse,
  tariffTierToColor,
  tempToColor,
  trustToRingColor,
  verdictToColor,
  wearToBarHeight,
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
});
