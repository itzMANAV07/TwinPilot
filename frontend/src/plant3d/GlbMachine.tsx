import React, { useEffect, useMemo, useRef } from "react";
import { useGLTF } from "@react-three/drei";
import { useFrame, useThree, type ThreeEvent } from "@react-three/fiber";
import * as THREE from "three";
import { mergeGeometries } from "three/examples/jsm/utils/BufferGeometryUtils.js";
import type {
  AssetId,
  AssetState,
  TelemetryFrame,
} from "../types/api";
import {
  ALL_MODEL_URLS,
  GLB_FAILED_FLAG,
  configureSafeGlbLoader,
  setGlbFallbackHandler,
} from "./glbLoader";
import {
  FALLBACK_MACHINE_SIZES,
  computeProductionLineLayout,
  type MachineDimensions,
  type ProductionLineLayout,
} from "./lineLayout";
import {
  deriveMachineOperationalState,
  statusToIndicatorColor,
  tempToBodySteelTint,
  type IndicatorLightKey,
} from "./mapping";
import {
  validateAssetNodesAgainstReport,
  type ModelSpecEntry,
} from "./modelSpec";
import {
  ASSET_IDENTITY,
  ASSET_ORDER,
  MODEL_FRONT_ROTATION_Y,
  SCENE_THEME,
  UNIFORM_MODEL_SCALE,
} from "./sceneTheme";

export type SelectableTarget =
  | { kind: "asset"; id: AssetId }
  | { kind: "ghost"; key: string };

type StaticBucketKey =
  | "body_steel"
  | "dark_base"
  | "bright_metal"
  | "glass_dark"
  | "accent_amber"
  | "static_indicator";

const STATIC_BUCKET_KEYS: readonly StaticBucketKey[] = [
  "body_steel",
  "dark_base",
  "bright_metal",
  "glass_dark",
  "accent_amber",
  "static_indicator",
] as const;

export interface CnvBeltMetrics {
  beltTopY: number;
  beltSpanX: number;
  beltCenterOffsetX: number;
}

interface NormalizedMeshPart {
  name: string;
  materialKey: StaticBucketKey;
  geometry: THREE.BufferGeometry;
  worldCenter: [number, number, number];
  localInPivotGeometry: THREE.BufferGeometry;
}

interface AssetBundle {
  assetId: AssetId;
  dimensions: MachineDimensions;
  staticGeometries: Partial<Record<StaticBucketKey, THREE.BufferGeometry>>;
  staticMaterials: Record<StaticBucketKey, THREE.MeshStandardMaterial>;
  indicators: {
    nodeName: string;
    geometry: THREE.BufferGeometry;
    material: THREE.MeshStandardMaterial;
    role: "cnc_green" | "cnc_yellow" | "cnc_red" | "status";
  }[];
  prsRamParts: NormalizedMeshPart[];
  prsRamValid: boolean;
  cncSpindleParts: NormalizedMeshPart[];
  cncSpindlePivot: [number, number, number];
  cncSpindleValid: boolean;
  cnvBeltPart: NormalizedMeshPart | null;
  cnvRollersPart: NormalizedMeshPart | null;
  cnvMotionValid: boolean;
  cnvBeltMetrics: CnvBeltMetrics | null;
  chlFan1Pivot: [number, number, number];
  chlFan1Parts: NormalizedMeshPart[];
  chlFan2Pivot: [number, number, number];
  chlFan2Parts: NormalizedMeshPart[];
  chlFanValid: boolean;
  prsGhostGeometry: THREE.BufferGeometry | null;
  disposed: boolean;
}

const INDICATOR_STATUS_NODES = new Set<string>([
  "CNC1_tower_green_indicator",
  "CNC1_tower_yellow_indicator",
  "CNC1_tower_red_indicator",
  "PRS1_light_curtain_amber",
  "CNV1_control_indicator",
  "CNV1_photoeye_indicator",
  "CHL1_service_indicator",
]);

const PRS_RAM_NODES = new Set<string>([
  "PRS1_ram_rod",
  "PRS1_ram_head",
  "PRS1_upper_die",
]);

const CNC_SPINDLE_NODES = new Set<string>([
  "CNC1_spindle_quill",
  "CNC1_spindle_tool",
]);

const CHL_FAN1_BLADES = new Set<string>([
  "CHL1_fan_1_hub",
  "CHL1_fan_blade_1",
  "CHL1_fan_blade_2",
  "CHL1_fan_blade_3",
  "CHL1_fan_blade_4",
  "CHL1_fan_blade_5",
]);

const CHL_FAN2_BLADES = new Set<string>([
  "CHL1_fan_2_hub",
  "CHL1_fan_blade_6",
  "CHL1_fan_blade_7",
  "CHL1_fan_blade_8",
  "CHL1_fan_blade_9",
  "CHL1_fan_blade_10",
]);

function mapMaterialToBucketKey(matName: string): StaticBucketKey {
  const clean = matName.trim().toLowerCase();
  if (clean === "dark_base") return "dark_base";
  if (clean === "bright_metal") return "bright_metal";
  if (clean === "glass_dark") return "glass_dark";
  if (clean === "accent_amber") return "accent_amber";
  if (clean === "indicator") return "static_indicator";
  return "body_steel";
}

function getSourceMaterialName(mat: THREE.Material | THREE.Material[]): string {
  const first = Array.isArray(mat) ? mat[0] : mat;
  return first?.name ?? "";
}

