import React, { useEffect, useMemo, useRef } from "react";
import { useGLTF } from "@react-three/drei";
import { useThree, type ThreeEvent } from "@react-three/fiber";
import * as THREE from "three";
import { mergeGeometries } from "three/examples/jsm/utils/BufferGeometryUtils.js";
import type { AssetId, TelemetryFrame } from "../types/api";
import {
  ALL_MODEL_URLS,
  GLB_FAILED_FLAG,
  configureSafeGlbLoader,
  setGlbFallbackHandler,
} from "./glbLoader";
import {
  classifyIndicatorState,
  computeStructureHeatStyle,
} from "./mapping";
import {
  MODEL_ROLES,
  classifyNodeRole,
  type ModelRole,
} from "./modelRoles";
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

interface AssetGlbBundle {
  assetId: AssetId;
  geometries: Partial<Record<ModelRole, THREE.BufferGeometry>>;
  materials: Record<ModelRole, THREE.MeshStandardMaterial>;
  disposed: boolean;
}

function getSourceMaterialName(mat: THREE.Material | THREE.Material[]): string {
  const first = Array.isArray(mat) ? mat[0] : mat;
  return first?.name ?? "";
}

function getSourceAmberProps(mat: THREE.Material | THREE.Material[]): {
  color: THREE.Color;
  roughness: number;
  metalness: number;
} {
  const first = Array.isArray(mat) ? mat[0] : mat;
  if (first instanceof THREE.MeshStandardMaterial) {
    return {
      color: first.color.clone(),
      roughness: first.roughness,
      metalness: first.metalness,
    };
  }
  return {
    color: new THREE.Color(SCENE_THEME.materials.accentFallback.color),
    roughness: SCENE_THEME.materials.accentFallback.roughness,
    metalness: SCENE_THEME.materials.accentFallback.metalness,
  };
}

