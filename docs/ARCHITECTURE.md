# TwinPilot System Architecture

TwinPilot is a local, single-cell decision-support demo. The browser presents the twin and operator workflow; the API owns simulation, plan selection, trust checks, safety gates, and the local audit record.

## Context and component map

```mermaid
flowchart LR
    Operator[Operator or demo judge] --> Cockpit[React cockpit]
    Cockpit -->|REST requests| API[FastAPI]
    API -->|WebSocket frames| Cockpit

    subgraph Application[Backend application]
        Runtime[Runtime and TwinState]
        Plant[PlantSim]
        Planner[Scenario planner]
        Workers[SimPy Monte Carlo process pool]
        Trust[R / E / D trust checks]
        Gates[Deterministic safety gates]
        Explain[Grounded plain-language summary]
        Ledger[SQLite append-only hash chain]
    end

    API --> Runtime
    Runtime <--> Plant
    API --> Planner
    Planner --> Workers
    Workers --> Trust
    Workers --> Gates
    Trust --> Explain
    Gates --> Explain
    Explain --> API
    API --> Ledger

    Compile[Plain-language request] -. interpretation only .-> LLM[Optional provider or offline rules]
    Cockpit --> Compile
    Compile --> API
    Calibration[data/forecast_interval_calibration.json] --> Workers
```

## Main request paths

### Live telemetry

1. The API creates a synthetic `PlantSim` and warms the digital-twin state at startup.
2. A background ticker advances the simulated cell and updates the twin's state.
3. `GET /state` provides a current snapshot and health summary. `/ws/telemetry` streams new frames to the cockpit.
4. The 2D SVG cell view renders immediately. The optional Three.js view is loaded on demand and can rotate automatically.

### Compare plans

```mermaid
sequenceDiagram
    actor Operator
    participant UI as React cockpit
    participant API as FastAPI
    participant Twin as TwinState snapshot
    participant Planner as Plan runner
    participant Sim as SimPy workers
    participant Gate as Trust and safety checks
    participant Ledger as SQLite ledger

    Operator->>UI: Describe or adjust a what-if
    UI->>API: Compile request (optional)
    API-->>UI: Validated ScenarioSpec
    UI->>API: Run scenario comparison
    API->>Twin: Capture one common snapshot
    API->>Planner: Baseline, operator plan, and candidate grid
    Planner->>Sim: Screening runs and finalist verification
    Sim-->>Planner: KPI distributions and calibrated ranges
    Planner->>Gate: Score trust and evaluate hard constraints
    Gate-->>Planner: Pass, caution, or block
    Planner-->>API: Comparable branches and recommendation
    API->>Ledger: Record run event
    API-->>UI: Results and explanation grounded in returned metrics
```

The run uses a shared snapshot for its alternatives. The planner screens candidate schedules, verifies finalists with Monte Carlo runs, applies its documented selection order, and returns the current plan, the requested plan, and a recommendation. Among gate-passing plans, it maximizes median units delivered; within 1% of the top output, it favors press-failure risk closest to 14%, subject to the hard 15% gate. If no plan passes, the selected fallback remains blocked. The language model may parse the request or help phrase the explanation; it does not calculate KPIs or make gate decisions.

### Safety and model health

- **R — Residual health:** monitors residuals and telemetry quality, including stale or faulted sensor streams.
- **E — Envelope coverage:** checks whether the request lies within the validated scenario envelope.
- **D — Surrogate agreement:** compares the optional surrogate with simulation results. The surrogate is currently disabled because it does not meet its held-out error gate, so D displays “Not used” and is excluded from the score.
- **Hard gates:** enforce deterministic operating limits separately from the trust summary. A blocked or unverified state prevents approval.
- **Recovery:** simulated drift and sensor faults can be injected; recalibration has acceptance checks and rollback state is recorded when available.
- **Demo start:** the live synthetic plant starts at the twin's declared baseline so healthy startup does not create artificial residual drift. The explicit Drift control introduces the mismatch used in the recovery demo. Validation runs retain their separate hidden-parameter mismatch. Demo press-wear setup affects comparison snapshots only; it does not rewrite live sensor readings.

### Forecast calibration

The planner expands the Monte Carlo P10–P90 bounds using the per-KPI additive margins in `data/forecast_interval_calibration.json`. The margins are fitted on a seeded PlantSim calibration split and checked on disjoint held-out trajectories. This changes displayed bounds, not the Monte Carlo median. Method and measurements are in [VALIDATION.md](VALIDATION.md); the artifact can be regenerated with `python scripts/run_validation.py --coverage-only`.

The measured 86.45% pooled coverage and 84.17% single-run result are simulation-versus-simulation results. They are not physical plant evidence.

## Local persistence and boundaries

| Data | Location | Purpose |
| --- | --- | --- |
| Audit events | SQLite database configured by `LEDGER_DB_PATH` | Records compile, run, shock, recalibration, rollback, and approval actions in a hash chain |
| Demo work orders | `data/work_orders/` by default | Local result of the demo approval action |
| Golden scenario examples | `data/golden/` | Saved rush-order, peak-tariff, and drift examples used for offline fallback |
| Forecast margins | `data/forecast_interval_calibration.json` | Reproducible calibrated range expansion values |
| Runtime log | `logs/twinpilot.log` by default | Local service diagnostics; ignored by Git |

No workflow in this repository sends commands to industrial equipment. HTTP telemetry input is optional and disabled unless explicitly enabled in local configuration.

## Code map

- `frontend/src/App.tsx` connects page state and API actions.
- `frontend/src/components/PlantMonitor.tsx` renders the plant and view modes.
- `frontend/src/components/ScenarioPlanner.tsx` collects what-if input.
- `frontend/src/components/BranchDiffDeck.tsx` presents the three main plan choices and alternatives.
- `frontend/src/components/HeaderTrust.tsx` presents overall status and R/E/D checks.
- `frontend/src/components/LedgerTab.tsx` presents audit events and chain verification.
- `backend/api/app.py` owns API routes and runtime lifecycle.
- `backend/plans/runner.py` runs comparisons, gates, trust evaluation, and recommendation selection.
- `backend/sim/` and `backend/twin/` contain the simulator and twin state.
- `backend/trust/` contains the safety and trust policy code.
- `backend/api/ledger.py` persists and verifies audit events.