function normalizeGeometryWorld(
  sourceGeo: THREE.BufferGeometry,
  worldMatrix: THREE.Matrix4
): THREE.BufferGeometry {
  const cloned = sourceGeo.clone();
  cloned.applyMatrix4(worldMatrix);
  const nonIndexed = cloned.index ? cloned.toNonIndexed() : cloned;
  if (nonIndexed !== cloned) {
    cloned.dispose();
  }
  for (const attrName of Object.keys(nonIndexed.attributes)) {
    if (attrName !== "position" && attrName !== "normal") {
      nonIndexed.deleteAttribute(attrName);
    }
  }
  if (!nonIndexed.getAttribute("normal")) {
    nonIndexed.computeVertexNormals();
  }
  return nonIndexed;
}

function createStaticMaterials(): Record<
  StaticBucketKey,
  THREE.MeshStandardMaterial
> {
  return {
    body_steel: new THREE.MeshStandardMaterial({
      color: SCENE_THEME.materials.bodySteel.color,
      roughness: SCENE_THEME.materials.bodySteel.roughness,
      metalness: SCENE_THEME.materials.bodySteel.metalness,
      emissive: new THREE.Color(SCENE_THEME.materials.bodySteel.color),
      emissiveIntensity: 0.04,
    }),
    dark_base: new THREE.MeshStandardMaterial({
      color: SCENE_THEME.materials.darkBase.color,
      roughness: SCENE_THEME.materials.darkBase.roughness,
      metalness: SCENE_THEME.materials.darkBase.metalness,
    }),
    bright_metal: new THREE.MeshStandardMaterial({
      color: SCENE_THEME.materials.brightMetal.color,
      roughness: SCENE_THEME.materials.brightMetal.roughness,
      metalness: SCENE_THEME.materials.brightMetal.metalness,
    }),
    glass_dark: new THREE.MeshStandardMaterial({
      color: SCENE_THEME.materials.glassDark.color,
      emissive: SCENE_THEME.materials.glassDark.emissive,
      emissiveIntensity: SCENE_THEME.materials.glassDark.emissiveIntensity,
      roughness: SCENE_THEME.materials.glassDark.roughness,
      metalness: SCENE_THEME.materials.glassDark.metalness,
    }),
    accent_amber: new THREE.MeshStandardMaterial({
      color: SCENE_THEME.materials.accentAmber.color,
      roughness: SCENE_THEME.materials.accentAmber.roughness,
      metalness: SCENE_THEME.materials.accentAmber.metalness,
    }),
    static_indicator: new THREE.MeshStandardMaterial({
      color: SCENE_THEME.materials.indicatorBase.color,
      roughness: SCENE_THEME.materials.indicatorBase.roughness,
      metalness: SCENE_THEME.materials.indicatorBase.metalness,
    }),
  };
}

