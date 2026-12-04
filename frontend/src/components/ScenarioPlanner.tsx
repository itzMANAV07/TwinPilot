import React, { useEffect, useRef, useState } from "react";
import type { CompileResponse, ScenarioSpec } from "../types/api";
import { SCENARIO_BOUNDS } from "../types/api";
import type { FriendlyErrorInfo } from "../utils/format";
import { ErrorCard } from "./FeedbackUi";
import { StatusIcon } from "./StatusBadge";

interface ScenarioPlannerProps {
  expanded: boolean;
  hasRun: boolean;
  onExpand: () => void;
  queryText: string;
  onQueryTextChange: (text: string) => void;
  manualSpec: ScenarioSpec;
  onManualSpecChange: (spec: ScenarioSpec) => void;
  compileResult: CompileResponse | null;
  compiling: boolean;
  running: boolean;
  offlineCached: boolean;
  goldenFallback: boolean;
  compileError: FriendlyErrorInfo | null;
  runError: FriendlyErrorInfo | null;
  onCompileAndRun: () => void;
  onRunManual: () => void;
}

const EXAMPLE_CHIPS: readonly string[] = [
  "Delay press maintenance 36 hours and run 15 percent faster",
  "Move the batch to off-peak",
  "Rush order plus 25 percent",
];

export const ScenarioPlanner: React.FC<ScenarioPlannerProps> = React.memo(
  ({
    expanded,
    hasRun,
    onExpand,
    queryText,
    onQueryTextChange,
    manualSpec,
    onManualSpecChange,
    compileResult,
    compiling,
    running,
    offlineCached,
    goldenFallback,
    compileError,
    runError,
    onCompileAndRun,
    onRunManual,
  }) => {
    const [advancedOpen, setAdvancedOpen] = useState(false);
    const textareaRef = useRef<HTMLTextAreaElement | null>(null);
    const exampleChipRefs = useRef<(HTMLButtonElement | null)[]>([]);

    useEffect(() => {
      const el = textareaRef.current;
      if (!el) return;
      el.style.height = "auto";
      el.style.height = `${Math.min(Math.max(el.scrollHeight, 52), 124)}px`;
    }, [queryText, expanded]);

    const handleChipKeyDown = (
      idx: number,
      e: React.KeyboardEvent<HTMLButtonElement>
    ) => {
      if (e.key === "ArrowRight") {
        e.preventDefault();
        exampleChipRefs.current[(idx + 1) % EXAMPLE_CHIPS.length]?.focus();
      } else if (e.key === "ArrowLeft") {
        e.preventDefault();
        exampleChipRefs.current[
          (idx - 1 + EXAMPLE_CHIPS.length) % EXAMPLE_CHIPS.length
        ]?.focus();
      }
    };

    const summaryText = hasRun
      ? "Scenario compared"
      : compileResult
        ? "Ready to compare"
        : "Choose an example or describe a change";

    return (
      <section
        className={`panel step-card step-ask ${expanded ? "step-active" : "step-collapsed"}`}
        aria-label="Ask a what-if"
      >
        <button
          type="button"
          className="step-header"
          aria-expanded={expanded}
          onClick={onExpand}
        >
          <span className="step-title-group">
            <span className={`step-badge ${hasRun ? "step-badge-done" : "step-badge-active"}`}>
              {hasRun ? "✓" : "1"}
            </span>
            <span className="step-heading">Ask a what-if</span>
          </span>
          {!expanded && <span className="step-summary">{summaryText}</span>}
          <span className="step-chevron" aria-hidden="true">
            {expanded ? "Active ▾" : "Edit ▸"}
          </span>
        </button>

        {expanded && (
          <div className="step-body">
            {(offlineCached || goldenFallback) && (
              <div className="inline-badges">
                <span className="pill badge-warn">
                  <StatusIcon tone="warn" />
                  Saved demo results — not live
                </span>
              </div>
            )}

            <div className="query-section">
              <label htmlFor="nl-query-input" className="field-label">
                Describe a change in plain words
              </label>

              <textarea
                ref={textareaRef}
                id="nl-query-input"
                className="nl-textarea"
                rows={2}
                value={queryText}
                onChange={(e) => onQueryTextChange(e.target.value)}
                placeholder='e.g. "Delay press maintenance 36 hours and run 15 percent faster"'
              />

              <div className="preset-row" role="group" aria-label="Example scenarios">
                {EXAMPLE_CHIPS.map((phrase, idx) => (
                  <button
                    key={phrase}
                    ref={(el) => {
                      exampleChipRefs.current[idx] = el;
                    }}
                    type="button"
                    className="chip-btn"
                    onClick={() => onQueryTextChange(phrase)}
                    onKeyDown={(e) => handleChipKeyDown(idx, e)}
                  >
                    {phrase}
                  </button>
                ))}
              </div>

              <div className="query-actions">
                <button
                  type="button"
                  className="btn-primary"
                  disabled={compiling || running || !queryText.trim()}
                  onClick={onCompileAndRun}
                >
                  {running ? "Comparing plans..." : "Compare plans"}
                </button>
              </div>
            </div>

            {compileError && (
              <ErrorCard error={compileError} onRetry={onCompileAndRun} />
            )}
            {runError && (
              <ErrorCard error={runError} onRetry={onCompileAndRun} />
            )}

            <div className="disclosure-group">
              <div className="disclosure-triggers">
                <button
                  type="button"
                  className="disclosure-btn"
                  aria-expanded={advancedOpen}
                  onClick={() => setAdvancedOpen((v) => !v)}
                >
                  <span>Advanced controls</span>
                  <span aria-hidden="true">{advancedOpen ? "▴" : "▾"}</span>
                </button>
              </div>

              {advancedOpen && (
                <div className="disclosure-panel">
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
                      {running ? "Comparing plans..." : "Compare these settings"}
                    </button>
                  </div>
                </div>
              )}
            </div>
          </div>
        )}
      </section>
    );
  }
);

ScenarioPlanner.displayName = "ScenarioPlanner";
