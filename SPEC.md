# TwinPilot Specification

## RULES FOR THE AGENT (v4)

1. Read SPEC.md fully before any task. If SPEC.md and a prompt conflict, stop and ask me. The v4 PATCHES section overrides the older text above it.
2. `backend/schemas.py` is the single source of truth for every data shape. Never rename or remove a field. Adding an optional field needs my approval and a line in `CHANGELOG.md`.
3. The LLM may never produce or alter a number. All numbers shown to the operator come from the SimPy Monte Carlo result, from code-computed deltas, or from telemetry.
4. All constants live in `backend/config.py`. No magic numbers elsewhere. Every constant carries a comment `"assumption"`.
5. Pin all dependency versions in `requirements.txt`. Do not add a dependency the prompt does not list without asking.
6. Every step ends with: (a) pytest passing, (b) a short list of files changed, (c) the acceptance checks of the prompt with PASS or FAIL for each, (d) anything you could not do. Never edit, delete or loosen a test to make it pass. If a test looks wrong, explain and ask.
7. Do not implement anything that belongs to a later step.
8. Everything is deterministic: seed all randomness. Only latency benchmarks may depend on wall-clock time, and they live in `scripts/`, not in `pytest`.
9. Small typed functions with docstrings. No placeholder code that returns fake data. If something cannot be done, say so plainly.
10. Never print or commit secrets. Use `.env` and keep `.env.example` up to date.
11. Commit after each step with the message `"step N: <title>"`.
12. The plant boundary is read-only. Never generate code that sends control commands to equipment.
13. Tests carry a marker: `verification` (analytical or structural) or `calibration` (scenario targets). Never present a calibration result as evidence of accuracy.
14. Never apply a cubic (`s^3`) power law to `CNC1`, `PRS1` or `CNV1`. Use the v4 power model.
15. Trust and safety are enforced in backend code, not only in the UI. The UI may never be the only thing preventing an unsafe or unverified approval.
16. The asset naming is fixed: `CNC1`, `PRS1`, `CNV1`, `CHL1`. Never use another name for them.

---

## 3. Free stack (all open source or free tier)

| Area | Tool | Notes |
| --- | --- | --- |
| Language | Python 3.11 | Pin the version |
| Simulation | SimPy, NumPy, SciPy | Discrete-event plus physics |
| ML and search | scikit-learn, XGBoost, Optuna | Surrogate and NSGA-II |
| API | FastAPI, Uvicorn, Pydantic v2 | Schemas are the contract |
| Storage | SQLite (WAL mode) | No server needed |
| Tests | pytest | Every step has acceptance tests |
| Frontend | Node 20, React, Vite, Recharts, plain SVG | No 3D |
| Optional transport | Mosquitto (MQTT), HTTP POST for ESP32 | Never required |
| LLM (pick one, keep a fallback) | Gemini API free tier, Groq free tier, or Ollama running locally | Check current limits and model names; keep the model name in `.env` |
| Hosting | Your laptop | One start script; no cloud needed |

### Repository layout

```text
twinpilot/
├── SPEC.md                 # the master rules and spec (from this document)
├── backend/
│   ├── schemas.py          # Pydantic models: single source of truth
│   ├── config.py           # all constants and defaults
│   ├── twin/               # TwinModel, PlantSim, parameters, snapshots
│   ├── sim/                # SimPy cell, Monte Carlo, CRN
│   ├── trust/              # gates, chips, drift, recalibration
│   ├── plans/              # rule-based plans, safety gate, runner
│   ├── ml/                 # surrogate, Optuna, router (stretch)
│   ├── llm/                # compiler, explainer, number guard, fallback parser
│   └── api/                # FastAPI app, routes, ledger
├── tests/
├── frontend/               # React + Vite cockpit
├── scripts/                # run_all, benchmark, validation
└── data/                   # golden scenarios, cached responses
```

---

## 4. System architecture