function buildSingleLineAssetBundle(
  assetId: AssetId,
  gltfScene: THREE.Object3D,
  reportEntries: readonly ModelSpecEntry[] | null
): AssetBundle {
  gltfScene.updateMatrixWorld(true);
  const fullBox = new THREE.Box3().setFromObject(gltfScene);
  const boxSize = new THREE.Vector3();
  fullBox.getSize(boxSize);

  const fallbackDim = FALLBACK_MACHINE_SIZES[assetId];
  const dimensions: MachineDimensions =
    boxSize.x > 0.05 && boxSize.y > 0.05 && boxSize.z > 0.05
      ? { width: boxSize.x, height: boxSize.y, depth: boxSize.z }
      : fallbackDim;

  let prsRamValid = assetId === "PRS1";
  let cncSpindleValid = assetId === "CNC1";
  let cnvMotionValid = assetId === "CNV1";
  let chlFanValid = assetId === "CHL1";

  if (reportEntries && reportEntries.length > 0) {
    const valRes = validateAssetNodesAgainstReport(
      assetId,
      gltfScene,
      reportEntries
    );
    const missingAnim = new Set(valRes.missingAnimatedNodes);
    if (assetId === "PRS1") {
      prsRamValid = ![
        "PRS1_ram_rod",
        "PRS1_ram_head",
        "PRS1_upper_die",
      ].some((n) => missingAnim.has(n));
    } else if (assetId === "CNC1") {
      cncSpindleValid = !["CNC1_spindle_quill", "CNC1_spindle_tool"].some(
        (n) => missingAnim.has(n)
      );
    } else if (assetId === "CNV1") {
      cnvMotionValid = !["CNV1_belt_surface", "CNV1_idler_rollers"].some(
        (n) => missingAnim.has(n)
      );
    } else if (assetId === "CHL1") {
      chlFanValid = !Array.from(missingAnim).some((n) => n.startsWith("CHL1_fan"));
    }
  }

  const staticBuckets: Record<StaticBucketKey, THREE.BufferGeometry[]> = {
    body_steel: [],
    dark_base: [],
    bright_metal: [],
    glass_dark: [],
    accent_amber: [],
    static_indicator: [],
  };
  const ghostParts: THREE.BufferGeometry[] = [];
  const indicators: AssetBundle["indicators"] = [];
  const prsRamParts: NormalizedMeshPart[] = [];
  const cncSpindleParts: NormalizedMeshPart[] = [];
  let cnvBeltPart: NormalizedMeshPart | null = null;
  let cnvRollersPart: NormalizedMeshPart | null = null;
  const chlFan1Parts: NormalizedMeshPart[] = [];
  const chlFan2Parts: NormalizedMeshPart[] = [];

  let chlFan1Pivot: [number, number, number] = [0, 2.09, 0];
  let chlFan2Pivot: [number, number, number] = [0, 2.09, 0];

  gltfScene.traverse((obj) => {
    if (obj.name === "CHL1_fan_1_hub") {
      const wp = new THREE.Vector3();
      obj.getWorldPosition(wp);
      chlFan1Pivot = [wp.x, wp.y, wp.z];
    } else if (obj.name === "CHL1_fan_2_hub") {
      const wp = new THREE.Vector3();
      obj.getWorldPosition(wp);
      chlFan2Pivot = [wp.x, wp.y, wp.z];
    }
  });

  gltfScene.traverse((obj) => {
    if (!(obj instanceof THREE.Mesh) || !obj.geometry) return;
    const nodeName = obj.name || obj.parent?.name || "";
    const matName = getSourceMaterialName(obj.material);
    const bucketKey = mapMaterialToBucketKey(matName);
    const worldGeo = normalizeGeometryWorld(obj.geometry, obj.matrixWorld);

    if (assetId === "PRS1" && nodeName !== "PRS1_light_curtain_amber") {
      ghostParts.push(worldGeo.clone());
    }

    if (INDICATOR_STATUS_NODES.has(nodeName)) {
      const indRole =
        nodeName === "CNC1_tower_green_indicator"
          ? "cnc_green"
          : nodeName === "CNC1_tower_yellow_indicator"
            ? "cnc_yellow"
            : nodeName === "CNC1_tower_red_indicator"
              ? "cnc_red"
              : "status";
      indicators.push({
        nodeName,
        geometry: worldGeo,
        material: new THREE.MeshStandardMaterial({
          color: SCENE_THEME.materials.indicatorBase.color,
          emissive: new THREE.Color(SCENE_THEME.materials.indicatorBase.color),
          emissiveIntensity: 0.25,
          roughness: 0.35,
          metalness: 0.15,
        }),
        role: indRole,
      });
      return;
    }

    if (PRS_RAM_NODES.has(nodeName)) {
      prsRamParts.push({
        name: nodeName,
        materialKey: bucketKey,
        geometry: worldGeo,
        worldCenter: [0, 0, 0],
        localInPivotGeometry: worldGeo,
      });
      return;
    }

    if (CNC_SPINDLE_NODES.has(nodeName)) {
      cncSpindleParts.push({
        name: nodeName,
        materialKey: bucketKey,
        geometry: worldGeo,
        worldCenter: [0, 0, 0],
        localInPivotGeometry: worldGeo,
      });
      return;
    }

    if (nodeName === "CNV1_belt_surface") {
      cnvBeltPart = {
        name: nodeName,
        materialKey: bucketKey,
        geometry: worldGeo,
        worldCenter: [0, 0, 0],
        localInPivotGeometry: worldGeo,
      };
      return;
    }

    if (nodeName === "CNV1_idler_rollers") {
      cnvRollersPart = {
        name: nodeName,
        materialKey: bucketKey,
        geometry: worldGeo,
        worldCenter: [0, 0, 0],
        localInPivotGeometry: worldGeo,
      };
      return;
    }

    if (CHL_FAN1_BLADES.has(nodeName)) {
      const localGeo = worldGeo.clone();
      localGeo.translate(-chlFan1Pivot[0], -chlFan1Pivot[1], -chlFan1Pivot[2]);
      worldGeo.dispose();
      chlFan1Parts.push({
        name: nodeName,
        materialKey: bucketKey,
        geometry: localGeo,
        worldCenter: chlFan1Pivot,
        localInPivotGeometry: localGeo,
      });
      return;
    }

    if (CHL_FAN2_BLADES.has(nodeName)) {
      const localGeo = worldGeo.clone();
      localGeo.translate(-chlFan2Pivot[0], -chlFan2Pivot[1], -chlFan2Pivot[2]);
      worldGeo.dispose();
      chlFan2Parts.push({
        name: nodeName,
        materialKey: bucketKey,
        geometry: localGeo,
        worldCenter: chlFan2Pivot,
        localInPivotGeometry: localGeo,
      });
      return;
    }

    staticBuckets[bucketKey].push(worldGeo);
  });

  // Compute CNC1 spindle pivot from combined Box3 of quill + tool
  let cncSpindlePivot: [number, number, number] = [0, 1.3, 0];
  if (cncSpindleParts.length > 0) {
    const spBox = new THREE.Box3();
    for (const part of cncSpindleParts) {
      part.geometry.computeBoundingBox();
      if (part.geometry.boundingBox) {
        spBox.union(part.geometry.boundingBox);
      }
    }
    const spCenter = new THREE.Vector3();
    spBox.getCenter(spCenter);
    cncSpindlePivot = [spCenter.x, spCenter.y, spCenter.z];
    for (const part of cncSpindleParts) {
      part.geometry.translate(-spCenter.x, -spCenter.y, -spCenter.z);
    }
  }

  // Measure CNV1_belt_surface Box3 for exact unit cube stream placement
  let cnvBeltMetrics: CnvBeltMetrics | null = null;
  if (cnvBeltPart) {
    const beltGeo = (cnvBeltPart as NormalizedMeshPart).geometry;
    beltGeo.computeBoundingBox();
    const bb = beltGeo.boundingBox;
    if (bb) {
      cnvBeltMetrics = {
        beltTopY: bb.max.y,
        beltSpanX: Math.max(1.2, (bb.max.x - bb.min.x) * 0.84),
        beltCenterOffsetX: (bb.min.x + bb.max.x) * 0.5,
      };
    }
  }

  const staticGeometries: Partial<Record<StaticBucketKey, THREE.BufferGeometry>> = {};
  for (const key of STATIC_BUCKET_KEYS) {
    const parts = staticBuckets[key];
    if (parts.length === 0) continue;
    const merged = mergeGeometries(parts, false);
    for (const part of parts) {
      part.dispose();
    }
    if (merged) {
      merged.computeBoundingSphere();
      staticGeometries[key] = merged;
    }
  }

  let prsGhostGeometry: THREE.BufferGeometry | null = null;
  if (assetId === "PRS1" && ghostParts.length > 0) {
    const mergedGhost = mergeGeometries(ghostParts, false);
    for (const g of ghostParts) {
      g.dispose();
    }
    if (mergedGhost) {
      mergedGhost.computeBoundingSphere();
      prsGhostGeometry = mergedGhost;
    }
  }

  return {
    assetId,
    dimensions,
    staticGeometries,
    staticMaterials: createStaticMaterials(),
    indicators,
    prsRamParts,
    prsRamValid,
    cncSpindleParts,
    cncSpindlePivot,
    cncSpindleValid,
    cnvBeltPart,
    cnvRollersPart,
    cnvMotionValid,
    cnvBeltMetrics,
    chlFan1Pivot,
    chlFan1Parts,
    chlFan2Pivot,
    chlFan2Parts,
    chlFanValid,
    prsGhostGeometry,
    disposed: false,
  };
}