function normalizeGeometryForMerge(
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

function buildAssetGlbBundle(
  assetId: AssetId,
  gltfScene: THREE.Object3D
): AssetGlbBundle {
  gltfScene.updateMatrixWorld(true);

  const buckets: Record<ModelRole, THREE.BufferGeometry[]> = {
    structure: [],
    dark: [],
    bright: [],
    screen: [],
    accent: [],
  };

  let amberProps: { color: THREE.Color; roughness: number; metalness: number } = {
    color: new THREE.Color(SCENE_THEME.materials.accentFallback.color),
    roughness: SCENE_THEME.materials.accentFallback.roughness,
    metalness: SCENE_THEME.materials.accentFallback.metalness,
  };
  let foundAmber = false;

  gltfScene.traverse((obj) => {
    if (!(obj instanceof THREE.Mesh) || !obj.geometry) {
      return;
    }
    const matName = getSourceMaterialName(obj.material);
    const { role } = classifyNodeRole(obj.name || "", matName);
    if (role === "accent" && !foundAmber) {
      amberProps = getSourceAmberProps(obj.material);
      foundAmber = true;
    }
    buckets[role].push(normalizeGeometryForMerge(obj.geometry, obj.matrixWorld));
  });

  const geometries: Partial<Record<ModelRole, THREE.BufferGeometry>> = {};
  for (const role of MODEL_ROLES) {
    const list = buckets[role];
    if (list.length === 0) continue;
    const merged = mergeGeometries(list, false);
    for (const part of list) {
      part.dispose();
    }
    if (merged) {
      merged.computeBoundingSphere();
      geometries[role] = merged;
    }
  }

  const materials: Record<ModelRole, THREE.MeshStandardMaterial> = {
    structure: new THREE.MeshStandardMaterial({
      color: SCENE_THEME.materials.structure.color,
      roughness: SCENE_THEME.materials.structure.roughness,
      metalness: SCENE_THEME.materials.structure.metalness,
      emissive: new THREE.Color(SCENE_THEME.materials.structure.color),
      emissiveIntensity: 0.05,
    }),
    dark: new THREE.MeshStandardMaterial({
      color: SCENE_THEME.materials.dark.color,
      roughness: SCENE_THEME.materials.dark.roughness,
      metalness: SCENE_THEME.materials.dark.metalness,
    }),
    bright: new THREE.MeshStandardMaterial({
      color: SCENE_THEME.materials.bright.color,
      roughness: SCENE_THEME.materials.bright.roughness,
      metalness: SCENE_THEME.materials.bright.metalness,
    }),
    screen: new THREE.MeshStandardMaterial({
      color: SCENE_THEME.materials.screen.color,
      emissive: SCENE_THEME.materials.screen.emissive,
      emissiveIntensity: SCENE_THEME.materials.screen.emissiveIntensity,
      roughness: SCENE_THEME.materials.screen.roughness,
      metalness: SCENE_THEME.materials.screen.metalness,
    }),
    accent: new THREE.MeshStandardMaterial({
      color: amberProps.color,
      roughness: amberProps.roughness,
      metalness: amberProps.metalness,
    }),
  };

  return {
    assetId,
    geometries,
    materials,
    disposed: false,
  };
}

function disposeAssetGlbBundle(bundle: AssetGlbBundle): void {
  if (bundle.disposed) return;
  bundle.disposed = true;
  for (const geom of Object.values(bundle.geometries)) {
    geom?.dispose();
  }
  for (const mat of Object.values(bundle.materials)) {
    mat.dispose();
  }
}

export interface CellMachinesProps {
  frames: Partial<Record<AssetId, TelemetryFrame>>;
  tempLimitC: number;
  faultByAsset: Record<AssetId, boolean>;
  hoveredId: string | null;
  selectedTarget: SelectableTarget | null;
  onHoverChange: (id: string | null) => void;
  onSelectAsset: (id: AssetId) => void;
  onModelsReady: () => void;
}

const MachineIndicatorBeacon: React.FC<{
  assetId: AssetId;
  temp: number | null | undefined;
  tempLimitC: number;
  hasFault: boolean;
}> = ({ assetId, temp, tempLimitC, hasFault }) => {
  const meta = ASSET_IDENTITY[assetId];
  const state = classifyIndicatorState(temp, tempLimitC, hasFault);
  const color = SCENE_THEME.indicators[state];
  return (
    <mesh position={[meta.beaconOffset[0], meta.beaconOffset[1], meta.beaconOffset[2]]}>
      <sphereGeometry args={[0.14, 16, 16]} />
      <meshStandardMaterial
        color={color}
        emissive={color}
        emissiveIntensity={hasFault ? 1.1 : 0.75}
        roughness={0.25}
        metalness={0.1}
      />
    </mesh>
  );
};

const SelectionFloorHalo: React.FC<{
  assetId: AssetId;
  isSelected: boolean;
  isHovered: boolean;
}> = ({ assetId, isSelected, isHovered }) => {
  if (!isSelected && !isHovered) return null;
  const color = isSelected
    ? ASSET_IDENTITY[assetId].color
    : SCENE_THEME.utility.hoverOutline;
  const radius = assetId === "PRS1" || assetId === "CNV1" ? 1.65 : 1.35;
  return (
    <mesh position={[0, 0.025, 0]} rotation={[-Math.PI / 2, 0, 0]}>
      <ringGeometry args={[radius - 0.09, radius, 40]} />
      <meshBasicMaterial
        color={color}
        transparent
        opacity={isSelected ? 0.92 : 0.55}
        side={THREE.DoubleSide}
      />
    </mesh>
  );
};

export interface GlbCellMachinesProps extends CellMachinesProps {
  onGlbFallback: () => void;
}

/**
 * Loads and merges the 4 local GLB industrial assets via useGLTF when 3D opens,
 * tinting and glowing only each machine's cloned `structure` material from live heatRatio.
 */
export const GlbCellMachines: React.FC<GlbCellMachinesProps> = ({
  frames,
  tempLimitC,
  faultByAsset,
  hoveredId,
  selectedTarget,
  onHoverChange,
  onSelectAsset,
  onModelsReady,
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
  const bundlesRef = useRef<Record<AssetId, AssetGlbBundle> | null>(null);

  const bundles = useMemo(() => {
    if (
      bundlesRef.current &&
      !bundlesRef.current.CNC1.disposed &&
      !bundlesRef.current.PRS1.disposed
    ) {
      return bundlesRef.current;
    }
    const created: Record<AssetId, AssetGlbBundle> = {
      CNC1: buildAssetGlbBundle("CNC1", gltfs[0].scene),
      PRS1: buildAssetGlbBundle("PRS1", gltfs[1].scene),
      CNV1: buildAssetGlbBundle("CNV1", gltfs[2].scene),
      CHL1: buildAssetGlbBundle("CHL1", gltfs[3].scene),
    };
    bundlesRef.current = created;
    return created;
  }, [gltfs]);

  // Apply per-instance thermal blend & glow strictly to each asset's cloned `structure` role
  useEffect(() => {
    for (const id of ASSET_ORDER) {
      const bundle = bundles[id];
      if (bundle.disposed) continue;
      const frame = frames[id];
      const heat = computeStructureHeatStyle(
        frame?.temperature,
        tempLimitC,
        SCENE_THEME.materials.structure.color
      );
      const structMat = bundle.materials.structure;
      structMat.color.set(heat.colorHex);
      structMat.emissive.set(heat.emissiveHex);
      structMat.emissiveIntensity =
        hoveredId === id ||
        (selectedTarget?.kind === "asset" && selectedTarget.id === id)
          ? Math.min(0.45, heat.emissiveIntensity + 0.08)
          : heat.emissiveIntensity;
    }
    invalidate();
  }, [bundles, frames, tempLimitC, hoveredId, selectedTarget, invalidate]);

  useEffect(() => {
    mountedRef.current = true;
    const anyInvalid =
      gltfs.some((g) => Boolean(g.scene?.userData?.[GLB_FAILED_FLAG])) ||
      ASSET_ORDER.some((id) => Object.keys(bundles[id].geometries).length === 0);
    if (anyInvalid) {
      onGlbFallback();
    } else {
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
              disposeAssetGlbBundle(active[id]);
            }
            bundlesRef.current = null;
          }
        }
      });
    };
  }, [gltfs, bundles, onModelsReady, onGlbFallback, invalidate]);

  return (
    <group name="glb-cell-machines">
      {ASSET_ORDER.map((id) => {
        const meta = ASSET_IDENTITY[id];
        const bundle = bundles[id];
        const frame = frames[id];
        const isSelected =
          selectedTarget?.kind === "asset" && selectedTarget.id === id;
        const isHovered = hoveredId === id;

        return (
          <group
            key={id}
            position={[meta.position[0], meta.position[1], meta.position[2]]}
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
            <group
              scale={[UNIFORM_MODEL_SCALE, UNIFORM_MODEL_SCALE, UNIFORM_MODEL_SCALE]}
              rotation={[0, MODEL_FRONT_ROTATION_Y, 0]}
            >
              {MODEL_ROLES.map((role) => {
                const geom = bundle.geometries[role];
                if (!geom) return null;
                return (
                  <mesh
                    key={role}
                    geometry={geom}
                    material={bundle.materials[role]}
                  />
                );
              })}
            </group>

            <SelectionFloorHalo
              assetId={id}
              isSelected={isSelected}
              isHovered={isHovered}
            />

            <MachineIndicatorBeacon
              assetId={id}
              temp={frame?.temperature}
              tempLimitC={tempLimitC}
              hasFault={faultByAsset[id]}
            />
          </group>
        );
      })}
    </group>
  );
};

