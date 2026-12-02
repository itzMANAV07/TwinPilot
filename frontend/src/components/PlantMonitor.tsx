import React from "react";
import {
  CartesianGrid,
  Line,
  LineChart,
  ReferenceLine,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from "recharts";
import type {
  AssetId,
  ResidualPoint,
  SnapshotSummary,
  TelemetryFrame,
  TwinSnapshot,
} from "../types/api";

interface PlantMonitorProps {
  snapshot: TwinSnapshot | null;
  summary: SnapshotSummary | null;
  frames: Partial<Record<AssetId, TelemetryFrame>>;
  rHistory: ResidualPoint[];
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

interface MarkerDotProps {
  cx?: number;
  cy?: number;
  payload?: ResidualPoint;
}

const ResidualEventDot: React.FC<MarkerDotProps> = ({ cx, cy, payload }) => {
  if (
    cx === undefined ||
    cy === undefined ||
    !payload ||
    !payload.event_marker
  ) {
    return null;
  }
  const fill = MARKER_COLORS[payload.event_marker] || "#0284c7";
  return (
    <circle
      cx={cx}
      cy={cy}
      r={5}
      fill={fill}
      stroke="#ffffff"
      strokeWidth={1.5}
    />
  );
};

export const PlantMonitor: React.FC<PlantMonitorProps> = ({
  snapshot,
  summary,
  frames,
  rHistory,
}) => {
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

  const markerPoints = rHistory.filter((p) => Boolean(p.event_marker));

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
        <span className="muted-sm">
          Order: {summary?.order_quantity ?? snapshot?.order_quantity ?? "--"} units
          {" · "}Amb: {fmtNum(ambientC, 1)} °C
        </span>
      </div>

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
      </div>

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
              <LineChart data={rHistory} margin={{ top: 8, right: 12, left: -16, bottom: 4 }}>
                <CartesianGrid strokeDasharray="3 3" stroke="#1e293b" />
                <XAxis
                  dataKey="tick"
                  tick={{ fontSize: 10, fill: "#94a3b8" }}
                  minTickGap={24}
                />
                <YAxis
                  domain={[0, 1]}
                  ticks={[0, 0.4, 0.7, 1.0]}
                  tick={{ fontSize: 10, fill: "#94a3b8" }}
                />
                <Tooltip
                  contentStyle={{
                    backgroundColor: "#0f172a",
                    borderColor: "#334155",
                    fontSize: "12px",
                  }}
                  formatter={(value: unknown) => [
                    typeof value === "number" ? value.toFixed(3) : String(value),
                    "R",
                  ]}
                  labelFormatter={(tickLabel, items) => {
                    const pt = items?.[0]?.payload as ResidualPoint | undefined;
                    return pt?.event_marker
                      ? `Tick ${tickLabel} — [${pt.event_marker}] (${pt.status})`
                      : `Tick ${tickLabel} (${pt?.status ?? ""})`;
                  }}
                />
                <ReferenceLine y={0.7} stroke="#22c55e" strokeDasharray="4 4" />
                <ReferenceLine y={0.4} stroke="#eab308" strokeDasharray="4 4" />
                {markerPoints.map((pt) => (
                  <ReferenceLine
                    key={`${pt.tick}-${pt.event_marker}`}
                    x={pt.tick}
                    stroke={MARKER_COLORS[pt.event_marker ?? ""] || "#38bdf8"}
                    strokeDasharray="2 2"
                  />
                ))}
                <Line
                  type="monotone"
                  dataKey="r_value"
                  stroke="#38bdf8"
                  strokeWidth={2}
                  dot={<ResidualEventDot />}
                  isAnimationActive={false}
                />
              </LineChart>
            </ResponsiveContainer>
          </div>
        )}
      </div>
    </section>
  );
};
