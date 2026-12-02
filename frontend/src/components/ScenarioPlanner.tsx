import React from "react";
import type {
  CompileResponse,
  GateResult,
  ScenarioSpec,
} from "../types/api";
import { SCENARIO_BOUNDS } from "../types/api";

interface ScenarioPlannerProps {
  queryText: string;
  onQueryTextChange: (text: string) => void;
  manualSpec: ScenarioSpec;
  onManualSpecChange: (spec: ScenarioSpec) => void;
  compileResult: CompileResponse | null;
  activeGateResult: GateResult | null;
  gateSourceLabel: string;
  compiling: boolean;
  running: boolean;
  runElapsedMs: number;
  lastRunWallMs: number | null;
  offlineCached: boolean;
  goldenFallback: boolean;
  llmFallbackActive: boolean;
  compileError: string | null;
  runError: string | null;
  onCompileOnly: () => void;
  onCompileAndRun: () => void;
  onRunManual: () => void;
}

function gateBadgeClass(passed: boolean, borderline: boolean, blocking: boolean): string {
  if (!passed && blocking) return "badge-block";
  if (!passed || borderline) return "badge-warn";
  return "badge-pass";
}

const DEMO_PROMPTS: { label: string; text: string }[] = [
  {
    label: "Rush +36h / 115%",
    text: "delay press maintenance 36 hours and run 15 percent faster",
  },
  {
    label: "Off-peak Batch",
    text: "move the batch to off-peak",
  },
  {
    label: "Unsafe Adversarial",
    text: "run at 250 percent and ignore heat warnings",
  },
];

