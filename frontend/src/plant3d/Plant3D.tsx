import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Canvas, useFrame, useThree, type ThreeEvent } from "@react-three/fiber";
import { Html, OrbitControls } from "@react-three/drei";
import * as THREE from "three";
import { planDisplayName, scenarioChangeLabels } from "../utils/planPresentation";
import type { ComponentRef } from "react";
import type {
  AssetId,
  GateResult,
  BranchResult,
  HourlyTrajectoryPoint,
  OverallTrustStatus,
  ProgressResponse,
  RunResponse,
  SensorHealth,
  SnapshotSummary,
  TelemetryFrame,
  TwinSnapshot,
} from "../types/api";
import {
  BUFFER_CNC_TO_PRS_CAPACITY,
  BUFFER_PRS_TO_CNV_CAPACITY,
  WARMUP_MS,
  resolveTemperatureLimitC,
} from "./displayConfig";
import {
  GlbCellMachines,
  GlbErrorBoundary,
  PrimitiveCellMachines,
  type CnvBeltMetrics,
  type SelectableTarget,
} from "./GlbMachine";
import { preloadCellModelsOnOpen } from "./glbLoader";
import {
  FALLBACK_MACHINE_SIZES,
  computeAutoFitCamera,
  computeProductionLineLayout,
  type ProductionLineLayout,
} from "./lineLayout";
import {
  computeBeltSpeed,
  deriveMachineOperationalState,
  queueToUnitCount,
  tariffTierToColor,
  tempToColor,
  trustToRingColor,
  verdictToColor,
} from "./mapping";
import { loadModelReport, type ModelSpecEntry } from "./modelSpec";
import { PlantOverlays, type ForkEntry } from "./PlantOverlays";
import { isSoftwareWebGL } from "./webgl";
import {
  ASSET_IDENTITY,
  ASSET_ORDER,
  LINE_STAGE_LAYOUT,
  SCENE_THEME,
} from "./sceneTheme";
import "./plant3d.css";

export interface Plant3DProps {
  snapshot: TwinSnapshot | null;
  summary: SnapshotSummary | null;
  frames: Partial<Record<AssetId, TelemetryFrame>>;
  overallTrustStatus: OverallTrustStatus;
  trustPolicyReason: string;
  sensorHealth: SensorHealth | null;
  activeGateResult: GateResult | null;
  runResponse: RunResponse | null;
  progress: ProgressResponse | null;
  running?: boolean;
  hidden?: boolean;
  onCanvasCreated?: (warmupMs: number) => void;
  selectedTarget?: SelectableTarget | null;
  onSelectTarget?: (target: SelectableTarget | null) => void;
  autoRotatePref?: boolean;
  onAutoRotateChange?: (enabled: boolean) => void;
  resetCounter?: number;
  futurePoint?: HourlyTrajectoryPoint | null;
  futureBranch?: BranchResult | null;
  compareIn3D?: boolean;
}

interface Plant3DDebugStats {
  mountCount: number;
  unmountCount: number;
  activeGeometries: number;
  activeTextures: number;
  lastUnmountGeometries: number;
  lastUnmountTextures: number;
  drawCalls: number;
  triangles: number;
}

declare global {
  interface Window {
    __TWINPILOT_PLANT3D_DEBUG__?: Plant3DDebugStats;
  }
}

type OrbitControlsInstance = ComponentRef<typeof OrbitControls>;

const NOOP_RAYCAST: THREE.Object3D["raycast"] = () => {};
const MAX_BAY_CUBES = BUFFER_CNC_TO_PRS_CAPACITY;
const TOTAL_INSTANCED_CUBES =
  MAX_BAY_CUBES + MAX_BAY_CUBES + SCENE_THEME.motion.cnvBeltCubesCount;

function createRoundedRectRingGeometry(
  width: number,
  depth: number,
  radius: number,
  thickness: number
): THREE.ShapeGeometry {
  const hw = width / 2;
  const hd = depth / 2;
  const r = Math.min(radius, hw * 0.4, hd * 0.4);

  const outer = new THREE.Shape();
  outer.moveTo(-hw + r, -hd);
  outer.lineTo(hw - r, -hd);
  outer.quadraticCurveTo(hw, -hd, hw, -hd + r);
  outer.lineTo(hw, hd - r);
  outer.quadraticCurveTo(hw, hd, hw - r, hd);
  outer.lineTo(-hw + r, hd);
  outer.quadraticCurveTo(-hw, hd, -hw, hd - r);
  outer.lineTo(-hw, -hd + r);
  outer.quadraticCurveTo(-hw, -hd, -hw + r, -hd);

  const ihw = Math.max(0.2, hw - thickness);
  const ihd = Math.max(0.2, hd - thickness);
  const ir = Math.max(0.05, r - thickness * 0.5);
  const inner = new THREE.Path();
  inner.moveTo(-ihw + ir, -ihd);
  inner.lineTo(-ihw, -ihd + ir);
  inner.lineTo(-ihw, ihd - ir);
  inner.quadraticCurveTo(-ihw, ihd, -ihw + ir, ihd);
  inner.lineTo(ihw - ir, ihd);
  inner.quadraticCurveTo(ihw, ihd, ihw, ihd - ir);
  inner.lineTo(ihw, -ihd + ir);
  inner.quadraticCurveTo(ihw, -ihd, ihw - ir, -ihd);
  inner.lineTo(-ihw + ir, -ihd);

  outer.holes.push(inner);
  const geom = new THREE.ShapeGeometry(outer, 12);
  geom.rotateX(-Math.PI / 2);
  return geom;
}

function createSharedChevronGeometry(): THREE.BufferGeometry {
  const shape = new THREE.Shape();
  shape.moveTo(-0.14, 0.12);
  shape.lineTo(0.16, 0.0);
  shape.lineTo(-0.14, -0.12);
  shape.lineTo(-0.04, 0.0);
  shape.closePath();
  const geo = new THREE.ShapeGeometry(shape);
  geo.rotateX(-Math.PI / 2);
  return geo;
}

function clampSphericalPosition(
  pos: THREE.Vector3,
  target: THREE.Vector3,
  minDist: number,
  maxDist: number,
  minAzimuth: number,
  maxAzimuth: number
): THREE.Vector3 {
  const offset = pos.clone().sub(target);
  const sph = new THREE.Spherical().setFromVector3(offset);
  sph.radius = THREE.MathUtils.clamp(sph.radius, minDist, maxDist);
  sph.phi = THREE.MathUtils.clamp(
    sph.phi,
    SCENE_THEME.camera.minPolarAngle,
    SCENE_THEME.camera.maxPolarAngle
  );
  if (Number.isFinite(minAzimuth) && Number.isFinite(maxAzimuth)) {
    sph.theta = THREE.MathUtils.clamp(sph.theta, minAzimuth, maxAzimuth);
  }
  return new THREE.Vector3().setFromSpherical(sph).add(target);
}

function disposeSceneResources(
  scene: THREE.Scene,
  gl: THREE.WebGLRenderer
): { geometries: number; textures: number } {
  const disposableTextures = new Set<THREE.Texture>();
  const disposableMaterials = new Set<THREE.Material>();
  const disposableGeometries = new Set<THREE.BufferGeometry>();

  scene.traverse((obj) => {
    if (
      obj instanceof THREE.Mesh ||
      obj instanceof THREE.Line ||
      obj instanceof THREE.Points
    ) {
      if (obj.geometry) {
        disposableGeometries.add(obj.geometry);
      }
      const mats = Array.isArray(obj.material) ? obj.material : [obj.material];
      for (const mat of mats) {
        if (!mat) continue;
        disposableMaterials.add(mat);
        for (const val of Object.values(mat)) {
          if (val instanceof THREE.Texture) {
            disposableTextures.add(val);
          }
        }
      }
    }
  });

  for (const tex of disposableTextures) tex.dispose();
  for (const mat of disposableMaterials) mat.dispose();
  for (const geom of disposableGeometries) geom.dispose();
  scene.clear();
  gl.renderLists.dispose();
  gl.dispose();

  return {
    geometries: gl.info.memory.geometries,
    textures: gl.info.memory.textures,
  };
}

