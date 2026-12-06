# TwinPilot Judge Walkthrough

## The problem

A production operator may need to respond to a rush order, a maintenance change, or a higher energy tariff. Each choice affects delivery, press-failure risk, and energy cost. A single recommendation without a visible comparison is difficult to trust and explain.

## The MVP response

TwinPilot starts from a simulated live cell, forks a common state into plan alternatives, estimates their outcomes with seeded Monte Carlo simulation, checks hard safety rules and model health, then shows a recommended option with a short reason. It records the action in a local hash-chain ledger.

## Four-minute walkthrough

### 1. Start with the cell — 30 seconds

Show the live cell view and point to the CNC, press, conveyor, and chiller. Explain that the readings advance in a simulated twin. Switch to 3D if the browser supports WebGL; the view rotates automatically.

**Judge takeaway:** the recommendation is tied to an understandable production process.

### 2. Set up a repeatable order — 30 seconds

Open the **Scenario Simulator** dock from the small control icon in the header. Set **Order due in** to 72h and apply the setup. In **Ask a what-if**, choose **Rush Order +25%** and compare the plans. Each option sees the same 650-unit order and due time, so the comparison stays fair and has enough time for the order to be achievable.

**Judge takeaway:** the demo uses an explicit, repeatable setup and compares every plan against the same demand and deadline.

### 3. Compare the decision — 90 seconds

In **Ask a what-if**, enter a simple machine change such as:

> Delay press maintenance 36 hours and run 15 percent faster.

Select **Compare plans**. Explain the three cards in plain language. If the recommendation has no meaningful difference for the selected order, use a machine-speed or maintenance change that the simulator supports:

- **Current plan:** the baseline response to the order.
- **Your plan:** the requested speed and maintenance change.
- **Recommended:** the plan selected after candidate checks.

Compare delivery chance, press-failure risk, and energy cost. Use **Details** only if a judge asks to see forecast ranges or additional metrics. The recommendation is selected by code from simulation results; the LLM does not choose it.

**Judge takeaway:** the interface makes trade-offs visible and keeps the operator's request distinct from the system's recommendation.

### 4. Show a safety response — 45 seconds

Open **Demo controls** and inject simulated drift or a sensor fault. The model-health status changes. When the result is unverified or blocked, point out that approval is disabled until the issue is addressed. Recalibration and rollback are simulation workflows, not commands to a real machine.

**Judge takeaway:** the product can communicate uncertainty and stop an unsafe approval path.

### 5. Close with evidence — 45 seconds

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
