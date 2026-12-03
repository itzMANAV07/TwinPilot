import React, { Suspense, useCallback, useEffect, useRef, useState } from "react";
import {
  CartesianGrid,
  Line,
  LineChart,
  ReferenceDot,
  ReferenceLine,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from "recharts";
import type { Plant3DProps } from "../plant3d/Plant3D";
import { Plant3DBoundary } from "../plant3d/Plant3DBoundary";
import { useFpsGuard } from "../plant3d/useFpsGuard";
import { isNo3dRequested, isWebGLAvailable } from "../plant3d/webgl";
import type {
  AssetId,
  GateResult,
  OverallTrustStatus,
  ProgressResponse,
  ResidualPoint,
  RunResponse,
  SensorHealth,
  SnapshotSummary,
  TelemetryFrame,
  TwinSnapshot,
} from "../types/api";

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

interface PlantMonitorProps {
  snapshot: TwinSnapshot | null;
  summary: SnapshotSummary | null;
  frames: Partial<Record<AssetId, TelemetryFrame>>;
  rHistory: ResidualPoint[];
  overallTrustStatus?: OverallTrustStatus;
  trustPolicyReason?: string;
  sensorHealth?: SensorHealth | null;
  activeGateResult?: GateResult | null;
  runResponse?: RunResponse | null;
  progress?: ProgressResponse | null;
  running?: boolean;
}

function fmtNum(val: number | null | undefined, digits = 1): string {
  if (val === null || val === undefined || Number.isNaN(val)) {
    return "--";
  }
  return val.toFixed(digits);
}

const MARKER_COLORS: Record<string, string> = {
  inject_drift: "#dc2626",
  sensor_fault: "#9333ea",
  recalibrate: "#16a34a",
  rollback: "#ea580c",
};

const CHART_MARGIN = { top: 8, right: 12, left: -16, bottom: 4 };
const Y_AXIS_TICKS = [0, 0.4, 0.7, 1.0];
const AXIS_TICK_STYLE = { fontSize: 10, fill: "#94a3b8" };
const TOOLTIP_CONTENT_STYLE = {
  backgroundColor: "#0f172a",
  borderColor: "#334155",
  fontSize: "12px",
};

function formatRTooltipValue(value: unknown): [string, string] {
  return [typeof value === "number" ? value.toFixed(3) : String(value), "R"];
}

function formatRTooltipLabel(
  tickLabel: unknown,
  items?: readonly { payload?: unknown }[]
): string {
  const pt = items?.[0]?.payload as ResidualPoint | undefined;
  return pt?.event_marker
    ? `Tick ${String(tickLabel)} — [${pt.event_marker}] (${pt.status})`
    : `Tick ${String(tickLabel)} (${pt?.status ?? ""})`;
}

const ResidualHistoryChart: React.FC<{ rHistory: ResidualPoint[] }> = React.memo(
  ({ rHistory }) => {
    const markerPoints = rHistory.filter((p) => Boolean(p.event_marker));
    return (
      <div className="r-history-panel">
        <div className="subpanel-header">
          <h3>Residual Health R Over Time (r_history)</h3>
          <div className="marker-legend">
            <span className="legend-item">
              <i className="dot" style={{ background: "#dc2626" }} /> inject
            </span>
            <span className="legend-item">
              <i className="dot" style={{ background: "#9333ea" }} /> fault
            </span>
            <span className="legend-item">
              <i className="dot" style={{ background: "#16a34a" }} /> recalibrate
            </span>
            <span className="legend-item">
              <i className="dot" style={{ background: "#ea580c" }} /> rollback
            </span>
          </div>
        </div>
        {rHistory.length === 0 ? (
          <p className="muted-sm">No residual history points recorded yet.</p>
        ) : (
          <div className="r-chart-box">
            <ResponsiveContainer width="100%" height={185}>
              <LineChart data={rHistory} margin={CHART_MARGIN}>
                <CartesianGrid strokeDasharray="3 3" stroke="#1e293b" />
                <XAxis
                  dataKey="tick"
                  tick={AXIS_TICK_STYLE}
                  minTickGap={24}
                />
                <YAxis
                  domain={[0, 1]}
                  ticks={Y_AXIS_TICKS}
                  tick={AXIS_TICK_STYLE}
                />
                <Tooltip
                  contentStyle={TOOLTIP_CONTENT_STYLE}
                  formatter={formatRTooltipValue}
                  labelFormatter={formatRTooltipLabel}
                />
                <ReferenceLine y={0.7} stroke="#22c55e" strokeDasharray="4 4" />
                <ReferenceLine y={0.4} stroke="#eab308" strokeDasharray="4 4" />
                {markerPoints.map((pt) => (
                  <ReferenceLine
                    key={`line-${pt.tick}-${pt.event_marker}`}
                    x={pt.tick}
                    stroke={MARKER_COLORS[pt.event_marker ?? ""] || "#38bdf8"}
                    strokeDasharray="2 2"
                  />
                ))}
                {markerPoints.map((pt) => (
                  <ReferenceDot
                    key={`dot-${pt.tick}-${pt.event_marker}`}
                    x={pt.tick}
                    y={pt.r_value}
                    r={5}
                    fill={MARKER_COLORS[pt.event_marker ?? ""] || "#0284c7"}
                    stroke="#ffffff"
                    strokeWidth={1.5}
                  />
                ))}
                <Line
                  type="monotone"
                  dataKey="r_value"
                  stroke="#38bdf8"
                  strokeWidth={2}
                  dot={false}
                  isAnimationActive={false}
                />
              </LineChart>
            </ResponsiveContainer>
          </div>
        )}
      </div>
    );
  }
);
ResidualHistoryChart.displayName = "ResidualHistoryChart";

export const PlantMonitor: React.FC<PlantMonitorProps> = ({
  snapshot,
  summary,
  frames,
  rHistory,
  overallTrustStatus = "Pass",
  trustPolicyReason = "",
  sensorHealth = null,
  activeGateResult = null,
  runResponse = null,
  progress = null,
  running = false,
}) => {
  const [no3d] = useState<boolean>(() =>
    ENABLE_3D_BUILD ? isNo3dRequested() : true
  );
  const [webglAvailable] = useState<boolean>(() =>
    ENABLE_3D_BUILD && !isNo3dRequested() ? isWebGLAvailable() : false
  );
  const [viewMode, setViewMode] = useState<"2d" | "3d">("2d");
  const [canvasCreated, setCanvasCreated] = useState(false);
  const [canvasWarmupMs, setCanvasWarmupMs] = useState<number | null>(null);
  const [chunkFailed, setChunkFailed] = useState(false);
  const [fallbackNotice, setFallbackNotice] = useState<string | null>(null);

  const viewModeRef = useRef(viewMode);
  viewModeRef.current = viewMode;

  const handleCanvasCreated = useCallback((warmupMs: number) => {
    if (viewModeRef.current === "3d") {
      setCanvasWarmupMs(warmupMs);
      setCanvasCreated(true);
    }
  }, []);

  const handle3DFallback = useCallback((reason: string, markChunkFailed = false) => {
    if (markChunkFailed) {
      setChunkFailed(true);
    }
    setCanvasCreated(false);
    setCanvasWarmupMs(null);
    setViewMode("2d");
    setFallbackNotice(`Switched back to 2D: ${reason}`);
  }, []);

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
    active: ENABLE_3D_BUILD && !no3d && viewMode === "3d" && canvasWarmupMs !== null,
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

  const show3DToggle = ENABLE_3D_BUILD && !no3d;

  const cnc = frames.CNC1;
  const prs = frames.PRS1;
  const cnv = frames.CNV1;
  const chl = frames.CHL1;

  const buf1 = prs?.queue_length ?? snapshot?.buffer_cnc_to_prs ?? 0;
  const buf2 = cnv?.queue_length ?? snapshot?.buffer_prs_to_cnv ?? 0;
  const tariffTier =
    prs?.tariff_tier || cnc?.tariff_tier || cnv?.tariff_tier || "mid";
  const ambientC =
    prs?.ambient_temp_c ?? summary?.ambient_temp_c ?? snapshot?.ambient_temp_c;
  const chillerOn = snapshot?.chiller_on ?? summary?.chiller_on ?? true;
  const peakShockActive = Boolean(summary?.peak_tariff_active);

  const assetBox = (
    id: AssetId,
    x: number,
    y: number,
    w: number,
    h: number,
    title: string,
    frame: TelemetryFrame | undefined,
    isBottleneck = false
  ) => {
    const running = frame ? frame.rpm_multiplier > 0 : false;
    const missingReading =
      frame &&
      (frame.temperature === null ||
        frame.vibration === null ||
        frame.power_kw === null);
    const stroke = missingReading
      ? "#9333ea"
      : isBottleneck
        ? "#0284c7"
        : running
          ? "#16a34a"
          : "#64748b";
    return (
      <g key={id} transform={`translate(${x}, ${y})`}>
        <rect
          width={w}
          height={h}
          rx={8}
          fill="#0f172a"
          stroke={stroke}
          strokeWidth={isBottleneck ? 2.5 : 1.75}
        />
        <text x={10} y={19} fill="#f8fafc" fontSize={12} fontWeight={700}>
          {id} {isBottleneck ? "(Bottleneck)" : ""}
        </text>
        <text x={w - 10} y={19} textAnchor="end" fill={stroke} fontSize={10}>
          {missingReading ? "FAULT" : running ? "RUN" : "IDLE"}
        </text>
        <text x={10} y={34} fill="#94a3b8" fontSize={10}>
          {title}
        </text>
        <text x={10} y={51} fill="#e2e8f0" fontSize={11}>
          Temp: {fmtNum(frame?.temperature, 1)} °C
        </text>
        <text x={10} y={66} fill="#e2e8f0" fontSize={11}>
          Vib: {fmtNum(frame?.vibration, 2)} mm/s
        </text>
        <text x={10} y={81} fill="#e2e8f0" fontSize={11}>
          Power: {fmtNum(frame?.power_kw, 1)} kW
        </text>
        <text x={10} y={96} fill="#e2e8f0" fontSize={11}>
          Wear: {fmtNum(frame?.wear_index, 3)} | Q: {frame?.queue_length ?? 0}
        </text>
      </g>
    );
  };

  return (
    <section className="panel plant-panel" aria-label="Live plant telemetry">
      <div className="panel-header">
        <h2>Live Cell Telemetry (Read-Only)</h2>
        <div className="inline-badges">
          <span className="muted-sm">
            Order: {summary?.order_quantity ?? snapshot?.order_quantity ?? "--"} units
            {" · "}Amb: {fmtNum(ambientC, 1)} °C
          </span>
          {show3DToggle && (
            <div className="tab-nav" role="group" aria-label="Plant view mode">
              <button
                type="button"
                className={`tab-btn ${viewMode === "2d" ? "active" : ""}`}
                style={{ padding: "2px 10px", fontSize: "0.75rem" }}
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
                style={{ padding: "2px 10px", fontSize: "0.75rem" }}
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
        <p className="muted-sm" role="status" data-testid="webgl-unavailable-notice">
          3D view unavailable: WebGL context could not be initialized (staying in 2D).
        </p>
      )}

      {fallbackNotice && (
        <div
          className="pill badge-warn"
          role="status"
          data-testid="plant3d-fallback-notice"
          style={{ justifyContent: "space-between", width: "100%", borderRadius: "6px" }}
        >
          <span>{fallbackNotice}</span>
          <button
            type="button"
            className="btn-ghost btn-xs"
            onClick={() => setFallbackNotice(null)}
          >
            Dismiss
          </button>
        </div>
      )}

      <div className="tariff-strip" role="status" aria-label="Tariff band indicator">
        <span className="tariff-label">Tariff Tier:</span>
        <span
          className={`tariff-pill ${tariffTier === "off_peak" ? "active-off-peak" : ""}`}
        >
          OFF-PEAK (22-06)
        </span>
        <span className={`tariff-pill ${tariffTier === "mid" ? "active-mid" : ""}`}>
          MID (06-18)
        </span>
        <span className={`tariff-pill ${tariffTier === "peak" ? "active-peak" : ""}`}>
          PEAK (18-22)
        </span>
        {peakShockActive && (
          <span className="pill badge-warn">PEAK TARIFF SHOCK</span>
        )}
      </div>

      <div className="svg-wrap">
        {show3DToggle && viewMode === "3d" && LazyPlant3D ? (
          <Plant3DBoundary onError={(reason) => handle3DFallback(reason)}>
            <Suspense fallback={<p className="muted-sm">Loading 3D view...</p>}>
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
                hidden={viewMode !== "3d"}
                onCanvasCreated={handleCanvasCreated}
              />
            </Suspense>
          </Plant3DBoundary>
        ) : (
        <svg
          viewBox="0 0 640 250"
          className="plant-svg"
          role="img"
          aria-label="CNC1, Buffer, PRS1, Buffer, CNV1, and CHL1 plant diagram"
        >
          {/* Flow arrows CNC1 -> Buf1 -> PRS1 -> Buf2 -> CNV1 */}
          <line x1="150" y1="68" x2="185" y2="68" stroke="#64748b" strokeWidth="2" />
          <line x1="225" y1="68" x2="255" y2="68" stroke="#64748b" strokeWidth="2" />
          <line x1="405" y1="68" x2="435" y2="68" stroke="#64748b" strokeWidth="2" />
          <line x1="475" y1="68" x2="505" y2="68" stroke="#64748b" strokeWidth="2" />

          {/* Cooling utility lines from CHL1 to CNC1 and PRS1 */}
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

          {assetBox("CNC1", 12, 16, 138, 108, "Machining", cnc, false)}

          {/* Buffer 1 */}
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

          {assetBox("PRS1", 255, 16, 150, 108, "Hydraulic Press", prs, true)}

          {/* Buffer 2 */}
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

          {assetBox("CNV1", 505, 16, 124, 108, "Conveyor", cnv, false)}

          {/* CHL1 Utility Block */}
          <g transform="translate(245, 155)">
            <rect
              width={185}
              height={78}
              rx={8}
              fill="#0f172a"
              stroke={chillerOn ? "#38bdf8" : "#64748b"}
              strokeWidth={1.75}
            />
            <text x={12} y={20} fill="#f8fafc" fontSize={12} fontWeight={700}>
              CHL1 — Chiller Utility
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
              Temp: {fmtNum(chl?.temperature, 1)} °C | Wear:{" "}
              {fmtNum(chl?.wear_index, 2)}
            </text>
            <text x={12} y={58} fill="#e2e8f0" fontSize={11}>
              Power: {fmtNum(chl?.power_kw, 1)} kW | Vib:{" "}
              {fmtNum(chl?.vibration, 2)} mm/s
            </text>
          </g>
        </svg>
        )}
      </div>

      <ResidualHistoryChart rHistory={rHistory} />
    </section>
  );
};
