import React, {
  Suspense,
  useCallback,
  useEffect,
  useRef,
  useState,
} from "react";
import { resolveTemperatureLimitC } from "../plant3d/displayConfig";
import type { SelectableTarget } from "../plant3d/GlbMachine";
import type { Plant3DProps } from "../plant3d/Plant3D";
import { Plant3DBoundary } from "../plant3d/Plant3DBoundary";
import { ASSET_IDENTITY, ASSET_ORDER } from "../plant3d/sceneTheme";
import { useFpsGuard } from "../plant3d/useFpsGuard";
import { isNo3dRequested, isWebGLAvailable } from "../plant3d/webgl";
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
  WAITING_FOR_DATA,
  formatDueRemaining,
  formatFixedLocale,
  formatGroupedInt,
  formatSimulatedClock,
} from "../utils/format";
import { CardSkeleton, WaitingText } from "./FeedbackUi";
import { StatusIcon } from "./StatusBadge";

const ENABLE_3D_BUILD = import.meta.env.VITE_ENABLE_3D !== "false";

let lazyChunkErrorHandler: ((reason: string) => void) | null = null;

const LazyPlant3D = ENABLE_3D_BUILD
  ? React.lazy(() =>
      import("../plant3d/Plant3D")
        .then((mod) => {
          if (!mod || typeof mod.default !== "function") {
            throw new Error("3D module missing default component.");
          }
          return mod;
        })
        .catch((err: unknown) => {
          const reason =
            err instanceof Error && err.message
              ? err.message
              : "Failed to load 3D view chunk.";
          lazyChunkErrorHandler?.(reason);
          const ChunkErrorNoop: React.FC<Plant3DProps> = () => null;
          return { default: ChunkErrorNoop };
        })
    )
  : null;

export interface LeftPlantRailProps {
  snapshot: TwinSnapshot | null;
  summary: SnapshotSummary | null;
  frames: Partial<Record<AssetId, TelemetryFrame>>;
  activeGateResult?: GateResult | null;
  wsConnected?: boolean;
}

export interface PlantMonitorProps extends LeftPlantRailProps {
  overallTrustStatus?: OverallTrustStatus;
  trustPolicyReason?: string;
  sensorHealth?: SensorHealth | null;
  runResponse?: RunResponse | null;
  progress?: ProgressResponse | null;
  running?: boolean;
  hidden?: boolean;
}

function fmtSvgVal(val: number | null | undefined, digits = 1): string {
  if (val === null || val === undefined || Number.isNaN(val)) {
    return WAITING_FOR_DATA;
  }
  return val.toFixed(digits);
}

interface PlantSvgViewProps {
  cnc: TelemetryFrame | undefined;
  prs: TelemetryFrame | undefined;
  cnv: TelemetryFrame | undefined;
  chl: TelemetryFrame | undefined;
  buf1: number;
  buf2: number;
  chillerOn: boolean;
  selectedAsset: AssetId | null;
  onSelectAsset: (asset: AssetId) => void;
}

function renderAssetBox(
  id: AssetId,
  x: number,
  y: number,
  w: number,
  h: number,
  title: string,
  frame: TelemetryFrame | undefined,
  isBottleneck = false,
  selected = false,
  onSelect?: (asset: AssetId) => void
) {
  const isRunning = frame ? frame.rpm_multiplier > 0 : false;
  const missingReading =
    frame &&
    (frame.temperature === null ||
      frame.vibration === null ||
      frame.power_kw === null);
  const stroke = missingReading
    ? "var(--status-block)"
    : isBottleneck
      ? "var(--accent)"
      : isRunning
        ? "var(--status-pass)"
        : "#7b8580";
  return (
    <g
      key={id}
      transform={`translate(${x}, ${y})`}
      role="button"
      tabIndex={0}
      aria-label={`Inspect ${ASSET_IDENTITY[id].displayName}, ${title}`}
      className="plant-svg-asset"
      onClick={() => onSelect?.(id)}
      onKeyDown={(event) => {
        if (event.key === "Enter" || event.key === " ") {
          event.preventDefault();
          onSelect?.(id);
        }
      }}
    >
      <rect
        width={w}
        height={h}
        rx={8}
        fill="#1e293b"
        stroke={selected ? "#38bdf8" : stroke}
        strokeWidth={selected ? 3 : isBottleneck ? 2.5 : 1.75}
      />
      <text x={10} y={19} fill="#f8fafc" fontSize={12} fontWeight={700}>
        {ASSET_IDENTITY[id].displayName} {isBottleneck ? "(Bottleneck)" : ""}
      </text>
      <text x={w - 10} y={19} textAnchor="end" fill={stroke} fontSize={10}>
        {missingReading ? "FAULT" : isRunning ? "RUN" : "IDLE"}
      </text>
      <text x={10} y={34} fill="#cbd5e1" fontSize={10}>
        {title}
      </text>
      <text x={10} y={51} fill="#e2e8f0" fontSize={11}>
        Temp: {fmtSvgVal(frame?.temperature, 1)} °C
      </text>
      <text x={10} y={66} fill="#e2e8f0" fontSize={11}>
        Vib: {fmtSvgVal(frame?.vibration, 2)} mm/s
      </text>
      <text x={10} y={81} fill="#e2e8f0" fontSize={11}>
        Power: {fmtSvgVal(frame?.power_kw, 1)} kW
      </text>
      <text x={10} y={96} fill="#e2e8f0" fontSize={11}>
        Wear: {fmtSvgVal(frame?.wear_index, 3)} | Q: {frame?.queue_length ?? 0}
      </text>
    </g>
  );
}

