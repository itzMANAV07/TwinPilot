# Changelog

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
