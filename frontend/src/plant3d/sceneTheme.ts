import type { AssetId } from "../types/api";
import type { IndicatorState } from "./mapping";

/**
 * Central display-only visual theme and geometry layout constants for the
 * dark industrial control-room 3D view. No magic theme literals belong in JSX.
 */

export const MODEL_PATHS: Record<AssetId, string> = {
  CNC1: "/models/cnc1.glb",
  PRS1: "/models/prs1.glb",
  CNV1: "/models/cnv1.glb",
  CHL1: "/models/chl1.glb",
};

/** All four GLBs share the same metre-scale Y-up convention with front facing -Z. */
export const UNIFORM_MODEL_SCALE = 0.72;
export const MODEL_FRONT_ROTATION_Y = Math.PI;

export const SCENE_THEME = {
  background: "#142027",
  fogColor: "#142027",
  fogNear: 21,
  fogFar: 40,
  floorColor: "#172126",
  floorSize: [28, 28] as const,
  gridPrimary: "#31505a",
  gridSecondary: "#26383f",
  gridSize: 28,
  gridDivisions: 28,
  lights: {
    hemisphere: {
      sky: "#ddeef2",
      ground: "#1e262a",
      intensity: 2.2,
    },
    key: {
      color: "#ffffff",
      intensity: 2.6,
      position: [6, 10, 8] as const,
    },
    rim: {
      color: "#6eb6c4",
      intensity: 1.2,
      position: [-7, 4, -6] as const,
    },
  },
  materials: {
    // Without a cubemap envMap, keep metalness <= 0.30 so dark steel never clips to black.
    structure: {
      color: "#4e5c61",
      roughness: 0.52,
      metalness: 0.28,
    },
    dark: {
      color: "#26343a",
      roughness: 0.62,
      metalness: 0.22,
    },
    bright: {
      color: "#8fa3ab",
      roughness: 0.35,
      metalness: 0.3,
    },
    screen: {
      color: "#0b1e24",
      emissive: "#4dc0aa",
      emissiveIntensity: 0.32,
      roughness: 0.2,
      metalness: 0.12,
    },
    accentFallback: {
      color: "#dc8f38",
      roughness: 0.65,
      metalness: 0.12,
    },
  },
  utility: {
    trayBase: "#1c282e",
    trayRail: "#394c54",
    unitBox: "#4fa5c1",
    unitBoxEmissive: "#164e63",
    wearTrack: "#1f2e35",
    wearFill: "#e39a3b",
    pipeCoolant: "#3e8aa1",
    twinNodeBody: "#273b44",
    twinNodeCore: "#4dc0aa",
    pulsePacket: "#67e8f9",
    forkPlatform: "#1d2b32",
    hoverOutline: "#e2f1f5",
    selectHighlight: "#ffffff",
  },
  indicators: {
    normal: "#16a34a",
    warm: "#d97706",
    hot: "#dc2626",
    fault: "#ef4444",
  } satisfies Record<IndicatorState, string>,
  camera: {
    fov: 42,
    near: 0.1,
    far: 100,
    defaultPosition: [0, 9.2, 16.2] as const,
    defaultTarget: [0, 0.75, -0.3] as const,
    minDistance: 4.5,
    maxDistance: 25,
    minPolarAngle: 0.15,
    maxPolarAngle: Math.PI / 2 - 0.08,
    easeSpeed: 6,
  },
  motion: {
    maxRenderFps: 30,
    autoRotateIdleMs: 4500,
    autoRotateSpeed: 0.75,
    maxLivePulses: 8,
    pulseTravelSeconds: 0.65,
    frameStaleMs: 2500,
    beltSpan: 2.3,
    beltBaseSpeed: 0.9,
  },
  gl: {
    antialias: true,
    dpr: [1, 1.25] as [number, number],
  },
} as const;

export interface AssetIdentityMeta {
  id: AssetId;
  color: string;
  roleText: string;
  position: readonly [number, number, number];
  labelY: number;
  labelOffset?: readonly [number, number, number];
  beaconOffset: readonly [number, number, number];
  wearOffset: readonly [number, number, number];
  cameraPos: readonly [number, number, number];
  cameraTarget: readonly [number, number, number];
}

/**
 * Identity palette (chips, label outlines, inspector header ONLY — never for status)
 * paired with world cell placements and bounded camera focus presets.
 */
export const ASSET_IDENTITY: Record<AssetId, AssetIdentityMeta> = {
  CNC1: {
    id: "CNC1",
    color: "#4fa5c1",
    roleText: "3-Axis CNC Milling Center",
    position: [-4.3, 0, 0],
    labelY: 2.6,
    cameraPos: [-3.1, 4.1, 6.4],
    cameraTarget: [-3.4, 1.15, 0],
    beaconOffset: [0, 2.38, 0.65],
    wearOffset: [-1.18, 0, 0.72],
  },
  PRS1: {
    id: "PRS1",
    color: "#9b7bd1",
    roleText: "Hydraulic Forming Press (Bottleneck)",
    position: [0, 0, 0],
    labelY: 3.18,
    beaconOffset: [0, 2.66, 0.62],
    wearOffset: [-1.45, 0, 0.78],
    cameraPos: [1.3, 4.3, 6.8],
    cameraTarget: [1.05, 1.2, 0],
  },
  CNV1: {
    id: "CNV1",
    color: "#4dc0aa",
    roleText: "Outfeed Roller Conveyor",
    position: [4.45, 0, 0],
    labelY: 1.78,
    beaconOffset: [0, 1.25, 0.55],
    wearOffset: [0, 0, 0.85],
    cameraPos: [5.25, 3.6, 6.2],
    cameraTarget: [5.25, 0.75, 0],
  },
  CHL1: {
    id: "CHL1",
    color: "#668bd0",
    roleText: "Closed-Loop Chiller Utility",
    position: [-1.95, 0, 2.9],
    labelY: 2.05,
    labelOffset: [-0.2, 0.42, 1.0],
    beaconOffset: [0, 1.78, 0.56],
    wearOffset: [-1.15, 0, 0],
    cameraPos: [-0.95, 3.7, 8.2],
    cameraTarget: [-1.15, 0.9, 2.9],
  },
};

export const ASSET_ORDER: readonly AssetId[] = ["CNC1", "PRS1", "CNV1", "CHL1"] as const;

export const CELL_LAYOUT = {
  buf1X: -2.15,
  buf2X: 2.1,
  trustRingCenter: [0.1, 0.04, 0.35] as const,
  trustRingRadius: 6.35,
  tariffStripCenter: [0.1, 0.04, 5.15] as const,
  tariffStripSize: [14.5, 0.08, 0.42] as const,
  twinNodePosition: [2.4, 0, -1.95] as const,
  twinCoreHeight: 1.65,
  forkPlatformPosition: [0, 0, -4.65] as const,
  forkPlatformSize: [12.4, 0.16, 2.4] as const,
  forkSpacing: 4.4,
} as const;
