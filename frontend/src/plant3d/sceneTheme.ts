import type { AssetId } from "../types/api";
import type { IndicatorState } from "./mapping";
import { ASSET_DISPLAY_NAMES } from "../utils/assetNames";

/**
 * Central display-only visual theme and single-line scene configuration for the
 * dark industrial control-room 3D view. No magic theme literals belong in JSX.
 */

export const MODEL_PATHS: Record<AssetId, string> = {
  CNC1: "/models/cnc1.glb",
  PRS1: "/models/prs1.glb",
  CNV1: "/models/cnv1.glb",
  CHL1: "/models/chl1.glb",
};

/** Validated Step 15 GLBs are 1:1 metre scale with Y-up and fronts facing +Z. */
export const UNIFORM_MODEL_SCALE = 1.0;
export const MODEL_FRONT_ROTATION_Y = 0;

export const SCENE_THEME = {
  background: "#18262e",
  fogColor: "#18262e",
  fogNear: 36,
  fogFar: 72,
  floorColor: "#23333d",
  floorSize: [40, 28] as const,
  gridPrimary: "#3f6a77",
  gridSecondary: "#2d444f",
  gridSize: 36,
  gridDivisions: 36,
  lights: {
    hemisphere: {
      sky: "#e6f4f8",
      ground: "#2a3942",
      intensity: 2.55,
    },
    key: {
      color: "#ffffff",
      intensity: 3.65,
      position: [10, 14, 14] as const,
    },
    rim: {
      color: "#8be0eb",
      intensity: 2.35,
      position: [-11, 7, -12] as const,
    },
  },
  materials: {
    bodySteel: {
      color: "#4e5c61",
      hotColor: "#c0392b",
      roughness: 0.56,
      metalness: 0.36,
    },
    darkBase: {
      color: "#26343a",
      roughness: 0.62,
      metalness: 0.28,
    },
    brightMetal: {
      color: "#8fa3ab",
      roughness: 0.3,
      metalness: 0.52,
    },
    glassDark: {
      color: "#1a2630",
      emissive: "#0f2933",
      emissiveIntensity: 0.22,
      roughness: 0.24,
      metalness: 0.18,
    },
    accentAmber: {
      color: "#d9822b",
      roughness: 0.62,
      metalness: 0.18,
    },
    indicatorBase: {
      color: "#e34b3f",
      roughness: 0.45,
      metalness: 0.18,
    },
  },
  utility: {
    trayBase: "#1e2c33",
    trayRail: "#405660",
    unitBox: "#55adc9",
    unitBoxEmissive: "#164e63",
    flowGuide: "#4dc0aa",
    pipeCoolant: "#38bdf8",
    pipeCoolantOff: "#3b4c54",
    forkPlatform: "#203038",
    forkScale: 0.6,
    hoverOutline: "#e2f1f5",
    selectHighlight: "#ffffff",
    ghostOpacity: 0.52,
    ghostSelectedOpacity: 0.78,
  },
  indicators: {
    normal: "#1f8a5b",
    warm: "#9a6b00",
    hot: "#c0392b",
    fault: "#ef4444",
  } satisfies Record<IndicatorState, string>,
  camera: {
    fov: 28,
    near: 0.1,
    far: 120,
    elevationDeg: 26,
    azimuthDeg: -15,
    fitMarginRatio: 0.06,
    azimuthLimitDeltaRad: Math.PI,
    minPolarAngle: (55 * Math.PI) / 180,
    maxPolarAngle: (80 * Math.PI) / 180,
    defaultPosition: [-6.1, 10.6, 22.8] as const,
    defaultTarget: [0, 1.45, -0.45] as const,
    minDistance: 8.5,
    maxDistance: 38,
    easeSpeed: 6,
  },
  motion: {
    maxRenderFps: 30,
    autoRotateIdleMs: 4500,
    autoRotateSweepRad: Math.PI * 2,
    autoRotateSweepFreqRadPerS: 0.24,
    frameStaleMs: 2500,
    prsStrokeMeters: 0.38,
    cncSpindleBaseRadPerS: 7.5,
    chlFanBaseRadPerS: 6.2,
    cnvBeltCubesCount: 6,
    cnvBeltBaseSpeedMps: 1.15,
    floorGuideZ: 1.38,
    coolantPipeZ1: -1.32,
    coolantPipeZ2: -1.48,
  },
  gl: {
    antialias: true,
    dpr: [1, 1.25] as [number, number],
  },
} as const;

export interface AssetIdentityMeta {
  id: AssetId;
  displayName: string;
  color: string;
  roleText: string;
  labelPaddingAboveBox: number;
  inspectDistanceOffset: readonly [number, number, number];
}

/**
 * Display identity & camera offset hints per asset (world X centers are ALWAYS
 * computed from actual Box3 bounds at runtime, never hard-coded).
 */
export const ASSET_IDENTITY: Record<AssetId, AssetIdentityMeta> = {
  CNC1: {
    id: "CNC1",
    displayName: ASSET_DISPLAY_NAMES.CNC1,
    color: "#4fa5c1",
    roleText: "Cutting station",
    labelPaddingAboveBox: 0.35,
    inspectDistanceOffset: [-1.4, 3.8, 8.6],
  },
  PRS1: {
    id: "PRS1",
    displayName: ASSET_DISPLAY_NAMES.PRS1,
    color: "#9b7bd1",
    roleText: "Forming station · Bottleneck",
    labelPaddingAboveBox: 0.35,
    inspectDistanceOffset: [-1.5, 4.1, 9.2],
  },
  CNV1: {
    id: "CNV1",
    displayName: ASSET_DISPLAY_NAMES.CNV1,
    color: "#4dc0aa",
    roleText: "Part transfer",
    labelPaddingAboveBox: 0.42,
    inspectDistanceOffset: [-1.4, 3.2, 8.2],
  },
  CHL1: {
    id: "CHL1",
    displayName: ASSET_DISPLAY_NAMES.CHL1,
    color: "#668bd0",
    roleText: "Cooling unit",
    labelPaddingAboveBox: 0.35,
    inspectDistanceOffset: [-1.4, 3.5, 8.4],
  },
};

export const ASSET_ORDER: readonly AssetId[] = [
  "CNC1",
  "PRS1",
  "CNV1",
  "CHL1",
] as const;

export const LINE_STAGE_LAYOUT = {
  bayGapM: 1.6,
  utilityGapM: 1.2,
  tariffStripZ: 1.95,
  tariffStripHeight: 0.06,
  tariffStripDepth: 0.34,
  trustRingPaddingX: 1.15,
  trustRingPaddingZ: 1.55,
  trustRingTubeRadius: 0.055,
  forkPlatformPosition: [3.6, 0, -5.75] as const,
  forkPlatformSize: [10.8, 0.16, 2.3] as const,
  forkSpacing: 3.6,
} as const;