function disposeAssetBundle(bundle: AssetBundle): void {
  if (bundle.disposed) return;
  bundle.disposed = true;
  for (const g of Object.values(bundle.staticGeometries)) {
    g?.dispose();
  }
  for (const m of Object.values(bundle.staticMaterials)) {
    m.dispose();
  }
  for (const ind of bundle.indicators) {
    ind.geometry.dispose();
    ind.material.dispose();
  }
  for (const p of [
    ...bundle.prsRamParts,
    ...bundle.cncSpindleParts,
    ...bundle.chlFan1Parts,
    ...bundle.chlFan2Parts,
  ]) {
    p.geometry.dispose();
  }
  bundle.cnvBeltPart?.geometry.dispose();
  bundle.cnvRollersPart?.geometry.dispose();
  bundle.prsGhostGeometry?.dispose();
}

const NOOP_RAYCAST: THREE.Object3D["raycast"] = () => {};

export interface CellMachinesProps {
  frames: Partial<Record<AssetId, TelemetryFrame>>;
  snapshotAssets?: Record<AssetId, AssetState>;
  chillerOn: boolean;
  hasFreshFrame: boolean;
  prefersReducedMotion: boolean;
  tempLimitC: number;
  faultByAsset: Record<AssetId, boolean>;
  layout: ProductionLineLayout;
  hoveredId: string | null;
  selectedTarget: SelectableTarget | null;
  onHoverChange: (id: string | null) => void;
  onSelectAsset: (id: AssetId) => void;
  onModelsReady: () => void;
}

export interface GlbCellMachinesProps extends CellMachinesProps {
  reportEntries: readonly ModelSpecEntry[] | null;
  onLayoutComputed: (
    layout: ProductionLineLayout,
    prs1GhostGeo: THREE.BufferGeometry | null,
    cnvBeltMetrics: CnvBeltMetrics | null
  ) => void;
  onGlbFallback: () => void;
}

const SelectionFloorRectHalo: React.FC<{
  width: number;
  depth: number;
  color: string;
  isSelected: boolean;
  isHovered: boolean;
}> = ({ width, depth, color, isSelected, isHovered }) => {
  if (!isSelected && !isHovered) return null;
  const radius = Math.max(width, depth) * 0.56;
  return (
    <mesh
      position={[0, 0.02, 0]}
      rotation={[-Math.PI / 2, 0, 0]}
      raycast={NOOP_RAYCAST}
    >
      <ringGeometry args={[radius - 0.09, radius, 40]} />
      <meshBasicMaterial
        color={color}
        transparent
        opacity={isSelected ? 0.94 : 0.55}
        side={THREE.DoubleSide}
      />
    </mesh>
  );
};

/**
 * Loads the 4 validated local GLBs (`cnc1`, `prs1`, `cnv1`, `chl1`), validates
 * node names against `model_report.json`, merges static meshes by material role,
 * keeps indicators + animated assemblies separate, and tints ONLY `body_steel`.
 */
