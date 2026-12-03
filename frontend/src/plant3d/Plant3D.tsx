import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Canvas, useFrame, useThree, type ThreeEvent } from "@react-three/fiber";
import { Html, OrbitControls } from "@react-three/drei";
import * as THREE from "three";
import type { ComponentRef } from "react";
import type {
  AssetId,
  GateResult,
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
  BUFFER_PULSE_THRESHOLD,
  MAX_QUEUE_BOXES,
  WARMUP_MS,
  WEAR_MAX,
  WEAR_MIN,
  resolveTemperatureLimitC,
} from "./displayConfig";
import {
  GlbCellMachines,
  GlbErrorBoundary,
  PrimitiveCellMachines,
  type SelectableTarget,
} from "./GlbMachine";
import { preloadCellModelsOnOpen } from "./glbLoader";
import {
  computeBeltSpeed,
  enqueuePulsePacket,
  queueToUnitCount,
  shouldPulse,
  tariffTierToColor,
  tempToColor,
  trustToRingColor,
  verdictToColor,
  wearToBarHeight,
  type TelemetryPulsePacket,
} from "./mapping";
import { PlantOverlays, type ForkEntry } from "./PlantOverlays";
import {
  ASSET_IDENTITY,
  ASSET_ORDER,
  CELL_LAYOUT,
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
}

interface SharedPlantResources {
  unitGeo: THREE.BoxGeometry;
  unitMat: THREE.MeshStandardMaterial;
  wearGeo: THREE.BoxGeometry;
  wearMat: THREE.MeshStandardMaterial;
  pulseGeo: THREE.SphereGeometry;
  pulseMat: THREE.MeshBasicMaterial;
  disposed: boolean;
}

function createSharedPlantResources(): SharedPlantResources {
  return {
    unitGeo: new THREE.BoxGeometry(0.18, 0.18, 0.18),
    unitMat: new THREE.MeshStandardMaterial({
      color: SCENE_THEME.utility.unitBox,
      emissive: SCENE_THEME.utility.unitBoxEmissive,
      emissiveIntensity: 0.35,
      roughness: 0.4,
      metalness: 0.2,
    }),
    wearGeo: new THREE.BoxGeometry(0.14, 1, 0.14),
    wearMat: new THREE.MeshStandardMaterial({
      color: SCENE_THEME.utility.wearFill,
      roughness: 0.45,
      metalness: 0.15,
    }),
    pulseGeo: new THREE.SphereGeometry(0.09, 10, 10),
    pulseMat: new THREE.MeshBasicMaterial({
      color: SCENE_THEME.utility.pulsePacket,
    }),
    disposed: false,
  };
}

interface Plant3DDebugStats {
  mountCount: number;
  unmountCount: number;
  activeGeometries: number;
  activeTextures: number;
  lastUnmountGeometries: number;
  lastUnmountTextures: number;
}

declare global {
  interface Window {
    __TWINPILOT_PLANT3D_DEBUG__?: Plant3DDebugStats;
  }
}

type OrbitControlsInstance = ComponentRef<typeof OrbitControls>;

function fmtVal(val: number | null | undefined, digits = 1): string {
  if (val === null || val === undefined || !Number.isFinite(val)) {
    return "--";
  }
  return val.toFixed(digits);
}

function clampCameraPosition(
  pos: THREE.Vector3,
  target: THREE.Vector3
): THREE.Vector3 {
  const offset = pos.clone().sub(target);
  const dist = THREE.MathUtils.clamp(
    offset.length(),
    SCENE_THEME.camera.minDistance,
    SCENE_THEME.camera.maxDistance
  );
  const sph = new THREE.Spherical().setFromVector3(offset);
  sph.radius = dist;
  sph.phi = THREE.MathUtils.clamp(
    sph.phi,
    SCENE_THEME.camera.minPolarAngle,
    SCENE_THEME.camera.maxPolarAngle
  );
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

  for (const tex of disposableTextures) {
    tex.dispose();
  }
  for (const mat of disposableMaterials) {
    mat.dispose();
  }
  for (const geom of disposableGeometries) {
    geom.dispose();
  }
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
  resetCounter: number;
  isPaused: boolean;
  modelsReadyRef: React.MutableRefObject<boolean>;
  selectedTarget: SelectableTarget | null;
  forkEntries: readonly ForkEntry[];
  onCancelTransitionRef: React.MutableRefObject<boolean>;
}

