# TwinPilot

TwinPilot is a decision-support demo for a small simulated manufacturing cell. It helps an operator see the trade-offs behind a production change before choosing a plan.

**Project status:** final hackathon demo build. This repository documents a simulated, advisory prototype; it is not connected to or validated on a physical factory.

The demo brings together a live digital twin, a rotating 3D cell view, plain-language what-if planning, safety checks, model-health signals, and an auditable decision history. It is advisory software: it does not control factory equipment.

## What you can do

- **Watch a simulated factory cell:** follow the cutter, press, belt, and cooler through live telemetry in 2D or 3D. These plain-language display names map to the internal CNC1, PRS1, CNV1, and CHL1 simulation assets. The 3D camera starts rotating automatically, pauses while you move it, then resumes after you stop interacting.
- **Ask a what-if in plain language:** compare supported changes such as a rush order, machine speed, maintenance timing, batch timing, and ambient temperature. Inputs are checked against the scenario schema and supported operating ranges.
- **Compare three choices:** view the current plan, the requested plan, and the recommended plan with the same delivery chance, press-failure risk, and energy-cost measures. A request the simulator cannot model is identified instead of being assigned invented results.
- **See how a recommendation is chosen:** among safety-passing plans, TwinPilot maximizes median units delivered. Within 1% of the highest-output plan, it favors press-failure risk closest to 14%, while keeping the existing 15% hard limit. If no option passes, the recommendation is marked blocked.
- **See why a plan needs review:** safety and trust checks surface press temperature, failure risk, sensor health, telemetry freshness, detected model drift, and injected demo drift before plan approval.
- **Explore demo conditions:** use the Scenario Simulator dock for controlled order, due-time, tariff, wear, drift, and sensor-fault scenarios.
- **Review the decision trail:** inspect human-readable actions and verify the SHA-256-linked local audit ledger.
- **Check how the demo was measured:** review forecast-range coverage, safety guard checks, and validation limits in the Validation view.

Language models, when configured, help interpret requests and draft explanations. TwinPilot's simulator calculates plan outcomes, and application code applies the safety rules and selects the recommendation.

## The problem and the demo solution

An urgent order, a maintenance delay, or a change in energy prices can affect delivery, machine-failure risk, and operating cost at the same time. Looking at one metric or one plan at a time makes those trade-offs difficult to explain.

TwinPilot lets a judge or operator:

1. See the current simulated cell and its telemetry.
2. Change a plan in plain language or with controls.
3. Compare the current plan, the requested change, and a recommendation using the same measures.
4. See when sensor quality, drift, or a hard safety check makes a result unverified or blocks approval.
5. Review the recorded action and verify the audit chain.

The What-if panel includes three repeatable judge examples: a 250% speed request that is rejected before simulation, a slower high-demand plan that can be compared with the recommended schedule, and a high-wear plan that demonstrates a press-risk lockout. The latter two apply a fixed wear, deadline, and tariff setup before comparison; exact outcomes still depend on the live snapshot.

## Demo screenshots

The screenshots below are captured from the running local demo. The comparison is produced by the application in offline demo mode from **Compare with a slower plan**; it is not a pasted UI mockup or a cached golden result.

| Live cell | Plan comparison |
| --- | --- |
| ![Live cell with the optional 3D plant view](docs/images/live-cell-3d.png) | ![Current, requested, and recommended plan comparison](docs/images/plan-comparison.png) |

| Model health | Validation results |
| --- | --- |
| ![Model health checks including inactive surrogate agreement](docs/images/model-health.png) | ![Measured forecast-range coverage and validation summary](docs/images/validation.png) |

Regenerate the images while the local app is running with:

```bash
node scripts/capture_repo_screenshots.mjs
```

The capture script uses `http://localhost:5173` and `http://127.0.0.1:8000` by default. Set `TWINPILOT_DEMO_URL` or `TWINPILOT_API_URL` to capture from a different local port. It refuses to save the plan-comparison image if the app displays a saved fallback.

## Judge walkthrough

This is a short path through the MVP; see [the full walkthrough](docs/DEMO_WORKFLOW.md) for speaker notes and expected outcomes.

1. **Orient:** Point out the cutter, press, belt, and cooler in the live cell view.
2. **Create a decision:** Use **Compare with a slower plan** to compare the requested plan with the recommendation. The example applies the same demo wear, deadline, and peak-tariff setup for each run.
3. **Show the guard:** Use **Guard: reject 250% speed** and explain that an out-of-range request is stopped before the simulator runs.
4. **Show a risk event:** Use **Risk test: high-wear lockout** to demonstrate that press-risk limits can block approval, even when a plan could produce more units.
5. **Close the loop:** Open the audit ledger, inspect the action summary, and verify the hash chain. Use Validation to discuss synthetic holdout results and their limits.

All plant states, readings, and outcomes in this walkthrough are simulated. Approving a plan creates a local demo work order; it does not issue an equipment command.

## Run the demo

### Requirements

- Python 3.11
- Node.js 20 or newer and npm
- Windows PowerShell, or a macOS/Linux shell

### Windows PowerShell

Run from the repository root:

```powershell
py -3.11 -m venv .venv
.venv\Scripts\Activate.ps1
python -m pip install -r requirements.txt
npm --prefix frontend install
Copy-Item .env.example .env
.\scripts\run_all.ps1 -Offline
```

### macOS or Linux

