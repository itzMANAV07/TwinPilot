import { useEffect, useRef, useState } from "react";

export interface FpsGuardOptions {
  active: boolean;
  canvasCreated: boolean;
  warmupMs?: number;
  minFps?: number;
  sustainedMs?: number;
  onLowFps: (measuredFps: number) => void;
}

export interface FpsSampleOutcome {
  sampled: boolean;
  fps: number | null;
  triggered: boolean;
}

/**
 * Deterministic frame-window tracker for the 3D FPS safety guard.
 * Ignores all samples until `markReady()` is called after Canvas creation
 * plus `warmupMs` elapsed.
 */
export class FpsGuardEvaluator {
  private readonly minFps: number;
  private readonly sustainedMs: number;
  private readonly sampleIntervalMs: number;
  private ready = false;
  private triggered = false;
  private windowStartMs = 0;
  private frameCount = 0;
  private lowSinceMs: number | null = null;

  constructor(
    minFps = 20,
    sustainedMs = 3000,
    sampleIntervalMs = 500
  ) {
    this.minFps = minFps;
    this.sustainedMs = sustainedMs;
    this.sampleIntervalMs = sampleIntervalMs;
  }

  public isReady(): boolean {
    return this.ready;
  }

  public markReady(nowMs: number): void {
    this.ready = true;
    this.triggered = false;
    this.windowStartMs = nowMs;
    this.frameCount = 0;
    this.lowSinceMs = null;
  }

  public resetWindow(nowMs: number): void {
    this.windowStartMs = nowMs;
    this.frameCount = 0;
    this.lowSinceMs = null;
  }

  public recordFrame(nowMs: number): FpsSampleOutcome {
    if (!this.ready || this.triggered) {
      return { sampled: false, fps: null, triggered: false };
    }

    this.frameCount += 1;
    const elapsed = nowMs - this.windowStartMs;
    if (elapsed < this.sampleIntervalMs) {
      return { sampled: false, fps: null, triggered: false };
    }

    const fps = elapsed > 0 ? (this.frameCount * 1000) / elapsed : this.minFps;
    if (fps < this.minFps) {
      if (this.lowSinceMs === null) {
        this.lowSinceMs = this.windowStartMs;
      }
      if (nowMs - this.lowSinceMs >= this.sustainedMs) {
        this.triggered = true;
        this.windowStartMs = nowMs;
        this.frameCount = 0;
        return { sampled: true, fps, triggered: true };
      }
    } else {
      this.lowSinceMs = null;
    }

    this.windowStartMs = nowMs;
    this.frameCount = 0;
    return { sampled: true, fps, triggered: false };
  }
}

/**
 * Monitor requestAnimationFrame cadence while 3D mode is active and visible.
 * Waits until the Canvas has been created AND `warmupMs` has elapsed before
 * counting FPS. Triggers `onLowFps` if FPS stays below `minFps` continuously
 * for `sustainedMs`.
 */
export function useFpsGuard({
  active,
  canvasCreated,
  warmupMs = 0,
  minFps = 20,
  sustainedMs = 3000,
  onLowFps,
}: FpsGuardOptions): { currentFps: number | null; warmingUp: boolean } {
  const [currentFps, setCurrentFps] = useState<number | null>(null);
  const [warmingUp, setWarmingUp] = useState(false);
  const onLowFpsRef = useRef(onLowFps);
  onLowFpsRef.current = onLowFps;

  useEffect(() => {
    if (!active || !canvasCreated || typeof window === "undefined") {
      setCurrentFps(null);
      setWarmingUp(false);
      return;
    }

    let rafId: number | null = null;
    let warmupTimerId: number | null = null;
    let cancelled = false;
    const evaluator = new FpsGuardEvaluator(minFps, sustainedMs, 500);

    const onVisibilityChange = () => {
      if (evaluator.isReady()) {
        evaluator.resetWindow(performance.now());
      }
    };
    document.addEventListener("visibilitychange", onVisibilityChange);

    const tick = (now: number) => {
      if (cancelled) return;
      if (document.visibilityState === "hidden") {
        evaluator.resetWindow(now);
        rafId = window.requestAnimationFrame(tick);
        return;
      }

      const outcome = evaluator.recordFrame(now);
      if (outcome.sampled && outcome.fps !== null) {
        setCurrentFps(outcome.fps);
      }
      if (outcome.triggered && outcome.fps !== null) {
        onLowFpsRef.current(outcome.fps);
        return;
      }

      rafId = window.requestAnimationFrame(tick);
    };

    const startSampling = () => {
      if (cancelled) return;
      setWarmingUp(false);
      evaluator.markReady(performance.now());
      rafId = window.requestAnimationFrame(tick);
    };

    if (warmupMs > 0) {
      setWarmingUp(true);
      setCurrentFps(null);
      warmupTimerId = window.setTimeout(startSampling, warmupMs);
    } else {
      startSampling();
    }

    return () => {
      cancelled = true;
      document.removeEventListener("visibilitychange", onVisibilityChange);
      if (warmupTimerId !== null) {
        window.clearTimeout(warmupTimerId);
      }
      if (rafId !== null) {
        window.cancelAnimationFrame(rafId);
      }
    };
  }, [active, canvasCreated, warmupMs, minFps, sustainedMs]);

  return { currentFps, warmingUp };
}