const PlantSvgView: React.FC<PlantSvgViewProps> = React.memo(
  ({ cnc, prs, cnv, chl, buf1, buf2, chillerOn, selectedAsset, onSelectAsset }) => (
    <svg
      viewBox="0 0 640 250"
      className="plant-svg"
      role="group"
      aria-label="Plant diagram. Select a machine to inspect its live details."
    >
      <line x1="150" y1="68" x2="185" y2="68" stroke="#64748b" strokeWidth="2" />
      <line x1="225" y1="68" x2="255" y2="68" stroke="#64748b" strokeWidth="2" />
      <line x1="405" y1="68" x2="435" y2="68" stroke="#64748b" strokeWidth="2" />
      <line x1="475" y1="68" x2="505" y2="68" stroke="#64748b" strokeWidth="2" />

      <path
        d="M 245 190 L 82 190 L 82 124"
        fill="none"
        stroke={chillerOn ? "#38bdf8" : "#475569"}
        strokeWidth="1.75"
        strokeDasharray="4 3"
      />
      <path
        d="M 330 155 L 330 124"
        fill="none"
        stroke={chillerOn ? "#38bdf8" : "#475569"}
        strokeWidth="1.75"
        strokeDasharray="4 3"
      />

      {renderAssetBox("CNC1", 12, 16, 138, 108, ASSET_IDENTITY.CNC1.roleText, cnc, false, selectedAsset === "CNC1", onSelectAsset)}

      <g transform="translate(185, 36)">
        <rect
          width={40}
          height={64}
          rx={5}
          fill="#1e293b"
          stroke="#475569"
          strokeWidth={1.5}
        />
        <text x={20} y={18} textAnchor="middle" fill="#cbd5e1" fontSize={10}>
          BUF1
        </text>
        <text
          x={20}
          y={38}
          textAnchor="middle"
          fill="#f8fafc"
          fontSize={13}
          fontWeight={700}
        >
          {buf1}
        </text>
        <text x={20} y={53} textAnchor="middle" fill="#94a3b8" fontSize={9}>
          / 20
        </text>
      </g>

      {renderAssetBox("PRS1", 255, 16, 150, 108, ASSET_IDENTITY.PRS1.roleText, prs, true, selectedAsset === "PRS1", onSelectAsset)}

      <g transform="translate(435, 36)">
        <rect
          width={40}
          height={64}
          rx={5}
          fill="#1e293b"
          stroke="#475569"
          strokeWidth={1.5}
        />
        <text x={20} y={18} textAnchor="middle" fill="#cbd5e1" fontSize={10}>
          BUF2
        </text>
        <text
          x={20}
          y={38}
          textAnchor="middle"
          fill="#f8fafc"
          fontSize={13}
          fontWeight={700}
        >
          {buf2}
        </text>
        <text x={20} y={53} textAnchor="middle" fill="#94a3b8" fontSize={9}>
          / 20
        </text>
      </g>

      {renderAssetBox("CNV1", 505, 16, 124, 108, ASSET_IDENTITY.CNV1.roleText, cnv, false, selectedAsset === "CNV1", onSelectAsset)}

      <g
        transform="translate(245, 155)"
        role="button"
        tabIndex={0}
        aria-label="Inspect cooler, cooling unit"
        data-testid="plant3d-chip-CHL1"
        className="plant-svg-asset"
        onClick={() => onSelectAsset("CHL1")}
        onKeyDown={(event) => {
          if (event.key === "Enter" || event.key === " ") {
            event.preventDefault();
            onSelectAsset("CHL1");
          }
        }}
      >
        <rect
          width={185}
          height={78}
          rx={8}
          fill="#1e293b"
          stroke={selectedAsset === "CHL1" ? "#38bdf8" : chillerOn ? "#38bdf8" : "#64748b"}
          strokeWidth={selectedAsset === "CHL1" ? 3 : 1.75}
        />
        <text x={12} y={20} fill="#f8fafc" fontSize={12} fontWeight={700}>
          Cooler — Cooling Unit
        </text>
        <text
          x={173}
          y={20}
          textAnchor="end"
          fill={chillerOn ? "#38bdf8" : "#94a3b8"}
          fontSize={10}
        >
          {chillerOn ? "COOLING" : "OFF"}
        </text>
        <text x={12} y={40} fill="#e2e8f0" fontSize={11}>
          Temp: {fmtSvgVal(chl?.temperature, 1)} °C | Wear:{" "}
          {fmtSvgVal(chl?.wear_index, 2)}
        </text>
        <text x={12} y={58} fill="#e2e8f0" fontSize={11}>
          Power: {fmtSvgVal(chl?.power_kw, 1)} kW | Vib:{" "}
          {fmtSvgVal(chl?.vibration, 2)} mm/s
        </text>
      </g>
    </svg>
  )
);
PlantSvgView.displayName = "PlantSvgView";

