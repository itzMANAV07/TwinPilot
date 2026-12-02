# TwinPilot Contract Freeze (Step 7)

This document records the **frozen backend API and schema contract** at the end of Step 7. `backend/schemas.py` and `frontend/src/schemas.json` are frozen from this point onward (Rule 2); downstream frontend work in Step 8+ consumes these contracts directly without breaking changes.

## Contract Version Metadata

- **API Title / Version:** `TwinPilot API` `0.1.0` (`OpenAPI 3.1.0`)
- **Schema Bundle (`frontend/src/schemas.json`):** `TwinPilotSchemas`
- **CORS Allowed Origins:** `http://localhost:5173`
- **Structured Error Envelope:** All 4xx/5xx error responses return `{"code": "<ERROR_CODE>", "message": "<human-readable reason>"}` with zero stack traces.
- **Process Execution & Concurrency:** Persistent `ProcessPoolExecutor` initialized once in FastAPI `lifespan` (`create_pool(warm=True)` / `shutdown_pool()`); blocking simulations and recalibrations run off the asyncio event loop (`asyncio.to_thread`), enforcing `PLANNER_BUDGET_S = 8.0`. Background tick loop steps `PlantSim` + `TwinState` at `DEMO_TIME_WARP = 5` ticks/sec.
- **Offline Determinism:** Setting `OFFLINE_MODE=true` forces `MockProvider` (`mock-offline`) and offline rule parser fallback; external LLM HTTP requests are skipped.
- **Security Disclaimers:**
  - The SQLite WAL hash chain (`entry_id`, `timestamp`, `event_type`, `payload_json`, `prev_hash`, `hash = SHA-256(payload_json + prev_hash)`) is **tamper-evident** within the application threat model (**not tamper-proof** against full host/filesystem compromise).
  - `WorkOrder.operator` records plain-text operator identity (not cryptographically signed).

---

## Frozen Endpoints