const SceneLifecycleHelper: React.FC<SceneLifecycleHelperProps> = ({
  controlsRef,
  resetCounter,
  isPaused,
  modelsReadyRef,
  selectedTarget,
  forkEntries,
  onCancelTransitionRef,
}) => {
  const { gl, scene, camera, invalidate, size } = useThree();
  const hasCountedMountRef = useRef(false);
  const seenPostCommitFrameRef = useRef(false);
  const isActiveRef = useRef(false);

  const transitionRef = useRef<{
    active: boolean;
    desiredPos: THREE.Vector3;
    desiredTarget: THREE.Vector3;
  }>({
    active: false,
    desiredPos: new THREE.Vector3(...SCENE_THEME.camera.defaultPosition),
    desiredTarget: new THREE.Vector3(...SCENE_THEME.camera.defaultTarget),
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
        };
      });
    };
  }, [gl, scene]);

  // Ease camera smoothly toward selected machine or ghost press within OrbitControls bounds
  useEffect(() => {
    if (!selectedTarget) return;
    onCancelTransitionRef.current = false;

    if (selectedTarget.kind === "asset") {
      const meta = ASSET_IDENTITY[selectedTarget.id];
      const rawTarget = new THREE.Vector3(...meta.cameraTarget);
      const rawPos = clampCameraPosition(
        new THREE.Vector3(...meta.cameraPos),
        rawTarget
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
        -((forkEntries.length - 1) * CELL_LAYOUT.forkSpacing) / 2;
      const ghostX = startX + idx * CELL_LAYOUT.forkSpacing;
      const ghostZ = CELL_LAYOUT.forkPlatformPosition[2];
      const rawTarget = new THREE.Vector3(ghostX + 0.85, 1.0, ghostZ);
      const rawPos = clampCameraPosition(
        new THREE.Vector3(ghostX + 1.2, 4.4, ghostZ + 6.2),
        rawTarget
      );
      transitionRef.current = {
        active: true,
        desiredPos: rawPos,
        desiredTarget: rawTarget,
      };
      invalidate();
    }
  }, [selectedTarget, forkEntries, invalidate, onCancelTransitionRef]);

  useEffect(() => {
    if (resetCounter === 0) return;
    onCancelTransitionRef.current = false;
    const rawTarget = new THREE.Vector3(...SCENE_THEME.camera.defaultTarget);
    const rawPos = new THREE.Vector3(...SCENE_THEME.camera.defaultPosition);
    camera.position.copy(rawPos);
    if (controlsRef.current) {
      controlsRef.current.target.copy(rawTarget);
      controlsRef.current.update();
    }
    transitionRef.current.active = false;
    invalidate();
  }, [resetCounter, camera, controlsRef, invalidate, onCancelTransitionRef]);

  useEffect(() => {
    if (!isPaused) {
      invalidate();
    }
  }, [isPaused, size.width, size.height, invalidate]);

  useFrame((_state, delta) => {
    if (modelsReadyRef.current && !hasCountedMountRef.current) {
      if (!seenPostCommitFrameRef.current) {
        seenPostCommitFrameRef.current = true;
        // Read gl.info right after this frame's synchronous gl.render completes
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
          };
        }, 0);
      }
    } else {
      const cur = window.__TWINPILOT_PLANT3D_DEBUG__;
      if (cur) {
        cur.activeGeometries = gl.info.memory.geometries;
        cur.activeTextures = gl.info.memory.textures;
      }
    }
    if (onCancelTransitionRef.current) {
      transitionRef.current.active = false;
      return;
    }
    const tr = transitionRef.current;
    if (!tr.active || !controlsRef.current) return;

    const alpha = 1 - Math.exp(-SCENE_THEME.camera.easeSpeed * Math.min(delta, 0.1));
    camera.position.lerp(tr.desiredPos, alpha);
    controlsRef.current.target.lerp(tr.desiredTarget, alpha);
    controlsRef.current.update();

    if (
      camera.position.distanceTo(tr.desiredPos) < 0.03 &&
      controlsRef.current.target.distanceTo(tr.desiredTarget) < 0.03
    ) {
      camera.position.copy(tr.desiredPos);
      controlsRef.current.target.copy(tr.desiredTarget);
      controlsRef.current.update();
      tr.active = false;
    } else {
      invalidate();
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
  forkEntries: readonly ForkEntry[];
  onHoverChange: (id: string | null) => void;
  onSelectAsset: (id: AssetId) => void;
  onSelectGhost: (key: string) => void;
  onDeselect: () => void;
  onUserInteraction: () => void;
  onModelsReady: () => void;
  onGlbFallback: () => void;
  onActivePulsesChange: (count: number) => void;
  cancelTransitionRef: React.MutableRefObject<boolean>;
}

