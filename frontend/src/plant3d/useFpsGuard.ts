import { useEffect, useRef, useState } from "react";

export interface FpsGuardOptions {
  active: boolean;
  minFps?: number;
  sustainedMs?: number;
  onLowFps: (measuredFps: number) => void;
}

/**
 * Monitor requestAnimationFrame cadence while 3D mode is active and visible.
 * Triggers `onLowFps` if FPS stays below `minFps` continuously for `sustainedMs`.
 */
export function useFpsGuard({
  active,
  minFps = 20,
  sustainedMs = 3000,
  onLowFps,
}: FpsGuardOptions): { currentFps: number | null } {
  const [currentFps, setCurrentFps] = useState<number | null>(null);
  const onLowFpsRef = useRef(onLowFps);
  onLowFpsRef.current = onLowFps;

  useEffect(() => {
    if (!active || typeof window === "undefined") {
      setCurrentFps(null);
      return;
    }

    let rafId: number | null = null;
    let cancelled = false;
    let triggered = false;
    let windowStartMs = performance.now();
    let frameCount = 0;
    let lowSinceMs: number | null = null;

    const resetTimers = () => {
      windowStartMs = performance.now();
      frameCount = 0;
      lowSinceMs = null;
    };

    const onVisibilityChange = () => {
      resetTimers();
    };
    document.addEventListener("visibilitychange", onVisibilityChange);

    const sampleIntervalMs = 500;

    const tick = (now: number) => {
      if (cancelled || triggered) return;
      if (document.visibilityState === "hidden") {
        resetTimers();
        rafId = window.requestAnimationFrame(tick);
        return;
      }

      frameCount += 1;
      const elapsed = now - windowStartMs;
      if (elapsed >= sampleIntervalMs) {
        const fps = (frameCount * 1000) / elapsed;
        setCurrentFps(fps);
        if (fps < minFps) {
          if (lowSinceMs === null) {
            lowSinceMs = windowStartMs;
          }
          if (now - lowSinceMs >= sustainedMs) {
            triggered = true;
            onLowFpsRef.current(fps);
            return;
          }
        } else {
          lowSinceMs = null;
        }
        windowStartMs = now;
        frameCount = 0;
      }

      rafId = window.requestAnimationFrame(tick);
    };

    rafId = window.requestAnimationFrame(tick);

    return () => {
      cancelled = true;
      document.removeEventListener("visibilitychange", onVisibilityChange);
      if (rafId !== null) {
        window.cancelAnimationFrame(rafId);
      }
    };
  }, [active, minFps, sustainedMs]);

  return { currentFps };
}