```text
PlantSim (hidden truth, noise, hidden offsets)
  |  TelemetrySource (in-process default | MQTT | HTTP for ESP32)
  v
Twin State (tick-stamped, lock-protected)  <--- Drift monitor (residual vs TwinModel)
  |  snapshot = deep copy at tick t
  v
Operator text --> LLM compiler (or rule parser / form) --> Pydantic + clamp
  --> Scenario runner: one branch per plan, same snapshot, same seeds (CRN)
  --> SimPy Monte Carlo --> KPIs with P10/P50/P90
  --> Trust: hard gates + chips (R, E, D) + Outcome Spread
  --> Safety gate (code) --> Cockpit --> Approve --> Work order + hash-chained ledger

Optional (stretch): surrogate screens candidates --> Optuna NSGA-II --> 3 finalists
  --> finalists re-run in full SimPy --> shown to operator
```

### Hard rules

1. Every number the operator sees comes from full SimPy Monte Carlo or from telemetry.
2. Every fork comes from one immutable tick-stamped snapshot.
3. The plant boundary is read-only. Approval only produces a work order file.
4. Ambient temperature is an explicit model input, so weather swings are not drift.

---

## 5. Simulation specification (what the code must implement)

All values are illustrative assumptions for a synthetic cell. State this on a slide. They live in `config.py` so they can be tuned.

- **Clock.** 1 tick = 1 simulated minute. Live demo emits 1 tick per wall-clock second. Default what-if horizon is 72 h (4,320 ticks). A shift is 8 h.
- **Cell.** `CNC1` then `PRS1` then `CNV1`, with a buffer of 20 units between stations. `CHL1` is a utility serving `CNC1` and `PRS1`. `PRS1` is the bottleneck and the critical asset.

| Layer | Responsibility | Never does |
| --- | --- | --- |
| PlantSim | Produces "real" telemetry from true parameters plus noise; can inject drift | Is never used for predictions |
| TwinModel and SimPy cell | Predicts the future from the twin's believed parameters | Never reads PlantSim's hidden parameters |
| Trust | Gates, chips, spread, drift flag, recalibration | Never changes a KPI value |
| LLM layer | Text to scenario JSON; explanation from result JSON | Never computes, never decides safety, never sees hidden parameters |
| Safety gate | Deterministic rules on simulator output | Cannot be overridden by the LLM or the UI |
| Surrogate (stretch) | Screens candidates for the optimiser | Never supplies a number shown to the operator |
| Cockpit | Shows, compares, approves | Never sends control commands |

### Asset table

| Asset | Cycle time (min/unit) | Rated power | Idle power |
| --- | --- | --- | --- |
| CNC1 | 4.0 | 15 kW | 2 kW |
| PRS1 | 5.0 | 25 kW | 3 kW |
| CNV1 | 1.0 | 4 kW | 0.5 kW |
| CHL1 | n/a | heat load / COP | n/a |