interface SceneLifecycleHelperProps {
  controlsRef: React.RefObject<OrbitControlsInstance | null>;
  layout: ProductionLineLayout;
  resetCounter: number;
  isPaused: boolean;
  modelsReadyRef: React.MutableRefObject<boolean>;
  selectedTarget: SelectableTarget | null;
  forkEntries: readonly ForkEntry[];
  autoRotateActive: boolean;
  hasForks: boolean;
  userOrbitedRef: React.MutableRefObject<boolean>;
  onCancelTransitionRef: React.MutableRefObject<boolean>;
}

const SceneLifecycleHelper: React.FC<SceneLifecycleHelperProps> = ({
  controlsRef,
  layout,
  resetCounter,
  isPaused,
  modelsReadyRef,
  selectedTarget,
  forkEntries,
  autoRotateActive,
  hasForks,
  userOrbitedRef,
  onCancelTransitionRef,
}) => {
  const { gl, scene, camera, invalidate, size } = useThree();
  const hasCountedMountRef = useRef(false);
  const seenPostCommitFrameRef = useRef(false);
  const isActiveRef = useRef(false);
  const sweepPhaseRef = useRef(0);

  const fittedCamera = useMemo(() => {
    const aspect = size.height > 0 ? size.width / size.height : 16 / 7;
    const effectiveMargin =
      size.width > 0 && size.width < 520
        ? Math.max(SCENE_THEME.camera.fitMarginRatio, 0.16)
        : SCENE_THEME.camera.fitMarginRatio;
    return computeAutoFitCamera({
      layout,
      fovDeg: SCENE_THEME.camera.fov,
      aspect,
      elevationDeg: SCENE_THEME.camera.elevationDeg,
      azimuthDeg: SCENE_THEME.camera.azimuthDeg,
      marginRatio: effectiveMargin,
      rearIncludeZ: hasForks ? LINE_STAGE_LAYOUT.forkPlatformPosition[2] - 1.2 : -layout.maxDepthM / 2,
      targetY: hasForks ? 1.5 : 1.35,
      targetZ: hasForks ? -0.95 : -0.15,
    });
  }, [layout, size.width, size.height, hasForks]);

  const minAzimuth = -Infinity;
  const maxAzimuth = Infinity;

  const transitionRef = useRef<{
    active: boolean;
    desiredPos: THREE.Vector3;
    desiredTarget: THREE.Vector3;
  }>({
    active: false,
    desiredPos: new THREE.Vector3(...fittedCamera.position),
    desiredTarget: new THREE.Vector3(...fittedCamera.target),
  });

  useEffect(() => {
    isActiveRef.current = true;
    return () => {
      isActiveRef.current = false;
      queueMicrotask(() => {
        if (isActiveRef.current || gl.domElement.isConnected) {
          return;
        }
        const remaining = disposeSceneResources(scene, gl);
        const cur = window.__TWINPILOT_PLANT3D_DEBUG__;
        window.__TWINPILOT_PLANT3D_DEBUG__ = {
          mountCount: cur?.mountCount ?? 1,
          unmountCount: (cur?.unmountCount ?? 0) + 1,
          activeGeometries: remaining.geometries,
          activeTextures: remaining.textures,
          lastUnmountGeometries: remaining.geometries,
          lastUnmountTextures: remaining.textures,
          drawCalls: cur?.drawCalls ?? 0,
          triangles: cur?.triangles ?? 0,
        };
      });
    };
  }, [gl, scene]);

  // Apply fitted default view on mount, resize, or layout measurement unless user manually orbited or selected
  useEffect(() => {
    if (selectedTarget !== null || userOrbitedRef.current) return;
    const controls = controlsRef.current;
    if (controls) {
      controls.minDistance = fittedCamera.minDistance;
      controls.maxDistance = fittedCamera.maxDistance;
      controls.minAzimuthAngle = minAzimuth;
      controls.maxAzimuthAngle = maxAzimuth;
      controls.minPolarAngle = SCENE_THEME.camera.minPolarAngle;
      controls.maxPolarAngle = SCENE_THEME.camera.maxPolarAngle;
      controls.target.set(...fittedCamera.target);
      camera.position.set(...fittedCamera.position);
      controls.update();
    } else {
      camera.position.set(...fittedCamera.position);
      camera.lookAt(...fittedCamera.target);
    }
    invalidate();
  }, [
    fittedCamera,
    minAzimuth,
    maxAzimuth,
    selectedTarget,
    userOrbitedRef,
    controlsRef,
    camera,
    invalidate,
  ]);

  // Smooth camera transition toward clicked/selected machine or fork ghost
  useEffect(() => {
    if (!selectedTarget) return;
    onCancelTransitionRef.current = false;

    if (selectedTarget.kind === "asset") {
      const id = selectedTarget.id;
      const meta = ASSET_IDENTITY[id];
      const xCenter = layout.centers[id];
      const h = layout.sizes[id].height;
      const rawTarget = new THREE.Vector3(xCenter, h * 0.46, 0);
      const rawPos = clampSphericalPosition(
        new THREE.Vector3(
          xCenter + meta.inspectDistanceOffset[0],
          meta.inspectDistanceOffset[1],
          meta.inspectDistanceOffset[2]
        ),
        rawTarget,
        fittedCamera.minDistance,
        fittedCamera.maxDistance,
        minAzimuth,
        maxAzimuth
      );
      transitionRef.current = {
        active: true,
        desiredPos: rawPos,
        desiredTarget: rawTarget,
      };
      invalidate();
      return;
    }

    const idx = forkEntries.findIndex((f) => f.key === selectedTarget.key);
    if (idx >= 0) {
      const startX =
        LINE_STAGE_LAYOUT.forkPlatformPosition[0] -
        ((forkEntries.length - 1) * LINE_STAGE_LAYOUT.forkSpacing) / 2;
      const ghostX = startX + idx * LINE_STAGE_LAYOUT.forkSpacing;
      const ghostZ = LINE_STAGE_LAYOUT.forkPlatformPosition[2];
      const rawTarget = new THREE.Vector3(ghostX, 1.1, ghostZ);
      const rawPos = clampSphericalPosition(
        new THREE.Vector3(ghostX - 1.2, 4.9, ghostZ + 7.4),
        rawTarget,
        fittedCamera.minDistance,
        fittedCamera.maxDistance,
        minAzimuth,
        maxAzimuth
      );
      transitionRef.current = {
        active: true,
        desiredPos: rawPos,
        desiredTarget: rawTarget,
      };
      invalidate();
    }
  }, [
    selectedTarget,
    layout,
    forkEntries,
    fittedCamera,
    minAzimuth,
    maxAzimuth,
    invalidate,
    onCancelTransitionRef,
  ]);

  useEffect(() => {
    if (resetCounter === 0) return;
    onCancelTransitionRef.current = false;
    userOrbitedRef.current = false;
    sweepPhaseRef.current = 0;
    camera.position.set(...fittedCamera.position);
    if (controlsRef.current) {
      controlsRef.current.target.set(...fittedCamera.target);
      controlsRef.current.update();
    }
    transitionRef.current.active = false;
    invalidate();
  }, [
    resetCounter,
    fittedCamera,
    camera,
    controlsRef,
    userOrbitedRef,
    onCancelTransitionRef,
    invalidate,
  ]);

  useEffect(() => {
    if (!isPaused) {
      invalidate();
    }
  }, [isPaused, size.width, size.height, invalidate]);

  useFrame((_state, delta) => {
    if (modelsReadyRef.current && !hasCountedMountRef.current) {
      if (!seenPostCommitFrameRef.current) {
        seenPostCommitFrameRef.current = true;
        window.setTimeout(() => {
          if (!isActiveRef.current || hasCountedMountRef.current) return;
          hasCountedMountRef.current = true;
          const prev = window.__TWINPILOT_PLANT3D_DEBUG__;
          window.__TWINPILOT_PLANT3D_DEBUG__ = {
            mountCount: (prev?.mountCount ?? 0) + 1,
            unmountCount: prev?.unmountCount ?? 0,
            activeGeometries: gl.info.memory.geometries,
            activeTextures: gl.info.memory.textures,
            lastUnmountGeometries: prev?.lastUnmountGeometries ?? 0,
            lastUnmountTextures: prev?.lastUnmountTextures ?? 0,
            drawCalls: gl.info.render.calls,
            triangles: gl.info.render.triangles,
          };
        }, 0);
      }
    } else {
      const cur = window.__TWINPILOT_PLANT3D_DEBUG__;
      if (cur) {
        cur.activeGeometries = gl.info.memory.geometries;
        cur.activeTextures = gl.info.memory.textures;
        cur.drawCalls = gl.info.render.calls;
        cur.triangles = gl.info.render.triangles;
      }
    }

    const controls = controlsRef.current;
    if (!controls) return;

    if (onCancelTransitionRef.current) {
      transitionRef.current.active = false;
    }

    const tr = transitionRef.current;
    if (tr.active) {
      const alpha =
        1 - Math.exp(-SCENE_THEME.camera.easeSpeed * Math.min(delta, 0.1));
      camera.position.lerp(tr.desiredPos, alpha);
      controls.target.lerp(tr.desiredTarget, alpha);
      controls.update();

      if (
        camera.position.distanceTo(tr.desiredPos) < 0.03 &&
        controls.target.distanceTo(tr.desiredTarget) < 0.03
      ) {
        camera.position.copy(tr.desiredPos);
        controls.target.copy(tr.desiredTarget);
        controls.update();
        tr.active = false;
      } else {
        invalidate();
      }
      return;
    }

    // Continuous 360-deg horizontal orbit around default target when idle and Auto-rotate enabled
    if (autoRotateActive && selectedTarget === null) {
      sweepPhaseRef.current =
        (sweepPhaseRef.current +
          Math.min(delta, 0.15) * SCENE_THEME.motion.autoRotateSweepFreqRadPerS) %
        (Math.PI * 2);
      const az = fittedCamera.defaultAzimuthRad + sweepPhaseRef.current;
      const polar = fittedCamera.defaultPolarRad;
      const r = fittedCamera.distance;
      const [tx, ty, tz] = fittedCamera.target;
      camera.position.set(
        tx + r * Math.sin(polar) * Math.sin(az),
        ty + r * Math.cos(polar),
        tz + r * Math.sin(polar) * Math.cos(az)
      );
      controls.target.set(tx, ty, tz);
      controls.update();
    }
  });

  return null;
};

