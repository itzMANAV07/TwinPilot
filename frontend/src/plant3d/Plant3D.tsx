import React, { useCallback, useEffect, useRef, useState } from "react";
import { Canvas, useFrame, useThree } from "@react-three/fiber";
import { Html, OrbitControls } from "@react-three/drei";
import * as THREE from "three";
import type { ComponentRef } from "react";
import type {
  AssetId,
  BranchResult,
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
  queueToUnitCount,
  shouldPulse,
  tariffTierToColor,
  tempToColor,
  trustToRingColor,
  verdictToColor,
  wearToBarHeight,
} from "./mapping";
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
  disposed: boolean;
}

function createSharedPlantResources(): SharedPlantResources {
  return {
    unitGeo: new THREE.BoxGeometry(0.18, 0.18, 0.18),
    unitMat: new THREE.MeshStandardMaterial({ color: "#38bdf8", flatShading: true }),
    wearGeo: new THREE.BoxGeometry(0.14, 1, 0.14),
    wearMat: new THREE.MeshStandardMaterial({ color: "#f59e0b", flatShading: true }),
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

const INITIAL_CAMERA_POS: readonly [number, number, number] = [0, 7.6, 11.4];
const INITIAL_CAMERA_TARGET: readonly [number, number, number] = [0, 0.7, -0.4];

function fmtVal(val: number | null | undefined, digits = 1): string {
  if (val === null || val === undefined || !Number.isFinite(val)) {
    return "--";
  }
  return val.toFixed(digits);
}

function disposeSceneResources(
  scene: THREE.Scene,
  gl: THREE.WebGLRenderer
): { geometries: number; textures: number } {
  const disposableTextures = new Set<THREE.Texture>();
  const disposableMaterials = new Set<THREE.Material>();
  const disposableGeometries = new Set<THREE.BufferGeometry>();

  scene.traverse((obj) => {
    if (obj instanceof THREE.Mesh || obj instanceof THREE.Line || obj instanceof THREE.Points) {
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
  isHidden: boolean;
  onSyncCameraReset: () => void;
}

const SceneLifecycleHelper: React.FC<SceneLifecycleHelperProps> = ({
  controlsRef,
  resetCounter,
  isHidden,
  onSyncCameraReset,
}) => {
  const { gl, scene, camera, invalidate, size } = useThree();
  const hasCountedMountRef = useRef(false);
  const isActiveRef = useRef(false);

  useEffect(() => {
    isActiveRef.current = true;
    const prev = window.__TWINPILOT_PLANT3D_DEBUG__;
    if (!hasCountedMountRef.current) {
      hasCountedMountRef.current = true;
      window.__TWINPILOT_PLANT3D_DEBUG__ = {
        mountCount: (prev?.mountCount ?? 0) + 1,
        unmountCount: prev?.unmountCount ?? 0,
        activeGeometries: gl.info.memory.geometries,
        activeTextures: gl.info.memory.textures,
        lastUnmountGeometries: prev?.lastUnmountGeometries ?? 0,
        lastUnmountTextures: prev?.lastUnmountTextures ?? 0,
      };
    }

    return () => {
      isActiveRef.current = false;
      queueMicrotask(() => {
        // React StrictMode in dev replays effects without detaching the canvas;
        // only dispose Three.js scene and renderer on real unmount.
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

  useEffect(() => {
    if (isHidden) return;
    const rafId = window.requestAnimationFrame(() => invalidate());
    return () => {
      window.cancelAnimationFrame(rafId);
    };
  }, [isHidden, invalidate]);

  useFrame(() => {
    const cur = window.__TWINPILOT_PLANT3D_DEBUG__;
    if (cur) {
      cur.activeGeometries = gl.info.memory.geometries;
      cur.activeTextures = gl.info.memory.textures;
    }
  });

  useEffect(() => {
    if (!isHidden) {
      invalidate();
    }
  }, [isHidden, size.width, size.height, invalidate]);

  useEffect(() => {
    if (typeof window === "undefined") return;
    const handleResize = () => {
      if (!isHidden) {
        invalidate();
      }
    };
    window.addEventListener("resize", handleResize);
    return () => {
      window.removeEventListener("resize", handleResize);
    };
  }, [isHidden, invalidate]);

  useEffect(() => {
    if (resetCounter === 0) return;
    camera.position.set(
      INITIAL_CAMERA_POS[0],
      INITIAL_CAMERA_POS[1],
      INITIAL_CAMERA_POS[2]
    );
    if (controlsRef.current) {
      controlsRef.current.target.set(
        INITIAL_CAMERA_TARGET[0],
        INITIAL_CAMERA_TARGET[1],
        INITIAL_CAMERA_TARGET[2]
      );
      controlsRef.current.update();
    }
    invalidate();
    onSyncCameraReset();
  }, [resetCounter, camera, controlsRef, invalidate, onSyncCameraReset]);

  return null;
};

interface PlantSceneContentProps extends Plant3DProps {
  controlsRef: React.RefObject<OrbitControlsInstance | null>;
  htmlPortalRef: React.RefObject<HTMLDivElement>;
  resetCounter: number;
  isHidden: boolean;
  onSyncCameraReset: () => void;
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
  isHidden,
  controlsRef,
  htmlPortalRef,
  resetCounter,
  onSyncCameraReset,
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

  const cncColor = tempToColor(cnc?.temperature, tempLimitC);
  const prsColor = tempToColor(prs?.temperature, tempLimitC);
  const cnvColor = tempToColor(cnv?.temperature, tempLimitC);
  const chlColor = tempToColor(chl?.temperature, tempLimitC);
  const ringColor = trustToRingColor(overallTrustStatus);
  const tariffColor = tariffTierToColor(tariffTier);

  const hasFaultOnAsset = useCallback(
    (assetId: AssetId, frame: TelemetryFrame | undefined): boolean => {
      const missingField =
        frame !== undefined &&
        (frame.temperature === null ||
          frame.vibration === null ||
          frame.power_kw === null);
      if (missingField) return true;
      if (!sensorHealth || sensorHealth.healthy) return false;
      if (sensorHealth.fault_tags.length === 0) return assetId === "PRS1";
      return sensorHealth.fault_tags.some((tag) => tag.startsWith(assetId));
    },
    [sensorHealth]
  );

  // Reusable geometries & materials so queue/conveyor updates allocate zero GPU objects per frame,
  // guarded against React dev StrictMode double-mount so resources survive simulated unmounts.
  const sharedMountedRef = useRef(false);
  const sharedBundleRef = useRef<SharedPlantResources | null>(null);
  if (!sharedBundleRef.current || sharedBundleRef.current.disposed) {
    sharedBundleRef.current = createSharedPlantResources();
  }
  const sharedBundle = sharedBundleRef.current;
  const {
    unitGeo: sharedUnitGeo,
    unitMat: sharedUnitMat,
    wearGeo: sharedWearGeo,
    wearMat: sharedWearMat,
  } = sharedBundle;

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
          if (sharedBundleRef.current === bundle) {
            sharedBundleRef.current = null;
          }
        }
      });
    };
  }, [sharedBundle]);

  // Invalidate on each telemetry frame or live state update when visible
  useEffect(() => {
    if (!isHidden) {
      invalidate();
    }
  }, [
    isHidden,
    frames,
    snapshot,
    summary,
    overallTrustStatus,
    sensorHealth,
    activeGateResult,
    runResponse,
    progress,
    running,
    invalidate,
  ]);

  // Pulse animation uses a 30 Hz ticker only while a pulse is active and canvas is visible
  const anyPulseActive = (prs1Pulsing || cnv1Pulsing) && !isHidden;
  useEffect(() => {
    if (!anyPulseActive || typeof window === "undefined") {
      return;
    }
    const intervalId = window.setInterval(() => {
      invalidate();
    }, Math.round(1000 / 30));
    return () => {
      window.clearInterval(intervalId);
    };
  }, [anyPulseActive, invalidate]);

  const prsGroupRef = useRef<THREE.Group | null>(null);
  const cnvGroupRef = useRef<THREE.Group | null>(null);
  const conveyorMeshRefs = useRef<(THREE.Mesh | null)[]>([]);
  const conveyorOffsetRef = useRef(0);

  useFrame((_state, delta) => {
    const t = performance.now() / 1000;
    const safeDelta = Math.min(delta, 0.25);
    if (prsGroupRef.current) {
      const scale = prs1Pulsing ? 1 + Math.sin(t * 6) * 0.055 : 1;
      prsGroupRef.current.scale.set(scale, scale, scale);
    }
    if (cnvGroupRef.current) {
      const scale = cnv1Pulsing ? 1 + Math.sin(t * 6) * 0.05 : 1;
      cnvGroupRef.current.scale.set(scale, scale, scale);
    }

    const cnvSpeed = cnv?.rpm_multiplier ?? 0;
    if (cnvSpeed > 0 && buf2BoxCount > 0) {
      conveyorOffsetRef.current =
        (conveyorOffsetRef.current + safeDelta * cnvSpeed * 0.85) % 2.8;
    }
    const baseLeftX = 3.0;
    const beltSpan = 2.8;
    for (let i = 0; i < MAX_QUEUE_BOXES; i += 1) {
      const boxMesh = conveyorMeshRefs.current[i];
      if (!boxMesh) continue;
      if (i < buf2BoxCount) {
        boxMesh.visible = true;
        const offset =
          ((i / MAX_QUEUE_BOXES) * beltSpan + conveyorOffsetRef.current) % beltSpan;
        boxMesh.position.set(baseLeftX + offset, 0.54, 0);
      } else {
        boxMesh.visible = false;
      }
    }
  });

  // Fork view branches: while Phase A is streaming show partial branches first, then full 3-branch set
  const forkEntries: { key: string; displayLabel: string; branch: BranchResult }[] = [];
  if (running && progress && !progress.completed && progress.partial_branches.length > 0) {
    for (const partialBr of progress.partial_branches) {
      forkEntries.push({
        key: partialBr.branch_id,
        displayLabel: partialBr.label,
        branch: partialBr,
      });
    }
  } else if (runResponse) {
    forkEntries.push(
      { key: "baseline", displayLabel: "Baseline", branch: runResponse.baseline },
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
      forkEntries.push({
        key: partialBr.branch_id,
        displayLabel: partialBr.label,
        branch: partialBr,
      });
    }
  }

  const isGoldenCached = Boolean(
    runResponse?.degradation_applied.includes("cached_golden_result")
  );
  const isOfflineCached = Boolean(runResponse?.offline_cached);

  const renderWearBar = (
    x: number,
    z: number,
    wearVal: number | undefined
  ) => {
    const h = Math.max(
      0.04,
      wearToBarHeight(wearVal ?? 0, WEAR_MIN, WEAR_MAX) * 1.6
    );
    return (
      <group position={[x, 0, z]}>
        <mesh position={[0, 0.8, 0]}>
          <boxGeometry args={[0.16, 1.6, 0.16]} />
          <meshStandardMaterial color="#1e293b" flatShading />
        </mesh>
        <mesh
          geometry={sharedWearGeo}
          material={sharedWearMat}
          position={[0, h / 2, 0]}
          scale={[1, h, 1]}
        />
      </group>
    );
  };

  const renderMachineLabel = (
    id: AssetId,
    x: number,
    y: number,
    z: number,
    colorHex: string,
    frame: TelemetryFrame | undefined,
    faultActive: boolean
  ) => (
    <Html position={[x, y, z]} center portal={htmlPortalRef}>
      <div
        className="plant3d-label"
        data-testid={`plant3d-label-${id}`}
        data-temp-color={colorHex}
      >
        <div className="plant3d-label-title">
          <span>{id}</span>
          {faultActive && (
            <span className="plant3d-label-fault" data-testid={`plant3d-fault-${id}`}>
              FAULT
            </span>
          )}
        </div>
        <div>Temp: {fmtVal(frame?.temperature, 1)} °C</div>
        <div>Power: {fmtVal(frame?.power_kw, 1)} kW</div>
      </div>
    </Html>
  );

  const renderBufferTray = (x: number, count: number) => (
    <group position={[x, 0, 0]}>
      {/* Open tray floor & low side rails (boxes only) */}
      <mesh position={[0, 0.05, 0]}>
        <boxGeometry args={[1.05, 0.1, 0.95]} />
        <meshStandardMaterial color="#1e293b" flatShading />
      </mesh>
      <mesh position={[0, 0.18, -0.44]}>
        <boxGeometry args={[1.05, 0.16, 0.06]} />
        <meshStandardMaterial color="#475569" flatShading />
      </mesh>
      <mesh position={[0, 0.18, 0.44]}>
        <boxGeometry args={[1.05, 0.16, 0.06]} />
        <meshStandardMaterial color="#475569" flatShading />
      </mesh>
      <mesh position={[-0.49, 0.18, 0]}>
        <boxGeometry args={[0.06, 0.16, 0.84]} />
        <meshStandardMaterial color="#475569" flatShading />
      </mesh>
      {Array.from({ length: MAX_QUEUE_BOXES }, (_, idx) => {
        const col = idx % 3;
        const row = Math.floor(idx / 3) % 2;
        const layer = Math.floor(idx / 6);
        return (
          <mesh
            key={idx}
            geometry={sharedUnitGeo}
            material={sharedUnitMat}
            visible={idx < count}
            position={[-0.26 + col * 0.26, 0.2 + layer * 0.2, -0.14 + row * 0.28]}
          />
        );
      })}
    </group>
  );

  const cncFault = hasFaultOnAsset("CNC1", cnc);
  const prsFault = hasFaultOnAsset("PRS1", prs);
  const cnvFault = hasFaultOnAsset("CNV1", cnv);
  const chlFault = hasFaultOnAsset("CHL1", chl);

  return (
    <>
      <ambientLight intensity={0.8} />
      <directionalLight position={[6, 10, 6]} intensity={1.15} />

      <OrbitControls
        ref={controlsRef}
        target={[
          INITIAL_CAMERA_TARGET[0],
          INITIAL_CAMERA_TARGET[1],
          INITIAL_CAMERA_TARGET[2],
        ]}
        minDistance={5}
        maxDistance={22}
        minPolarAngle={0.15}
        maxPolarAngle={Math.PI / 2 - 0.08}
        onChange={() => invalidate()}
      />

      <SceneLifecycleHelper
        controlsRef={controlsRef}
        resetCounter={resetCounter}
        isHidden={isHidden}
        onSyncCameraReset={onSyncCameraReset}
      />

      {/* Plant floor plane */}
      <mesh rotation={[-Math.PI / 2, 0, 0]} position={[0, 0, 0]}>
        <planeGeometry args={[18, 13]} />
        <meshStandardMaterial color="#0f172a" flatShading />
      </mesh>

      {/* Overall trust status ring around cell perimeter (open-ended cylinder primitive) */}
      <mesh position={[0.2, 0.04, 0.2]}>
        <cylinderGeometry args={[6.1, 6.1, 0.08, 64, 1, true]} />
        <meshStandardMaterial
          color={ringColor}
          side={THREE.DoubleSide}
          flatShading
        />
      </mesh>

      {/* Tariff tier edge strip & Html label */}
      <group position={[0.2, 0.04, 4.9]}>
        <mesh>
          <boxGeometry args={[15.5, 0.08, 0.45]} />
          <meshStandardMaterial color={tariffColor} flatShading />
        </mesh>
        <Html position={[0, 0.35, 0]} center portal={htmlPortalRef}>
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

      {/* CNC1: box body + smaller spindle box on top */}
      <group position={[-4.0, 0, 0]}>
        <mesh position={[0, 0.7, 0]}>
          <boxGeometry args={[1.7, 1.4, 1.7]} />
          <meshStandardMaterial color={cncColor} flatShading />
        </mesh>
        <mesh position={[0, 1.72, 0]}>
          <boxGeometry args={[0.85, 0.64, 0.85]} />
          <meshStandardMaterial color={cncColor} flatShading />
        </mesh>
        {cncFault && (
          <mesh position={[0, 2.32, 0]}>
            <sphereGeometry args={[0.18, 16, 16]} />
            <meshStandardMaterial color="#dc2626" flatShading />
          </mesh>
        )}
        {renderWearBar(-1.05, 0.6, cnc?.wear_index)}
        {renderMachineLabel("CNC1", 0, 2.55, 0, cncColor, cnc, cncFault)}
      </group>

      {/* Buffer 1 (CNC1 -> PRS1) */}
      {renderBufferTray(-2.05, buf1BoxCount)}

      {/* PRS1: larger footprint box + cylinder ram on top (critical bottleneck) */}
      <group position={[0, 0, 0]}>
        <group ref={prsGroupRef}>
          <mesh position={[0, 0.98, 0]}>
            <boxGeometry args={[2.15, 1.96, 2.15]} />
            <meshStandardMaterial color={prsColor} flatShading />
          </mesh>
          <mesh position={[0, 2.41, 0]}>
            <cylinderGeometry args={[0.54, 0.54, 0.9, 24]} />
            <meshStandardMaterial color={prsColor} flatShading />
          </mesh>
        </group>
        {prsFault && (
          <mesh position={[0, 3.12, 0]}>
            <sphereGeometry args={[0.2, 16, 16]} />
            <meshStandardMaterial color="#dc2626" flatShading />
          </mesh>
        )}
        {renderWearBar(-1.28, 0.75, prs?.wear_index)}
        {renderMachineLabel("PRS1", 0, 3.3, 0, prsColor, prs, prsFault)}
      </group>

      {/* Buffer 2 (PRS1 -> CNV1) */}
      {renderBufferTray(2.05, buf2BoxCount)}

      {/* CNV1: long low conveyor box + moving pre-allocated unit boxes */}
      <group>
        <group ref={cnvGroupRef} position={[4.4, 0, 0]}>
          <mesh position={[0, 0.22, 0]}>
            <boxGeometry args={[3.2, 0.44, 1.15]} />
            <meshStandardMaterial color={cnvColor} flatShading />
          </mesh>
        </group>
        {Array.from({ length: MAX_QUEUE_BOXES }, (_, idx) => (
          <mesh
            key={idx}
            ref={(el) => {
              conveyorMeshRefs.current[idx] = el;
            }}
            geometry={sharedUnitGeo}
            material={sharedUnitMat}
            visible={false}
            position={[3.0, 0.54, 0]}
          />
        ))}
        {cnvFault && (
          <mesh position={[4.4, 0.9, 0]}>
            <sphereGeometry args={[0.16, 16, 16]} />
            <meshStandardMaterial color="#dc2626" flatShading />
          </mesh>
        )}
        {renderWearBar(4.4, 0.85, cnv?.wear_index)}
        {renderMachineLabel("CNV1", 4.4, 1.25, 0, cnvColor, cnv, cnvFault)}
      </group>

      {/* CHL1: cylinder on small base placed to the side, with pipe boxes toward CNC1 and PRS1 */}
      <group position={[-1.8, 0, 2.8]}>
        <mesh position={[0, 0.1, 0]}>
          <boxGeometry args={[1.75, 0.2, 1.75]} />
          <meshStandardMaterial color="#334155" flatShading />
        </mesh>
        <mesh position={[0, 0.92, 0]}>
          <cylinderGeometry args={[0.7, 0.7, 1.45, 24]} />
          <meshStandardMaterial color={chlColor} flatShading />
        </mesh>
        {/* Cooling supply pipes to CNC1 and PRS1 */}
        <mesh position={[-1.1, 0.35, -1.4]} rotation={[0, -0.66, 0]}>
          <boxGeometry args={[0.12, 0.12, 3.05]} />
          <meshStandardMaterial color="#38bdf8" flatShading />
        </mesh>
        <mesh position={[0.9, 0.35, -1.4]} rotation={[0, 0.56, 0]}>
          <boxGeometry args={[0.12, 0.12, 3.0]} />
          <meshStandardMaterial color="#38bdf8" flatShading />
        </mesh>
        {chlFault && (
          <mesh position={[0, 1.92, 0]}>
            <sphereGeometry args={[0.18, 16, 16]} />
            <meshStandardMaterial color="#dc2626" flatShading />
          </mesh>
        )}
        {renderWearBar(-1.05, 0, chl?.wear_index)}
        {renderMachineLabel("CHL1", 0, 2.1, 0, chlColor, chl, chlFault)}
      </group>

      {/* Fork view side platform for scenario branch comparison ghosts */}
      {forkEntries.length > 0 && (
        <group position={[0, 0, -4.0]}>
          <mesh position={[0, 0.08, 0]}>
            <boxGeometry args={[9.4, 0.16, 2.6]} />
            <meshStandardMaterial color="#1e293b" flatShading />
          </mesh>
          {forkEntries.map((entry, idx) => {
            const spacing = 2.9;
            const startX = -((forkEntries.length - 1) * spacing) / 2;
            const ghostX = startX + idx * spacing;
            const ghostColor = verdictToColor(entry.branch.gate_result.status);
            const onTimePct = (
              entry.branch.sim_result.kpis.on_time_probability.value * 100
            ).toFixed(1);
            const breakdownPct = (
              entry.branch.sim_result.kpis.breakdown_probability.value * 100
            ).toFixed(1);

            return (
              <group key={entry.key} position={[ghostX, 0.16, 0]}>
                <mesh position={[0, 0.65, 0]}>
                  <boxGeometry args={[1.35, 1.3, 1.35]} />
                  <meshStandardMaterial
                    color={ghostColor}
                    transparent
                    opacity={0.62}
                    flatShading
                  />
                </mesh>
                <mesh position={[0, 1.58, 0]}>
                  <cylinderGeometry args={[0.35, 0.35, 0.56, 20]} />
                  <meshStandardMaterial
                    color={ghostColor}
                    transparent
                    opacity={0.62}
                    flatShading
                  />
                </mesh>
                <Html position={[0, 2.15, 0]} center portal={htmlPortalRef}>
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
                    </div>
                    <div>
                      Gate: {entry.branch.gate_result.status} · On-time:{" "}
                      {onTimePct}% · Breakdown: {breakdownPct}%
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
  const { hidden = false, overallTrustStatus, trustPolicyReason, onCanvasCreated } = props;
  const controlsRef = useRef<OrbitControlsInstance | null>(null);
  const htmlPortalRef = useRef<HTMLDivElement>(null!);
  const [portalReady, setPortalReady] = useState(false);
  const attachHtmlPortal = useCallback((node: HTMLDivElement | null) => {
    if (node) {
      htmlPortalRef.current = node;
      setPortalReady(true);
    }
  }, []);
  const [resetCounter, setResetCounter] = useState(0);
  const [tabHidden, setTabHidden] = useState<boolean>(() =>
    typeof document !== "undefined" ? document.visibilityState === "hidden" : false
  );

  useEffect(() => {
    const onVisibilityChange = () => {
      setTabHidden(document.visibilityState === "hidden");
    };
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => {
      document.removeEventListener("visibilitychange", onVisibilityChange);
    };
  }, []);

  const handleSyncCameraReset = useCallback(() => {
    // Camera and controls synchronized via SceneLifecycleHelper
  }, []);

  const isHidden = hidden || tabHidden;
  const frameloopMode: "never" | "demand" = isHidden ? "never" : "demand";

  return (
    <div
      className="plant3d-container"
      data-testid="plant3d-container"
      data-trust-status={overallTrustStatus}
      data-trust-ring-color={trustToRingColor(overallTrustStatus)}
    >
      <div ref={attachHtmlPortal} className="plant3d-portal" />

      <div className="plant3d-hud">
        <div className="plant3d-hud-actions">
          <button
            type="button"
            className="plant3d-btn"
            onClick={() => setResetCounter((c) => c + 1)}
          >
            Reset Camera
          </button>
        </div>

        {overallTrustStatus === "Block" && (
          <div
            className="plant3d-unverified"
            role="status"
            data-testid="plant3d-unverified-overlay"
          >
            UNVERIFIED, advisory only
            {trustPolicyReason ? ` — ${trustPolicyReason}` : ""}
          </div>
        )}
      </div>

      {portalReady && (
        <Canvas
          shadows={false}
          dpr={[1, 1.5]}
          frameloop={frameloopMode}
          gl={{ antialias: false, powerPreference: "high-performance" }}
          camera={{
            position: [
              INITIAL_CAMERA_POS[0],
              INITIAL_CAMERA_POS[1],
              INITIAL_CAMERA_POS[2],
            ],
            fov: 45,
            near: 0.1,
            far: 100,
          }}
          onCreated={(state) => {
            state.invalidate();
            onCanvasCreated?.(WARMUP_MS);
          }}
        >
          <PlantSceneContent
            {...props}
            isHidden={isHidden}
            controlsRef={controlsRef}
            htmlPortalRef={htmlPortalRef}
            resetCounter={resetCounter}
            onSyncCameraReset={handleSyncCameraReset}
          />
        </Canvas>
      )}
    </div>
  );
};

export default Plant3D;