const PlantSceneContent: React.FC<PlantSceneContentProps> = ({
  snapshot,
  summary,
  frames,
  overallTrustStatus,
  sensorHealth,
  activeGateResult,
  runResponse,
  progress,
  running = false,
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
  forkEntries,
  onHoverChange,
  onSelectAsset,
  onSelectGhost,
  onDeselect,
  onUserInteraction,
  onModelsReady,
  onGlbFallback,
  onActivePulsesChange,
  cancelTransitionRef,
}) => {
  const { invalidate } = useThree();
  const cnc = frames.CNC1;
  const prs = frames.PRS1;
  const cnv = frames.CNV1;
  const chl = frames.CHL1;

  const tempLimitC = resolveTemperatureLimitC(activeGateResult);
  const buf1 = prs?.queue_length ?? snapshot?.buffer_cnc_to_prs ?? 0;
  const buf2 = cnv?.queue_length ?? snapshot?.buffer_prs_to_cnv ?? 0;
  const tariffTier =
    prs?.tariff_tier || cnc?.tariff_tier || cnv?.tariff_tier || "mid";
  const peakShockActive = Boolean(summary?.peak_tariff_active);

  const buf1BoxCount = queueToUnitCount(
    buf1,
    BUFFER_CNC_TO_PRS_CAPACITY,
    MAX_QUEUE_BOXES
  );
  const buf2BoxCount = queueToUnitCount(
    buf2,
    BUFFER_PRS_TO_CNV_CAPACITY,
    MAX_QUEUE_BOXES
  );

  const prs1Pulsing = shouldPulse(
    buf1,
    BUFFER_CNC_TO_PRS_CAPACITY,
    BUFFER_PULSE_THRESHOLD
  );
  const cnv1Pulsing = shouldPulse(
    buf2,
    BUFFER_PRS_TO_CNV_CAPACITY,
    BUFFER_PULSE_THRESHOLD
  );

  const ringColor = trustToRingColor(overallTrustStatus);
  const tariffColor = tariffTierToColor(tariffTier);

  const beltSpeed = computeBeltSpeed(cnv?.rpm_multiplier, hasFreshFrame);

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

  // Pooled geometry & materials guarded against StrictMode double-mount
  const sharedMountedRef = useRef(false);
  const sharedBundleRef = useRef<SharedPlantResources | null>(null);
  if (!sharedBundleRef.current || sharedBundleRef.current.disposed) {
    sharedBundleRef.current = createSharedPlantResources();
  }
  const sharedBundle = sharedBundleRef.current;

  useEffect(() => {
    sharedMountedRef.current = true;
    const bundle = sharedBundle;
    return () => {
      sharedMountedRef.current = false;
      queueMicrotask(() => {
        if (!sharedMountedRef.current && !bundle.disposed) {
          bundle.disposed = true;
          bundle.unitGeo.dispose();
          bundle.unitMat.dispose();
          bundle.wearGeo.dispose();
          bundle.wearMat.dispose();
          bundle.pulseGeo.dispose();
          bundle.pulseMat.dispose();
          if (sharedBundleRef.current === bundle) {
            sharedBundleRef.current = null;
          }
        }
      });
    };
  }, [sharedBundle]);

  // Spawn 1 telemetry pulse per received frame per asset toward Twin node (max 8 pooled)
  const pulsesRef = useRef<TelemetryPulsePacket[]>([]);
  const pulseIdCounterRef = useRef(1);
  const lastSeenFrameTicksRef = useRef<Partial<Record<AssetId, number>>>({});
  const lastReportedPulseCountRef = useRef(0);

  useEffect(() => {
    const now = performance.now();
    let spawned = false;
    for (const id of ASSET_ORDER) {
      const f = frames[id];
      if (!f) continue;
      if (lastSeenFrameTicksRef.current[id] !== f.tick) {
        lastSeenFrameTicksRef.current[id] = f.tick;
        const meta = ASSET_IDENTITY[id];
        const nextId = pulseIdCounterRef.current;
        pulseIdCounterRef.current += 1;
        pulsesRef.current = enqueuePulsePacket(
          pulsesRef.current,
          {
            id: nextId,
            source: [
              meta.position[0] + meta.beaconOffset[0],
              meta.position[1] + meta.beaconOffset[1],
              meta.position[2] + meta.beaconOffset[2],
            ],
            startedAtMs: now,
            colorHex: meta.color,
          },
          SCENE_THEME.motion.maxLivePulses
        );
        spawned = true;
      }
    }
    if (spawned) {
      const cnt = pulsesRef.current.length;
      if (cnt !== lastReportedPulseCountRef.current) {
        lastReportedPulseCountRef.current = cnt;
        onActivePulsesChange(cnt);
      }
      if (!isPaused) {
        invalidate();
      }
    }
  }, [frames, isPaused, invalidate, onActivePulsesChange]);

  // Trigger demand invalidate when state props change
  useEffect(() => {
    if (!isPaused) {
      invalidate();
    }
  }, [
    isPaused,
    frames,
    snapshot,
    summary,
    overallTrustStatus,
    sensorHealth,
    activeGateResult,
    runResponse,
    progress,
    running,
    selectedTarget,
    invalidate,
  ]);

  // Consolidate active animations (belt motion, buffer pulse, active telemetry pulses,
  // autoRotate) onto a single <= 30 Hz ticker only when motion is actually active and visible.
  const hasPulses = hasFreshFrame && pulsesRef.current.length > 0;
  const anyMotionActive =
    !isPaused &&
    (autoRotateActive ||
      (beltSpeed > 0 && buf2BoxCount > 0) ||
      prs1Pulsing ||
      cnv1Pulsing ||
      hasPulses);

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

  const bufferPulseGroup1Ref = useRef<THREE.Group | null>(null);
  const bufferPulseGroup2Ref = useRef<THREE.Group | null>(null);
  const conveyorMeshRefs = useRef<(THREE.Mesh | null)[]>([]);
  const pulseMeshRefs = useRef<(THREE.Mesh | null)[]>([]);
  const conveyorOffsetRef = useRef(0);

  useFrame((_state, delta) => {
    const now = performance.now();
    const safeDelta = Math.min(delta, 0.25);

    if (bufferPulseGroup1Ref.current) {
      const s = prs1Pulsing ? 1 + Math.sin((now / 1000) * 6) * 0.05 : 1;
      bufferPulseGroup1Ref.current.scale.set(s, s, s);
    }
    if (bufferPulseGroup2Ref.current) {
      const s = cnv1Pulsing ? 1 + Math.sin((now / 1000) * 6) * 0.05 : 1;
      bufferPulseGroup2Ref.current.scale.set(s, s, s);
    }

    // Conveyor belt unit movement strictly driven by CNV1 rpm_multiplier & fresh telemetry
    if (beltSpeed > 0 && buf2BoxCount > 0) {
      conveyorOffsetRef.current =
        (conveyorOffsetRef.current +
          safeDelta * beltSpeed * SCENE_THEME.motion.beltBaseSpeed) %
        SCENE_THEME.motion.beltSpan;
    }
    const beltStartX = ASSET_IDENTITY.CNV1.position[0] - SCENE_THEME.motion.beltSpan / 2;
    for (let i = 0; i < MAX_QUEUE_BOXES; i += 1) {
      const boxMesh = conveyorMeshRefs.current[i];
      if (!boxMesh) continue;
      if (i < buf2BoxCount) {
        boxMesh.visible = true;
        const offset =
          ((i / MAX_QUEUE_BOXES) * SCENE_THEME.motion.beltSpan +
            conveyorOffsetRef.current) %
          SCENE_THEME.motion.beltSpan;
        boxMesh.position.set(beltStartX + offset, 0.94, 0);
      } else {
        boxMesh.visible = false;
      }
    }

    // Update pooled telemetry pulses traveling toward Twin node
    const travelMs = SCENE_THEME.motion.pulseTravelSeconds * 1000;
    const remaining: TelemetryPulsePacket[] = [];
    const targetX = CELL_LAYOUT.twinNodePosition[0];
    const targetY = CELL_LAYOUT.twinCoreHeight;
    const targetZ = CELL_LAYOUT.twinNodePosition[2];

    for (const pkt of pulsesRef.current) {
      const u = (now - pkt.startedAtMs) / travelMs;
      if (u < 1) {
        remaining.push(pkt);
      }
    }
    pulsesRef.current = remaining;
    if (remaining.length !== lastReportedPulseCountRef.current) {
      lastReportedPulseCountRef.current = remaining.length;
      onActivePulsesChange(remaining.length);
    }

    for (let i = 0; i < SCENE_THEME.motion.maxLivePulses; i += 1) {
      const mesh = pulseMeshRefs.current[i];
      if (!mesh) continue;
      const pkt = remaining[i];
      if (!pkt) {
        mesh.visible = false;
      } else {
        const u = Math.min(1, Math.max(0, (now - pkt.startedAtMs) / travelMs));
        const arcY = Math.sin(u * Math.PI) * 0.65;
        mesh.visible = true;
        mesh.position.set(
          pkt.source[0] + (targetX - pkt.source[0]) * u,
          pkt.source[1] + (targetY - pkt.source[1]) * u + arcY,
          pkt.source[2] + (targetZ - pkt.source[2]) * u
        );
      }
    }
  });

  const isGoldenCached = Boolean(
    runResponse?.degradation_applied.includes("cached_golden_result")
  );
  const isOfflineCached = Boolean(runResponse?.offline_cached);

  const renderWearBar = (id: AssetId, wearVal: number | undefined) => {
    const meta = ASSET_IDENTITY[id];
    const h = Math.max(
      0.04,
      wearToBarHeight(wearVal ?? 0, WEAR_MIN, WEAR_MAX) * 1.5
    );
    return (
      <group
        position={[
          meta.position[0] + meta.wearOffset[0],
          0,
          meta.position[2] + meta.wearOffset[2],
        ]}
      >
        <mesh position={[0, 0.75, 0]}>
          <boxGeometry args={[0.15, 1.5, 0.15]} />
          <meshStandardMaterial color={SCENE_THEME.utility.wearTrack} />
        </mesh>
        <mesh
          geometry={sharedBundle.wearGeo}
          material={sharedBundle.wearMat}
          position={[0, h / 2, 0]}
          scale={[1, h, 1]}
        />
      </group>
    );
  };

  const renderMachineLabel = (
    id: AssetId,
    frame: TelemetryFrame | undefined,
    faultActive: boolean
  ) => {
    const meta = ASSET_IDENTITY[id];
    const colorHex = tempToColor(frame?.temperature, tempLimitC);
    const isSelected = selectedTarget?.kind === "asset" && selectedTarget.id === id;
    const offset = meta.labelOffset ?? ([0, meta.labelY, 0] as const);
    return (
      <Html
        position={[
          meta.position[0] + offset[0],
          meta.position[1] + offset[1],
          meta.position[2] + offset[2],
        ]}
        center
        portal={htmlPortalRef}
        zIndexRange={[3, 0]}
      >
        <div
          className={`plant3d-label ${isSelected ? "selected" : ""}`}
          style={{ borderColor: meta.color }}
          data-testid={`plant3d-label-${id}`}
          data-temp-color={colorHex}
        >
          <div className="plant3d-label-title">
            <span>
              {id} · Temp: {fmtVal(frame?.temperature, 1)} °C
            </span>
            {faultActive && (
              <span
                className="plant3d-label-fault"
                data-testid={`plant3d-fault-${id}`}
              >
                FAULT
              </span>
            )}
          </div>
          <div className="plant3d-label-meta">
            Power: {fmtVal(frame?.power_kw, 1)} kW
          </div>
        </div>
      </Html>
    );
  };

  const renderBufferTray = (
    x: number,
    count: number,
    groupRef: React.RefObject<THREE.Group | null>
  ) => (
    <group ref={groupRef} position={[x, 0, 0]}>
      <mesh position={[0, 0.05, 0]}>
        <boxGeometry args={[1.05, 0.1, 0.95]} />
        <meshStandardMaterial color={SCENE_THEME.utility.trayBase} />
      </mesh>
      <mesh position={[0, 0.16, -0.44]}>
        <boxGeometry args={[1.05, 0.14, 0.06]} />
        <meshStandardMaterial color={SCENE_THEME.utility.trayRail} />
      </mesh>
      <mesh position={[0, 0.16, 0.44]}>
        <boxGeometry args={[1.05, 0.14, 0.06]} />
        <meshStandardMaterial color={SCENE_THEME.utility.trayRail} />
      </mesh>
      <mesh position={[-0.49, 0.16, 0]}>
        <boxGeometry args={[0.06, 0.14, 0.84]} />
        <meshStandardMaterial color={SCENE_THEME.utility.trayRail} />
      </mesh>
      {Array.from({ length: MAX_QUEUE_BOXES }, (_, idx) => {
        const col = idx % 3;
        const row = Math.floor(idx / 3) % 2;
        const layer = Math.floor(idx / 6);
        return (
          <mesh
            key={idx}
            geometry={sharedBundle.unitGeo}
            material={sharedBundle.unitMat}
            visible={idx < count}
            position={[-0.26 + col * 0.26, 0.2 + layer * 0.2, -0.14 + row * 0.28]}
          />
        );
      })}
    </group>
  );

  const cellProps = {
    frames,
    tempLimitC,
    faultByAsset,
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

      {/* Three-light industrial rig (no shadows, no env presets) */}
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
        minDistance={SCENE_THEME.camera.minDistance}
        maxDistance={SCENE_THEME.camera.maxDistance}
        minPolarAngle={SCENE_THEME.camera.minPolarAngle}
        maxPolarAngle={SCENE_THEME.camera.maxPolarAngle}
        autoRotate={autoRotateActive}
        autoRotateSpeed={SCENE_THEME.motion.autoRotateSpeed}
        onStart={() => {
          cancelTransitionRef.current = true;
          onUserInteraction();
        }}
        onChange={() => invalidate()}
      />

      <SceneLifecycleHelper
        controlsRef={controlsRef}
        resetCounter={resetCounter}
        isPaused={isPaused}
        modelsReadyRef={modelsReadyRef}
        selectedTarget={selectedTarget}
        forkEntries={forkEntries}
        onCancelTransitionRef={cancelTransitionRef}
      />

      {/* Control-room floor & grid (clicking floor deselects) */}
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
          roughness={0.85}
          metalness={0.1}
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

      {/* Overall trust ring */}
      <mesh
        position={[
          CELL_LAYOUT.trustRingCenter[0],
          CELL_LAYOUT.trustRingCenter[1],
          CELL_LAYOUT.trustRingCenter[2],
        ]}
      >
        <cylinderGeometry
          args={[
            CELL_LAYOUT.trustRingRadius,
            CELL_LAYOUT.trustRingRadius,
            0.08,
            64,
            1,
            true,
          ]}
        />
        <meshStandardMaterial color={ringColor} side={THREE.DoubleSide} />
      </mesh>

      {/* Tariff tier strip & tag */}
      <group
        position={[
          CELL_LAYOUT.tariffStripCenter[0],
          CELL_LAYOUT.tariffStripCenter[1],
          CELL_LAYOUT.tariffStripCenter[2],
        ]}
      >
        <mesh>
          <boxGeometry
            args={[
              CELL_LAYOUT.tariffStripSize[0],
              CELL_LAYOUT.tariffStripSize[1],
              CELL_LAYOUT.tariffStripSize[2],
            ]}
          />
          <meshStandardMaterial color={tariffColor} />
        </mesh>
        <Html position={[0, 0.35, 0]} center portal={htmlPortalRef} zIndexRange={[3, 0]}>
          <div
            className="plant3d-tariff-tag"
            data-testid="plant3d-tariff-label"
            data-tariff-color={tariffColor}
          >
            Tariff: {tariffTier}
            {peakShockActive ? " (PEAK TARIFF SHOCK)" : ""}
          </div>
        </Html>
      </group>

      {/* Bundled GLB cell machines with automatic primitive fallback */}
      <GlbErrorBoundary
        onErrorFallback={onGlbFallback}
        fallback={<PrimitiveCellMachines {...cellProps} />}
      >
        <React.Suspense fallback={null}>
          {usingPrimitiveFallback ? (
            <PrimitiveCellMachines {...cellProps} />
          ) : (
            <GlbCellMachines {...cellProps} onGlbFallback={onGlbFallback} />
          )}
        </React.Suspense>
      </GlbErrorBoundary>

      {/* Coolant floor pipes between CHL1, CNC1, and PRS1 */}
      <mesh position={[-3.15, 0.14, 1.45]} rotation={[0, -0.7, 0]}>
        <boxGeometry args={[0.1, 0.1, 3.3]} />
        <meshStandardMaterial color={SCENE_THEME.utility.pipeCoolant} />
      </mesh>
      <mesh position={[-0.95, 0.14, 1.45]} rotation={[0, 0.62, 0]}>
        <boxGeometry args={[0.1, 0.1, 3.2]} />
        <meshStandardMaterial color={SCENE_THEME.utility.pipeCoolant} />
      </mesh>

      {/* Buffers 1 & 2 */}
      {renderBufferTray(CELL_LAYOUT.buf1X, buf1BoxCount, bufferPulseGroup1Ref)}
      {renderBufferTray(CELL_LAYOUT.buf2X, buf2BoxCount, bufferPulseGroup2Ref)}

      {/* Pre-allocated conveyor unit boxes above CNV1 */}
      {Array.from({ length: MAX_QUEUE_BOXES }, (_, idx) => (
        <mesh
          key={idx}
          ref={(el) => {
            conveyorMeshRefs.current[idx] = el;
          }}
          geometry={sharedBundle.unitGeo}
          material={sharedBundle.unitMat}
          visible={false}
          position={[ASSET_IDENTITY.CNV1.position[0] - 1.0, 0.94, 0]}
        />
      ))}

      {/* Wear bars & machine labels */}
      {ASSET_ORDER.map((id) => (
        <React.Fragment key={`meta-${id}`}>
          {renderWearBar(id, frames[id]?.wear_index)}
          {renderMachineLabel(id, frames[id], faultByAsset[id])}
        </React.Fragment>
      ))}

      {/* Twin target hub + pooled telemetry packet spheres (max 8 live) */}
      <group
        position={[
          CELL_LAYOUT.twinNodePosition[0],
          0,
          CELL_LAYOUT.twinNodePosition[2],
        ]}
      >
        <mesh position={[0, 0.72, 0]}>
          <cylinderGeometry args={[0.18, 0.24, 1.44, 16]} />
          <meshStandardMaterial color={SCENE_THEME.utility.twinNodeBody} />
        </mesh>
        <mesh position={[0, CELL_LAYOUT.twinCoreHeight, 0]}>
          <octahedronGeometry args={[0.24, 0]} />
          <meshStandardMaterial
            color={SCENE_THEME.utility.twinNodeCore}
            emissive={SCENE_THEME.utility.twinNodeCore}
            emissiveIntensity={0.65}
          />
        </mesh>
        <mesh
          geometry={sharedBundle.pulseGeo}
          material={sharedBundle.pulseMat}
          position={[0, CELL_LAYOUT.twinCoreHeight + 0.3, 0]}
          scale={[0.8, 0.8, 0.8]}
        />
        {/* Keep pooled unitGeo deterministically bound on frame 1 even when buffers start at 0 */}
        <mesh
          geometry={sharedBundle.unitGeo}
          material={sharedBundle.unitMat}
          position={[0, 0.25, 0]}
          scale={[0.001, 0.001, 0.001]}
        />
        <Html
          position={[0, CELL_LAYOUT.twinCoreHeight + 0.48, 0]}
          center
          portal={htmlPortalRef}
          zIndexRange={[3, 0]}
        >
          <div className="plant3d-twin-tag">TWIN</div>
        </Html>
      </group>

      {Array.from({ length: SCENE_THEME.motion.maxLivePulses }, (_, idx) => (
        <mesh
          key={`pulse-${idx}`}
          ref={(el) => {
            pulseMeshRefs.current[idx] = el;
          }}
          geometry={sharedBundle.pulseGeo}
          material={sharedBundle.pulseMat}
          visible={false}
        />
      ))}

      {/* Fork view platform for scenario branch ghost presses (clickable to inspect) */}
      {forkEntries.length > 0 && (
        <group
          position={[
            CELL_LAYOUT.forkPlatformPosition[0],
            CELL_LAYOUT.forkPlatformPosition[1],
            CELL_LAYOUT.forkPlatformPosition[2],
          ]}
        >
          <mesh position={[0, 0.08, 0]}>
            <boxGeometry
              args={[
                CELL_LAYOUT.forkPlatformSize[0],
                CELL_LAYOUT.forkPlatformSize[1],
                CELL_LAYOUT.forkPlatformSize[2],
              ]}
            />
            <meshStandardMaterial color={SCENE_THEME.utility.forkPlatform} />
          </mesh>
          {forkEntries.map((entry, idx) => {
            const startX =
              -((forkEntries.length - 1) * CELL_LAYOUT.forkSpacing) / 2;
            const ghostX = startX + idx * CELL_LAYOUT.forkSpacing;
            const ghostColor = verdictToColor(entry.branch.gate_result.status);
            const onTimePct = (
              entry.branch.sim_result.kpis.on_time_probability.value * 100
            ).toFixed(1);
            const breakdownPct = (
              entry.branch.sim_result.kpis.breakdown_probability.value * 100
            ).toFixed(1);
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
                <mesh position={[0, 0.65, 0]}>
                  <boxGeometry args={[1.35, 1.3, 1.35]} />
                  <meshStandardMaterial
                    color={ghostColor}
                    emissive={ghostColor}
                    emissiveIntensity={isSelected ? 0.35 : 0.15}
                    transparent
                    opacity={isSelected ? 0.82 : 0.62}
                  />
                </mesh>
                <mesh position={[0, 1.58, 0]}>
                  <cylinderGeometry args={[0.35, 0.35, 0.56, 20]} />
                  <meshStandardMaterial
                    color={ghostColor}
                    emissive={ghostColor}
                    emissiveIntensity={isSelected ? 0.35 : 0.15}
                    transparent
                    opacity={isSelected ? 0.82 : 0.62}
                  />
                </mesh>
                {isSelected && (
                  <mesh position={[0, 0.03, 0]} rotation={[-Math.PI / 2, 0, 0]}>
                    <ringGeometry args={[1.0, 1.12, 32]} />
                    <meshBasicMaterial
                      color={SCENE_THEME.utility.selectHighlight}
                      side={THREE.DoubleSide}
                    />
                  </mesh>
                )}
                <Html position={[0, 2.35, 0]} center portal={htmlPortalRef} zIndexRange={[3, 0]}>
                  <div
                    className="plant3d-fork-label"
                    data-testid={`plant3d-fork-${entry.key}`}
                    data-verdict={entry.branch.gate_result.status}
                    data-verdict-color={ghostColor}
                  >
                    <div>
                      <strong>{entry.displayLabel}</strong>{" "}
                      {isGoldenCached
                        ? "(CACHED GOLDEN RESULT)"
                        : isOfflineCached
                          ? "(cached)"
                          : ""}
                      {" · "}Gate: {entry.branch.gate_result.status}
                    </div>
                    <div>
                      On-time: {onTimePct}% · Breakdown: {breakdownPct}%
                    </div>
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
  } = props;

  const containerRef = useRef<HTMLDivElement | null>(null);
  const controlsRef = useRef<OrbitControlsInstance | null>(null);
  const htmlPortalRef = useRef<HTMLDivElement>(null!);
  const cancelTransitionRef = useRef(false);

  const [resetCounter, setResetCounter] = useState(0);
  const modelsReadyRef = useRef(false);
  const [usingPrimitiveFallback, setUsingPrimitiveFallback] = useState(false);
  const [selectedTarget, setSelectedTarget] = useState<SelectableTarget | null>(
    null
  );
  const [hoveredId, setHoveredId] = useState<string | null>(null);
  const [activePulsesCount, setActivePulsesCount] = useState(0);

  const [prefersReducedMotion, setPrefersReducedMotion] = useState<boolean>(
    () =>
      typeof window !== "undefined" &&
      window.matchMedia("(prefers-reduced-motion: reduce)").matches
  );
  const [autoRotatePref, setAutoRotatePref] = useState<boolean>(
    () =>
      !(
        typeof window !== "undefined" &&
        window.matchMedia("(prefers-reduced-motion: reduce)").matches
      )
  );
  const [idleReady, setIdleReady] = useState(false);
  const [tabHidden, setTabHidden] = useState<boolean>(() =>
    typeof document !== "undefined" ? document.visibilityState === "hidden" : false
  );
  const [inViewport, setInViewport] = useState<boolean>(true);

  const [hasFreshFrame, setHasFreshFrame] = useState<boolean>(() =>
    Boolean(frames.CNV1 || frames.PRS1 || frames.CNC1 || frames.CHL1)
  );
  const lastFrameSignatureRef = useRef<string>("");

  // Detect fresh telemetry arrivals vs backend stoppage (> 2.5s without tick changes)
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
      if (mq.matches) {
        setAutoRotatePref(false);
      }
    };
    mq.addEventListener("change", onChange);
    return () => {
      mq.removeEventListener("change", onChange);
    };
  }, []);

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

  // Auto-rotate idle timer (engages after 4500ms without user interaction or selection)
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
    if (!autoRotatePref || prefersReducedMotion || selectedTarget !== null) {
      setIdleReady(false);
      if (idleTimerRef.current !== null) {
        window.clearTimeout(idleTimerRef.current);
        idleTimerRef.current = null;
      }
      return;
    }
    scheduleIdleTimer();
    return () => {
      if (idleTimerRef.current !== null) {
        window.clearTimeout(idleTimerRef.current);
        idleTimerRef.current = null;
      }
    };
  }, [autoRotatePref, prefersReducedMotion, selectedTarget, scheduleIdleTimer]);

  const handleUserInteraction = useCallback(() => {
    setIdleReady(false);
    if (autoRotatePref && !prefersReducedMotion && selectedTarget === null) {
      scheduleIdleTimer();
    }
  }, [autoRotatePref, prefersReducedMotion, selectedTarget, scheduleIdleTimer]);

  useEffect(() => {
    if (typeof window === "undefined") return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setSelectedTarget(null);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
    };
  }, []);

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
          displayLabel: "Baseline",
          branch: runResponse.baseline,
        },
        {
          key: "operator",
          displayLabel: "Operator plan",
          branch: runResponse.operator_plan,
        },
        {
          key: "recommended",
          displayLabel: "Recommended",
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
    return out;
  }, [running, progress, runResponse]);

  const handleSelectAsset = useCallback((id: AssetId) => {
    setSelectedTarget((prev) =>
      prev?.kind === "asset" && prev.id === id ? null : { kind: "asset", id }
    );
  }, []);

  const handleSelectGhost = useCallback((key: string) => {
    setSelectedTarget((prev) =>
      prev?.kind === "ghost" && prev.key === key ? null : { kind: "ghost", key }
    );
  }, []);

  const handleDeselect = useCallback(() => {
    setSelectedTarget(null);
  }, []);

  const handleResetView = useCallback(() => {
    setSelectedTarget(null);
    setResetCounter((c) => c + 1);
  }, []);

  const handleModelsReady = useCallback(() => {
    modelsReadyRef.current = true;
  }, []);

  const handleGlbFallback = useCallback(() => {
    setUsingPrimitiveFallback(true);
  }, []);

  // Trigger useGLTF loading after Plant3D mounts so fallback state never drops pre-commit
  useEffect(() => {
    if (!usingPrimitiveFallback) {
      preloadCellModelsOnOpen(handleGlbFallback);
    }
  }, [usingPrimitiveFallback, handleGlbFallback]);

  const isPaused = hidden || tabHidden || !inViewport;
  const frameloopMode: "never" | "demand" = isPaused ? "never" : "demand";
  const autoRotateActive =
    !isPaused &&
    autoRotatePref &&
    !prefersReducedMotion &&
    idleReady &&
    selectedTarget === null;

  const tempLimitC = resolveTemperatureLimitC(activeGateResult);
  const currentBeltSpeed = computeBeltSpeed(
    frames.CNV1?.rpm_multiplier,
    hasFreshFrame
  );

  return (
    <div
      ref={containerRef}
      className="plant3d-container"
      data-testid="plant3d-container"
      data-trust-status={overallTrustStatus}
      data-trust-ring-color={trustToRingColor(overallTrustStatus)}
      data-autorotate={autoRotateActive ? "true" : "false"}
      data-belt-speed={currentBeltSpeed.toFixed(2)}
      data-active-pulses={String(activePulsesCount)}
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
          autoRotatePref={autoRotatePref}
          prefersReducedMotion={prefersReducedMotion}
          usingPrimitiveFallback={usingPrimitiveFallback}
          onSelectAssetChip={handleSelectAsset}
          onToggleAutoRotate={() => setAutoRotatePref((v) => !v)}
          onResetView={handleResetView}
        />

        <Canvas
            shadows={false}
            dpr={SCENE_THEME.gl.dpr}
            frameloop={frameloopMode}
            gl={{
              antialias: SCENE_THEME.gl.antialias,
              powerPreference: "high-performance",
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
              forkEntries={forkEntries}
              onHoverChange={setHoveredId}
              onSelectAsset={handleSelectAsset}
              onSelectGhost={handleSelectGhost}
              onDeselect={handleDeselect}
              onUserInteraction={handleUserInteraction}
              onModelsReady={handleModelsReady}
              onGlbFallback={handleGlbFallback}
              onActivePulsesChange={setActivePulsesCount}
              cancelTransitionRef={cancelTransitionRef}
            />
          </Canvas>
      </div>
    </div>
  );
};

export default Plant3D;
