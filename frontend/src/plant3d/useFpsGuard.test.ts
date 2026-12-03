import { describe, expect, it } from "vitest";
import { WARMUP_MS } from "./displayConfig";
import { FpsGuardEvaluator } from "./useFpsGuard";

describe("useFpsGuard warm-up and low-FPS tracking", () => {
  it("defines WARMUP_MS as 4000 in displayConfig", () => {
    expect(WARMUP_MS).toBe(4000);
  });

  it("ignores all frame samples before Canvas creation and WARMUP_MS", () => {
    const guard = new FpsGuardEvaluator(20, 3000, 500);
    expect(guard.isReady()).toBe(false);

    // Simulate slow startup frames spanning 6 seconds before markReady()
    for (let t = 0; t <= 6000; t += 100) {
      const outcome = guard.recordFrame(t);
      expect(outcome.sampled).toBe(false);
      expect(outcome.triggered).toBe(false);
    }

    // Mark ready once Canvas is created + WARMUP_MS has elapsed
    guard.markReady(6000);
    expect(guard.isReady()).toBe(true);
    const earlyOutcome = guard.recordFrame(6100);
    expect(earlyOutcome.sampled).toBe(false);
    expect(earlyOutcome.triggered).toBe(false);
  });

  it("triggers fallback after WARMUP_MS only when FPS stays below 20 for 3 continuous seconds", () => {
    const guard = new FpsGuardEvaluator(20, 3000, 500);
    const readyAt = WARMUP_MS;
    guard.markReady(readyAt);

    // Feed 10 FPS (5 frames per 500ms) continuously after warm-up
    let triggeredAt: number | null = null;
    for (let windowIdx = 0; windowIdx < 10; windowIdx += 1) {
      const base = readyAt + windowIdx * 500;
      for (let f = 1; f <= 5; f += 1) {
        const res = guard.recordFrame(base + f * 100);
        if (res.triggered) {
          triggeredAt = base + f * 100;
          break;
        }
      }
      if (triggeredAt !== null) break;
    }

    // Requires >= 3000ms continuous low FPS starting from readyAt
    expect(triggeredAt).toBe(readyAt + 3000);
  });

  it("resets the low-FPS timer if frame rate recovers above 20 FPS before 3s", () => {
    const guard = new FpsGuardEvaluator(20, 3000, 500);
    const readyAt = WARMUP_MS;
    guard.markReady(readyAt);

    // 2.0s of 10 FPS (4 windows of 5 frames / 500ms) -> must not trigger yet
    for (let w = 0; w < 4; w += 1) {
      const base = readyAt + w * 500;
      for (let f = 1; f <= 5; f += 1) {
        expect(guard.recordFrame(base + f * 100).triggered).toBe(false);
      }
    }

    // One healthy window at 30 FPS (15 frames in 500ms) resets sustained low counter
    const recoveryBase = readyAt + 2000;
    for (let f = 1; f <= 15; f += 1) {
      const res = guard.recordFrame(recoveryBase + Math.round((f * 500) / 15));
      expect(res.triggered).toBe(false);
    }

    // Another 2.0s of 10 FPS must still not trigger because timer reset
    for (let w = 0; w < 4; w += 1) {
      const base = recoveryBase + 500 + w * 500;
      for (let f = 1; f <= 5; f += 1) {
        expect(guard.recordFrame(base + f * 100).triggered).toBe(false);
      }
    }
  });

  it("resets active sampling window on visibility reset", () => {
    const guard = new FpsGuardEvaluator(20, 3000, 500);
    guard.markReady(4000);

    // 2.5s of low FPS
    for (let w = 0; w < 5; w += 1) {
      const base = 4000 + w * 500;
      for (let f = 1; f <= 5; f += 1) {
        expect(guard.recordFrame(base + f * 100).triggered).toBe(false);
      }
    }

    // Tab hidden then visible clears lowSinceMs
    guard.resetWindow(6600);
    for (let f = 1; f <= 5; f += 1) {
      expect(guard.recordFrame(6600 + f * 100).triggered).toBe(false);
    }
  });
});
