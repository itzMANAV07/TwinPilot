/**
 * Pure, framework-free visual mapping helpers for the optional 3D plant view.
 * No React or Three.js imports allowed here; every domain limit/capacity is
 * passed explicitly by the caller.
 */

const COOL_BLUE_RGB: readonly [number, number, number] = [37, 99, 235]; // #2563eb
const NOMINAL_AMBER_RGB: readonly [number, number, number] = [154, 107, 0]; // #9a6b00
const HOT_RED_RGB: readonly [number, number, number] = [192, 57, 43]; // #c0392b
const FAULT_SLATE_HEX = "#64748b";

const TRUST_RING_COLORS: Record<string, string> = {
  pass: "#1f8a5b",
  warn: "#9a6b00",
  block: "#c0392b",
};

const VERDICT_COLORS: Record<string, string> = {
  pass: "#1f8a5b",
  green: "#1f8a5b",
  warning: "#9a6b00",
  warn: "#9a6b00",
  amber: "#9a6b00",
  blocked: "#c0392b",
  block: "#c0392b",
  red: "#c0392b",
};

const TARIFF_TIER_COLORS: Record<string, string> = {
  off_peak: "#1f8a5b",
  "off-peak": "#1f8a5b",
  mid: "#9a6b00",
  peak: "#c0392b",
};

function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0;
  if (value <= 0) return 0;
  if (value >= 1) return 1;
  return value;
}

function rgbToHex(r: number, g: number, b: number): string {
  const toByteHex = (channel: number) =>
    Math.round(Math.min(255, Math.max(0, channel)))
      .toString(16)
      .padStart(2, "0");
  return `#${toByteHex(r)}${toByteHex(g)}${toByteHex(b)}`;
}

function lerpRgb(
  a: readonly [number, number, number],
  b: readonly [number, number, number],
  t: number
): string {
  const clamped = clamp01(t);
  return rgbToHex(
    a[0] + (b[0] - a[0]) * clamped,
    a[1] + (b[1] - a[1]) * clamped,
    a[2] + (b[2] - a[2]) * clamped
  );
}

/**
 * Map a temperature reading against `limit` from cool blue (cold) to hot red (at/above limit).
 */
export function tempToColor(
  temp: number | null | undefined,
  limit: number
): string {
  if (temp === null || temp === undefined || !Number.isFinite(temp)) {
    return FAULT_SLATE_HEX;
  }
  if (!Number.isFinite(limit) || limit <= 0) {
    return rgbToHex(...HOT_RED_RGB);
  }
  const coldFloor = limit * 0.25;
  const span = limit - coldFloor;
  const ratio = span > 0 ? clamp01((temp - coldFloor) / span) : 1;
  if (ratio <= 0.5) {
    return lerpRgb(COOL_BLUE_RGB, NOMINAL_AMBER_RGB, ratio * 2);
  }
  return lerpRgb(NOMINAL_AMBER_RGB, HOT_RED_RGB, (ratio - 0.5) * 2);
}

/**
 * Map a buffer/queue length to an integer box count capped at `maxBoxes`.
 */
export function queueToUnitCount(
  queue: number,
  capacity: number,
  maxBoxes: number
): number {
  if (
    !Number.isFinite(queue) ||
    !Number.isFinite(capacity) ||
    !Number.isFinite(maxBoxes) ||
    capacity <= 0 ||
    maxBoxes <= 0 ||
    queue <= 0
  ) {
    return 0;
  }
  const capBoxes = Math.max(0, Math.floor(maxBoxes));
  const ratio = clamp01(queue / capacity);
  return Math.round(ratio * capBoxes);
}

/**
 * Map overall trust status (`Pass`, `Warn`, `Block`) to a floor ring hex colour.
 */
export function trustToRingColor(status: string): string {
  return TRUST_RING_COLORS[status.trim().toLowerCase()] ?? FAULT_SLATE_HEX;
}

/**
 * Map gate verdict (`pass`/`green`, `warning`/`amber`, `blocked`/`red`) to hex.
 */
export function verdictToColor(verdict: string): string {
  return VERDICT_COLORS[verdict.trim().toLowerCase()] ?? FAULT_SLATE_HEX;
}

/**
 * Map electricity tariff tier (`off_peak`, `mid`, `peak`) to a floor strip hex colour.
 */
