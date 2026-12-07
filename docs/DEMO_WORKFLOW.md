# TwinPilot Judge Walkthrough

## The problem

A production operator may need to respond to a rush order, a maintenance change, or a higher energy tariff. Each choice affects delivery, press-failure risk, and energy cost. A single recommendation without a visible comparison is difficult to trust and explain.

## The MVP response

TwinPilot starts from a simulated live cell, forks a common state into plan alternatives, estimates their outcomes with seeded Monte Carlo simulation, checks hard safety rules and model health, then shows a recommended option with a short reason. It records the action in a local hash-chain ledger.

## Four-minute walkthrough

### 1. Start with the cell — 30 seconds

Show the live cell view and point to the cutter, press, belt, and cooler. Explain that the readings advance in a simulated twin. The internal asset IDs remain CNC1, PRS1, CNV1, and CHL1. Switch to 3D if the browser supports WebGL; the view rotates automatically.

**Judge takeaway:** the recommendation is tied to an understandable production process.

### 2. Compare a feasible change — 45 seconds

Choose **Compare with a slower plan**. The example applies 30% press wear, a 48-hour deadline, and peak tariff before comparing a slower requested schedule and a 50% larger order against the recommendation. Explain the units, press risk, and energy figures; do not promise fixed numbers because the starting live snapshot advances.

**Judge takeaway:** all compared options share the same request and starting snapshot, and the recommendation uses the same safety checks.

### 3. Show the input guard — 30 seconds

Choose **Guard: reject 250% speed**. TwinPilot explains that the request exceeds its validated speed range and does not simulate it. Explain that the LLM cannot override schema validation or safety checks.

**Judge takeaway:** unsupported or out-of-range requests do not receive fabricated results.

### 4. Show a risk lockout — 45 seconds

Choose **Risk test: high-wear lockout**. The example applies 95% press wear, a 48-hour deadline, and peak tariff, then requests maintenance 72 hours later and 130% speed. Explain that a high-output plan can still be blocked when simulated press risk exceeds the hard limit. If time permits, use the Scenario Simulator dock to inject drift or a sensor fault and show how model-health checks affect approval.

**Judge takeaway:** the product can communicate uncertainty and stop an unsafe approval path.

### 5. Close with evidence — 30 seconds

Open **Audit Ledger**, review the human-readable action summary, and select **Verify**. Then open **Validation** and show the current forecast-range result: 86.45% pooled and 84.17% for the single-run check, against the 80% demo goal.

Explain that the score comes from simulated data only. The ranges were calibrated on a separate 1,500-trajectory set and checked on a 1,500-trajectory holdout; it does not demonstrate physical factory accuracy.

**Judge takeaway:** decisions are traceable, and the performance claim has a stated test method and limitation.

## If the demo runs offline

Offline mode uses the built-in rule parser and local scenario examples. No LLM key is needed. A saved example may be shown if a plan run reaches its time budget; the UI labels it as saved example data, not a live calculation. Do not describe a saved example as a fresh simulation.

## Keep the explanation simple

- Say **delivery chance**, **press-failure risk**, and **energy cost**.
- Describe trust as the system's model and sensor checks.
- Describe the ledger as a tamper-evident record within the app's threat model, not as tamper-proof.
- Say **simulated factory** when explaining the validation number.
- Do not claim real equipment control, real factory accuracy, or production readiness.