export const LeftPlantRail: React.FC<LeftPlantRailProps> = React.memo(
  ({ snapshot, summary, frames, activeGateResult, wsConnected = true }) => {
    const cnc = frames.CNC1;
    const prs = frames.PRS1;
    const cnv = frames.CNV1;

    const orderQty = summary?.order_quantity ?? snapshot?.order_quantity;
    const dueTick = summary?.order_due_tick ?? snapshot?.order_due_tick;
    const nowTick = summary?.tick ?? snapshot?.tick ?? prs?.tick;

    const prevDueTickRef = useRef<number | undefined>(undefined);
    const [newOrderCycle, setNewOrderCycle] = useState(false);

    useEffect(() => {
      if (
        dueTick !== undefined &&
        Number.isFinite(dueTick) &&
        prevDueTickRef.current !== undefined &&
        dueTick > prevDueTickRef.current
      ) {
        setNewOrderCycle(true);
        const timer = window.setTimeout(() => setNewOrderCycle(false), 5000);
        prevDueTickRef.current = dueTick;
        return () => window.clearTimeout(timer);
      }
      if (dueTick !== undefined && Number.isFinite(dueTick)) {
        prevDueTickRef.current = dueTick;
      }
      return undefined;
    }, [dueTick]);

    const hasInitialState = Boolean(summary || snapshot);
    const liveCls = !wsConnected ? "live-reconnecting" : "";

    const tariffTier =
      prs?.tariff_tier || cnc?.tariff_tier || cnv?.tariff_tier || "mid";
    const peakShockActive = Boolean(summary?.peak_tariff_active);

    const prsTempC = prs?.temperature ?? summary?.prs1_temp_c;
    const prsWear = prs?.wear_index ?? summary?.prs1_wear;
    const tempLimitC = resolveTemperatureLimitC(activeGateResult);
    const tempPct =
      prsTempC !== null &&
      prsTempC !== undefined &&
      Number.isFinite(prsTempC) &&
      tempLimitC > 0
        ? Math.min(100, Math.max(0, (prsTempC / tempLimitC) * 100))
        : 0;
    const tempFillColor =
      prsTempC !== null && prsTempC !== undefined && prsTempC >= tempLimitC
        ? "var(--status-block)"
        : prsTempC !== null &&
            prsTempC !== undefined &&
            prsTempC >= tempLimitC * 0.85
          ? "var(--status-warn)"
          : "var(--accent)";

    const tariffHeadline =
      tariffTier === "off_peak"
        ? "Off-peak"
        : tariffTier === "peak"
          ? "Peak"
          : "Mid-peak";
    const tariffWindow =
      tariffTier === "off_peak"
        ? "22:00 – 06:00"
        : tariffTier === "peak"
          ? "18:00 – 22:00"
          : "06:00 – 18:00";
    const tariffTone =
      tariffTier === "off_peak"
        ? "pass"
        : tariffTier === "peak"
          ? "block"
          : "warn";

    return (
      <aside className="left-column" aria-label="Key plant readouts">
        <div className={`panel rail-card-stack ${liveCls}`}>
          <div className="readout-card">
            <span className="readout-label">ORDER</span>
            {!hasInitialState ? (
              <CardSkeleton lines={2} label="Loading order telemetry" />
            ) : (
              <>
                <strong className="readout-value">
                  {orderQty !== undefined ? (
                    `Order: ${formatGroupedInt(orderQty)} units`
                  ) : (
                    <WaitingText />
                  )}
                </strong>
                <span className="muted-sm">
                  {dueTick !== undefined && nowTick !== undefined ? (
                    formatDueRemaining(nowTick, dueTick)
                  ) : (
                    <WaitingText />
                  )}
                </span>
                {newOrderCycle && (
                  <span
                    className="pill badge-pass"
                    role="status"
                    data-testid="new-order-cycle-badge"
                  >
                    <StatusIcon tone="pass" size={12} />
                    New order cycle
                  </span>
                )}
              </>
            )}
          </div>

          <div
            className="readout-card"
            role="status"
            aria-label="Tariff band indicator"
          >
            <span className="readout-label">ENERGY TARIFF</span>
            {!hasInitialState ? (
              <CardSkeleton lines={2} label="Loading energy tariff" />
            ) : (
              <>
                <div className="readout-pill-row">
                  <strong className="readout-value">{tariffHeadline}</strong>
                  <span className={`pill badge-${tariffTone}`}>
                    <StatusIcon tone={tariffTone} />
                    {tariffTier === "off_peak"
                      ? "Off-peak"
                      : tariffTier === "peak"
                        ? "Peak"
                        : "Mid"}
                  </span>
                  {peakShockActive && (
                    <span className="pill badge-block">
                      <StatusIcon tone="block" />
                      Peak scenario
                    </span>
                  )}
                </div>
                <span className="muted-sm">{tariffWindow}</span>
              </>
            )}
          </div>

          <div className="readout-card">
            <span className="readout-label">PRESS TEMPERATURE</span>
            {!hasInitialState ? (
              <CardSkeleton lines={2} label="Loading press temperature" />
            ) : (
              <>
                <strong className="readout-value">
                  {prsTempC !== undefined && Number.isFinite(prsTempC) ? (
                    `${formatFixedLocale(prsTempC, 1)} °C`
                  ) : (
                    <WaitingText />
                  )}
                </strong>
                <div className="rail-temp-track" aria-hidden="true">
                  <div
                    className="rail-temp-fill"
                    style={{ width: `${tempPct}%`, backgroundColor: tempFillColor }}
                  />
                </div>
                <span className="muted-sm">
                  limit {tempLimitC.toFixed(0)} °C · wear{" "}
                  {prsWear !== undefined && Number.isFinite(prsWear) ? (
                    formatFixedLocale(prsWear, 3)
                  ) : (
                    <WaitingText />
                  )}
                </span>
              </>
            )}
          </div>
        </div>
      </aside>
    );
  }
);
LeftPlantRail.displayName = "LeftPlantRail";