export const GlbCellMachines: React.FC<GlbCellMachinesProps> = ({
  frames,
  snapshotAssets,
  chillerOn,
  hasFreshFrame,
  prefersReducedMotion,
  tempLimitC,
  faultByAsset,
  hoveredId,
  selectedTarget,
  reportEntries,
  onHoverChange,
  onSelectAsset,
  onModelsReady,
  onLayoutComputed,
  onGlbFallback,
}) => {
  const { invalidate } = useThree();
  setGlbFallbackHandler(onGlbFallback);
  const gltfs = useGLTF(
    ALL_MODEL_URLS as unknown as string[],
    false,
    false,
    configureSafeGlbLoader
  );

  const mountedRef = useRef(false);
  const bundlesRef = useRef<Record<AssetId, AssetBundle> | null>(null);

  const prsRamGroupRef = useRef<THREE.Group | null>(null);
  const cncSpindleGroupRef = useRef<THREE.Group | null>(null);
  const chlFan1GroupRef = useRef<THREE.Group | null>(null);
  const chlFan2GroupRef = useRef<THREE.Group | null>(null);

  const prsLastFrameTickRef = useRef<number | null>(null);
  const prsStrokeTimerRef = useRef(0);

  const [animDisabledFlags, setAnimDisabledFlags] = React.useState<{
    prsRam: boolean;
    cncSpindle: boolean;
    cnvMotion: boolean;
    chlFan: boolean;
  }>({ prsRam: true, cncSpindle: true, cnvMotion: true, chlFan: true });

  useEffect(() => {
    if (!reportEntries || reportEntries.length === 0) return;
    const cncVal = validateAssetNodesAgainstReport("CNC1", gltfs[0].scene, reportEntries);
    const prsVal = validateAssetNodesAgainstReport("PRS1", gltfs[1].scene, reportEntries);
    const cnvVal = validateAssetNodesAgainstReport("CNV1", gltfs[2].scene, reportEntries);
    const chlVal = validateAssetNodesAgainstReport("CHL1", gltfs[3].scene, reportEntries);
    if (!cncVal.valid || !prsVal.valid || !cnvVal.valid || !chlVal.valid) {
      onGlbFallback();
      return;
    }
    setAnimDisabledFlags({
      cncSpindle: !["CNC1_spindle_quill", "CNC1_spindle_tool"].some((n) =>
        cncVal.missingAnimatedNodes.includes(n)
      ),
      prsRam: ![
        "PRS1_ram_rod",
        "PRS1_ram_head",
        "PRS1_upper_die",
      ].some((n) => prsVal.missingAnimatedNodes.includes(n)),
      cnvMotion: !["CNV1_belt_surface", "CNV1_idler_rollers"].some((n) =>
        cnvVal.missingAnimatedNodes.includes(n)
      ),
      chlFan: !chlVal.missingAnimatedNodes.some((n) => n.startsWith("CHL1_fan")),
    });
  }, [gltfs, reportEntries, onGlbFallback]);

  const bundles = useMemo(() => {
    if (
      bundlesRef.current &&
      !bundlesRef.current.CNC1.disposed &&
      !bundlesRef.current.PRS1.disposed
    ) {
      return bundlesRef.current;
    }
    const created: Record<AssetId, AssetBundle> = {
      CNC1: buildSingleLineAssetBundle("CNC1", gltfs[0].scene, null),
      PRS1: buildSingleLineAssetBundle("PRS1", gltfs[1].scene, null),
      CNV1: buildSingleLineAssetBundle("CNV1", gltfs[2].scene, null),
      CHL1: buildSingleLineAssetBundle("CHL1", gltfs[3].scene, null),
    };
    bundlesRef.current = created;
    return created;
  }, [gltfs]);

  const measuredLayout = useMemo(() => {
    return computeProductionLineLayout({
      CNC1: bundles.CNC1.dimensions,
      PRS1: bundles.PRS1.dimensions,
      CNV1: bundles.CNV1.dimensions,
      CHL1: bundles.CHL1.dimensions,
    });
  }, [bundles]);

  // Trigger a single PRS1 stroke when a new PRS1 telemetry frame arrives while running
  const prsTick = frames.PRS1?.tick;
  const prsOpState = deriveMachineOperationalState({
    hasFrame: Boolean(frames.PRS1) && hasFreshFrame,
    rpmMultiplier: frames.PRS1?.rpm_multiplier,
    temperature: frames.PRS1?.temperature,
    vibration: frames.PRS1?.vibration,
    powerKw: frames.PRS1?.power_kw,
    snapshotRunning: snapshotAssets?.PRS1?.running,
    underMaintenance: snapshotAssets?.PRS1?.under_maintenance,
    underRepair: snapshotAssets?.PRS1?.under_repair,
    hasFault: faultByAsset.PRS1,
  });

  useEffect(() => {
    if (
      prsTick !== undefined &&
      prsTick !== prsLastFrameTickRef.current &&
      prsOpState === "running" &&
      !prefersReducedMotion &&
      bundles.PRS1.prsRamValid &&
      animDisabledFlags.prsRam
    ) {
      prsLastFrameTickRef.current = prsTick;
      prsStrokeTimerRef.current = 0.001;
      invalidate();
    } else if (prsOpState !== "running" || prefersReducedMotion) {
      prsStrokeTimerRef.current = 0;
      if (prsRamGroupRef.current) {
        prsRamGroupRef.current.position.y = 0;
      }
    }
  }, [prsTick, prsOpState, prefersReducedMotion, bundles, animDisabledFlags.prsRam, invalidate]);

  // Apply ONLY body_steel thermal tint + per-mesh indicator status colors
  useEffect(() => {
    for (const id of ASSET_ORDER) {
      const bundle = bundles[id];
      if (bundle.disposed) continue;
      const frame = frames[id];
      const snapAsset = snapshotAssets?.[id];

      const opState = deriveMachineOperationalState({
        hasFrame: Boolean(frame) && hasFreshFrame,
        rpmMultiplier: frame?.rpm_multiplier,
        temperature: frame?.temperature,
        vibration: frame?.vibration,
        powerKw: frame?.power_kw,
        snapshotRunning: snapAsset?.running,
        underMaintenance: snapAsset?.under_maintenance,
        underRepair: snapAsset?.under_repair,
        hasFault: faultByAsset[id],
        isChiller: id === "CHL1",
        chillerOn,
      });

      const steelTint = tempToBodySteelTint(
        frame?.temperature,
        tempLimitC,
        SCENE_THEME.materials.bodySteel.color,
        SCENE_THEME.materials.bodySteel.hotColor
      );
      const steelMat = bundle.staticMaterials.body_steel;
      steelMat.color.set(steelTint.colorHex);
      const isHighlighted =
        hoveredId === id ||
        (selectedTarget?.kind === "asset" && selectedTarget.id === id);
      if (steelTint.tinted) {
        steelMat.emissive.set(SCENE_THEME.materials.bodySteel.hotColor);
        steelMat.emissiveIntensity =
          steelTint.heatRatio * 0.22 + (isHighlighted ? 0.08 : 0.0);
      } else {
        steelMat.emissive.set(SCENE_THEME.materials.bodySteel.color);
        steelMat.emissiveIntensity = isHighlighted ? 0.09 : 0.03;
      }

      const indSpec = statusToIndicatorColor(opState);
      for (const ind of bundle.indicators) {
        if (ind.role === "status") {
          ind.material.color.set(indSpec.colorHex);
          ind.material.emissive.set(indSpec.colorHex);
          ind.material.emissiveIntensity =
            indSpec.light === "dim" ? 0.04 : 1.05;
        } else {
          const roleLight: IndicatorLightKey =
            ind.role === "cnc_green"
              ? "green"
              : ind.role === "cnc_yellow"
                ? "yellow"
                : "red";
          const active = indSpec.light === roleLight;
          const fullColor =
            roleLight === "green"
              ? "#22c55e"
              : roleLight === "yellow"
                ? "#eab308"
                : "#ef4444";
          const dimColor =
            roleLight === "green"
              ? "#153322"
              : roleLight === "yellow"
                ? "#3d300d"
                : "#3e1616";
          ind.material.color.set(active ? fullColor : dimColor);
          ind.material.emissive.set(active ? fullColor : dimColor);
          ind.material.emissiveIntensity = active ? 1.45 : 0.04;
        }
      }
    }
    invalidate();
  }, [
    bundles,
    frames,
    snapshotAssets,
    chillerOn,
    hasFreshFrame,
    tempLimitC,
    faultByAsset,
    hoveredId,
    selectedTarget,
    invalidate,
  ]);

  useEffect(() => {
    mountedRef.current = true;
    const anyInvalid =
      gltfs.some((g) => Boolean(g.scene?.userData?.[GLB_FAILED_FLAG])) ||
      ASSET_ORDER.some(
        (id) => Object.keys(bundles[id].staticGeometries).length === 0
      );
    if (anyInvalid) {
      onGlbFallback();
    } else {
      onLayoutComputed(
        measuredLayout,
        bundles.PRS1.prsGhostGeometry,
        bundles.CNV1.cnvBeltMetrics
      );
      onModelsReady();
      invalidate();
    }

    return () => {
      mountedRef.current = false;
      queueMicrotask(() => {
        if (!mountedRef.current) {
          const active = bundlesRef.current;
          if (active) {
            for (const id of ASSET_ORDER) {
              disposeAssetBundle(active[id]);
            }
            bundlesRef.current = null;
          }
        }
      });
    };
  }, [
    gltfs,
    bundles,
    measuredLayout,
    onLayoutComputed,
    onModelsReady,
    onGlbFallback,
    invalidate,
  ]);

  useFrame((_state, delta) => {
    if (prefersReducedMotion || !hasFreshFrame) {
      return;
    }
    const safeDelta = Math.min(delta, 0.15);

    // CNC1 spindle rotation proportional to received rpm_multiplier while running
    const cncFrame = frames.CNC1;
    const cncState = deriveMachineOperationalState({
      hasFrame: Boolean(cncFrame),
      rpmMultiplier: cncFrame?.rpm_multiplier,
      temperature: cncFrame?.temperature,
      vibration: cncFrame?.vibration,
      powerKw: cncFrame?.power_kw,
      snapshotRunning: snapshotAssets?.CNC1?.running,
      underMaintenance: snapshotAssets?.CNC1?.under_maintenance,
      underRepair: snapshotAssets?.CNC1?.under_repair,
      hasFault: faultByAsset.CNC1,
    });
    if (
      cncSpindleGroupRef.current &&
      bundles.CNC1.cncSpindleValid &&
      animDisabledFlags.cncSpindle &&
      cncState === "running" &&
      cncFrame
    ) {
      cncSpindleGroupRef.current.rotation.y +=
        safeDelta *
        SCENE_THEME.motion.cncSpindleBaseRadPerS *
        Math.max(0.5, cncFrame.rpm_multiplier);
    }

    // PRS1 one stroke per telemetry frame while running (~0.38 m peak-to-peak inside frame)
    if (
      prsRamGroupRef.current &&
      bundles.PRS1.prsRamValid &&
      animDisabledFlags.prsRam &&
      prsStrokeTimerRef.current > 0
    ) {
      prsStrokeTimerRef.current += safeDelta;
      const strokeDuration = 0.72;
      const phase = prsStrokeTimerRef.current / strokeDuration;
      if (phase >= 1) {
        prsStrokeTimerRef.current = 0;
        prsRamGroupRef.current.position.y = 0;
      } else {
        // Stroke down -0.24 m to kiss lower die, return up briefly +0.14 m, settle at 0
        const s = Math.sin(phase * Math.PI);
        prsRamGroupRef.current.position.y = -0.24 * s + 0.12 * Math.sin(phase * Math.PI * 2);
      }
    }

    // CHL1 fans spin while chiller is on
    const chlState = deriveMachineOperationalState({
      hasFrame: Boolean(frames.CHL1),
      temperature: frames.CHL1?.temperature,
      vibration: frames.CHL1?.vibration,
      powerKw: frames.CHL1?.power_kw,
      hasFault: faultByAsset.CHL1,
      isChiller: true,
      chillerOn,
    });
    if (
      chlState === "running" &&
      bundles.CHL1.chlFanValid &&
      animDisabledFlags.chlFan
    ) {
      const fanDelta = safeDelta * SCENE_THEME.motion.chlFanBaseRadPerS;
      if (chlFan1GroupRef.current) {
        chlFan1GroupRef.current.rotation.y += fanDelta;
      }
      if (chlFan2GroupRef.current) {
        chlFan2GroupRef.current.rotation.y -= fanDelta * 0.96;
      }
    }
  });

  return (
    <group name="glb-single-line-machines">
      {ASSET_ORDER.map((id) => {
        const meta = ASSET_IDENTITY[id];
        const bundle = bundles[id];
        const xCenter = measuredLayout.centers[id];
        const isSelected =
          selectedTarget?.kind === "asset" && selectedTarget.id === id;
        const isHovered = hoveredId === id;

        return (
          <group
            key={id}
            name={`${id}_line_slot`}
            position={[xCenter, 0, 0]}
          >
            {/* One invisible Box3 picking hitbox per machine */}
            <mesh
              position={[0, bundle.dimensions.height / 2, 0]}
              onPointerOver={(e: ThreeEvent<PointerEvent>) => {
                e.stopPropagation();
                onHoverChange(id);
              }}
              onPointerOut={(e: ThreeEvent<PointerEvent>) => {
                e.stopPropagation();
                onHoverChange(null);
              }}
              onClick={(e: ThreeEvent<MouseEvent>) => {
                e.stopPropagation();
                onSelectAsset(id);
              }}
            >
              <boxGeometry
                args={[
                  bundle.dimensions.width,
                  bundle.dimensions.height,
                  bundle.dimensions.depth,
                ]}
              />
              <meshBasicMaterial transparent opacity={0} depthWrite={false} />
            </mesh>

            <group
              scale={[
                UNIFORM_MODEL_SCALE,
                UNIFORM_MODEL_SCALE,
                UNIFORM_MODEL_SCALE,
              ]}
              rotation={[0, MODEL_FRONT_ROTATION_Y, 0]}
            >
              {/* Static role-merged meshes */}
              {STATIC_BUCKET_KEYS.map((key) => {
                const geom = bundle.staticGeometries[key];
                if (!geom) return null;
                return (
                  <mesh
                    key={key}
                    geometry={geom}
                    material={bundle.staticMaterials[key]}
                    raycast={NOOP_RAYCAST}
                  />
                );
              })}

              {/* Separate per-mesh cloned indicator lights */}
              {bundle.indicators.map((ind) => (
                <mesh
                  key={ind.nodeName}
                  name={ind.nodeName}
                  geometry={ind.geometry}
                  material={ind.material}
                  raycast={NOOP_RAYCAST}
                />
              ))}

              {/* PRS1 separate moving ram assembly */}
              {id === "PRS1" && bundle.prsRamParts.length > 0 && (
                <group ref={prsRamGroupRef} name="PRS1_ram_assembly">
                  {bundle.prsRamParts.map((part) => (
                    <mesh
                      key={part.name}
                      name={part.name}
                      geometry={part.geometry}
                      material={bundle.staticMaterials[part.materialKey]}
                      raycast={NOOP_RAYCAST}
                    />
                  ))}
                </group>
              )}

              {/* CNC1 separate spinning spindle assembly */}
              {id === "CNC1" && bundle.cncSpindleParts.length > 0 && (
                <group
                  ref={cncSpindleGroupRef}
                  name="CNC1_spindle_assembly"
                  position={bundle.cncSpindlePivot}
                >
                  {bundle.cncSpindleParts.map((part) => (
                    <mesh
                      key={part.name}
                      name={part.name}
                      geometry={part.geometry}
                      material={bundle.staticMaterials[part.materialKey]}
                      raycast={NOOP_RAYCAST}
                    />
                  ))}
                </group>
              )}

              {/* CNV1 separate belt surface and idler rollers */}
              {id === "CNV1" && bundle.cnvBeltPart && (
                <mesh
                  name={bundle.cnvBeltPart.name}
                  geometry={bundle.cnvBeltPart.geometry}
                  material={
                    bundle.staticMaterials[bundle.cnvBeltPart.materialKey]
                  }
                  raycast={NOOP_RAYCAST}
                />
              )}
              {id === "CNV1" && bundle.cnvRollersPart && (
                <mesh
                  name={bundle.cnvRollersPart.name}
                  geometry={bundle.cnvRollersPart.geometry}
                  material={
                    bundle.staticMaterials[bundle.cnvRollersPart.materialKey]
                  }
                  raycast={NOOP_RAYCAST}
                />
              )}

              {/* CHL1 twin roof fan rotors */}
              {id === "CHL1" && bundle.chlFan1Parts.length > 0 && (
                <group
                  ref={chlFan1GroupRef}
                  name="CHL1_fan_1_rotor"
                  position={bundle.chlFan1Pivot}
                >
                  {bundle.chlFan1Parts.map((part) => (
                    <mesh
                      key={part.name}
                      name={part.name}
                      geometry={part.geometry}
                      material={bundle.staticMaterials[part.materialKey]}
                      raycast={NOOP_RAYCAST}
                    />
                  ))}
                </group>
              )}
              {id === "CHL1" && bundle.chlFan2Parts.length > 0 && (
                <group
                  ref={chlFan2GroupRef}
                  name="CHL1_fan_2_rotor"
                  position={bundle.chlFan2Pivot}
                >
                  {bundle.chlFan2Parts.map((part) => (
                    <mesh
                      key={part.name}
                      name={part.name}
                      geometry={part.geometry}
                      material={bundle.staticMaterials[part.materialKey]}
                      raycast={NOOP_RAYCAST}
                    />
                  ))}
                </group>
              )}
            </group>

            <SelectionFloorRectHalo
              width={bundle.dimensions.width}
              depth={bundle.dimensions.depth}
              color={meta.color}
              isSelected={isSelected}
              isHovered={isHovered}
            />
          </group>
        );
      })}
    </group>
  );
};