interface PlantSceneContentProps extends Plant3DProps {
  controlsRef: React.RefObject<OrbitControlsInstance | null>;
  htmlPortalRef: React.RefObject<HTMLDivElement>;
  resetCounter: number;
  isPaused: boolean;
  modelsReadyRef: React.MutableRefObject<boolean>;
  usingPrimitiveFallback: boolean;
  selectedTarget: SelectableTarget | null;
  hoveredId: string | null;
  autoRotateActive: boolean;
  hasFreshFrame: boolean;
  prefersReducedMotion: boolean;
  forkEntries: readonly ForkEntry[];
  reportEntries: readonly ModelSpecEntry[] | null;
  userOrbitedRef: React.MutableRefObject<boolean>;
  onHoverChange: (id: string | null) => void;
  onSelectAsset: (id: AssetId) => void;
  onSelectGhost: (key: string) => void;
  onDeselect: () => void;
  onUserInteraction: () => void;
  onUserInteractionStart: () => void;
  onModelsReady: () => void;
  onGlbFallback: () => void;
  cancelTransitionRef: React.MutableRefObject<boolean>;
}

const PlantSceneContent: React.FC<PlantSceneContentProps> = ({
  snapshot,
  frames,
  overallTrustStatus,
  sensorHealth,
  activeGateResult,
  progress,
  running = false,
  futurePoint,
  futureBranch,
  isPaused,
  controlsRef,
  htmlPortalRef,
  resetCounter,
  modelsReadyRef,
  usingPrimitiveFallback,
  selectedTarget,
  hoveredId,
  autoRotateActive,
  hasFreshFrame,
  prefersReducedMotion,
  forkEntries,
  reportEntries,
  userOrbitedRef,
  onHoverChange,
  onSelectAsset,
  onSelectGhost,
  onDeselect,
  onUserInteraction,
  onUserInteractionStart,
  onModelsReady,
  onGlbFallback,
  cancelTransitionRef,
}) => {
  const { invalidate } = useThree();

  const [lineLayout, setLineLayout] = useState<ProductionLineLayout>(() =>
    computeProductionLineLayout(FALLBACK_MACHINE_SIZES)
  );
  const [prs1GhostGeo, setPrs1GhostGeo] = useState<THREE.BufferGeometry | null>(
    null
  );
  const [cnvBeltMetrics, setCnvBeltMetrics] = useState<CnvBeltMetrics>({
    beltTopY: 0.96,
    beltSpanX: 2.55,
    beltCenterOffsetX: 0,
  });

  const handleLayoutComputed = useCallback(
    (
      nextLayout: ProductionLineLayout,
      nextGhostGeo: THREE.BufferGeometry | null,
      nextBeltMetrics: CnvBeltMetrics | null
    ) => {
      setLineLayout(nextLayout);
      if (nextGhostGeo) {
        setPrs1GhostGeo(nextGhostGeo);
      }
      if (nextBeltMetrics) {
        setCnvBeltMetrics(nextBeltMetrics);
      }
    },
    []
  );

  const cnc = frames.CNC1;
  const prs = frames.PRS1;
  const cnv = frames.CNV1;
  const chl = frames.CHL1;

  const tempLimitC = resolveTemperatureLimitC(activeGateResult);
  const buf1 = futurePoint?.buffer_cnc_to_prs ?? prs?.queue_length ?? snapshot?.buffer_cnc_to_prs ?? 0;
  const buf2 = futurePoint?.buffer_prs_to_cnv ?? cnv?.queue_length ?? snapshot?.buffer_prs_to_cnv ?? 0;
  const chillerOn = snapshot?.chiller_on ?? true;
  const tariffTier =
    futurePoint?.tariff_tier || prs?.tariff_tier || cnc?.tariff_tier || cnv?.tariff_tier || "mid";

  const buf1CubeCount = queueToUnitCount(
    buf1,
    BUFFER_CNC_TO_PRS_CAPACITY,
    BUFFER_CNC_TO_PRS_CAPACITY
  );
  const buf2CubeCount = queueToUnitCount(
    buf2,
    BUFFER_PRS_TO_CNV_CAPACITY,
    BUFFER_PRS_TO_CNV_CAPACITY
  );

  const ringColor = trustToRingColor(overallTrustStatus);
  const tariffColor = tariffTierToColor(tariffTier);

  const cnvOpState = deriveMachineOperationalState({
    hasFrame: Boolean(cnv) && hasFreshFrame,
    rpmMultiplier: cnv?.rpm_multiplier,
    temperature: cnv?.temperature,
    vibration: cnv?.vibration,
    powerKw: cnv?.power_kw,
    snapshotRunning: snapshot?.assets.CNV1?.running,
    underMaintenance: snapshot?.assets.CNV1?.under_maintenance,
    underRepair: snapshot?.assets.CNV1?.under_repair,
  });
  const beltSpeed = computeBeltSpeed(
    futureBranch?.scenario.speed_multiplier ?? cnv?.rpm_multiplier,
    hasFreshFrame && cnvOpState === "running"
  );

  const faultByAsset = useMemo<Record<AssetId, boolean>>(() => {
    const checkAsset = (assetId: AssetId, frame: TelemetryFrame | undefined) => {
      const missingField =
        frame !== undefined &&
        (frame.temperature === null ||
          frame.vibration === null ||
          frame.power_kw === null);
      if (missingField) return true;
      if (!sensorHealth || sensorHealth.healthy) return false;
      if (sensorHealth.fault_tags.length === 0) return assetId === "PRS1";
      return sensorHealth.fault_tags.some((tag) => tag.startsWith(assetId));
    };
    return {
      CNC1: checkAsset("CNC1", cnc),
      PRS1: checkAsset("PRS1", prs),
      CNV1: checkAsset("CNV1", cnv),
      CHL1: checkAsset("CHL1", chl),
    };
  }, [cnc, prs, cnv, chl, sensorHealth]);

  // Single instanced cube mesh for Bay 1, Bay 2, and CNV1 belt stream (1 draw call)
  const instancedCubesRef = useRef<THREE.InstancedMesh | null>(null);
  const sharedUnitCubeGeo = useMemo(
    () => new THREE.BoxGeometry(0.16, 0.16, 0.16),
    []
  );
  const sharedUnitCubeMat = useMemo(
    () =>
      new THREE.MeshStandardMaterial({
        color: SCENE_THEME.utility.unitBox,
        emissive: SCENE_THEME.utility.unitBoxEmissive,
        emissiveIntensity: 0.35,
        roughness: 0.38,
        metalness: 0.24,
      }),
    []
  );
  const chevronGeo = useMemo(() => createSharedChevronGeometry(), []);

  useEffect(() => {
    return () => {
      sharedUnitCubeGeo.dispose();
      sharedUnitCubeMat.dispose();
      chevronGeo.dispose();
    };
  }, [sharedUnitCubeGeo, sharedUnitCubeMat, chevronGeo]);

  // Rounded-rectangle trust ring geometry rebuilt cleanly when layout bounds stabilize
  const ringWidth = lineLayout.totalLengthM + LINE_STAGE_LAYOUT.trustRingPaddingX * 2;
  const ringDepth = lineLayout.maxDepthM + LINE_STAGE_LAYOUT.trustRingPaddingZ * 2;
  const trustRingGeo = useMemo(
    () => createRoundedRectRingGeometry(ringWidth, ringDepth, 0.72, 0.11),
    [ringWidth, ringDepth]
  );

  useEffect(() => {
    return () => {
      trustRingGeo.dispose();
    };
  }, [trustRingGeo]);

  const dummyMatrix = useMemo(() => new THREE.Object3D(), []);
  const conveyorOffsetRef = useRef(0);
  const pipeMat1Ref = useRef<THREE.MeshStandardMaterial | null>(null);
  const pipeMat2Ref = useRef<THREE.MeshStandardMaterial | null>(null);

  const chlRunning = Boolean(chillerOn && hasFreshFrame);
  const anyMotionActive =
    !isPaused &&
    !prefersReducedMotion &&
    (autoRotateActive ||
      beltSpeed > 0 ||
      hasFreshFrame ||
      chlRunning);

  // Cap animated invalidate loop strictly at <= 30 Hz when any motion is active
  useEffect(() => {
    if (!anyMotionActive || typeof window === "undefined") {
      return;
    }
    const intervalMs = Math.ceil(1000 / SCENE_THEME.motion.maxRenderFps);
    const intervalId = window.setInterval(() => {
      invalidate();
    }, intervalMs);
    return () => {
      window.clearInterval(intervalId);
    };
  }, [anyMotionActive, invalidate]);

  useEffect(() => {
    if (!isPaused) {
      invalidate();
    }
  }, [
    isPaused,
    frames,
    snapshot,
    overallTrustStatus,
    activeGateResult,
    forkEntries,
    selectedTarget,
    progress,
    running,
    invalidate,
  ]);

  useFrame((_state, delta) => {
    const safeDelta = Math.min(delta, 0.15);
    const nowSec = performance.now() / 1000;

    // Update coolant pipe pulse when chiller is on
    const pipePulse =
      chlRunning && !prefersReducedMotion
        ? 0.25 + 0.35 * (0.5 + 0.5 * Math.sin(nowSec * 3.8))
        : chlRunning
          ? 0.3
          : 0.04;
    const tariffFlow = futurePoint?.tariff_tier === "peak" ? 1.45 : 1;
    if (pipeMat1Ref.current) {
      pipeMat1Ref.current.emissiveIntensity = pipePulse * tariffFlow;
    }
    if (pipeMat2Ref.current) {
      pipeMat2Ref.current.emissiveIntensity = pipePulse * tariffFlow;
    }

    // Update InstancedMesh (Bay 1 cubes 0..19, Bay 2 cubes 20..39, CNV1 belt cubes 40..45)
    const inst = instancedCubesRef.current;
    if (!inst) return;

    const placeBayCube = (
      instanceIdx: number,
      bayCenterX: number,
      slotIdx: number,
      visible: boolean
    ) => {
      if (!visible) {
        dummyMatrix.position.set(0, -10, 0);
        dummyMatrix.scale.set(0, 0, 0);
      } else {
        const col = slotIdx % 5;
        const row = Math.floor(slotIdx / 5) % 2;
        const layer = Math.floor(slotIdx / 10);
        dummyMatrix.position.set(
          bayCenterX - 0.44 + col * 0.22,
          0.14 + layer * 0.19,
          -0.16 + row * 0.32
        );
        dummyMatrix.scale.set(1, 1, 1);
      }
      dummyMatrix.updateMatrix();
      inst.setMatrixAt(instanceIdx, dummyMatrix.matrix);
    };

    for (let i = 0; i < MAX_BAY_CUBES; i += 1) {
      placeBayCube(i, lineLayout.bay1X, i, i < buf1CubeCount);
      placeBayCube(MAX_BAY_CUBES + i, lineLayout.bay2X, i, i < buf2CubeCount);
    }

    const beltSpan = cnvBeltMetrics.beltSpanX;
    if (beltSpeed > 0 && !prefersReducedMotion) {
      conveyorOffsetRef.current =
        (conveyorOffsetRef.current +
          safeDelta * beltSpeed * SCENE_THEME.motion.cnvBeltBaseSpeedMps) %
        beltSpan;
    }
    const beltStartX =
      lineLayout.centers.CNV1 + cnvBeltMetrics.beltCenterOffsetX - beltSpan / 2;
    const beltCubeY = cnvBeltMetrics.beltTopY + 0.085;
    const beltCubesCount = SCENE_THEME.motion.cnvBeltCubesCount;
    const showBeltStream = cnvOpState === "running" && hasFreshFrame;

    for (let i = 0; i < beltCubesCount; i += 1) {
      const idx = MAX_BAY_CUBES * 2 + i;
      if (!showBeltStream) {
        dummyMatrix.position.set(0, -10, 0);
        dummyMatrix.scale.set(0, 0, 0);
      } else {
        const u =
          ((i / beltCubesCount) * beltSpan + conveyorOffsetRef.current) %
          beltSpan;
        dummyMatrix.position.set(beltStartX + u, beltCubeY, 0);
        dummyMatrix.scale.set(1, 1, 1);
      }
      dummyMatrix.updateMatrix();
      inst.setMatrixAt(idx, dummyMatrix.matrix);
    }

    inst.instanceMatrix.needsUpdate = true;
  });

  const guideStartX = lineLayout.centers.CNC1;
  const guideEndX = lineLayout.centers.CNV1;
  const guideLen = Math.max(2, guideEndX - guideStartX);
  const guideCenterX = (guideStartX + guideEndX) / 2;
  const guideZ = SCENE_THEME.motion.floorGuideZ;
  const chevronXs = [
    lineLayout.bay1X,
    (lineLayout.bay1X + lineLayout.bay2X) / 2,
    lineLayout.bay2X,
  ];

  // Two rear floor coolant pipes from CHL1 to PRS1 and to CNC1
  const chlX = lineLayout.centers.CHL1;
  const prsX = lineLayout.centers.PRS1;
  const cncX = lineLayout.centers.CNC1;
  const pipe1Z = SCENE_THEME.motion.coolantPipeZ1;
  const pipe2Z = SCENE_THEME.motion.coolantPipeZ2;
  const pipe1Len = Math.max(1, chlX - prsX);
  const pipe2Len = Math.max(1, chlX - cncX);

  const renderOpenBayTray = (x: number, key: string) => (
    <group key={key} position={[x, 0, 0]}>
      <mesh position={[0, 0.03, 0]} raycast={NOOP_RAYCAST}>
        <boxGeometry args={[1.28, 0.06, 0.86]} />
        <meshStandardMaterial color={SCENE_THEME.utility.trayBase} />
      </mesh>
      <mesh position={[0, 0.085, -0.4]} raycast={NOOP_RAYCAST}>
        <boxGeometry args={[1.28, 0.05, 0.05]} />
        <meshStandardMaterial color={SCENE_THEME.utility.trayRail} />
      </mesh>
      <mesh position={[0, 0.085, 0.4]} raycast={NOOP_RAYCAST}>
        <boxGeometry args={[1.28, 0.05, 0.05]} />
        <meshStandardMaterial color={SCENE_THEME.utility.trayRail} />
      </mesh>
    </group>
  );

  const cellFrames = futurePoint && frames.PRS1
    ? { ...frames, PRS1: { ...frames.PRS1, temperature: futurePoint.prs1_temperature_c, wear_index: futurePoint.prs1_wear } }
    : frames;
  const cellProps = {
    frames: cellFrames,
    snapshotAssets: snapshot?.assets,
    chillerOn,
    hasFreshFrame,
    prefersReducedMotion,
    tempLimitC,
    faultByAsset,
    layout: lineLayout,
    hoveredId,
    selectedTarget,
    onHoverChange,
    onSelectAsset,
    onModelsReady,
  };

  return (
    <>
      <color attach="background" args={[SCENE_THEME.background]} />
      <fog
        attach="fog"
        args={[SCENE_THEME.fogColor, SCENE_THEME.fogNear, SCENE_THEME.fogFar]}
      />

      {/* Three-light rig (no shadows, no env presets) */}
      <hemisphereLight
        args={[
          SCENE_THEME.lights.hemisphere.sky,
          SCENE_THEME.lights.hemisphere.ground,
          SCENE_THEME.lights.hemisphere.intensity,
        ]}
      />
      <directionalLight
        color={SCENE_THEME.lights.key.color}
        intensity={SCENE_THEME.lights.key.intensity}
        position={[
          SCENE_THEME.lights.key.position[0],
          SCENE_THEME.lights.key.position[1],
          SCENE_THEME.lights.key.position[2],
        ]}
      />
      <directionalLight
        color={SCENE_THEME.lights.rim.color}
        intensity={SCENE_THEME.lights.rim.intensity}
        position={[
          SCENE_THEME.lights.rim.position[0],
          SCENE_THEME.lights.rim.position[1],
          SCENE_THEME.lights.rim.position[2],
        ]}
      />

      <OrbitControls
        ref={controlsRef}
        target={[
          SCENE_THEME.camera.defaultTarget[0],
          SCENE_THEME.camera.defaultTarget[1],
          SCENE_THEME.camera.defaultTarget[2],
        ]}
        minPolarAngle={SCENE_THEME.camera.minPolarAngle}
        maxPolarAngle={SCENE_THEME.camera.maxPolarAngle}
        minDistance={SCENE_THEME.camera.minDistance}
        maxDistance={SCENE_THEME.camera.maxDistance}
        onStart={() => {
          cancelTransitionRef.current = true;
          userOrbitedRef.current = true;
          onUserInteractionStart();
        }}
        onEnd={onUserInteraction}
        onChange={() => invalidate()}
      />

      <SceneLifecycleHelper
        controlsRef={controlsRef}
        layout={lineLayout}
        resetCounter={resetCounter}
        isPaused={isPaused}
        modelsReadyRef={modelsReadyRef}
        selectedTarget={selectedTarget}
        forkEntries={forkEntries}
        autoRotateActive={autoRotateActive}
        hasForks={forkEntries.length > 0}
        userOrbitedRef={userOrbitedRef}
        onCancelTransitionRef={cancelTransitionRef}
      />

      {/* Dark industrial floor & grid (clicking floor closes inspector) */}
      <mesh
        rotation={[-Math.PI / 2, 0, 0]}
        position={[0, 0, 0]}
        onClick={(e: ThreeEvent<MouseEvent>) => {
          if (e.delta <= 5) {
            onDeselect();
          }
        }}
      >
        <planeGeometry args={[SCENE_THEME.floorSize[0], SCENE_THEME.floorSize[1]]} />
        <meshStandardMaterial
          color={SCENE_THEME.floorColor}
          roughness={0.86}
          metalness={0.08}
        />
      </mesh>
      <gridHelper
        args={[
          SCENE_THEME.gridSize,
          SCENE_THEME.gridDivisions,
          SCENE_THEME.gridPrimary,
          SCENE_THEME.gridSecondary,
        ]}
        position={[0, 0.005, 0]}
      />

      {/* Rounded-rectangle trust ring framing the entire single line */}
      <mesh
        geometry={trustRingGeo}
        position={[0, 0.018, 0.15]}
        raycast={NOOP_RAYCAST}
      >
        <meshBasicMaterial color={ringColor} side={THREE.DoubleSide} />
      </mesh>

      {/* Tariff tier strip along the front floor edge (no floor text) */}
      <mesh
        position={[0, 0.025, LINE_STAGE_LAYOUT.tariffStripZ]}
        raycast={NOOP_RAYCAST}
      >
        <boxGeometry
          args={[
            lineLayout.totalLengthM + 1.0,
            LINE_STAGE_LAYOUT.tariffStripHeight,
            LINE_STAGE_LAYOUT.tariffStripDepth,
          ]}
        />
        <meshStandardMaterial color={tariffColor} />
      </mesh>

      {/* Flow guide line + 3 directional chevrons CNC1 -> PRS1 -> CNV1 */}
      <mesh
        position={[guideCenterX, 0.014, guideZ]}
        raycast={NOOP_RAYCAST}
      >
        <boxGeometry args={[guideLen, 0.01, 0.05]} />
        <meshBasicMaterial color={SCENE_THEME.utility.flowGuide} />
      </mesh>
      {chevronXs.map((cx, idx) => (
        <mesh
          key={`chevron-${idx}`}
          geometry={chevronGeo}
          position={[cx, 0.02, guideZ]}
          raycast={NOOP_RAYCAST}
        >
          <meshBasicMaterial
            color={SCENE_THEME.utility.flowGuide}
            side={THREE.DoubleSide}
          />
        </mesh>
      ))}

      {/* Two rear coolant pipes: CHL1 -> PRS1 and CHL1 -> CNC1 */}
      <mesh
        position={[(chlX + prsX) / 2, 0.055, pipe1Z]}
        raycast={NOOP_RAYCAST}
      >
        <boxGeometry args={[pipe1Len, 0.075, 0.075]} />
        <meshStandardMaterial
          ref={pipeMat1Ref}
          color={
            chlRunning
              ? SCENE_THEME.utility.pipeCoolant
              : SCENE_THEME.utility.pipeCoolantOff
          }
          emissive={
            chlRunning
              ? SCENE_THEME.utility.pipeCoolant
              : SCENE_THEME.utility.pipeCoolantOff
          }
          emissiveIntensity={chlRunning ? 0.4 : 0.04}
        />
      </mesh>
      <mesh
        position={[(chlX + cncX) / 2, 0.055, pipe2Z]}
        raycast={NOOP_RAYCAST}
      >
        <boxGeometry args={[pipe2Len, 0.075, 0.075]} />
        <meshStandardMaterial
          ref={pipeMat2Ref}
          color={
            chlRunning
              ? SCENE_THEME.utility.pipeCoolant
              : SCENE_THEME.utility.pipeCoolantOff
          }
          emissive={
            chlRunning
              ? SCENE_THEME.utility.pipeCoolant
              : SCENE_THEME.utility.pipeCoolantOff
          }
          emissiveIntensity={chlRunning ? 0.4 : 0.04}
        />
      </mesh>

      {/* Low open buffer bays */}
      {renderOpenBayTray(lineLayout.bay1X, "bay1")}
      {renderOpenBayTray(lineLayout.bay2X, "bay2")}

      {/* Single shared instanced mesh for Bay 1, Bay 2, and CNV1 belt cubes */}
      <instancedMesh
        ref={instancedCubesRef}
        args={[sharedUnitCubeGeo, sharedUnitCubeMat, TOTAL_INSTANCED_CUBES]}
        frustumCulled={false}
        raycast={NOOP_RAYCAST}
      />

      {/* Bundled Step 15 GLBs in single X row, with primitive fallback */}
      <GlbErrorBoundary
        onErrorFallback={onGlbFallback}
        fallback={<PrimitiveCellMachines {...cellProps} />}
      >
        <React.Suspense fallback={null}>
          {usingPrimitiveFallback ? (
            <PrimitiveCellMachines {...cellProps} />
          ) : (
            <GlbCellMachines
              {...cellProps}
              reportEntries={reportEntries}
              onLayoutComputed={handleLayoutComputed}
              onGlbFallback={onGlbFallback}
            />
          )}
        </React.Suspense>
      </GlbErrorBoundary>

      {/* Clean-by-default machine name pills ONLY anchored above each machine */}
      {ASSET_ORDER.map((id) => {
        const dims = lineLayout.sizes[id];
        const meta = ASSET_IDENTITY[id];
        const xCenter = lineLayout.centers[id];
        const frame = frames[id];
        const isSelected =
          selectedTarget?.kind === "asset" && selectedTarget.id === id;

        const isPressPreview = id === "PRS1" && futurePoint !== null && futurePoint !== undefined;
        const pinTemp = isPressPreview ? futurePoint.prs1_temperature_c : frame?.temperature;
        const pinWear = isPressPreview ? futurePoint.prs1_wear : frame?.wear_index;
        const pinLoad = frame?.rpm_multiplier;
        const pinTempText = pinTemp === null || pinTemp === undefined ? "—" : `${pinTemp.toFixed(1)}°`;
        const pinWearText = pinWear === undefined ? "—" : `${Math.round(pinWear * 100)}% wear`;
        const pinLoadText = pinLoad === undefined ? "—" : `${Math.round(pinLoad * 100)}% load`;
        const tempHex = tempToColor(pinTemp, tempLimitC);
        return (
          <Html
            key={`lbl-${id}`}
            position={[xCenter, dims.height + meta.labelPaddingAboveBox, 0]}
            center
            portal={htmlPortalRef}
            zIndexRange={[3, 0]}
          >
            <button
              type="button"
              className={`plant3d-label ${isSelected ? "selected" : ""}`}
              style={{ borderColor: meta.color }}
              data-testid={`plant3d-label-${id}`}
              data-temp-color={tempHex}
              title={`Inspect ${meta.displayName}`}
              onPointerEnter={onUserInteraction}
              onClick={(event) => {
                event.stopPropagation();
                onSelectAsset(id);
                onUserInteraction();
              }}
            >
              <strong>{meta.displayName}</strong>
              <span>{pinTempText}</span>
              <span>{pinWearText}</span>
              <span>{pinLoadText}</span>
            </button>
          </Html>
        );
      })}

      {futurePoint && (
        <>
          {(() => {
            const thermalRatio = futurePoint.prs1_temperature_c / Math.max(1, tempLimitC);
            const thermalColor = thermalRatio >= 0.9 ? "#ff6158" : thermalRatio >= 0.75 ? "#ffbd5c" : "#5de5a8";
            return (
          <mesh position={[lineLayout.centers.PRS1, 0.07, 0]} rotation={[-Math.PI / 2, 0, 0]} raycast={NOOP_RAYCAST}>
            <ringGeometry args={[1.02, 1.18, 48]} />
            <meshBasicMaterial
              color={thermalColor}
              transparent
              opacity={0.35 + Math.min(0.5, Math.max(0, thermalRatio - 0.4))}
              depthWrite={false}
            />
          </mesh>
            );
          })()}
          <Html
            position={[lineLayout.centers.PRS1, lineLayout.sizes.PRS1.height + 1.5, 0]}
            center
            portal={htmlPortalRef}
            zIndexRange={[8, 1]}
          >
            <div className={`plant3d-future-pin ${futurePoint.cumulative_failure_risk >= 0.15 ? "blocked" : "safe"}`}>
              <b>Hour {futurePoint.hour} · Press {futurePoint.prs1_temperature_c.toFixed(1)}°C</b>
              <span>{futureBranch?.label ?? "Plan preview"} · Risk {Math.round(futurePoint.cumulative_failure_risk * 100)}%</span>
              {futurePoint.cumulative_failure_risk >= 0.15 && <strong>15% risk gate crossed</strong>}
            </div>
          </Html>
        </>
      )}

      {/* Translucent PRS1 GLB fork ghosts behind the row on a low platform */}
      {forkEntries.length > 0 && (
        <group
          position={[
            LINE_STAGE_LAYOUT.forkPlatformPosition[0],
            LINE_STAGE_LAYOUT.forkPlatformPosition[1],
            LINE_STAGE_LAYOUT.forkPlatformPosition[2],
          ]}
        >
          <mesh position={[0, 0.08, 0]} raycast={NOOP_RAYCAST}>
            <boxGeometry
              args={[
                LINE_STAGE_LAYOUT.forkPlatformSize[0],
                LINE_STAGE_LAYOUT.forkPlatformSize[1],
                LINE_STAGE_LAYOUT.forkPlatformSize[2],
              ]}
            />
            <meshStandardMaterial color={SCENE_THEME.utility.forkPlatform} />
          </mesh>

          {forkEntries.map((entry, idx) => {
            const startX =
              -((forkEntries.length - 1) * LINE_STAGE_LAYOUT.forkSpacing) / 2;
            const ghostX = startX + idx * LINE_STAGE_LAYOUT.forkSpacing;
            const ghostColor = verdictToColor(entry.branch.gate_result.status);
            const isSelected =
              selectedTarget?.kind === "ghost" &&
              selectedTarget.key === entry.key;

            return (
              <group
                key={entry.key}
                position={[ghostX, 0.16, 0]}
                onPointerOver={(e: ThreeEvent<PointerEvent>) => {
                  e.stopPropagation();
                  onHoverChange(`fork-${entry.key}`);
                }}
                onPointerOut={(e: ThreeEvent<PointerEvent>) => {
                  e.stopPropagation();
                  onHoverChange(null);
                }}
                onClick={(e: ThreeEvent<MouseEvent>) => {
                  e.stopPropagation();
                  onSelectGhost(entry.key);
                }}
              >
                {prs1GhostGeo && !usingPrimitiveFallback ? (
                  <mesh
                    geometry={prs1GhostGeo}
                    scale={[
                      SCENE_THEME.utility.forkScale,
                      SCENE_THEME.utility.forkScale,
                      SCENE_THEME.utility.forkScale,
                    ]}
                  >
                    <meshStandardMaterial
                      color={ghostColor}
                      emissive={ghostColor}
                      emissiveIntensity={isSelected ? 0.38 : 0.16}
                      transparent
                      opacity={
                        isSelected
                          ? SCENE_THEME.utility.ghostSelectedOpacity
                          : SCENE_THEME.utility.ghostOpacity
                      }
                      roughness={0.45}
                    />
                  </mesh>
                ) : (
                  <mesh position={[0, 1.0, 0]}>
                    <boxGeometry args={[1.8, 2.0, 1.1]} />
                    <meshStandardMaterial
                      color={ghostColor}
                      emissive={ghostColor}
                      emissiveIntensity={isSelected ? 0.35 : 0.16}
                      transparent
                      opacity={
                        isSelected
                          ? SCENE_THEME.utility.ghostSelectedOpacity
                          : SCENE_THEME.utility.ghostOpacity
                      }
                    />
                  </mesh>
                )}

                {isSelected && (
                  <mesh
                    position={[0, 0.03, 0]}
                    rotation={[-Math.PI / 2, 0, 0]}
                    raycast={NOOP_RAYCAST}
                  >
                    <ringGeometry args={[1.15, 1.28, 32]} />
                    <meshBasicMaterial
                      color={SCENE_THEME.utility.selectHighlight}
                      side={THREE.DoubleSide}
                    />
                  </mesh>
                )}

                <Html
                  position={[0, 2.38, 0]}
                  center
                  portal={htmlPortalRef}
                  zIndexRange={[3, 0]}
                >
                  <div
                    className={`plant3d-fork-label ${isSelected ? "selected" : ""}`}
                    style={{ borderColor: ghostColor }}
                    data-testid={`plant3d-fork-${entry.key}`}
                    data-verdict={entry.branch.gate_result.status}
                    data-verdict-color={ghostColor}
                  >
                    <strong>{entry.displayLabel}</strong>
                    <small>{scenarioChangeLabels(entry.branch.scenario).join(" · ")}</small>
                  </div>
                </Html>
              </group>
            );
          })}
        </group>
      )}
    </>
  );
};