/**
 * Automatic primitive fallback if any GLB fails to load or parse, preserving
 * heat coloring, selection, indicator beacons, and zero-error operation.
 */
export const PrimitiveCellMachines: React.FC<CellMachinesProps> = ({
  frames,
  tempLimitC,
  faultByAsset,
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

  const cncHeat = computeStructureHeatStyle(
    frames.CNC1?.temperature,
    tempLimitC,
    SCENE_THEME.materials.structure.color
  );
  const prsHeat = computeStructureHeatStyle(
    frames.PRS1?.temperature,
    tempLimitC,
    SCENE_THEME.materials.structure.color
  );
  const cnvHeat = computeStructureHeatStyle(
    frames.CNV1?.temperature,
    tempLimitC,
    SCENE_THEME.materials.structure.color
  );
  const chlHeat = computeStructureHeatStyle(
    frames.CHL1?.temperature,
    tempLimitC,
    SCENE_THEME.materials.structure.color
  );

  const renderInteractiveGroup = (
    id: AssetId,
    children: React.ReactNode
  ) => {
    const meta = ASSET_IDENTITY[id];
    const isSelected = selectedTarget?.kind === "asset" && selectedTarget.id === id;
    const isHovered = hoveredId === id;
    return (
      <group
        key={id}
        position={[meta.position[0], meta.position[1], meta.position[2]]}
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
        {children}
        <SelectionFloorHalo
          assetId={id}
          isSelected={isSelected}
          isHovered={isHovered}
        />
        <MachineIndicatorBeacon
          assetId={id}
          temp={frames[id]?.temperature}
          tempLimitC={tempLimitC}
          hasFault={faultByAsset[id]}
        />
      </group>
    );
  };

  return (
    <group name="primitive-cell-machines" data-testid="plant3d-primitive-fallback">
      {renderInteractiveGroup(
        "CNC1",
        <>
          <mesh position={[0, 0.72, 0]}>
            <boxGeometry args={[1.65, 1.44, 1.45]} />
            <meshStandardMaterial
              color={cncHeat.colorHex}
              emissive={cncHeat.emissiveHex}
              emissiveIntensity={cncHeat.emissiveIntensity}
              roughness={SCENE_THEME.materials.structure.roughness}
              metalness={SCENE_THEME.materials.structure.metalness}
            />
          </mesh>
          <mesh position={[0, 1.75, 0]}>
            <boxGeometry args={[0.8, 0.62, 0.75]} />
            <meshStandardMaterial
              color={SCENE_THEME.materials.bright.color}
              roughness={SCENE_THEME.materials.bright.roughness}
              metalness={SCENE_THEME.materials.bright.metalness}
            />
          </mesh>
          <mesh position={[0, 0.14, 0]}>
            <boxGeometry args={[1.76, 0.28, 1.56]} />
            <meshStandardMaterial
              color={SCENE_THEME.materials.dark.color}
              roughness={SCENE_THEME.materials.dark.roughness}
              metalness={SCENE_THEME.materials.dark.metalness}
            />
          </mesh>
        </>
      )}

      {renderInteractiveGroup(
        "PRS1",
        <>
          <mesh position={[0, 0.96, 0]}>
            <boxGeometry args={[2.05, 1.92, 1.45]} />
            <meshStandardMaterial
              color={prsHeat.colorHex}
              emissive={prsHeat.emissiveHex}
              emissiveIntensity={prsHeat.emissiveIntensity}
              roughness={SCENE_THEME.materials.structure.roughness}
              metalness={SCENE_THEME.materials.structure.metalness}
            />
          </mesh>
          <mesh position={[0, 2.25, 0]}>
            <cylinderGeometry args={[0.45, 0.45, 0.72, 20]} />
            <meshStandardMaterial
              color={SCENE_THEME.materials.bright.color}
              roughness={SCENE_THEME.materials.bright.roughness}
              metalness={SCENE_THEME.materials.bright.metalness}
            />
          </mesh>
          <mesh position={[0, 0.12, 0]}>
            <boxGeometry args={[2.22, 0.24, 1.6]} />
            <meshStandardMaterial
              color={SCENE_THEME.materials.dark.color}
              roughness={SCENE_THEME.materials.dark.roughness}
              metalness={SCENE_THEME.materials.dark.metalness}
            />
          </mesh>
        </>
      )}

      {renderInteractiveGroup(
        "CNV1",
        <>
          <mesh position={[0, 0.38, 0]}>
            <boxGeometry args={[2.6, 0.36, 0.92]} />
            <meshStandardMaterial
              color={cnvHeat.colorHex}
              emissive={cnvHeat.emissiveHex}
              emissiveIntensity={cnvHeat.emissiveIntensity}
              roughness={SCENE_THEME.materials.structure.roughness}
              metalness={SCENE_THEME.materials.structure.metalness}
            />
          </mesh>
          <mesh position={[0, 0.12, 0]}>
            <boxGeometry args={[2.4, 0.24, 0.75]} />
            <meshStandardMaterial
              color={SCENE_THEME.materials.dark.color}
              roughness={SCENE_THEME.materials.dark.roughness}
              metalness={SCENE_THEME.materials.dark.metalness}
            />
          </mesh>
        </>
      )}

      {renderInteractiveGroup(
        "CHL1",
        <>
          <mesh position={[0, 0.76, 0]}>
            <boxGeometry args={[1.65, 1.4, 1.1]} />
            <meshStandardMaterial
              color={chlHeat.colorHex}
              emissive={chlHeat.emissiveHex}
              emissiveIntensity={chlHeat.emissiveIntensity}
              roughness={SCENE_THEME.materials.structure.roughness}
              metalness={SCENE_THEME.materials.structure.metalness}
            />
          </mesh>
          <mesh position={[0, 1.52, 0]}>
            <cylinderGeometry args={[0.38, 0.38, 0.18, 20]} />
            <meshStandardMaterial
              color={SCENE_THEME.materials.bright.color}
              roughness={SCENE_THEME.materials.bright.roughness}
              metalness={SCENE_THEME.materials.bright.metalness}
            />
          </mesh>
        </>
      )}
    </group>
  );
};

interface GlbErrorBoundaryProps {
  onErrorFallback: (err: Error) => void;
  fallback: React.ReactNode;
  children: React.ReactNode;
}

interface GlbErrorBoundaryState {
  failed: boolean;
}

/**
 * Inner scene boundary catching individual GLB fetch/parse errors so the 3D tile
 * degrades gracefully to primitives without tripping the outer 2D boundary.
 */
export class GlbErrorBoundary extends React.Component<
  GlbErrorBoundaryProps,
  GlbErrorBoundaryState
> {
  state: GlbErrorBoundaryState = { failed: false };

  static getDerivedStateFromError(): GlbErrorBoundaryState {
    return { failed: true };
  }

  componentDidCatch(error: Error): void {
    this.props.onErrorFallback(error);
  }

  render(): React.ReactNode {
    if (this.state.failed) {
      return this.props.fallback;
    }
    return this.props.children;
  }
}
