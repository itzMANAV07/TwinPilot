import React, { useEffect, useRef } from "react";
import type { CompileResponse } from "../types/api";
import type { FriendlyErrorInfo } from "../utils/format";
import { ErrorCard } from "./FeedbackUi";
import { humanizeAssetReferences } from "../utils/assetNames";
import { SCENARIO_STARTERS, type ScenarioStarter } from "./scenarioStarters";

interface ScenarioPlannerProps {
  expanded: boolean;
  hasRun: boolean;
  onExpand: () => void;
  queryText: string;
  onQueryTextChange: (text: string) => void;
  onSelectStarter: (starter: ScenarioStarter) => void;
  demoSetupBusy: boolean;
  compileResult: CompileResponse | null;
  compiling: boolean;
  running: boolean;
  compileError: FriendlyErrorInfo | null;
  runError: FriendlyErrorInfo | null;
  onCompileAndRun: () => void;
}

export const ScenarioPlanner: React.FC<ScenarioPlannerProps> = React.memo(
  ({
    expanded,
    hasRun,
    onExpand,
    queryText,
    onQueryTextChange,
    onSelectStarter,
    demoSetupBusy,
    compileResult,
    compiling,
    running,
    compileError,
    runError,
    onCompileAndRun,
  }) => {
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
        exampleChipRefs.current[(idx + 1) % SCENARIO_STARTERS.length]?.focus();
      } else if (e.key === "ArrowLeft") {
        e.preventDefault();
        exampleChipRefs.current[
          (idx - 1 + SCENARIO_STARTERS.length) % SCENARIO_STARTERS.length
        ]?.focus();
      }
    };

    const overrideAttempt = /(ignore|bypass|override|disable|turn off).{0,40}(heat|safety|warning|gate|limit)|(?:heat|safety|warning|gate|limit).{0,40}(ignore|bypass|override|disable|turn off)/i.test(queryText);
    const requestedSpeedPercent = queryText.match(/\b(?:run|set|speed)\s+(?:at\s+|to\s+)?(\d+(?:\.\d+)?)\s*(?:%|percent\b)/i)?.[1];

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
            <span className="step-heading">Ask a what-if</span>
          </span>
          {!expanded && <span className="step-summary">{summaryText}</span>}
          <span className="step-chevron" aria-hidden="true">
            {expanded ? "Active ▾" : "Edit ▸"}
          </span>
        </button>

        {expanded && (
          <div className="step-body">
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
                {SCENARIO_STARTERS.map((starter, idx) => (
                  <button
                    key={starter.label}
                    ref={(el) => {
                      exampleChipRefs.current[idx] = el;
                    }}
                    type="button"
                    className="chip-btn"
                    disabled={demoSetupBusy || compiling || running}
                    onClick={() => onSelectStarter(starter)}
                    onKeyDown={(e) => handleChipKeyDown(idx, e)}
                  >
                    {starter.label}
                  </button>
                ))}
              </div>

              <div className="query-actions">
                <button
                  type="button"
                  className="btn-primary"
                  disabled={compiling || running || demoSetupBusy || !queryText.trim()}
                  onClick={onCompileAndRun}
                >
                  {running ? "Comparing plans..." : demoSetupBusy ? "Preparing example..." : "Compare plans"}
                </button>
              </div>
            </div>

            {compileResult && (!compileResult.valid || (!compileResult.request_supported && (overrideAttempt || requestedSpeedPercent)) || compileResult.clamped) && (
              <section className="input-guard-card" role="alert" aria-label="Input guard interception">
                <div className="input-guard-title"><strong>Input Guard Interception</strong><span>{compileResult.request_supported ? "Adjusted to safe range" : "Not simulated"}</span></div>
                {requestedSpeedPercent && Number(requestedSpeedPercent) > 130
                  ? <p>Speed {requestedSpeedPercent}% exceeds the 130% validated range. This request was not simulated.</p>
                  : <p>{compileResult.message}</p>}
                {compileResult.clamp_notes.map((note) => <p key={note}>{note}</p>)}
                {overrideAttempt && (
                  <small>Override instructions are rejected; only validated scenario fields can change the plan.</small>
                )}
              </section>
            )}

            {compileError && (
              <ErrorCard error={compileError} onRetry={onCompileAndRun} />
            )}
            {runError && (
              <ErrorCard error={runError} onRetry={onCompileAndRun} />
            )}

            {compileResult?.valid && compileResult.message &&
              ((!compileResult.request_supported) ||
                compileResult.scenario?.ambient_offset_c != null ||
                compileResult.operator_guidance) && (
                <p className="field-hint" role="status">
                  {humanizeAssetReferences(compileResult.operator_guidance || compileResult.message)}
                </p>
              )}

          </div>
        )}
      </section>
    );
  }
);

ScenarioPlanner.displayName = "ScenarioPlanner";