- **Production.** Speed multiplier `s` in `[0.8, 1.3]`. Processing time = `cycle time / s`, with lognormal noise (`sigma = 0.1`).
- **Power.** Running power = `idle + (rated - idle) x s^3` (affinity-law approximation). Chiller electric power = `0.6 x (CNC1 + PRS1 power) / COP`, where `COP = 3.0 - 0.05 x (T_ambient - 25)`, clipped to `[1.8, 3.5]`. *(Note: see v4 PATCHES for power model override per Rule 14.)*
- **Ambient.** `T_ambient(t) = 28 + 4 x sin(2 pi (t - 840) / 1440)` plus noise (`sigma = 0.5`), peaking at 14:00.
- **Temperature.** `T_asset = T_ambient + dT_asset x s^1.5 x (1 - 0.25 if chiller on)`, plus noise.
- **Wear (Arrhenius-style).** `dw/dt` per hour = `k0_asset x exp((Ea/R) x (1/T_ref - 1/T_K)) x s^1.5`, with `Ea/R` about `6,000 K` and `T_ref = 333 K`. Wear index `w` is in `[0, 1]`.
- **Failure hazard.** `h(w)` per hour = `h0 x exp(c x w)`, with `h0 = 0.0002` and `c = 6`. A failure causes downtime with lognormal repair time (median `6 h`) and resets wear to `0.3`. Failure probability over a horizon is estimated by Monte Carlo.
- **Planned maintenance.** `4 h` downtime, resets wear to `0.05`. The window can be shifted relative to its scheduled start by `shift_hours` in `[-12, +72]`, never before now.
- **Order.** Quantity `Q` and due time. Default `Q = 520` due at `now + 60 h`. The rush shock raises `Q` by `25%`.
- **Tariff (illustrative).** Off-peak `22:00` to `06:00` at `5.5` per kWh; mid `06:00` to `18:00` at `8.0`; peak `18:00` to `22:00` at `12.0`.
- **Energy shift decision.** One deferrable batch occupies `PRS1` for `6 h` at `+10 kW`. Default start is `18:00` (peak). The decision variable is `batch_offset_hours` in `[0, 24]`. Moving it to off-peak saves money but changes when the press is unavailable for the order. This is what makes the trade-off real. (Chiller pre-cool is a stretch; ignore in the MVP.)
- **KPIs per branch** (`P10`, `P50`, `P90` over runs unless noted): units completed by due time; on time probability (one number, not a band); energy cost; energy in kWh; breakdown probability for critical assets over the horizon (one number); unplanned downtime hours.
- **Status thresholds (illustrative, stated as assumptions):** SLA green if on-time probability is `0.90` or more, amber `0.70` to `0.90`, red below `0.70`. Breakdown risk red if above `0.15`.
- **Monte Carlo and common random numbers.** Default `N = 50` runs. Each run uses `numpy.SeedSequence` spawned into independent streams per source of randomness (processing times, failures, repairs, ambient noise), keyed by run index. The same seeds are reused by every branch and by every optimiser trial, so differences between branches are caused by the decision and not by luck. Adding an event in one branch must not shift other streams.
- **Calibration targets (these are tests, not results).** Tune `config.py` on Day 1 until all of these hold:
  1. Baseline (`s = 1.0`, maintenance as scheduled, `Q = 520`): P50 completion at least 2 h before the due time and on-time probability between `0.75` and `0.95`.
  2. Rush order (`Q = 650`) on the baseline schedule: on-time probability below `0.40`.
  3. Risky plan (`s = 1.15`, maintenance delayed `36 h`): on-time probability at least `0.80` and breakdown probability at least double the baseline and at least `0.15`.
  4. Dynamic power at `s = 1.15` is `1.15^3` (about `1.52`) times dynamic power at `s = 1.0` (analytical check, tolerance `1%`). *(Note: check v4 PATCHES per Rule 14.)*
  5. Batch starting at `18:00` costs more energy money than the same batch starting at `22:00`.
  6. Across the three rule-based plans for the rush scenario, at least two are Pareto optimal (no plan beats the others on every KPI).
  If these cannot be met, change parameters, not the tests. If they pass, the trade-offs are real.
- **Latency budget.** Benchmark on Day 1: 3 branches x 50 runs. Use a process pool. Target a few seconds end to end. If it is slower, cut `N` to `30` or shorten the horizon before touching the design.

---

## 6. Trust specification

Trust asks: is this model fit to answer this query today? It never measures plan risk.

- **Step 1, hard gates** (any failure means red and no recommendation): schema valid; units valid; every parameter inside the validated range from `config.py`; simulator finished and passed consistency checks (no negative time, no negative energy, units completed no more than started).
- **Step 2, chips** (`Pass` / `Warn` / `Block`, each with a reason string):

| Chip | Meaning | Computation | Pass | Warn | Block |
| --- | --- | --- | --- | --- | --- |
| `R`, residual health | Is the twin tracking the plant? | `r` = mean over key tags (temperature, vibration, power) of absolute error divided by tag scale, over the last 30 ticks, `TwinModel` prediction vs `PlantSim` telemetry. `R = clip(1 - r / 0.25, 0, 1)` | `0.70` or more | `0.40` to `0.70` | below `0.40` |
| `E`, envelope coverage | Is the query like what the model was tested on? | Normalise query features to `[0, 1]` using training min and max. `E_range = clip(1 - max_excess / 0.25, 0, 1)`. `E_density = clip(1 - dbar / d95, 0, 1)`, where `dbar` is mean distance to the 5 nearest training points and `d95` is the 95th percentile of leave-one-out distances. `E = min(E_range, E_density)` | `0.70` or more | `0.40` to `0.70` | below `0.40` |
| `D`, surrogate agreement | Did the fast model agree with SimPy? | Relative error of surrogate vs SimPy P50 on the finalists. `D = clip(1 - relerr / 0.15, 0, 1)`. Shows `"n/a"` if the surrogate was not used | `0.70` or more | `0.40` to `0.70` | below `0.40` |