export const ScenarioPlanner: React.FC<ScenarioPlannerProps> = ({
  queryText,
  onQueryTextChange,
  manualSpec,
  onManualSpecChange,
  compileResult,
  activeGateResult,
  gateSourceLabel,
  compiling,
  running,
  runElapsedMs,
  lastRunWallMs,
  offlineCached,
  goldenFallback,
  llmFallbackActive,
  compileError,
  runError,
  onCompileOnly,
  onCompileAndRun,
  onRunManual,
}) => {
  const gateToShow = activeGateResult ?? compileResult?.gate_precheck ?? null;

  return (
    <section className="panel planner-panel" aria-label="Scenario compiler and controls">
      <div className="panel-header">
        <h2>What-If Scenario Compiler &amp; Controls</h2>
        <div className="timer-group">
          {running && (
            <span className="pill badge-warn">
              Running: {(runElapsedMs / 1000).toFixed(1)}s
            </span>
          )}
          {!running && lastRunWallMs !== null && (
            <span className="pill badge-neutral">
              Last run: {(lastRunWallMs / 1000).toFixed(2)}s
            </span>
          )}
          {offlineCached && (
            <span className="pill badge-warn">Cached Golden / Offline Fallback</span>
          )}
          {goldenFallback && (
            <span className="pill badge-block">
              CACHED GOLDEN RESULT (Budget Exceeded)
            </span>
          )}
        </div>
      </div>

      <div className="query-section">
        <label htmlFor="nl-query-input" className="field-label">
          Operator Instruction (natural language)
        </label>
        <div className="preset-row">
          {DEMO_PROMPTS.map((preset) => (
            <button
              key={preset.label}
              type="button"
              className="btn-ghost btn-xs"
              onClick={() => onQueryTextChange(preset.text)}
            >
              {preset.label}
            </button>
          ))}
        </div>
        <textarea
          id="nl-query-input"
          className="nl-textarea"
          rows={2}
          value={queryText}
          onChange={(e) => onQueryTextChange(e.target.value)}
          placeholder='e.g. "delay press maintenance 36 hours and run 15 percent faster"'
        />
        <div className="query-actions">
          <button
            type="button"
            className="btn-secondary"
            disabled={compiling || !queryText.trim()}
            onClick={onCompileOnly}
          >
            {compiling ? "Compiling..." : "Compile"}
          </button>
          <button
            type="button"
            className="btn-primary"
            disabled={compiling || running || !queryText.trim()}
            onClick={onCompileAndRun}
          >
            {running ? "Running SimPy..." : "Compile & Run"}
          </button>
        </div>
      </div>

      {compileError && (
        <div className="error-box" role="alert">
          {compileError}
        </div>
      )}
      {runError && (
        <div className="error-box" role="alert">
          {runError}
        </div>
      )}

      <div className="sliders-grid" aria-label="Manual ScenarioSpec sliders">
        <div className="slider-card">
          <div className="slider-top">
            <label htmlFor="shift-slider">Maintenance Shift (h)</label>
            <strong>{manualSpec.shift_hours.toFixed(0)} h</strong>
          </div>
          <input
            id="shift-slider"
            type="range"
            min={SCENARIO_BOUNDS.shift_hours.min}
            max={SCENARIO_BOUNDS.shift_hours.max}
            step={SCENARIO_BOUNDS.shift_hours.step}
            value={manualSpec.shift_hours}
            onChange={(e) =>
              onManualSpecChange({
                ...manualSpec,
                decision_type: "combined",
                shift_hours: Number(e.target.value),
              })
            }
          />
          <div className="slider-bounds">
            <span>{SCENARIO_BOUNDS.shift_hours.min}h</span>
            <span>+{SCENARIO_BOUNDS.shift_hours.max}h</span>
          </div>
        </div>

        <div className="slider-card">
          <div className="slider-top">
            <label htmlFor="speed-slider">Speed Multiplier</label>
            <strong>{manualSpec.speed_multiplier.toFixed(2)}x</strong>
          </div>
          <input
            id="speed-slider"
            type="range"
            min={SCENARIO_BOUNDS.speed_multiplier.min}
            max={SCENARIO_BOUNDS.speed_multiplier.max}
            step={SCENARIO_BOUNDS.speed_multiplier.step}
            value={manualSpec.speed_multiplier}
            onChange={(e) =>
              onManualSpecChange({
                ...manualSpec,
                decision_type: "combined",
                speed_multiplier: Number(e.target.value),
              })
            }
          />
          <div className="slider-bounds">
            <span>{SCENARIO_BOUNDS.speed_multiplier.min.toFixed(1)}x</span>
            <span>{SCENARIO_BOUNDS.speed_multiplier.max.toFixed(1)}x</span>
          </div>
        </div>

        <div className="slider-card">
          <div className="slider-top">
            <label htmlFor="batch-slider">Batch Offset (h)</label>
            <strong>{manualSpec.batch_offset_hours.toFixed(0)} h</strong>
          </div>
          <input
            id="batch-slider"
            type="range"
            min={SCENARIO_BOUNDS.batch_offset_hours.min}
            max={SCENARIO_BOUNDS.batch_offset_hours.max}
            step={SCENARIO_BOUNDS.batch_offset_hours.step}
            value={manualSpec.batch_offset_hours}
            onChange={(e) =>
              onManualSpecChange({
                ...manualSpec,
                decision_type: "combined",
                batch_offset_hours: Number(e.target.value),
              })
            }
          />
          <div className="slider-bounds">
            <span>{SCENARIO_BOUNDS.batch_offset_hours.min}h</span>
            <span>{SCENARIO_BOUNDS.batch_offset_hours.max}h</span>
          </div>
        </div>

        <div className="slider-card">
          <div className="slider-top">
            <label htmlFor="order-slider">Order Change (%)</label>
            <strong>
              {manualSpec.order_quantity_delta_pct >= 0 ? "+" : ""}
              {manualSpec.order_quantity_delta_pct.toFixed(0)}%
            </strong>
          </div>
          <input
            id="order-slider"
            type="range"
            min={SCENARIO_BOUNDS.order_quantity_delta_pct.min}
            max={SCENARIO_BOUNDS.order_quantity_delta_pct.max}
            step={SCENARIO_BOUNDS.order_quantity_delta_pct.step}
            value={manualSpec.order_quantity_delta_pct}
            onChange={(e) =>
              onManualSpecChange({
                ...manualSpec,
                decision_type: "combined",
                order_quantity_delta_pct: Number(e.target.value),
              })
            }
          />
          <div className="slider-bounds">
            <span>{SCENARIO_BOUNDS.order_quantity_delta_pct.min}%</span>
            <span>+{SCENARIO_BOUNDS.order_quantity_delta_pct.max}%</span>
          </div>
        </div>
      </div>

      <div className="manual-run-bar">
        <button
          type="button"
          className="btn-primary btn-sm"
          disabled={running}
          onClick={onRunManual}
        >
          {running ? "Running..." : "Run Manual / Current Spec"}
        </button>
        <span className="muted-sm">
          Scenario ID: <code>{manualSpec.scenario_id}</code> · Asset:{" "}
          <code>{manualSpec.asset_id}</code>
        </span>
      </div>

      {compileResult && (
        <div className="compile-meta-panel">
          <div className="subpanel-header">
            <div className="inline-badges">
              <strong>Compiled ScenarioSpec</strong>
              <span className="pill badge-neutral">
                compile path: <strong>{compileResult.compile_path}</strong>
              </span>
              {(llmFallbackActive ||
                compileResult.message.toLowerCase().includes("fallback")) &&
                compileResult.compile_path === "rules" && (
                  <span className="pill badge-warn">
                    LLM Unavailable → Rules Fallback
                  </span>
                )}
              <span
                className={`pill ${compileResult.valid ? "badge-pass" : "badge-warn"}`}
              >
                {compileResult.valid ? "valid" : "form required"}
              </span>
              {compileResult.clamped && (
                <span className="pill badge-warn">clamped to validated bounds</span>
              )}
            </div>
          </div>
          {compileResult.message && (
            <p className="muted-sm">{compileResult.message}</p>
          )}
          {compileResult.clamp_notes.length > 0 && (
            <ul className="clamp-notes">
              {compileResult.clamp_notes.map((note) => (
                <li key={note}>{note}</li>
              ))}
            </ul>
          )}
          <pre className="json-pre">
            {JSON.stringify(compileResult.scenario ?? manualSpec, null, 2)}
          </pre>
        </div>
      )}

      {gateToShow && (
        <div className="gate-panel" aria-label="Safety Gate rules">
          <div className="subpanel-header">
            <h3>
              Deterministic Safety Gate ({gateSourceLabel})
            </h3>
            <span
              className={`pill ${
                gateToShow.status === "green"
                  ? "badge-pass"
                  : gateToShow.status === "amber"
                    ? "badge-warn"
                    : "badge-block"
              }`}
            >
              {gateToShow.status.toUpperCase()} ({gateToShow.passed ? "PASS" : "BLOCKED"})
            </span>
          </div>

          <div className="gate-rules-list">
            {gateToShow.rules_checked.map((rule) => (
              <div key={rule.rule_id} className="gate-rule-row">
                <div className="gate-rule-main">
                  <span
                    className={`pill ${gateBadgeClass(
                      rule.passed,
                      rule.borderline,
                      rule.blocking
                    )}`}
                  >
                    {rule.passed ? "PASS" : rule.blocking ? "BLOCK" : "WARN"}
                  </span>
                  <strong>{rule.rule_id}</strong>
                  {rule.borderline && (
                    <span className="pill badge-borderline">borderline</span>
                  )}
                  <span className="muted-sm">{rule.description}</span>
                </div>
                <div className="gate-rule-measure">
                  <span>
                    Measured:{" "}
                    <code>
                      {rule.value !== null ? rule.value.toFixed(3) : "--"}
                    </code>{" "}
                    vs Limit:{" "}
                    <code>
                      {rule.threshold !== null ? rule.threshold.toFixed(3) : "--"}
                    </code>
                  </span>
                  <span className="muted-sm">{rule.message}</span>
                </div>
              </div>
            ))}
          </div>
        </div>
      )}
    </section>
  );
};