/**
 * Automatic primitive fallback in identical single-line X/Z coordinates if
 * any GLB fails to load or validate. Preserves picking, indicator lights, and tinting.
 */
export const PrimitiveCellMachines: React.FC<CellMachinesProps> = ({
  frames,
  snapshotAssets,
  chillerOn,
  hasFreshFrame,
  tempLimitC,
  faultByAsset,
  layout,
  hoveredId,
  selectedTarget,
  onHoverChange,
  onSelectAsset,
  onModelsReady,
}) => {
  const { invalidate } = useThree();

  useEffect(() => {
    onModelsReady();
    invalidate();
  }, [onModelsReady, invalidate]);

  return (
    <group
      name="primitive-single-line-machines"
      data-testid="plant3d-primitive-fallback"
    >
      {ASSET_ORDER.map((id) => {
        const meta = ASSET_IDENTITY[id];
        const dims = layout.sizes[id];
        const xCenter = layout.centers[id];
        const frame = frames[id];
        const snapAsset = snapshotAssets?.[id];

        const steelTint = tempToBodySteelTint(
          frame?.temperature,
          tempLimitC,
          SCENE_THEME.materials.bodySteel.color,
          SCENE_THEME.materials.bodySteel.hotColor
        );
        const opState = deriveMachineOperationalState({
          hasFrame: Boolean(frame) && hasFreshFrame,
          rpmMultiplier: frame?.rpm_multiplier,
          temperature: frame?.temperature,
          vibration: frame?.vibration,
          powerKw: frame?.power_kw,
          snapshotRunning: snapAsset?.running,
          underMaintenance: snapAsset?.under_maintenance,
          underRepair: snapAsset?.under_repair,
          hasFault: faultByAsset[id],
          isChiller: id === "CHL1",
          chillerOn,
        });
        const indSpec = statusToIndicatorColor(opState);
        const isSelected =
          selectedTarget?.kind === "asset" && selectedTarget.id === id;
        const isHovered = hoveredId === id;

        return (
          <group
            key={id}
            name={id}
            position={[xCenter, 0, 0]}
            onPointerOver={(e: ThreeEvent<PointerEvent>) => {
              e.stopPropagation();
              onHoverChange(id);
            }}
            onPointerOut={(e: ThreeEvent<PointerEvent>) => {
              e.stopPropagation();
              onHoverChange(null);
            }}
            onClick={(e: ThreeEvent<MouseEvent>) => {
              e.stopPropagation();
              onSelectAsset(id);
            }}
          >
            <mesh position={[0, dims.height / 2, 0]}>
              <boxGeometry
                args={[dims.width * 0.86, dims.height * 0.88, dims.depth * 0.86]}
              />
              <meshStandardMaterial
                color={steelTint.colorHex}
                roughness={SCENE_THEME.materials.bodySteel.roughness}
                metalness={SCENE_THEME.materials.bodySteel.metalness}
              />
            </mesh>
            <mesh position={[0, 0.14, 0]}>
              <boxGeometry args={[dims.width * 0.94, 0.28, dims.depth * 0.94]} />
              <meshStandardMaterial
                color={SCENE_THEME.materials.darkBase.color}
                roughness={0.62}
              />
            </mesh>
            <mesh position={[0, dims.height + 0.12, 0]}>
              <sphereGeometry args={[0.11, 14, 14]} />
              <meshStandardMaterial
                color={indSpec.colorHex}
                emissive={indSpec.colorHex}
                emissiveIntensity={indSpec.light === "dim" ? 0.05 : 1.1}
              />
            </mesh>
            <SelectionFloorRectHalo
              width={dims.width}
              depth={dims.depth}
              color={meta.color}
              isSelected={isSelected}
              isHovered={isHovered}
            />
          </group>
        );
      })}
    </group>
  );
};

interface GlbErrorBoundaryProps {
  onErrorFallback: () => void;
  fallback: React.ReactNode;
  children: React.ReactNode;
}

interface GlbErrorBoundaryState {
  hasError: boolean;
}

export class GlbErrorBoundary extends React.Component<
  GlbErrorBoundaryProps,
  GlbErrorBoundaryState
> {
  state: GlbErrorBoundaryState = { hasError: false };

  static getDerivedStateFromError(): GlbErrorBoundaryState {
    return { hasError: true };
  }

  componentDidCatch(): void {
    this.props.onErrorFallback();
  }

  render(): React.ReactNode {
    if (this.state.hasError) {
      return this.props.fallback;
    }
    return this.props.children;
  }
}