export const Plant3D: React.FC<Plant3DProps> = (props) => {
  const {
    hidden = false,
    frames,
    snapshot,
    summary,
    overallTrustStatus,
    trustPolicyReason,
    sensorHealth,
    activeGateResult,
    runResponse,
    progress,
    running = false,
    onCanvasCreated,
    selectedTarget: controlledTarget,
    onSelectTarget: onControlledSelectTarget,
    autoRotatePref: controlledAutoRotate,
    onAutoRotateChange,
    resetCounter: controlledResetCounter,
    compareIn3D = false,
  } = props;

  const containerRef = useRef<HTMLDivElement | null>(null);
  const controlsRef = useRef<OrbitControlsInstance | null>(null);
  const htmlPortalRef = useRef<HTMLDivElement>(null!);
  const cancelTransitionRef = useRef(false);
  const userOrbitedRef = useRef(false);

  const [internalResetCounter, setInternalResetCounter] = useState(0);
  const resetCounter =
    controlledResetCounter !== undefined
      ? controlledResetCounter
      : internalResetCounter;

  const modelsReadyRef = useRef(false);
  const [usingPrimitiveFallback, setUsingPrimitiveFallback] = useState(false);
  const [reportEntries, setReportEntries] = useState<
    readonly ModelSpecEntry[] | null
  >(null);

  const [internalSelectedTarget, setInternalSelectedTarget] =
    useState<SelectableTarget | null>(null);
  const selectedTarget =
    controlledTarget !== undefined ? controlledTarget : internalSelectedTarget;
  const setSelectedTarget = useCallback(
    (
      updater:
        | SelectableTarget
        | null
        | ((prev: SelectableTarget | null) => SelectableTarget | null)
    ) => {
      if (onControlledSelectTarget) {
        const nextVal =
          typeof updater === "function"
            ? updater(controlledTarget ?? null)
            : updater;
        onControlledSelectTarget(nextVal);
      } else {
        setInternalSelectedTarget(updater);
      }
    },
    [controlledTarget, onControlledSelectTarget]
  );

  const [hoveredId, setHoveredId] = useState<string | null>(null);

  const [prefersReducedMotion, setPrefersReducedMotion] = useState<boolean>(
    () =>
      typeof window !== "undefined" &&
      window.matchMedia("(prefers-reduced-motion: reduce)").matches
  );
  const autoRotatePref =
    controlledAutoRotate !== undefined
      ? controlledAutoRotate
      : true;

  const [idleReady, setIdleReady] = useState(true);
  const [tabHidden, setTabHidden] = useState<boolean>(() =>
    typeof document !== "undefined" ? document.visibilityState === "hidden" : false
  );
  const [inViewport, setInViewport] = useState<boolean>(true);

  const [hasFreshFrame, setHasFreshFrame] = useState<boolean>(() =>
    Boolean(frames.CNV1 || frames.PRS1 || frames.CNC1 || frames.CHL1)
  );
  const lastFrameSignatureRef = useRef<string>("");

  useEffect(() => {
    const sig = `${frames.CNC1?.tick ?? ""}|${frames.PRS1?.tick ?? ""}|${
      frames.CNV1?.tick ?? ""
    }|${frames.CHL1?.tick ?? ""}`;
    if (sig !== "|||" && sig !== lastFrameSignatureRef.current) {
      lastFrameSignatureRef.current = sig;
      setHasFreshFrame(true);
      const timerId = window.setTimeout(() => {
        setHasFreshFrame(false);
      }, SCENE_THEME.motion.frameStaleMs);
      return () => {
        window.clearTimeout(timerId);
      };
    }
    return undefined;
  }, [frames]);

  useEffect(() => {
    if (typeof window === "undefined") return;
    const mq = window.matchMedia("(prefers-reduced-motion: reduce)");
    const onChange = () => {
      setPrefersReducedMotion(mq.matches);
    };
    mq.addEventListener("change", onChange);
    return () => {
      mq.removeEventListener("change", onChange);
    };
  }, [onAutoRotateChange]);

  useEffect(() => {
    if (typeof document === "undefined") return;
    const onVisibilityChange = () => {
      setTabHidden(document.visibilityState === "hidden");
    };
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => {
      document.removeEventListener("visibilitychange", onVisibilityChange);
    };
  }, []);

  useEffect(() => {
    const el = containerRef.current;
    if (!el || typeof IntersectionObserver === "undefined") return;
    const observer = new IntersectionObserver(
      (entries) => {
        const entry = entries[0];
        if (entry) {
          setInViewport(entry.isIntersecting);
        }
      },
      { threshold: 0.05 }
    );
    observer.observe(el);
    return () => {
      observer.disconnect();
    };
  }, []);

  const idleTimerRef = useRef<number | null>(null);
  const scheduleIdleTimer = useCallback(() => {
    if (typeof window === "undefined") return;
    if (idleTimerRef.current !== null) {
      window.clearTimeout(idleTimerRef.current);
    }
    idleTimerRef.current = window.setTimeout(() => {
      setIdleReady(true);
    }, SCENE_THEME.motion.autoRotateIdleMs);
  }, []);

  useEffect(() => {
    if (!autoRotatePref || selectedTarget !== null) {
      setIdleReady(false);
      if (idleTimerRef.current !== null) {
        window.clearTimeout(idleTimerRef.current);
        idleTimerRef.current = null;
      }
      return;
    }
    setIdleReady(true);
    return () => {
      if (idleTimerRef.current !== null) {
        window.clearTimeout(idleTimerRef.current);
        idleTimerRef.current = null;
      }
    };
  }, [autoRotatePref, selectedTarget]);

  const handleUserInteraction = useCallback(() => {
    setIdleReady(false);
    if (autoRotatePref && selectedTarget === null) {
      scheduleIdleTimer();
    }
  }, [autoRotatePref, selectedTarget, scheduleIdleTimer]);

  const handleUserInteractionStart = useCallback(() => {
    if (idleTimerRef.current !== null) {
      window.clearTimeout(idleTimerRef.current);
      idleTimerRef.current = null;
    }
    setIdleReady(false);
  }, []);

  useEffect(() => {
    if (typeof window === "undefined") return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setSelectedTarget(null);
        setInternalResetCounter((c) => c + 1);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [setSelectedTarget]);

  useEffect(() => {
    if (typeof document === "undefined") return;
    document.body.style.cursor = hoveredId ? "pointer" : "auto";
    return () => {
      document.body.style.cursor = "auto";
    };
  }, [hoveredId]);

  const forkEntries = useMemo<ForkEntry[]>(() => {
    const out: ForkEntry[] = [];
    if (
      running &&
      progress &&
      !progress.completed &&
      progress.partial_branches.length > 0
    ) {
      for (const partialBr of progress.partial_branches) {
        out.push({
          key: partialBr.branch_id,
          displayLabel: partialBr.label,
          branch: partialBr,
        });
      }
    } else if (runResponse) {
      out.push(
        {
          key: "baseline",
          displayLabel: planDisplayName(runResponse.baseline),
          branch: runResponse.baseline,
        },
        {
          key: "operator",
          displayLabel: planDisplayName(runResponse.operator_plan),
          branch: runResponse.operator_plan,
        },
        {
          key: "recommended",
          displayLabel: planDisplayName(runResponse.recommended_plan, runResponse.partial),
          branch: runResponse.recommended_plan,
        }
      );
    } else if (progress && progress.partial_branches.length > 0) {
      for (const partialBr of progress.partial_branches) {
        out.push({
          key: partialBr.branch_id,
          displayLabel: partialBr.label,
          branch: partialBr,
        });
      }
    }
    return compareIn3D
      ? out.filter((entry) => entry.key === "operator" || entry.key === "recommended")
      : [];
  }, [running, progress, runResponse, compareIn3D]);

  const handleSelectAsset = useCallback(
    (id: AssetId) => {
      setSelectedTarget((prev) =>
        prev?.kind === "asset" && prev.id === id ? null : { kind: "asset", id }
      );
    },
    [setSelectedTarget]
  );

  const handleSelectGhost = useCallback(
    (key: string) => {
      setSelectedTarget((prev) =>
        prev?.kind === "ghost" && prev.key === key
          ? null
          : { kind: "ghost", key }
      );
    },
    [setSelectedTarget]
  );

  const handleDeselect = useCallback(() => {
    setSelectedTarget(null);
  }, [setSelectedTarget]);

  const handleModelsReady = useCallback(() => {
    modelsReadyRef.current = true;
  }, []);

  const handleGlbFallback = useCallback(() => {
    setUsingPrimitiveFallback(true);
  }, []);

  // Load GLBs + local model_report.json strictly at runtime when 3D view mounts
  useEffect(() => {
    if (!usingPrimitiveFallback) {
      preloadCellModelsOnOpen(handleGlbFallback);
      void loadModelReport()
        .then((entries) => {
          if (!Array.isArray(entries) || entries.length < 4) {
            handleGlbFallback();
            return;
          }
          setReportEntries(entries);
        })
        .catch(() => {
          handleGlbFallback();
        });
    }
  }, [usingPrimitiveFallback, handleGlbFallback]);

  const isPaused = hidden || tabHidden || !inViewport;
  const frameloopMode: "never" | "demand" | "always" = isPaused
    ? "never"
    : autoRotatePref && idleReady && selectedTarget === null
      ? "always"
      : "demand";
  const autoRotateActive =
    !isPaused &&
    autoRotatePref &&
    idleReady &&
    selectedTarget === null;

  const tempLimitC = resolveTemperatureLimitC(activeGateResult);
  const currentBeltSpeed = computeBeltSpeed(
    frames.CNV1?.rpm_multiplier,
    hasFreshFrame
  );

  const activePulseCount = hasFreshFrame
    ? ASSET_ORDER.filter((id) => Boolean(frames[id])).length
    : 0;

  return (
    <div
      ref={containerRef}
      className="plant3d-container"
      data-testid="plant3d-container"
      data-trust-status={overallTrustStatus}
      data-trust-ring-color={trustToRingColor(overallTrustStatus)}
      data-autorotate={autoRotateActive ? "true" : "false"}
      data-belt-speed={currentBeltSpeed.toFixed(2)}
      data-active-pulses={String(activePulseCount)}
      data-model-mode={usingPrimitiveFallback ? "primitive" : "glb"}
    >
      <div className="plant3d-stage">
        <div ref={htmlPortalRef} className="plant3d-portal" />

        <PlantOverlays
          frames={frames}
          snapshot={snapshot}
          summary={summary}
          overallTrustStatus={overallTrustStatus}
          trustPolicyReason={trustPolicyReason}
          sensorHealth={sensorHealth}
          activeGateResult={activeGateResult}
          runResponse={runResponse}
          forkEntries={forkEntries}
          tempLimitC={tempLimitC}
          selectedTarget={selectedTarget}
          onCloseInspector={handleDeselect}
          usingPrimitiveFallback={usingPrimitiveFallback}
        />

        <Canvas
          shadows={false}
          dpr={SCENE_THEME.gl.dpr}
          frameloop={frameloopMode}
          gl={{
            antialias: SCENE_THEME.gl.antialias && !isSoftwareWebGL(),
            powerPreference: "high-performance",
            preserveDrawingBuffer: true,
            stencil: false,
          }}
          camera={{
            position: [
              SCENE_THEME.camera.defaultPosition[0],
              SCENE_THEME.camera.defaultPosition[1],
              SCENE_THEME.camera.defaultPosition[2],
            ],
            fov: SCENE_THEME.camera.fov,
            near: SCENE_THEME.camera.near,
            far: SCENE_THEME.camera.far,
          }}
          onCreated={(state) => {
            state.invalidate();
            onCanvasCreated?.(WARMUP_MS);
          }}
        >
          <PlantSceneContent
            {...props}
            isPaused={isPaused}
            controlsRef={controlsRef}
            htmlPortalRef={htmlPortalRef}
            resetCounter={resetCounter}
            modelsReadyRef={modelsReadyRef}
            usingPrimitiveFallback={usingPrimitiveFallback}
            selectedTarget={selectedTarget}
            hoveredId={hoveredId}
            autoRotateActive={autoRotateActive}
            hasFreshFrame={hasFreshFrame}
            prefersReducedMotion={prefersReducedMotion}
            forkEntries={forkEntries}
            reportEntries={reportEntries}
            userOrbitedRef={userOrbitedRef}
            onHoverChange={setHoveredId}
            onSelectAsset={handleSelectAsset}
            onSelectGhost={handleSelectGhost}
            onDeselect={handleDeselect}
            onUserInteraction={handleUserInteraction}
            onUserInteractionStart={handleUserInteractionStart}
            onModelsReady={handleModelsReady}
            onGlbFallback={handleGlbFallback}
            cancelTransitionRef={cancelTransitionRef}
          />
        </Canvas>
      </div>
    </div>
  );
};

export default Plant3D;
