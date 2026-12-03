import schemasJson from "../schemas.json";
import type { GateResult } from "../types/api";

/**
 * DISPLAY-ONLY mirror of backend/config.py `TEMP_LIMIT_C`.
 *
 * Used strictly as a visual colour scale ceiling before any compile/run returns a
 * `GateResult`. Whenever a `GateResult` with rule `prs1_steady_state_temp` is
 * available, `resolveTemperatureLimitC` overrides this mirror with the API value.
 * Never used for gate evaluation or KPI computation.
 */
export const TEMP_LIMIT_C_MIRROR = 90.0;

/**
 * DISPLAY-ONLY visual warning threshold as a fraction of buffer capacity.
 * Not a backend safety/trust rule.
 */
export const BUFFER_PULSE_THRESHOLD = 0.8;

/**
 * Maximum discrete unit box meshes rendered per buffer/conveyor segment in 3D
 * to cap geometry allocation and keep rendering lightweight.
 */
export const MAX_QUEUE_BOXES = 10;

/**
 * DISPLAY-ONLY startup warm-up delay (ms) after Canvas creation before the 3D
 * FPS safety guard begins measuring frames toward automatic 2D fallback.
 */
export const WARMUP_MS = 4000;

const rawCncPrsCap =
  schemasJson.models.TwinSnapshot.properties.buffer_cnc_to_prs.maximum;
const rawPrsCnvCap =
  schemasJson.models.TwinSnapshot.properties.buffer_prs_to_cnv.maximum;
const rawWearMin = schemasJson.models.AssetState.properties.wear.minimum;
const rawWearMax = schemasJson.models.AssetState.properties.wear.maximum;

if (typeof rawCncPrsCap !== "number" || rawCncPrsCap <= 0) {
  throw new Error(
    `Invalid buffer_cnc_to_prs.maximum in schemas.json: ${String(rawCncPrsCap)}`
  );
}
if (typeof rawPrsCnvCap !== "number" || rawPrsCnvCap <= 0) {
  throw new Error(
    `Invalid buffer_prs_to_cnv.maximum in schemas.json: ${String(rawPrsCnvCap)}`
  );
}

/** Inter-station buffer capacities read directly from frozen schemas.json. */
export const BUFFER_CNC_TO_PRS_CAPACITY: number = rawCncPrsCap;
export const BUFFER_PRS_TO_CNV_CAPACITY: number = rawPrsCnvCap;

/** Asset wear range [min, max] read directly from frozen schemas.json. */
export const WEAR_MIN: number = typeof rawWearMin === "number" ? rawWearMin : 0;
export const WEAR_MAX: number = typeof rawWearMax === "number" ? rawWearMax : 1;

/**
 * Return the active PRS1 thermal limit from live API GateResult when available,
 * falling back to the display-only mirror before any compile/run exists.
 */
export function resolveTemperatureLimitC(
  gateResult: GateResult | null | undefined
): number {
  const rule = gateResult?.rules_checked.find(
    (r) => r.rule_id === "prs1_steady_state_temp"
  );
  if (
    rule &&
    typeof rule.threshold === "number" &&
    Number.isFinite(rule.threshold) &&
    rule.threshold > 0
  ) {
    return rule.threshold;
  }
  return TEMP_LIMIT_C_MIRROR;
}