export function tariffTierToColor(tier: string): string {
  return TARIFF_TIER_COLORS[tier.trim().toLowerCase()] ?? FAULT_SLATE_HEX;
}

/**
 * Scale wear index into `[0, 1]` for indicator bar height.
 */
export function wearToBarHeight(
  wear: number,
  wearMin = 0,
  wearMax = 1
): number {
  if (
    !Number.isFinite(wear) ||
    !Number.isFinite(wearMin) ||
    !Number.isFinite(wearMax) ||
    wearMax <= wearMin
  ) {
    return 0;
  }
  return clamp01((wear - wearMin) / (wearMax - wearMin));
}

/**
 * Return true when `bufferLevel / capacity >= threshold`.
 */
export function shouldPulse(
  bufferLevel: number,
  capacity: number,
  threshold: number
): boolean {
  if (
    !Number.isFinite(bufferLevel) ||
    !Number.isFinite(capacity) ||
    !Number.isFinite(threshold) ||
    capacity <= 0 ||
    bufferLevel < 0 ||
    threshold < 0
  ) {
    return false;
  }
  return bufferLevel / capacity >= threshold - 1e-12;
}

export type IndicatorState = "normal" | "warm" | "hot" | "fault";

export interface StructureHeatStyle {
  colorHex: string;
  emissiveHex: string;
  emissiveIntensity: number;
  heatRatio: number;
}

export interface TelemetryPulsePacket {
  id: number;
  source: [number, number, number];
  startedAtMs: number;
  colorHex: string;
}

