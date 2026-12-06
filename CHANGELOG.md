# Changelog

## [Repository Presentation Refresh] - 2026-12-06

### Updated
- Replaced the repository screenshots with fresh captures from the current offline demo: live 3D cell, completed rush-order comparison, healthy operating-envelope monitor, and current validation scorecard.
- Updated screenshot capture to exercise the real planner with a repeatable 72-hour order setup, wait for verified comparison results, and refuse to publish a saved fallback as a live result.
- Expanded the README feature summary and aligned the judge walkthrough with the current Scenario Simulator and what-if flow.

- Removed the future forecast and unverified fast-preview panels from the live demo. Rush-order comparisons now report median units delivered against the order target; plan selection breaks delivery-probability ties by throughput before energy cost, and expiring rush orders reset to the normal order quantity at cycle rollover.

- Added repeatable Demo Controls for a comparison-only press-wear assumption, time-of-use tariff start, and order due time. Applying the setup resets the demo order to 520 units and records the inputs without changing live sensor readings; press risk remains calculated by the simulator. The live demo starts with matching plant/twin assumptions, while validation runs retain their hidden-parameter mismatch. Rush Order and Peak Tariff honor the selected due window and tariff schedule.

- Production/output increase wording now maps to machine speed rather than order size. A stated duration (for example, “increase production for 48 hours by 20%”) is simulated as a temporary speed change, then returns to baseline; plan cards use plain-language effect labels and the forecast section no longer says “See the next 72 hours.”

## [Future Playback and Decision Preview] - 2026-12-05

### Added
- Added hourly seeded SimPy trajectories for the current, operator, and recommended plans, with temperature, wear, throughput, buffers, cumulative press-failure risk, and tariff tier.
- Added synchronized 72-hour playback, selectable plan previews, 3D/2D press-state visualization, thermal margin coloring, clickable asset readings, and optional ghost-plan comparison.
- Added an explicitly unverified fast what-if estimate for deadline, energy, and safety trade-offs; full SimPy comparison remains required for verified plan selection and approval.
- Added Production, Maintenance, and Energy trade-off summaries, Operating Envelope Monitor wording, and a printable approved shift decision brief with screening-level Shapley risk attribution, safety checks, and ledger hash.

## [Always Show What-If Comparison] - 2026-12-05

### Added
- Unsupported, unsafe, or out-of-range requests now continue to a comparison with current and recommended plans, while the requested idea is explicitly marked as not simulated.
- Scenario compilation no longer clamps impossible values into a different plan without telling the operator.
- The live LLM now turns reported unusual machine sounds into a clearly labeled precautionary comparison, with earlier maintenance and reduced speed, and advice to inspect the machine without claiming a diagnosis.
- The backend now carries request support and operator guidance into the run response, skips optimization for unmodeled ideas, blocks work-order approval for them, and gates symptom reports on the precautionary plan.
- Contradictory or unitless inputs are rejected for clarification, recognized machine-sound negations do not trigger unnecessary maintenance, and offline parsing retains a cautious fallback.
- Time-bounded machine shutdown requests are identified before LLM compilation so their duration cannot be misread as a maintenance shift.

## [Temperature Scenario Input] - 2026-12-05

### Added
- Natural-language Celsius targets now compile as ambient-condition scenarios and flow into the full plan comparison under the existing validated ambient-offset limits.
- Comparison output keeps the ambient adjustment on baseline and candidate plans; machine temperature remains a simulated result and the thermal gate includes the requested ambient shift.

## [Repository Guide] - 2026-12-04

### Documentation and Demo Assets
- Reworked the README around the product problem, MVP, judge walkthrough, setup, measured results, and project map.
- Added system architecture and judge workflow guides, plus regenerated local UI screenshots for the live cell, plan comparison, model health, and validation screens.
- Updated the public-facing forecast coverage summary to the current held-out result: 86.45% pooled and 84.17% single-run on synthetic simulations.

## [Step 8] - 2026-12-02