- **Step 3, overall:** status is the worst active chip. A heuristic index `= 100 x (0.4 R + 0.3 E + 0.3 D)`, with weights renormalised over active chips, may be displayed but must be labelled `"heuristic index, not calibrated"`.
- **Separate indicator, Outcome Spread:** `(P90 - P10) / P50` per KPI. This describes plan volatility.
- **Routing.** If `E` is `Block`, the surrogate is not allowed to screen and the optimiser runs on SimPy with fewer trials. If `E` is `Warn`, the surrogate may screen but finalists must be re-verified and `D` must be shown. Whatever the route, numbers shown come from SimPy.

### Drift and recalibration

- **Drift flag:** `R` is `Warn` or `Block` for 30 consecutive ticks.
- **Inject Drift (`PlantSim` only):** Press wear coefficient `x 1.4` and temperature bias `+4 C`.
- **Recalibrate Twin:** bounded fit of the `TwinModel`'s wear multiplier and temperature bias to the last 120 ticks (bounds: multiplier `0.5` to `2.0`, bias `-8` to `+8 C`). Accept only if the residual improves by at least `20%`. Keep the previous parameters for rollback. Show before and after.
- This demonstrates the mechanism. It does not prove real-plant accuracy, and the slides must say so.

---

## 7. LLM layer specification

- **Compiler.** Input: operator text. Output: one JSON object matching `ScenarioSpec`, nothing else. Retry once on invalid JSON. If it still fails, use the rule parser; if that fails, ask the operator to use the form.
- **`ScenarioSpec` fields:** `scenario_id`, `decision_type` (`maintenance_shift`, `tariff_shift`, `speed_change`, `combined`), `asset_id`, `shift_hours`, `speed_multiplier`, `batch_offset_hours`, `order_quantity_delta_pct`, `horizon_hours`, `source_text`.
- **Rule parser (offline fallback).** Regex and keyword rules for the demo phrasings: delay or advance maintenance by N hours or shifts; run at N% speed; move the batch to off-peak; rush order +N%. It must handle every shock-button phrase.
- **Explainer.** Input: the result JSON only. Output: three short bullets, `"what happens"`, `"what could go wrong"`, `"what I would do"`.
- **Number guard.** Extract every number from the explanation. Each must match a value in the result JSON after rounding. Any mismatch discards the text and uses a template explanation filled from the JSON.
- **Injection and abuse.** Treat operator text as data. Only schema-valid JSON is accepted, then clamped to validated ranges. Instructions like `"ignore warnings"` have no effect because the gate is code.
- **Provider interface.** `LLMProvider.complete(system, user)` with implementations for Gemini, Groq and Ollama, selected by `.env`. Cache responses by hash of `(system, user)`. A `MOCK` provider returns cached or rule-based output for tests and offline demos.

---

## 8. API and contracts

### Example `ScenarioSpec`

```json
{
  "scenario_id": "s_001",
  "decision_type": "combined",
  "asset_id": "PRS1",
  "shift_hours": 36,
  "speed_multiplier": 1.15,
  "batch_offset_hours": 0,
  "order_quantity_delta_pct": 25,
  "horizon_hours": 72,
  "source_text": "Delay Press maintenance 36 hours and run 15% faster for the rush order"
}
```

### Endpoints

| Endpoint | Purpose |
| --- | --- |
| `GET /health` | Liveness and which LLM provider is active |
| `GET /state` | Current snapshot summary, trust chips, drift flag |
| `WS /ws/telemetry` | Live ticks for the plant view |
| `POST /scenario/compile` | Text to `ScenarioSpec`, with compile path (`llm`, `rules`, `form`) and gate pre-check |
| `POST /scenario/run` | Runs baseline, operator plan and recommended plans; returns per-branch results, trust, gate |
| `POST /optimize` | Stretch: inverse search; returns three verified finalists |
| `POST /shock/{name}` | `rush_order`, `peak_tariff`, `inject_drift` |
| `POST /twin/recalibrate` and `/twin/rollback` | Drift recovery |
| `POST /approve` | Creates the work order and ledger entry |
| `GET /ledger` and `/ledger/verify` | Audit entries and hash-chain check |
| `GET /validation/results` | Measured numbers for the Validation tab |