| Method | Path | Summary | Request Contract | Response Contract / Behavior |
|---|---|---|---|---|
| `GET` | `/health` | Service liveness & runtime flags | — | `status`, `tick`, `pool_active`, `pool_workers`, `ledger_journal_mode`, `offline_mode`, `http_telemetry_enabled`, `drift_flag`, `sensor_healthy`, `security_note` |
| `GET` | `/state` | Live twin state, trust & `r_history` | — | `tick`, `snapshot_summary`, `snapshot` (`TwinSnapshot`), `latest_frames`, `trust_chips` (`TrustChip[]`), `trust_status`, `trust_result_label`, `trust_index`, `trust_index_label`, `trust_policy_decision`, `trust_policy_reason`, `drift_flag`, `consecutive_non_pass_ticks`, `sensor_health` (`SensorHealth`), `r_history` (last 300 `ResidualPoint[]` with `inject_drift`/`sensor_fault`/`recalibrate`/`rollback` markers), `active_scenario_id` |
| `WS` | `/ws/telemetry` | Live tick telemetry WebSocket | — | Sends initial snapshot frames on connect, then pushes per-tick JSON batches (`tick`, `frame_tick`, `tariff_tier`, `ambient_temp_c`, `drift_flag`, `sensor_healthy`, `r_chip`, `frames`) |
| `POST` | `/scenario/compile` | Compile NL request to `ScenarioSpec` | `{"text": str}` (`CompileRequest`) | `CompileResponse` (LLM + 1 retry -> offline `rules` -> `form` fallback); logs `"compile"` ledger entry (`text`, `spec`, `path`) |
| `POST` | `/scenario/run` | Compare branches in Phase A + B | `RunRequest` | `RunResponse` (6 branches, deltas, counterfactual, `display_facts`, `trust_summary`, grounded 4-line `explanation`, `explanation_source`); logs `"run"` ledger entry |
| `POST` | `/optimize` | Continuous Optuna NSGA-II inverse search (Step 8 approved amendment; see `CHANGELOG.md`) | `OptimizeRequest` | `OptimizeResponse` (3 SimPy-verified finalists, `path_used`, `surrogate_enabled`, `surrogate_used`, `n_trials`, `warnings`, `trust_result`, `surrogate_rel_err`, `wall_time_ms`); logs `"optimize"` ledger entry |
| `GET` | `/scenario/progress/{scenario_id}` | Live Phase A/B progress | `scenario_id` path param | `ProgressResponse` (`phase`, `runs_done`, `runs_total`, `completed`, `budget_exceeded`, `partial_branches`) or `404 SCENARIO_NOT_FOUND` |
| `POST` | `/shock/{name}` | Trigger operational or fault shock | `name` in `{rush_order, peak_tariff, inject_drift, sensor_fault}` + optional `ShockRequest` | Applies shock to `PlantSim`/`TwinState`, logs `"shock"` ledger entry, returns `status`, `shock`, `tick`, `details`, `snapshot_summary` (`400 INVALID_SHOCK` on unknown shock) |
| `POST` | `/twin/recalibrate` | Two-stage bounded recalibration | Optional `{"fit_wear": bool}` | Runs `recalibrate()`; clears drift flag and returns updated `theta` + `r_history` on accept, or `409 SENSOR_FAULT_REFUSED` / `RECALIBRATION_REFUSED`; logs `"recalibrate"` entry |
| `POST` | `/twin/rollback` | Roll back `theta` to prior parameters | — | Restores `previous_theta`, marks `"rollback"` in `r_history`, logs `"rollback"` entry, or `409 NO_PREVIOUS_THETA` |
| `POST` | `/approve` | Enforce safety gate & trust before issue | `ApproveRequest` | Enforces blocking gate rules (`409 SAFETY_GATE_BLOCKED`), trust `Block` (`409 TRUST_BLOCKED`), and `Warn` ack (`409 WARNINGS_NOT_ACKNOWLEDGED`); writes `data/work_orders/{work_order_id}.json`, logs `"approve"`, returns `WorkOrder` |
| `GET` | `/ledger` | List audit ledger entries | Optional `event_type`, `limit` | `entries` (`entry_id`, `timestamp`, `event_type`, `payload`, `prev_hash`, `hash`), `count`, `security_note` |
| `GET` | `/ledger/verify` | Verify SHA-256 chain integrity | — | Recomputes full chain from genesis; returns `verified`, `valid`, `checked_entries`, `total_entries`, `first_broken_entry_id`, `reason`, `head_hash`, `security_note` |
| `GET` | `/validation/results` | Runtime verification & calibration | — | `ValidationResults` (serves measured sections/checks from `data/validation_results.json`, falling back to dynamic checks, interval coverage, MAE, envelope & number-guard rates) |
| `POST` | `/telemetry` | Optional ESP32 HTTP telemetry adapter | `HttpTelemetryPayload` | Disabled by default (`403 HTTP_TELEMETRY_DISABLED` unless `ENABLE_HTTP_TELEMETRY=true`). Replaces ONLY `PRS1` `temperature` & `vibration` (`422 INVALID_TELEMETRY_ASSET` otherwise). |

### Telemetry Adapter Status

- **Optional HTTP push (`POST /telemetry`):** Gated by `ENABLE_HTTP_TELEMETRY` (`false` by default in `.env.example`).
- **Async pull stubs (`backend/twin/http_source.py`, `backend/twin/mqtt_source.py`):** Explicitly unimplemented (`raise NotImplementedError`).

---

## Frozen Schema Contracts (`backend/schemas.py` -> `frontend/src/schemas.json`)

- **Models (29):** `ApproveRequest`, `AssetState`, `BranchResult`, `CompileResponse`, `Counterfactual`, `Deltas`, `GateResult`, `GateRuleCheck`, `KPIBand`, `KPIDelta`, `LedgerEntry`, `OptimizeRequest`, `OptimizeResponse`, `ProbabilityKPI`, `ProgressResponse`, `ResidualPoint`, `RunRequest`, `RunResponse`, `ScenarioSpec`, `SensorHealth`, `SimKPIs`, `SimResult`, `TrustChip`, `TrustResult`, `TwinParameters`, `TwinSnapshot`, `ValidationCheckItem`, `ValidationResults`, `WorkOrder`
- **Enums (2):**
  - `ShockName`: `rush_order`, `peak_tariff`, `inject_drift`, `sensor_fault`
  - `TrustPolicyDecision`: `allow`, `allow_with_acknowledgement`, `refuse`
- **Fixed Assets:** `CNC1`, `PRS1`, `CNV1`, `CHL1`