function parseHexRgb(hex: string): [number, number, number] {
  const clean = hex.trim().replace(/^#/, "");
  if (clean.length !== 6) {
    return [78, 92, 97];
  }
  const r = Number.parseInt(clean.slice(0, 2), 16);
  const g = Number.parseInt(clean.slice(2, 4), 16);
  const b = Number.parseInt(clean.slice(4, 6), 16);
  if (!Number.isFinite(r) || !Number.isFinite(g) || !Number.isFinite(b)) {
    return [78, 92, 97];
  }
  return [r, g, b];
}

/**
 * Blend two `#rrggbb` hex colors with `weightA` in [0, 1] assigned to `hexA`.
 */
export function blendHexColors(
  hexA: string,
  hexB: string,
  weightA: number
): string {
  const a = parseHexRgb(hexA);
  const b = parseHexRgb(hexB);
  const w = clamp01(weightA);
  const inv = 1 - w;
  return rgbToHex(
    a[0] * w + b[0] * inv,
    a[1] * w + b[1] * inv,
    a[2] * w + b[2] * inv
  );
}

/**
 * Compute clamped heat ratio (`received temperature / limit`) in [0, 1].
 */
export function computeHeatRatio(
  temp: number | null | undefined,
  limit: number
): number {
  if (
    temp === null ||
    temp === undefined ||
    !Number.isFinite(temp) ||
    !Number.isFinite(limit) ||
    limit <= 0
  ) {
    return 0;
  }
  return clamp01(temp / limit);
}

/**
 * Blend 45% tempToColor with 55% base steel and scale emissive glow by heatRatio.
 */
export function computeStructureHeatStyle(
  temp: number | null | undefined,
  limit: number,
  baseSteelHex: string
): StructureHeatStyle {
  const tempColor = tempToColor(temp, limit);
  const heatRatio = computeHeatRatio(temp, limit);
  const colorHex = blendHexColors(tempColor, baseSteelHex, 0.45);
  const emissiveIntensity =
    temp === null || temp === undefined || !Number.isFinite(temp)
      ? 0.05
      : 0.05 + 0.25 * heatRatio;
  return {
    colorHex,
    emissiveHex: tempColor,
    emissiveIntensity,
    heatRatio,
  };
}

/**
 * Map live machine temperature vs limit and fault flag to an indicator state.
 */
export function classifyIndicatorState(
  temp: number | null | undefined,
  limit: number,
  hasFault: boolean
): IndicatorState {
  if (hasFault || temp === null || temp === undefined || !Number.isFinite(temp)) {
    return "fault";
  }
  const ratio = !Number.isFinite(limit) || limit <= 0 ? 1 : temp / limit;
  if (ratio >= 0.9) return "hot";
  if (ratio >= 0.75) return "warm";
  return "normal";
}

/**
 * Compute conveyor belt speed multiplier; stops (`0`) when no fresh frame exists.
 */
export function computeBeltSpeed(
  rpmMultiplier: number | null | undefined,
  hasFrame: boolean
): number {
  if (
    !hasFrame ||
    rpmMultiplier === null ||
    rpmMultiplier === undefined ||
    !Number.isFinite(rpmMultiplier) ||
    rpmMultiplier <= 0
  ) {
    return 0;
  }
  return rpmMultiplier;
}

/**
 * Append a telemetry pulse packet into a fixed-capacity list capped at `maxLive`.
 */
export function enqueuePulsePacket(
  current: readonly TelemetryPulsePacket[],
  nextPacket: TelemetryPulsePacket,
  maxLive: number
): TelemetryPulsePacket[] {
  if (!Number.isFinite(maxLive) || maxLive <= 0) {
    return [];
  }
  const cap = Math.floor(maxLive);
  const combined = [...current, nextPacket];
  return combined.length > cap ? combined.slice(combined.length - cap) : combined;
}

export type MachineOperationalState = "running" | "idle" | "down" | "no_data";
export type IndicatorLightKey = "green" | "yellow" | "red" | "dim";

const INDICATOR_LIGHT_HEX: Record<IndicatorLightKey, string> = {
  green: "#22c55e",
  yellow: "#eab308",
  red: "#ef4444",
  dim: "#334155",
};

/**
 * Derive operational indicator state strictly from received telemetry & snapshot state.
 */
export function deriveMachineOperationalState(params: {
  hasFrame: boolean;
  rpmMultiplier?: number | null;
  temperature?: number | null;
  vibration?: number | null;
  powerKw?: number | null;
  snapshotRunning?: boolean;
  underMaintenance?: boolean;
  underRepair?: boolean;
  hasFault?: boolean;
  isChiller?: boolean;
  chillerOn?: boolean;
}): MachineOperationalState {
  const {
    hasFrame,
    rpmMultiplier,
    temperature,
    vibration,
    powerKw,
    snapshotRunning,
    underMaintenance,
    underRepair,
    hasFault,
    isChiller,
    chillerOn,
  } = params;

  if (!hasFrame) {
    return "no_data";
  }
  const missingTag =
    temperature === null || vibration === null || powerKw === null;
  if (hasFault || underRepair || missingTag) {
    return "down";
  }
  if (isChiller) {
    return chillerOn === false ? "idle" : "running";
  }
  if (
    underMaintenance ||
    rpmMultiplier === null ||
    rpmMultiplier === undefined ||
    !Number.isFinite(rpmMultiplier) ||
    rpmMultiplier <= 0 ||
    snapshotRunning === false
  ) {
    return "idle";
  }
  return "running";
}

/**
 * Map operational state to semantic indicator light colour (`green`, `yellow`, `red`, `dim`).
 */
export function statusToIndicatorColor(status: MachineOperationalState): {
  light: IndicatorLightKey;
  colorHex: string;
} {
  if (status === "running") {
    return { light: "green", colorHex: INDICATOR_LIGHT_HEX.green };
  }
  if (status === "idle") {
    return { light: "yellow", colorHex: INDICATOR_LIGHT_HEX.yellow };
  }
  if (status === "down") {
    return { light: "red", colorHex: INDICATOR_LIGHT_HEX.red };
  }
  return { light: "dim", colorHex: INDICATOR_LIGHT_HEX.dim };
}

export interface BodySteelTintStyle {
  colorHex: string;
  heatRatio: number;
  tinted: boolean;
}

/**
 * Ramp only `body_steel` from base steel `#4e5c61` toward hot `#c0392b`
 * against API `limit`. Returns untinted base steel when temperature is absent.
 */
export function tempToBodySteelTint(
  temp: number | null | undefined,
  limit: number,
  baseSteelHex = "#4e5c61",
  hotRedHex = "#c0392b"
): BodySteelTintStyle {
  if (
    temp === null ||
    temp === undefined ||
    !Number.isFinite(temp) ||
    !Number.isFinite(limit) ||
    limit <= 0
  ) {
    return { colorHex: baseSteelHex, heatRatio: 0, tinted: false };
  }
  const ambientFloor = limit * 0.5;
  const span = limit - ambientFloor;
  const ratio = span > 0 ? clamp01((temp - ambientFloor) / span) : 1;
  return {
    colorHex: blendHexColors(hotRedHex, baseSteelHex, ratio),
    heatRatio: ratio,
    tinted: true,
  };
}