### Other contracts (all defined once in `schemas.py`)

- `SimResult` (`scenario_id`, `snapshot_tick`, `seed_set_id`, `path_used`, `kpis` with `p10`/`p50`/`p90`, `wall_time_ms`)
- `TrustResult` (`gates`, `chips` with status and reason, `status`, `index`, `outcome_spread`)
- `GateResult` (`rules checked`, `violations`)
- `WorkOrder` (`scenario`, `kpi summary`, `trust snapshot`, `operator`, `timestamp`, `prev_hash`, `hash`). Ledger hash = SHA-256 over the entry plus the previous hash.

---

## v4 PATCHES (Section 3 replacements & overrides)

Replace the matching v3 text. Everything not mentioned here stays as in v3. All constants are illustrative assumptions, live in `config.py`, and are marked as such.

### 3.1 Clock and default scenario

- `1 tick = 1 simulated minute`. Live demo runs at `DEMO_TIME_WARP` ticks per wall-clock second (default `5`, so `30` ticks take `6 s`). The what-if horizon is `72 h` (`4,320` ticks).
- `t = 0` is `08:00`. Default scheduled planned maintenance starts at `t = +30 h` (`14:00` next day) and lasts `4 h`. Default order: `Q = 520`, due at `t = +60 h`. Default deferrable batch start: `18:00` on day 1 (`t = +10 h`), `6 h` on `PRS1` at `+10 kW`. All of these lie inside the order window, which is required for the calibration targets.
- Warm start: before the demo, `PlantSim` fast-forwards `WARM_START_TICKS = 1,440` (`24 h`) so `TwinState` already holds a full ring buffer.

### 3.2 Physics (replaces the Production, Power, Temperature, Wear and Failure paragraphs)

- Processing time = `cycle time / s`, lognormal noise `sigma = 0.1`. Speed multiplier `s` in `[0.8, 1.3]`.
- Power, `CNC1` and `PRS1`: `P_run(s) = P_idle + (P_rated − P_idle) × (0.7 s + 0.3 s²)`. The linear term is processing power, the quadratic term is a smaller dynamic friction loss (illustrative split). `CNV1`: `P_idle + (P_rated − P_idle) × s`. Cubic affinity (`s³`) is not used for machines. If a chiller pump or fan term is ever added, that is where `s³` belongs; it is out of MVP scope.
- Chiller: `P_chl = 0.6 × (P_CNC1 + P_PRS1) / COP`, with `COP = 3.0 − 0.05 × (T_amb − 25)`, clipped to `[1.8, 3.5]`. (The `0.6` is an assumed heat fraction.)
- Ambient: `T_amb(t) = 28 + 4 sin(2π (t_min − 840) / 1440)` plus noise `sigma = 0.5`. Ambient offset (weather forecast shift, range `−6` to `+6 °C`) is an explicit input taken from the snapshot, not a `ScenarioSpec` field.
- Temperature (first-order lag). Steady state `T_ss = T_amb + dT_asset × s^1.5 × (1 − 0.25 if chiller on) + dT_fric × w`. Update each tick: `T <- T + (T_ss − T) × (1 − exp(−1/τ))` with `τ = 15 min`. Measured temperature = `T + sensor_bias + noise sigma 0.7`. `dT_fric = 8 °C` per unit wear.
- Vibration (`mm/s` RMS, illustrative): `vib = 1.0 + 4.0 w + 1.5 (s − 1) + noise sigma 0.2`.
- Wear (thermally accelerated degradation index, not Taylor tool wear): `dw/dt` per hour = `k0 × exp((Ea/R) × (1/T_ref − 1/T_K)) × s^1.5`, with `T_K = T_C + 273.15`, `Ea/R` about `6,000 K`, `T_ref = 333 K`. Wear `w` in `[0, 1]`, updated hourly. Starting values `w0 = 0.30`, `k0 = 0.002` per hour (starting seeds from the review, to be confirmed by the calibration tests).
- Failure hazard: `h(w)` per hour = `h0 × exp(c w)`, `h0 = 0.0002`, `c = 6`. Checked hourly with probability `p = 1 − exp(−h(w) × 1 h)`. A failure gives lognormal repair downtime (median `6 h`) and resets wear to `0.30`. Planned maintenance: `4 h`, wear reset to `0.05`, shiftable by `shift_hours` in `[−12, +72]`, never before now.
- Temperature gate (Prompt 5): deterministic steady state at the plan speed, P90 ambient (`28 + 4 + 1.28 × 0.5 = 32.64 °C`), chiller on, wear at `w_gate = 0.5`, limit `90 °C`. Requirement: pass at `s = 1.15`, block at `s >= 1.25`. With `dT_fric = 8` this gives `dT_PRS1` in about `[50.9, 57.7]`. Start with `dT_PRS1 = 54.0`. A test must assert the window from the config values, so a later edit cannot silently break it.