```bash
python3.11 -m venv .venv
source .venv/bin/activate
python -m pip install -r requirements.txt
npm --prefix frontend install
cp .env.example .env
./scripts/run_all.sh --offline
```

Open [http://localhost:5173](http://localhost:5173). The API health endpoint is [http://127.0.0.1:8000/health](http://127.0.0.1:8000/health); the interactive API docs are at [http://127.0.0.1:8000/docs](http://127.0.0.1:8000/docs).

Offline mode uses the rule-based language parser and local simulation; it needs no API key or external LLM. A saved example is only used when the live comparison cannot complete, and the interface labels that fallback. For a configured language model, copy `.env.example` to `.env` and set the provider values locally. Never commit `.env` or keys.

## System architecture

```mermaid
flowchart LR
    Person[Operator or judge] --> UI[React and Three.js cockpit]
    UI <-->|REST and WebSocket telemetry| API[FastAPI application]
    API --> Twin[TwinState and PlantSim]
    API --> Planner[Scenario planner]
    Planner --> Sim[SimPy Monte Carlo branches]
    Sim --> Safety[Deterministic safety gates and trust checks]
    Safety --> Result[Comparable plan results]
    Result --> UI
    API -. optional request parsing .-> LLM[Configured LLM or offline rules]
    API --> Ledger[SQLite hash-chain ledger]
    Sim --> Cal[Checked-in forecast calibration data]
```

The language model can help interpret an instruction. Numeric forecasts, candidate selection, and safety decisions are produced by application code and simulation. See [System Architecture](docs/ARCHITECTURE.md) for components, request flow, trust checks, and data boundaries.

For safe candidate plans, recommendation selection first maximizes median units delivered. If several plans are within 1% of that maximum, it favors press risk nearest 14%; the independent hard safety gate remains 15%. This is a preference among near-equal-output options, not a requirement to increase risk when output is materially lower or no safe option exists.

## Measured validation

The current synthetic holdout check reports **86.45% pooled forecast-range coverage** and **84.17% for the single-run scenario check**, above the 80% demo goal. The range margins were fitted using 1,500 separate synthetic trajectories and measured against 1,500 held-out trajectories. The UI displays the calibrated ranges, while preserving each simulation's median.

These figures describe simulation-versus-simulation checks, not real factory accuracy. They average coverage across units completed, energy cost, energy use, and unplanned downtime. The coverage and model-mismatch sections of the report were refreshed separately; other sections retain their previous full-suite measurements. Read [the measured validation report](docs/VALIDATION.md) and [the calibration data](data/forecast_interval_calibration.json) before presenting the score.

## Verification commands

```powershell
# Backend suite
.venv\Scripts\python.exe -m pytest -v

# Frontend lint and production build
npm --prefix frontend run lint
npm --prefix frontend run build

# Frontend unit tests
npm --prefix frontend test -- --run

# Browser end-to-end checks (starts an isolated offline demo)
npm --prefix frontend run test:e2e
```

The end-to-end tests use a temporary ledger and work-order directory. They do not use a real factory or the running demo's database.

`npm --prefix frontend run test:e2e` first builds a test-specific frontend that targets the isolated test API. By default, the browser suite uses API port **8001** and frontend port **5174**; it stops with an error if either port is already occupied. The test API uses a temporary database and work-order folder, and limits its simulation pool to four workers. This keeps browser tests separate from the normal demo on ports 8000 and 5173. Set `TWINPILOT_E2E_API_PORT` or `TWINPILOT_E2E_FRONTEND_PORT` to use different test ports.

The browser checks cover the 2D/3D views, camera rotation, machine inspection, plan comparison, keyboard and responsive behavior, safety and drift handling, sensor-fault recovery, the audit ledger, and WebSocket-to-polling fallback.

## Repository map

| Path | Contents |
| --- | --- |
| `frontend/src/` | React cockpit, 2D/3D plant views, planning, validation, and ledger screens |
| `backend/api/` | FastAPI routes, runtime setup, validation endpoint, and ledger interface |
| `backend/plans/` | Scenario generation, Monte Carlo planning, recommendations, and gates |
| `backend/sim/` and `backend/twin/` | Discrete-event simulation, PlantSim, TwinState, and telemetry |
| `backend/trust/` | R/E/D checks, safety gates, trust policy, and validated envelope |
| `data/forecast_interval_calibration.json` | Deterministic forecast-range expansion margins |
| `data/golden/` | Saved sample scenarios used as a labeled demo fallback |
| `docs/` | Architecture, judge walkthrough, screenshots, and measured validation |
| `scripts/` | Local launchers, validation, demo checks, and screenshot capture |
| `SPEC.md` | Detailed implementation and behavior specification |

## Scope and limitations

- PlantSim is synthetic and uses illustrative assumptions; no physical factory telemetry was used to calculate the reported coverage.
- Forecast coverage is measured on simulated held-out outcomes. It does not establish production reliability or real-world accuracy.
- The optional surrogate is currently disabled by its validation gate. D (surrogate agreement) is shown as not used and is excluded from the trust score.
- Drift, recalibration, and rollback demonstrate a bounded simulated workflow; they do not certify real equipment calibration.
- The SQLite hash chain is tamper-evident within the application's threat model, not tamper-proof against a person with full host or database access.
- Plan approval records a local demo work order. No PLC, machine, or external equipment is controlled.

## License

No license file is included yet. Add a license before redistributing this project under open-source terms.
