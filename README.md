# TwinPilot

TwinPilot is a decision-support demo for a small, simulated manufacturing line. It helps an operator compare production plans when an order changes, energy prices rise, or a machine needs attention.

The cockpit combines a live 3D plant view, plain-language plan comparisons, safety checks, sensor and model health, and an audit history. Recommendations are advisory: TwinPilot does not control factory equipment.

## What the demo shows

- A simulated line with a CNC machine, press, conveyor, and chiller.
- A rotating 3D view and live plant readings.
- What-if changes such as a larger rush order, a slower or faster press, shifted maintenance, and peak energy pricing.
- A side-by-side comparison of the current plan, the operator's change, and a safer recommendation.
- Clear delivery, press-failure, and energy-cost results, with safety checks before a plan can be approved.
- Simulated sensor faults, model drift, recalibration, and rollback.
- A readable decision history with an integrity check.

## Run the demo

### Requirements

- Python 3.11
- Node.js 20 or newer
- npm

### Windows

From PowerShell at the project root:

```powershell
py -3.11 -m venv .venv
.venv\Scripts\Activate.ps1
pip install -r requirements.txt
npm --prefix frontend install
Copy-Item .env.example .env
```

Start the offline demo:

```powershell
.\scripts\run_all.ps1 -Offline
```

### macOS / Linux

```bash
python3.11 -m venv .venv
source .venv/bin/activate
pip install -r requirements.txt
npm --prefix frontend install
cp .env.example .env
./scripts/run_all.sh --offline
```

Open [http://localhost:5173](http://localhost:5173). The API health page is at [http://127.0.0.1:8000/health](http://127.0.0.1:8000/health).

Offline mode uses the built-in rule parser and local simulation data; it does not need an LLM key or external service. To use a supported LLM provider, configure `.env` locally. Never commit `.env` or API keys.

## Judge walkthrough

1. **See the plant:** Start at the cockpit and watch the 3D line and live health indicators.
2. **Introduce a disruption:** Add a rush order or switch on peak energy pricing.
3. **Ask for a change:** Describe a schedule, speed, or maintenance adjustment in the plan box.
4. **Compare the choices:** Review the current plan, the requested change, and the recommendation. Focus on delivery chance, press-failure risk, and energy cost.
5. **Try a safety event:** Inject simulated drift or a sensor fault. See the status change and the approval controls respond.
6. **Review the decision record:** Open the history, expand an entry to see what changed and why, and verify the audit chain.

All plant events are simulated. Approving a plan saves a local work-order record for the demo; it does not send a command to equipment.

## How it is built

```text
React + Three.js cockpit
          │ HTTP / WebSocket
          ▼
       FastAPI API
          │
          ├── Synthetic plant and digital-twin simulation
          ├── Plan comparison and deterministic safety checks
          ├── Sensor health, drift detection, and bounded recalibration
          └── SQLite decision history with a hash chain
```

The frontend is in `frontend/`. The Python API and simulation are in `backend/`. `scripts/run_all.ps1` and `scripts/run_all.sh` start the local demo. The API schemas, system specification, and measured validation details are documented in `CONTRACT_FREEZE.md`, `SPEC.md`, and `docs/VALIDATION.md`.

## Checks

Run the backend test suite:

```powershell
.venv\Scripts\python.exe -m pytest -v
```

Build and lint the frontend:

```powershell
npm --prefix frontend run lint
npm --prefix frontend run build
```

Run the demo workflow check:

```powershell
.venv\Scripts\python.exe scripts/demo_check.py --repeats 3
```

## Scope and limitations

- The plant and readings are synthetic. No physical factory or hardware data was used.
- Results demonstrate how the decision workflow behaves in a simulation; they do not establish real-world prediction accuracy or production readiness.
- The measured pooled prediction-range coverage is **69.1%** against an intended **80%** range. See [the validation report](docs/VALIDATION.md) for methodology and other measured results.
- Model drift and recalibration demonstrate a simulated recovery workflow. They do not prove that real equipment is calibrated correctly.
- The audit hash chain can reveal changes within the application's threat model; it is not tamper-proof against someone with full host or database access.
- A configured language model may help interpret an operator's request. It does not calculate the plan metrics or make safety decisions.

## License

No license file is currently included. Add a license before redistributing TwinPilot under open-source terms.