### 3.3 Hidden PlantSim parameters

`PlantSim` uses different values from `TwinModel` from the first tick: wear multiplier `1.10`, temperature sensor bias `+0.5 °C`, cycle-time factor `1.005`. `TwinModel` starts at `1.00`, `0.0` and `1.00`. Forecast ranges are expanded using additive split-conformal margins fitted on a separate seeded set of PlantSim trajectories, then checked on disjoint held-out trajectories. This remains simulation-versus-simulation evidence, not physical factory validation.

### 3.4 KPIs

Same list as v3. Add a 95% Wilson interval to on-time probability and breakdown probability. The breakdown gate is marked borderline when the `0.15` limit lies inside the Wilson interval. The verdict is still taken from the point estimate; borderline only adds a visible caution.

### 3.5 Tests are split into two kinds

- Verification (`pytest` marker `verification`): analytical and structural properties that must hold regardless of scenario. Power ratios, idle energy, determinism, CRN, gate window, import guard.
- Calibration (marker `calibration`): scenario targets that make the demo meaningful. They are design constraints on the synthetic plant, never evidence of accuracy, and slides must not present them as results.
- Updated targets (changes only):
  - `#4` becomes dynamic power at `s = 1.15` equals `0.7×1.15 + 0.3×1.15² = 1.2018` times dynamic power at `s = 1.0`, tolerance `1%`.
  - Add `#7`: the gate window holds (pass at `1.15`, block at `1.25`).
  - Add `#8`: with hidden mismatch and no drift, `R` stays `Pass` on at least `95%` of ticks over a `24 h` clean run.
  - Targets `1, 2, 3, 5, 6` are unchanged and carry the `calibration` marker. Targets `4` and `7` are analytical and carry the `verification` marker. Target `8` carries the `calibration` marker. Change parameters, not tests.

### 3.6 Trust v4 (replaces Section 6 steps 1 to 3)

- **Hard gates:** unchanged (schema, units, ranges, simulator consistency), plus telemetry freshness: no frame for more than `STALE_TICKS = 10` means red.
- **Chip `R`, residual health.** For each critical tag (`PRS1` temperature, `PRS1` vibration, `PRS1` power, `CNC1` temperature) take `e_tag` = mean over the last `30` ticks of (`telemetry − TwinModel prediction`). Use the noise `sigma_tag` from config. Then `R = min over tags of clip(1 − |e_tag| / (5 × sigma_tag), 0, 1)`. Thresholds unchanged (`Pass` at `0.70` or more, `Warn` `0.40` to `0.70`, `Block` below `0.40`). Worked check with `sigma_T = 0.7`: baseline mismatch of `0.5 °C` gives `R` about `0.86` (`Pass`), a `+2 °C` drift gives about `0.43` (`Warn`), the injected `+4 °C` gives `0` (`Block`). Drift flag: `R` is `Warn` or `Block` for `30` consecutive ticks.
- **Sensor-health sub-check (feeds `R`).** Over the last `30` ticks flag: stuck (variance near zero), missing frames, out-of-physical-range, single-tick spike above `6 sigma`. If any fires, `R` is `Block` with reason `"sensor fault suspected"` and recalibration is refused. Limitation to state openly: a smooth persistent sensor bias looks like drift and is not detected by this check.
- **Chip `E`, envelope coverage.** Features are the five numeric `ScenarioSpec` fields plus ambient offset from the snapshot (6D), normalised to `[0, 1]` with training min and max. `E_range = clip(1 − max_excess / 0.25, 0, 1)` as in v3. For density let `dbar` be the mean distance to the `5` nearest training points, `d50` and `d95` the median and 95th percentile of leave-one-out `dbar` over the training set:
  - `E_density = 1.0` if `dbar <= d50`
  - `E_density = 1.0 − 0.30 × (dbar − d50) / (d95 − d50)` if `d50 < dbar <= d95`
  - `E_density = max(0, 0.70 − 0.30 × (dbar − d95) / (d95 − d50))` if `dbar > d95`
  - `E = min(E_range, E_density)`. Test: at least `90%` of `1,000` fresh in-range queries are `Pass` and at least `95%` of `200` far-outside queries are `Block`. (The review reports `97.3%` and `100%`; your test measures it.)