### Added (Approved Frozen Contract Amendment)
- Added additive schema models `OptimizeRequest` and `OptimizeResponse` to `backend/schemas.py` and re-exported `frontend/src/schemas.json`.
- Added `POST /optimize` endpoint to `backend/api/app.py` returning three SimPy-verified finalists (`opt_max_on_time`, `opt_min_cost`, `opt_ideal`), `path_used`, `warnings`, `trust_result`, and `surrogate_rel_err`, with `"optimize"` ledger logging and `/approve` support for verified finalists.
- Added `pyarrow==26.0.1` pinned dependency to `requirements.txt` for Parquet dataset persistence (`data/surrogate_train.parquet`).

## [Step 10] - 2026-12-02

### Added (Approved Frozen Contract Amendment)
- Added additive optional fields `sections: dict[str, Any]` and `limitations: list[str]` to `ValidationResults` in `backend/schemas.py` and re-exported `frontend/src/schemas.json`.
- Updated `GET /validation/results` in `backend/api/app.py` to serve persisted measured sections from `data/validation_results.json` via `load_validation_results()` (falling back to dynamic `compute_validation_results()` if absent).

## [Step 11b] - 2026-12-03

### Test, Packaging & Repository Hygiene
- Pinned `websockets==16.0` in `requirements.txt` (compatible with `uvicorn==0.55.0`) and added a startup log line in `backend/api/app.py` reporting WebSocket backend availability.
- Updated frontend WebSocket handler in `frontend/src/App.tsx` to refresh `/state` only on `drift_flag`, `sensor_healthy`, or `r_chip.status` transitions rather than periodic 10-tick polling while WS is live.
- Added Test 16 in `frontend/e2e/walkthrough.spec.ts` verifying `/ws/telemetry` opens and `GET /state` polling remains inactive over ~10s, plus the explicitly approved narrow `/ws/telemetry` handshake console allowance in Test 15 (`serverHarness` disables `websockets` intentionally for fallback testing).
- Updated `.gitignore` for `debug.log`, `logs/`, `.agents/`, `skills-lock.json`, `test-results/`, `frontend/test-results/`, and `node_modules/`, keeping `data/llm_cache.json` tracked.

### Surrogate Status (Unchanged)
- `SURROGATE_ENABLED` remains `false` (gate threshold unchanged at `<= 10%` median relative error): in `data/surrogate_benchmark.json`, `breakdown_probability` measured `MAE = 0.0377` and `median_rel_err = 17.68%` (`298/300` rows non-near-zero > `0.05`, confirming real model error rather than a near-zero artefact), while `on_time_probability` (`MAE = 0.0366`, `median_rel_err = 2.37%`), `energy_cost_p50` (`MAE = 993.92`, `median_rel_err = 3.46%`), and `units_completed_p50` (`MAE = 13.50`, `median_rel_err = 1.82%`) passed.

### Planned 3D Display Constants Architecture (Step 12 Prep — Not Implemented)
- Planned `frontend/src/plant3d/displayConfig.ts` as a display-only mirror for static visual defaults (machine thermal ceiling, buffer capacity, pulse threshold), overridden automatically whenever a live `GateResult` rule threshold is present in API responses, paired with a Vitest check that reads `backend/config.py` read-only and fails on any mismatch.

## [Step 12] - 2026-12-03

### Known Issues
- **Golden fallback selection (`backend/api/golden.py`):** `resolve_golden_scenario_key` checks `snapshot.peak_tariff_active` before the rush-order parameters (`order_quantity`, `shift_hours`, `speed_multiplier`), so a timed-out `OFFLINE_MODE` run when both `rush_order` and `peak_tariff` shocks are active returns the `peak_tariff` golden cache (`data/golden/peak_tariff.json`, where `operator_plan.gate_result.passed = true`) instead of `rush_order`.
- **Wall-clock budget sensitivity (`tests/test_api.py`, `tests/test_ml.py`, `tests/test_plans.py`):** Three `pytest` tests (`test_rush_order_e2e_approve_enforcement_and_tamper_detection`, `test_post_optimize_endpoint_within_budget_and_ledger_logged`, and `test_calibration_rush_order_branches_gate_and_pareto`) fail when the host runs roughly 3x slower than normal because they assert or rely on execution finishing inside `PLANNER_BUDGET_S` (`8.0 s`) wall-clock time.
