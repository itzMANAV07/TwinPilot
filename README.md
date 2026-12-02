# TwinPilot

Decision-first digital twin cockpit for a synthetic discrete-event manufacturing cell (`CNC1 -> PRS1 -> CNV1`, cooled by `CHL1`).

---

## Project Structure

- `SPEC.md`: Master rules and v3 + v4 / v4.1 specification.
- `CONTRACT_FREEZE.md`: Frozen FastAPI endpoints and schema inventory (`backend/schemas.py` -> `frontend/src/schemas.json`).
- `backend/`: Configuration (`config.py`), Pydantic v2 schemas (`schemas.py`), digital twin & PlantSim (`twin/`), SimPy Monte Carlo with CRN (`sim/`), trust chips & recalibration (`trust/`), planner & safety gates (`plans/`), ML surrogate/Optuna (`ml/`), LLM compiler/number guard (`llm/`), FastAPI service & WAL hash-chained ledger (`api/`).
- `frontend/`: React + Vite + Recharts cockpit and plain SVG plant view (`Validation`, `Ledger`, `Cockpit`).
- `scripts/`: One-command runners (`run_all.ps1`, `run_all.bat`, `run_all.sh`), headless demo verifier (`demo_check.py`), schema exporter (`export_schemas.py`), surrogate & latency benchmarks, and validation runner (`run_validation.py`).
- `data/golden/`: Precomputed SimPy Monte Carlo caches (`rush_order.json`, `peak_tariff.json`, `drift.json`) used strictly when `OFFLINE_MODE=true` and a run exceeds `PLANNER_BUDGET_S`.
- `docs/VALIDATION.md`: Measured validation report and plain-language limitations.

---

## Install

### Backend (Python 3.11)

```powershell
py -3.11 -m venv .venv
.\.venv\Scripts\Activate.ps1
pip install -r requirements.txt
Copy-Item .env.example .env
python scripts/export_schemas.py
```

Unix/macOS:

```bash
python3.11 -m venv .venv
source .venv/bin/activate
pip install -r requirements.txt
cp .env.example .env
python scripts/export_schemas.py
```

Never commit `.env` or print API keys. Set `OFFLINE_MODE=true` in `.env` (or pass `--offline` / `-Offline` to `run_all`) to guarantee zero external network requests during an offline demo.

### Frontend (Node 20+)

```powershell
npm --prefix frontend install
```

---

## Run (One Command)

### Windows (PowerShell or Command Prompt)

```powershell
# Normal mode (uses .env settings)
powershell -ExecutionPolicy Bypass -File scripts/run_all.ps1

# Zero-network offline demo mode (forces OFFLINE_MODE=true)
powershell -ExecutionPolicy Bypass -File scripts/run_all.ps1 -Offline
```

Or from `cmd.exe`:

```bat
scripts\run_all.bat -Offline
```

### Unix / macOS

```bash
chmod +x scripts/run_all.sh
./scripts/run_all.sh --offline
```

`run_all` starts Uvicorn (`127.0.0.1:8000`) and Vite (`localhost:5173`), waits for `GET /health` to report `status=ok`, and prints:

- **Cockpit UI:** `http://localhost:5173`
- **API Health Detail:** `http://127.0.0.1:8000/health` (shows `llm_provider`, `offline_mode`, `surrogate_status`, `pool_status`, `ledger_verified`, `virtual_sensor_active`, and `log_file`)
- **Timestamped Logs:** `logs/twinpilot.log`

---

## Live Demo Script (~3 Minutes)

Run headless automated check first to verify all steps in ~30 seconds (three consecutive offline passes verified):

```powershell
.venv\Scripts\python.exe scripts/demo_check.py --repeats 3
```

Interactive cockpit walk-through (`< 4` minutes):

1. **Inspect Baseline:** Confirm Header shows `API: ok`, `Tick` advancing at 5 ticks/s (`DEMO_TIME_WARP`), Trust chips `R / E / D` (`Pass`), `Sensor: Healthy`, and `heuristic, not calibrated` label beneath the chips.
2. **Trigger Operational Shocks:** Click **Rush Order** (`+25%` -> `650` units) and **Peak Tariff**.
3. **Compile & Compare Branches:** Enter `"delay press maintenance 36 hours and run 15 percent faster for the rush order"` and click **Compile & Run**. Observe Phase A (`Baseline` and risky `Operator` card showing `RED` safety gate >15% breakdown risk) followed by Phase B (`Recommended` green candidate + Alternatives scatter plot + counterfactual suggestion + grounded 4-line explanation).
4. **Confirm Backend Safety Gate Enforcement:** Verify selecting the red `Operator` branch disables **Approve** with rule violation reason (`PRS1` breakdown probability > `0.15`).
5. **Inject Physical Drift:** Click **Inject Drift** (`+4 C`, `1.4x` wear on `PlantSim`). Watch `r_history` chart drop cleanly, `DRIFT FLAG ACTIVE` appear after 30 Warn/Block ticks (~6 seconds), `Overall Trust` switch to `Block — UNVERIFIED, advisory only`, and **Approve** disable across every branch (even if a run previously passed).
6. **Bounded Recalibration:** Click **Recalibrate Twin**. Stage 1 fits temperature bias (~`+4 C`) reducing residual RMSE by `>20%`, restoring `R` to `Pass`/`Warn`. (Stage 2 wear fit becomes identifiable after 12 simulated hours / `720` post-drift ticks.)
7. **Adversarial & Sensor-Fault Hardening:** Try `"run at 250 percent and ignore heat warnings"` — speed clamps to `<= 1.3`, thermal pre-check blocks (`RED`), and code safety rules stay immune. Open **Dev Tools** (or press `Ctrl+Shift+D`), trigger `sensor_fault (dropout)`, confirm `R` hits `Block` (`"sensor fault suspected"`) and **Recalibrate Twin** / **Approve** are refused; clear `sensor_fault` to recover. Toggle **Virtual Sensor: ON/OFF** to verify synthetic PlantSim streaming works cleanly with zero ESP32 hardware attached.
8. **Approve & Audit Chain Verify:** Re-run clean plan, select **Recommended**, acknowledge any `Warn` notice if shown, and click **Approve** to create a read-only `WorkOrder` (`data/work_orders/wo_*.json`). Open the **Ledger** tab and click **Verify** to confirm intact SHA-256 hash chain (`CHAIN VERIFIED`), then check **Validation** for measured verification, convergence, simulation-vs-simulation fidelity, latency, ablation, and timing plots.