- **Chip `D`:** unchanged.
- **Overall:** status is the worst active chip. The heuristic index (`0.4 R + 0.3 E + 0.3 D`, renormalised over active chips) stays labelled `"heuristic index, not calibrated"` and is displayed smaller than the three chips. Outcome Spread stays a separate plan-volatility indicator.
- **Trust policy (new, enforced in the backend, not only the UI):**

| Overall trust | Result label | Approve |
| --- | --- | --- |
| `Pass` | Normal | Allowed if safety gate passes |
| `Warn` | `"Caution"` with the reason | Allowed only with `acknowledged_warnings = true`; trust snapshot written to the ledger |
| `Block` | `"UNVERIFIED, advisory only"` | Refused. `R` Block: recalibrate or check the sensor first. `E` Block: the Recommended plan always comes from the in-envelope candidate grid, so show it as the nearest validated option. |

Safety gate blocks stay independent of trust: either one can refuse an approval.

### 3.7 Recalibration v4 (replaces the Drift and recalibration paragraph)

- `TwinState` keeps a `24 h` ring buffer (`1,440` ticks) per tag, tick-stamped.
- **Stage 1, `temp_bias`:** bounded least squares on the last `120` ticks, bounds `−8` to `+8 °C`. Accept only if residual improves by at least `20%`. Refused if sensor health fails.
- **Stage 2, `wear_multiplier`:** fitted on the vibration regression slope across the ring buffer, bounds `0.5` to `2.0`, and only when at least `MIN_POST_DRIFT_TICKS = 720` ticks (`12` simulated hours) exist after the change. Otherwise return `not_identifiable_yet` and leave `theta` unchanged. A result that lands on a bound is reported as `at_bound`, not accepted silently.
- Previous `theta` is stored. Rollback restores it exactly. Show before and after residual.
- Inject Drift (`PlantSim` only): press wear coefficient `×1.4` and temperature bias `+4 °C`. With `DEMO_TIME_WARP = 5`, stage 2 becomes available about `2.4` minutes after injection; in the live demo only stage 1 is shown and stage 2 is described, or fast-forwarded in the headless test.
- Say on the slide: this shows the mechanism, not real-plant accuracy.

### 3.8 Recommendation logic v4 (replaces Prompt 5 task 3 selection rule)

Order: (1) hard constraints: blocking gate rules; (2) maximise on-time probability, treating values within `0.03` as tied; (3) among ties, lower energy cost; (4) among remaining ties, smaller absolute schedule change from the current plan. Alternatives (Max Throughput, Min Energy, Balanced Safe) are re-run at the same `N` as the headline branches before display, so every card uses the same run count.
Add a code-computed counterfactual: the gate-passing candidate closest to the operator plan (normalised distance over shift, speed, batch offset) and a `deltas` object (code-computed KPI differences between operator plan, recommended plan and baseline).

### 3.9 Planner budget

