import React from "react";
import {
  CartesianGrid,
  Line,
  LineChart,
  ReferenceArea,
  ReferenceDot,
  ReferenceLine,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from "recharts";
import type { ResidualPoint } from "../types/api";

const MARKER_COLORS: Record<string, string> = {
  inject_drift: "var(--status-block)",
  sensor_fault: "var(--status-warn)",
  recalibrate: "var(--status-pass)",
  rollback: "#7b8580",
};

const CHART_MARGIN = { top: 8, right: 12, left: -16, bottom: 4 };
const Y_AXIS_TICKS = [0, 0.4, 0.7, 1.0];
const AXIS_TICK_STYLE = { fontSize: 12, fill: "#cbd5e1" };
const TOOLTIP_CONTENT_STYLE = {
  backgroundColor: "#0f172a",
  borderColor: "#334155",
  color: "#f8fafc",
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

/**
 * Memoized Recharts line chart for Residual Health R over time.
 * Uses dot={false} with explicit ReferenceDot only on event markers to avoid
 * React dev-mode per-tick reconciliation stalls.
 */
export const ResidualHistoryChart: React.FC<{
  rHistory: ResidualPoint[];
  compact?: boolean;
}> = React.memo(({ rHistory, compact = false }) => {
    const markerPoints = rHistory.filter((p) => Boolean(p.event_marker));
    return (
      <div className={`r-history-panel ${compact ? "r-history-compact" : ""}`}>
        <div className="subpanel-header">
          {compact ? (
            <strong>R Over Time</strong>
          ) : (
            <h3>Residual Health Over Time</h3>
          )}
          <div className="marker-legend">
            <span className="legend-item">
              <i className="dot" style={{ background: "var(--status-block)" }} aria-hidden="true" />{" "}
              Drift
            </span>
            <span className="legend-item">
              <i className="dot" style={{ background: "var(--status-warn)" }} aria-hidden="true" />{" "}
              Sensor fault
            </span>
            <span className="legend-item">
              <i className="dot" style={{ background: "var(--status-pass)" }} aria-hidden="true" />{" "}
              Recalibrated
            </span>
            <span className="legend-item">
              <i className="dot" style={{ background: "#7b8580" }} aria-hidden="true" />{" "}
              rollback
            </span>
          </div>
        </div>
        {rHistory.length === 0 ? (
          <p className="waiting-data">waiting for data</p>
        ) : (
          <div className="r-chart-box">
            <ResponsiveContainer width="100%" height={compact ? 132 : 195}>
              <LineChart data={rHistory} margin={CHART_MARGIN}>
                <CartesianGrid strokeDasharray="3 3" stroke="#1e293b" />
                <XAxis
                  dataKey="tick"
                  tick={AXIS_TICK_STYLE}
                  minTickGap={28}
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
                <ReferenceArea y1={0.7} y2={1} fill="#1f8a5b" fillOpacity={0.10} />
                <ReferenceArea y1={0.4} y2={0.7} fill="#d69e2e" fillOpacity={0.12} />
                <ReferenceArea y1={0} y2={0.4} fill="#dc2626" fillOpacity={0.10} />
                <ReferenceLine y={0.7} stroke="#1f8a5b" strokeDasharray="4 4" label={{ value: "Pass 0.70", position: "insideTopRight", fill: "#86efac", fontSize: 12 }} />
                <ReferenceLine y={0.4} stroke="#d69e2e" strokeDasharray="4 4" label={{ value: "Warn 0.40", position: "insideTopRight", fill: "#fcd34d", fontSize: 12 }} />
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
                    fill={MARKER_COLORS[pt.event_marker ?? ""] || "#2563eb"}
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
  });

ResidualHistoryChart.displayName = "ResidualHistoryChart";
