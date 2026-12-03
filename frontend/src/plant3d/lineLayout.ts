import type { AssetId } from "../types/api";

export interface MachineDimensions {
  width: number;
  height: number;
  depth: number;
}

export interface ProductionLineLayout {
  centers: Record<AssetId, number>;
  sizes: Record<AssetId, MachineDimensions>;
  bay1X: number;
  bay2X: number;
  totalLengthM: number;
  minX: number;
  maxX: number;
  maxHeightM: number;
  maxDepthM: number;
}

export interface AutoFitCameraResult {
  position: [number, number, number];
  target: [number, number, number];
  distance: number;
  minDistance: number;
  maxDistance: number;
  defaultAzimuthRad: number;
  defaultPolarRad: number;
}

export const LINE_SPACING = {
  bayGapM: 1.6,
  utilityGapM: 1.2,
  floorY: 0,
  centerZ: 0,
} as const;

export const FALLBACK_MACHINE_SIZES: Record<AssetId, MachineDimensions> = {
  CNC1: { width: 2.55, height: 3.07, depth: 2.17 },
  PRS1: { width: 3.4, height: 3.43, depth: 1.95 },
  CNV1: { width: 3.64, height: 1.42, depth: 1.27 },
  CHL1: { width: 2.43, height: 2.16, depth: 1.59 },
};

/**
 * Lay out CNC1 -> bay 1 -> PRS1 -> bay 2 -> CNV1 -> utility gap -> CHL1 along X
 * on z = 0, centred on x = 0 from actual measured Box3 dimensions.
 */
export function computeProductionLineLayout(
  sizes: Record<AssetId, MachineDimensions>,
  bayGapM = LINE_SPACING.bayGapM,
  utilityGapM = LINE_SPACING.utilityGapM
): ProductionLineLayout {
  const wCnc = Math.max(0.1, sizes.CNC1.width);
  const wPrs = Math.max(0.1, sizes.PRS1.width);
  const wCnv = Math.max(0.1, sizes.CNV1.width);
  const wChl = Math.max(0.1, sizes.CHL1.width);

  let cursor = 0;
  const rawCnc = cursor + wCnc / 2;
  cursor += wCnc;

  const rawBay1 = cursor + bayGapM / 2;
  cursor += bayGapM;

  const rawPrs = cursor + wPrs / 2;
  cursor += wPrs;

  const rawBay2 = cursor + bayGapM / 2;
  cursor += bayGapM;

  const rawCnv = cursor + wCnv / 2;
  cursor += wCnv;

  cursor += utilityGapM;

  const rawChl = cursor + wChl / 2;
  cursor += wChl;

  const halfTotal = cursor / 2;
  const maxHeightM = Math.max(
    sizes.CNC1.height,
    sizes.PRS1.height,
    sizes.CNV1.height,
    sizes.CHL1.height
  );
  const maxDepthM = Math.max(
    sizes.CNC1.depth,
    sizes.PRS1.depth,
    sizes.CNV1.depth,
    sizes.CHL1.depth
  );

  return {
    centers: {
      CNC1: rawCnc - halfTotal,
      PRS1: rawPrs - halfTotal,
      CNV1: rawCnv - halfTotal,
      CHL1: rawChl - halfTotal,
    },
    sizes,
    bay1X: rawBay1 - halfTotal,
    bay2X: rawBay2 - halfTotal,
    totalLengthM: cursor,
    minX: -halfTotal,
    maxX: halfTotal,
    maxHeightM,
    maxDepthM,
  };
}

function dot3(
  a: readonly [number, number, number],
  b: readonly [number, number, number]
): number {
  return a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
}

function cross3(
  a: readonly [number, number, number],
  b: readonly [number, number, number]
): [number, number, number] {
  return [
    a[1] * b[2] - a[2] * b[1],
    a[2] * b[0] - a[0] * b[2],
    a[0] * b[1] - a[1] * b[0],
  ];
}

function normalize3(v: readonly [number, number, number]): [number, number, number] {
  const len = Math.hypot(v[0], v[1], v[2]) || 1;
  return [v[0] / len, v[1] / len, v[2] / len];
}

/**
 * Auto-fit perspective camera so the full single-line row spans the viewport
 * width with the configured margin at fixed elevation & azimuth.
 */
export function computeAutoFitCamera(params: {
  layout: ProductionLineLayout;
  fovDeg: number;
  aspect: number;
  elevationDeg: number;
  azimuthDeg: number;
  marginRatio?: number;
  rearIncludeZ?: number;
  targetY?: number;
  targetZ?: number;
}): AutoFitCameraResult {
  const {
    layout,
    fovDeg,
    aspect,
    elevationDeg,
    azimuthDeg,
    marginRatio = 0.06,
    rearIncludeZ = -layout.maxDepthM / 2,
    targetY = 1.45,
    targetZ = -0.35,
  } = params;

  const deg2rad = Math.PI / 180;
  const defaultAzimuthRad = azimuthDeg * deg2rad;
  const defaultPolarRad = (90 - elevationDeg) * deg2rad;

  const dirFromTarget: [number, number, number] = [
    Math.sin(defaultPolarRad) * Math.sin(defaultAzimuthRad),
    Math.cos(defaultPolarRad),
    Math.sin(defaultPolarRad) * Math.cos(defaultAzimuthRad),
  ];
  const forward = normalize3([
    -dirFromTarget[0],
    -dirFromTarget[1],
    -dirFromTarget[2],
  ]);
  const right = normalize3(cross3(forward, [0, 1, 0]));
  const camUp = normalize3(cross3(right, forward));

  const target: [number, number, number] = [0, targetY, targetZ];

  const halfFovV = (fovDeg * deg2rad) / 2;
  const tanHalfV = Math.tan(halfFovV);
  const safeAspect = Math.max(0.65, Number.isFinite(aspect) ? aspect : 16 / 7);
  const tanHalfH = tanHalfV * safeAspect;

  const usableHFrac = Math.max(0.5, 1 - 2 * marginRatio);
  const usableVFrac = 0.88;

  const xMin = layout.minX;
  const xMax = layout.maxX;
  const yMin = 0;
  const yMax = Math.max(2.6, layout.maxHeightM);
  const zMin = Math.min(-layout.maxDepthM / 2, rearIncludeZ);
  const zMax = layout.maxDepthM / 2 + 0.55;

  let requiredDist = 8;
  for (const x of [xMin, xMax]) {
    for (const y of [yMin, yMax]) {
      for (const z of [zMin, zMax]) {
        const rel: [number, number, number] = [
          x - target[0],
          y - target[1],
          z - target[2],
        ];
        const rx = Math.abs(dot3(rel, right));
        const ry = Math.abs(dot3(rel, camUp));
        const rz = dot3(rel, forward);

        const distForX = rx / (usableHFrac * tanHalfH) - rz;
        const distForY = ry / (usableVFrac * tanHalfV) - rz;
        requiredDist = Math.max(requiredDist, distForX, distForY);
      }
    }
  }

  const distance = Math.max(10, requiredDist);
  const position: [number, number, number] = [
    target[0] + dirFromTarget[0] * distance,
    target[1] + dirFromTarget[1] * distance,
    target[2] + dirFromTarget[2] * distance,
  ];

  return {
    position,
    target,
    distance,
    minDistance: Math.max(6, distance * 0.5),
    maxDistance: distance * 1.45,
    defaultAzimuthRad,
    defaultPolarRad,
  };
}