export const PlantMonitor: React.FC<PlantMonitorProps> = React.memo(
  ({
    snapshot,
    summary,
    frames,
    overallTrustStatus = "Pass",
    trustPolicyReason = "",
    sensorHealth = null,
    activeGateResult = null,
    runResponse = null,
    progress = null,
    running = false,
    wsConnected = true,
    hidden = false,
  }) => {
    const [no3d] = useState<boolean>(() =>
      ENABLE_3D_BUILD ? isNo3dRequested() : true
    );
    const [webglAvailable] = useState<boolean>(() =>
      ENABLE_3D_BUILD && !isNo3dRequested() ? isWebGLAvailable() : false
    );
    const [viewMode, setViewMode] = useState<"2d" | "3d">(() =>
      webglAvailable ? "3d" : "2d"
    );
    const [compareIn3D, setCompareIn3D] = useState(false);
    const [canvasCreated, setCanvasCreated] = useState(false);
    const [canvasWarmupMs, setCanvasWarmupMs] = useState<number | null>(null);
    const [chunkFailed, setChunkFailed] = useState(false);
    const [fallbackNotice, setFallbackNotice] = useState<string | null>(null);

    const [selectedTarget, setSelectedTarget] =
      useState<SelectableTarget | null>(null);
    const [resetCounter, setResetCounter] = useState(0);
    const [autoRotatePref, setAutoRotatePref] = useState<boolean>(
      () => true
    );

    const chipButtonRefs = useRef<(HTMLButtonElement | null)[]>([]);
    const viewModeRef = useRef(viewMode);
    viewModeRef.current = viewMode;

    useEffect(() => {
      const onKey = (e: KeyboardEvent) => {
        if (e.key === "Escape") {
          setSelectedTarget(null);
        }
      };
      window.addEventListener("keydown", onKey);
      return () => window.removeEventListener("keydown", onKey);
    }, []);

    const handleCanvasCreated = useCallback((warmupMs: number) => {
      if (viewModeRef.current === "3d") {
        setCanvasWarmupMs(warmupMs);
        setCanvasCreated(true);
      }
    }, []);

    const handle3DFallback = useCallback(
      (reason: string, markChunkFailed = false) => {
        if (markChunkFailed) {
          setChunkFailed(true);
        }
        setCanvasCreated(false);
        setCanvasWarmupMs(null);
        setViewMode("2d");
        setFallbackNotice(`Switched back to 2D: ${reason}`);
      },
      []
    );

    const chunkErrorRef = useRef(handle3DFallback);
    chunkErrorRef.current = handle3DFallback;

    useEffect(() => {
      lazyChunkErrorHandler = (reason: string) => {
        chunkErrorRef.current(reason, true);
      };
      return () => {
        lazyChunkErrorHandler = null;
      };
    }, []);

    useFpsGuard({
      active:
        ENABLE_3D_BUILD &&
        !no3d &&
        viewMode === "3d" &&
        canvasWarmupMs !== null &&
        !running,
      canvasCreated,
      warmupMs: canvasWarmupMs ?? 0,
      minFps: 20,
      sustainedMs: 3000,
      onLowFps: (fps) => {
        handle3DFallback(
          `3D frame rate stayed below 20 FPS (${fps.toFixed(1)} FPS for 3s).`
        );
      },
    });

    const handleSelectAsset = useCallback((id: AssetId) => {
      setSelectedTarget((prev) =>
        prev?.kind === "asset" && prev.id === id ? null : { kind: "asset", id }
      );
    }, []);

    const handleChipKeyDown = (idx: number, event: React.KeyboardEvent<HTMLButtonElement>) => {
      if (event.key === "ArrowRight") {
        event.preventDefault();
        chipButtonRefs.current[(idx + 1) % ASSET_ORDER.length]?.focus();
      } else if (event.key === "ArrowLeft") {
        event.preventDefault();
        chipButtonRefs.current[(idx - 1 + ASSET_ORDER.length) % ASSET_ORDER.length]?.focus();
      }
    };

    const show3DToggle = ENABLE_3D_BUILD && !no3d;

    const cnc = frames.CNC1;
    const prs = frames.PRS1;
    const cnv = frames.CNV1;
    const chl = frames.CHL1;

    const buf1 = prs?.queue_length ?? snapshot?.buffer_cnc_to_prs ?? 0;
    const buf2 = cnv?.queue_length ?? snapshot?.buffer_prs_to_cnv ?? 0;
    const ambientC =
      prs?.ambient_temp_c ?? summary?.ambient_temp_c ?? snapshot?.ambient_temp_c;
    const chillerOn = snapshot?.chiller_on ?? summary?.chiller_on ?? true;
    const nowTick = summary?.tick ?? snapshot?.tick ?? prs?.tick;
    const clockMinutes = summary?.clock_minutes ?? snapshot?.clock_minutes;
    const hasTileData = Boolean(snapshot || summary || prs);
    const liveCls = !wsConnected ? "live-reconnecting" : "";

    const selectedAsset2D =
      viewMode === "2d" && selectedTarget?.kind === "asset"
        ? selectedTarget.id
        : null;
    const frame2D = selectedAsset2D
      ? frames[selectedAsset2D]
      : undefined;

    return (
      <section className="panel plant-panel" aria-label="Live plant telemetry">
        <div className="panel-header plant-tile-header">
          <div>
            <h2>Live cell</h2>
            <p className={`muted-sm ${liveCls}`}>
              Live machine signals · Ambient{" "}
              {ambientC !== undefined && Number.isFinite(ambientC) ? (
                `${formatFixedLocale(ambientC, 1)} °C`
              ) : (
                <WaitingText />
              )}
            </p>
          </div>

          <div className="plant-tile-actions">
            <span
              className={`pill badge-neutral ${liveCls}`}
              data-testid="plant-sim-clock"
              title="Simulated cell clock and current tick"
            >
              {clockMinutes !== undefined && nowTick !== undefined ? (
                `${formatSimulatedClock(clockMinutes)} · Tick ${formatGroupedInt(nowTick)}`
              ) : (
                <WaitingText />
              )}
            </span>
            {show3DToggle && (
              <>
                <button
                  type="button"
                  className={`plant-link-btn ${viewMode === "3d" && autoRotatePref ? "active" : ""}`}
                  aria-pressed={viewMode === "3d" && autoRotatePref}
                  disabled={viewMode !== "3d"}
                  title={
                    viewMode !== "3d"
                      ? "Switch to 3D view for auto-rotate"
                      : "Pause or resume the 3D camera orbit"
                  }
                  data-testid="plant3d-autorotate-btn"
                  onClick={() => setAutoRotatePref((v) => !v)}
                >
                  {viewMode === "3d" && autoRotatePref
                    ? "Pause rotation"
                    : "Auto-rotate"}
                </button>

                <button
                  type="button"
                  className="plant-link-btn"
                  aria-label="Reset view — Reset Camera"
                  data-testid="plant3d-reset-btn"
                  onClick={() => {
                    setSelectedTarget(null);
                    setResetCounter((c) => c + 1);
                  }}
                >
                  Reset view
                </button>
                {runResponse && viewMode === "3d" && (
                  <button
                    type="button"
                    className={`plant-link-btn ${compareIn3D ? "active" : ""}`}
                    aria-pressed={compareIn3D}
                    title="Show or hide plan previews in the 3D cell"
                    onClick={() => setCompareIn3D((value) => !value)}
                  >
                    Compare in 3D
                  </button>
                )}
              </>
            )}

            {show3DToggle && (
              <div
                className="segmented-toggle"
                role="group"
                aria-label="Plant view mode"
              >
                <button
                  type="button"
                  className={`tab-btn ${viewMode === "2d" ? "active" : ""}`}
                  aria-pressed={viewMode === "2d"}
                  onClick={() => {
                    setCanvasCreated(false);
                    setCanvasWarmupMs(null);
                    setViewMode("2d");
                  }}
                >
                  2D
                </button>
                <button
                  type="button"
                  className={`tab-btn ${viewMode === "3d" ? "active" : ""}`}
                  aria-pressed={viewMode === "3d"}
                  disabled={!webglAvailable || chunkFailed}
                  title={
                    !webglAvailable
                      ? "WebGL unavailable in this browser"
                      : "Switch to optional 3D cell visualization"
                  }
                  onClick={() => {
                    setFallbackNotice(null);
                    setCanvasCreated(false);
                    setCanvasWarmupMs(null);
                    setViewMode("3d");
                  }}
                >
                  3D
                </button>
              </div>
            )}
          </div>
        </div>

        {show3DToggle && !webglAvailable && (
          <p
            className="notice-info"
            role="status"
            data-testid="webgl-unavailable-notice"
          >
            3D view unavailable: WebGL context could not be initialized (staying in 2D).
          </p>
        )}

        {fallbackNotice && (
          <div
            className="fallback-banner"
            role="status"
            data-testid="plant3d-fallback-notice"
          >
            <span className="pill badge-warn">
              <StatusIcon tone="warn" />
              2D Fallback
            </span>
            <span className="fallback-text">{fallbackNotice}</span>
            <button
              type="button"
              className="btn-secondary btn-xs"
              onClick={() => setFallbackNotice(null)}
            >
              Dismiss
            </button>
          </div>
        )}

        <div className={`svg-wrap plant-screen ${liveCls}`}>
          {!hasTileData && viewMode === "2d" ? (
            <div className="plant-loading">
              <CardSkeleton lines={3} label="Loading live plant telemetry" />
            </div>
          ) : show3DToggle && viewMode === "3d" && LazyPlant3D ? (
            <Plant3DBoundary onError={(reason) => handle3DFallback(reason)}>
              <Suspense
                fallback={<p className="plant-loading">Loading 3D view...</p>}
              >
                <LazyPlant3D
                  snapshot={snapshot}
                  summary={summary}
                  frames={frames}
                  overallTrustStatus={overallTrustStatus}
                  trustPolicyReason={trustPolicyReason}
                  sensorHealth={sensorHealth}
                  activeGateResult={activeGateResult}
                  runResponse={runResponse}
                  progress={progress}
                  running={running}
                  compareIn3D={compareIn3D}
                  hidden={hidden || viewMode !== "3d"}
                  onCanvasCreated={handleCanvasCreated}
                  selectedTarget={selectedTarget}
                  onSelectTarget={setSelectedTarget}
                  autoRotatePref={autoRotatePref}
                  onAutoRotateChange={setAutoRotatePref}
                  resetCounter={resetCounter}
                />
              </Suspense>
            </Plant3DBoundary>
          ) : (
            <div className="plant2d-viewport">
              <PlantSvgView
                cnc={cnc}
                prs={prs}
                cnv={cnv}
                chl={chl}
                buf1={buf1}
                buf2={buf2}
                chillerOn={chillerOn}
                selectedAsset={selectedAsset2D}
                onSelectAsset={handleSelectAsset}
              />
              {selectedAsset2D && (
                <aside
                  className="plant2d-inspector"
                  role="region"
                  aria-label={`${ASSET_IDENTITY[selectedAsset2D].displayName} inspector`}
                >
                  <div className="plant2d-inspector-head-row">
                    <div className="plant2d-inspector-head">
                      <strong>{ASSET_IDENTITY[selectedAsset2D].displayName}</strong>
                      <span className="muted-sm-dark">
                        {ASSET_IDENTITY[selectedAsset2D].roleText}
                      </span>
                    </div>
                    <button
                      type="button"
                      className="plant3d-inspector-close"
                      aria-label={`Close ${selectedAsset2D} inspector`}
                      onClick={() => setSelectedTarget(null)}
                    >
                      ✕
                    </button>
                  </div>
                  <div className="plant2d-inspector-stats">
                    <span>
                      Temp:{" "}
                      {frame2D?.temperature !== null &&
                      frame2D?.temperature !== undefined
                        ? `${formatFixedLocale(frame2D.temperature, 1)} °C`
                        : WAITING_FOR_DATA}
                    </span>
                    <span>
                      Power:{" "}
                      {frame2D?.power_kw !== null &&
                      frame2D?.power_kw !== undefined
                        ? `${formatFixedLocale(frame2D.power_kw, 1)} kW`
                        : WAITING_FOR_DATA}
                    </span>
                    <span>
                      Wear:{" "}
                      {frame2D?.wear_index !== undefined
                        ? formatFixedLocale(frame2D.wear_index, 3)
                        : WAITING_FOR_DATA}
                    </span>
                  </div>
                </aside>
              )}
            </div>
          )}
        </div>

        <div className="sr-only" role="group" aria-label="Inspect a plant machine">
            {ASSET_ORDER.map((id, idx) => {
              const meta = ASSET_IDENTITY[id];
              const active =
                selectedTarget?.kind === "asset" && selectedTarget.id === id;
              return (
                <button
                  key={id}
                  ref={(element) => { chipButtonRefs.current[idx] = element; }}
                  type="button"
                  className={`plant-selector-chip ${active ? "active" : ""}`}
                  style={
                    active
                      ? { borderColor: meta.color }
                      : undefined
                  }
                  aria-pressed={active}
                  aria-label={`Inspect ${meta.displayName} (${meta.roleText})`}
                  data-testid={`plant3d-chip-${id}`}
                  onClick={() => handleSelectAsset(id)}
                  onKeyDown={(event) => handleChipKeyDown(idx, event)}
                >
                  <span
                    className="plant3d-chip-dot"
                    style={{ backgroundColor: meta.color }}
                    aria-hidden="true"
                  />
                  {meta.displayName}
                </button>
              );
            })}
        </div>
      </section>
    );
  }
);

PlantMonitor.displayName = "PlantMonitor";