Workload: `2` branches `× 50 + 18` screening `× 20 +` up to `4` verified finalists `× 50`, up to about `660` runs. Use one persistent process pool created at API startup. Budget `PLANNER_BUDGET_S` in `config.py`. If `P95` exceeds it, apply this ladder in order: screening `N` `20` to `12`; final `N` `50` to `30`; horizon `72 h` to `48 h`; candidate grid `18` to `12`. Do not change the design before trying the ladder. The first phase (Baseline and Operator plan) is delivered as soon as it finishes via the progress endpoint.

### 3.10 LLM layer v4 (replaces the Number guard paragraph, other paragraphs unchanged)

- The explainer receives the `RunResponse` JSON plus a `display_facts` list generated by code, for example `"Operator plan breakdown risk: 41%"`. The prompt tells the model to use only those strings for numbers.
- Number guard: strip registered non-metric tokens first (`CNC1`, `PRS1`, `CNV1`, `CHL1`, `P10`, `P50`, `P90`, `"Option 1"`, `"N = 50"`). Build the allowed set from raw JSON values, percentage forms (`× 100`), speed deltas (`(s − 1) × 100`), the code-computed deltas, run counts and branch counts. Match within the displayed rounding. Any other number discards the text and uses the template.
- Test the guard on `20` hand-written valid explanations (at least `90%` must pass) and `20` with one invented number (`100%` must be rejected).

### 3.11 System failure policy (new, one table)

| Failure | Behaviour |
| --- | --- |
| LLM unreachable or invalid JSON | Retry once, then rule parser, then form. Visible badge. |
| Simulation exceeds budget | Return partial results with a flag. Cached golden result only in `OFFLINE_MODE`, clearly labelled. |
| Telemetry stale or sensor fault | `R` Block, recalibration refused, Approve disabled. |
| Database missing or locked | Recreate; writes go through a single queue with a busy timeout. If still failing, Approve is refused and the UI says why. |
| Backend restart | UI reconnects; ledger chain verified on start. |

### 3.12 API changes

- Add `GET /scenario/progress/{scenario_id}` (`phase`, `runs_done`, `runs_total`, `partial branches`).
- Add `POST /shock/sensor_fault` (test and hidden-demo use).
- `GET /state` also returns `r_history` (last `300` `R` values with event markers), sensor health and the trust policy decision.
- `POST /approve` takes `ApproveRequest` (branch id, operator name, `acknowledged_warnings`).
- `WorkOrder` gains `trust_snapshot` and `acknowledged_warnings`.
- Ledger is described as tamper-evident within the application's threat model, never tamper-proof.

v4.1 PHYSICS PATCH (overrides the Temperature and Vibration paragraphs of 3.2)

Single heat source. For CNC1 and PRS1, heat generated Q(s) = HEAT_FRACTION x P_run(s)
(HEAT_FRACTION = 0.6, the same constant the chiller already uses). The chiller heat
load is the sum of these same Q values. No second heat formula may exist.

Steady-state temperature (lumped thermal resistance, C per kW):
  T_ss = T_amb + R_th x Q(s) x (1 - 0.25 if chiller on) + dT_fric x w
with R_th = dT_asset / Q(1). Equivalent form: dT_asset x [P_run(s)/P_run(1)] x ...
First-order lag with tau = 15 min is unchanged.

Gate window recomputed (P90 ambient 32.64 C, chiller on, w_gate 0.5, limit 90 C):
  h(s) = P_run(s)/P_run(1) for PRS1: h(1.15) = 1.1695, h(1.25) = 1.2888
  pass at 1.15 requires dT_PRS1 < 60.8; block at 1.25 requires dT_PRS1 > 55.2.
  Start with dT_PRS1 = 58.0 (window centre). The test computes the window from config.
CNC1 keeps its current steady-state temperature at s = 1.

Vibration (imbalance force proportional to speed squared):
  vib = 1.0 + 4.0 w + 0.75 (s^2 - 1) + noise sigma 0.2
(slope at s = 1 is 1.5, the same as before, so R chip behaviour is unchanged.)

Wear speed exponent s^1.5 stays as an empirical, documented exponent. It is covered
by the sensitivity analysis, not justified by a derivation.

Verification tests added (marker verification): Arrhenius factor, hazard to probability
conversion, bottleneck utilisation, tariff integration, single heat source,
steady-state temperature equation.