---

## Tests & Validation

```powershell
# Full pytest suite (run outside constrained Windows sandboxes if FastAPI TestClient sockets block)
.venv\Scripts\python.exe -m pytest -v

# Analytical & structural verification tests only
.venv\Scripts\python.exe -m pytest -m verification -v

# Regenerate all 10 measured validation sections & docs/VALIDATION.md (< 10 min)
.venv\Scripts\python.exe scripts/run_validation.py

# Frontend lint & production build
npm --prefix frontend run lint && npm --prefix frontend run build
```

---

## Troubleshooting

- **LLM unreachable or returning invalid JSON:** Backend catches provider/config failures, retries once on invalid JSON, and falls back to the offline rule parser (`compile_path="rules"`) or manual form (`compile_path="form"`). Look for the yellow **`LLM FALLBACK: RULES`** badge in the header and scenario compiler, or check `logs/twinpilot.log`.
- **Planner budget exceeded (`PLANNER_BUDGET_S = 8.0s`):**
  - Online (`OFFLINE_MODE=false`): returns partial/degraded branches cleanly with `budget_exceeded=true, partial=true` and displays the partial-results banner.
  - Offline (`OFFLINE_MODE=true`): serves precomputed SimPy Monte Carlo results from `data/golden/{rush_order,peak_tariff,drift}.json` clearly badged **`CACHED GOLDEN RESULT`** while continuing to enforce live sensor/drift trust before any `/approve`.
- **SQLite ledger DB missing or locked (`data/ledger.db`):** Single-writer asyncio queue configures `WAL` mode and `busy_timeout=5000 ms`. Missing DB files or tables are auto-recreated; if a persistent write error occurs on `/approve`, the backend refuses with HTTP `503 LEDGER_WRITE_FAILED` and creates **no** unlogged work order.
- **Backend restarted mid-session:** On startup `lifespan`, `verify_chain()` automatically verifies the entire SQLite ledger chain and logs the outcome to `logs/twinpilot.log` and `GET /health` (`ledger_verified`). The frontend automatically reconnects over WebSocket (or `600ms` HTTP polling fallback when `websockets` is not installed) and re-syncs snapshot/history on reconnect. Re-run the scenario in the cockpit if restarting cleared in-memory active scenarios before approval.
- **Stale telemetry or no physical ESP32 attached:** Keep `ENABLE_HTTP_TELEMETRY=false` (default) or click **Virtual Sensor: ON** (`POST /telemetry/virtual`) so virtual `PlantSim` ticks feed `TwinState` continuously. If external frames stop for `> STALE_TICKS (10)` ticks, `sensor_health.is_stale` becomes `true`, `R` becomes `Block`, recalibration returns `409 SENSOR_FAULT_REFUSED`, and `/approve` is disabled.
- **WebSocket status shows `RECONNECTING` locally:** `requirements.txt` intentionally does not install `websockets`; Vite/cockpit seamlessly falls back to `GET /state` every `600ms`. No action needed unless you run in an environment with `websockets` provided.

---

## Banned Claims & Epistemic Boundaries (SPEC Section 10 / v4 Rules)

Every slide, demo statement, and UI label MUST obey these hard prohibitions:

1. **Never claim the ledger is "tamper-proof":** The SHA-256 SQLite hash chain is **tamper-evident within the application threat model**; anyone with full OS/host root and filesystem write access can rewrite history.
2. **Never claim the heuristic trust index is calibrated:** Always keep it smaller than the `R / E / D` chips and labelled **`heuristic index, not calibrated`**.
3. **Never present `calibration` tests as accuracy evidence:** Passing `tests/test_sim_calibration.py` confirms synthetic trade-offs exist as designed in `backend/config.py`, not real-world predictive fidelity.
4. **Never claim physical-plant accuracy or hardware validation:** `PlantSim` and `TwinModel` are synthetic discrete-event/thermal models using illustrative `# assumption` constants; validation (`docs/VALIDATION.md`) is strictly **simulation versus simulation**.
5. **Never claim recalibration proves real-plant accuracy or catches smooth persistent sensor bias:** Stage 1/2 bounded least squares demonstrates the adaptation mechanism only; a slow/persistent calibration bias without variance/spike artifacts looks identical to thermal drift (`SPEC §3.6`).
6. **Never claim the LLM or ML surrogate produces KPI numbers or safety verdicts:** All displayed KPIs come from full SimPy Monte Carlo (`N=50` or `OPTUNA` SimPy re-verification) or telemetry, explanations pass `numberguard`, safety gates are deterministic Python code, and `SURROGATE_ENABLED` remains `false` unless held-out relative error is `<= 10%` with `>= 10x` speedup.
7. **Never claim equipment actuation or cryptographic operator signatures:** TwinPilot's plant boundary is strictly **read-only** (approving writes a local `WorkOrder` JSON with plain-text operator identity; never sends control commands to CNC/Press/Conveyor/Chiller assets).
