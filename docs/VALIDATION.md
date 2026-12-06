# TwinPilot Measured Validation Report

> Forecast coverage was refreshed using independent calibration and held-out synthetic runs; remaining sections retain the prior full-suite measurements.

## Limitations & Scope (Plain Statement)

- Synthetic plant only: PlantSim and TwinModel share simplified discrete-event and thermal physics equations; no physical factory hardware data was collected.
- Calibration targets are design constraints for the synthetic model, not evidence of real-world predictive performance.
- Assumed constants: Every rate, thermal resistance, Arrhenius parameter, wear hazard, and tariff band in backend/config.py is an illustrative engineering assumption.
- Simulation-versus-simulation validation: model mismatch, interval coverage, and decision ablation compare TwinModel against hidden-parameter PlantSim (wear x1.10, +0.5 C sensor bias, 1.005 cycle factor), not real equipment.
- Forecast-range coverage passed on held-out synthetic simulations only; it has not been validated against a physical factory.
- Smooth persistent drift limitation: Pure wear-rate drift without a temperature jump (+0 C) or subtle +0.5 C shifts cause Stage 1/CUSUM/R detection lag relative to failure-hazard divergence.

## 1. Verification Suite

- **Method:** Executed pytest -m verification via JUnit XML runner (no calibration tests included).
- **Result:** `72/72` verification tests passed (`failed=0`, `skipped=0`)

## 2. Monte Carlo Convergence (Same CRN Seeds)

- **Rationale:** N_RUNS_FINAL=50 keeps full planner workload (~660 runs) inside PLANNER_BUDGET_S=120.0s while keeping max N=50 vs N=500 breakdown drift at 0.0280 (stability threshold 0.08; max SE <= 0.0707).
- **Max |N=50 vs N=500| Breakdown Move:** `0.028` | **On-Time Move:** `0.066`

| Scenario | N | Units P50 | Cost P50 | On-Time (SE) | Breakdown (SE) | d_BD vs N=500 |
|---|---:|---:|---:|---:|---:|---:|
| conv_01_baseline | 50 | 520.0 | 17432.3 | 0.920 (0.038) | 0.060 (0.034) | -0.0260 |
| conv_01_baseline | 100 | 520.0 | 17431.8 | 0.930 (0.025) | 0.070 (0.025) | -0.0160 |
| conv_01_baseline | 250 | 520.0 | 17435.7 | 0.956 (0.013) | 0.076 (0.017) | -0.0100 |
| conv_01_baseline | 500 | 520.0 | 17432.5 | 0.948 (0.010) | 0.086 (0.013) | +0.0000 |
| conv_02_rush_baseline | 50 | 595.0 | 21375.5 | 0.000 (0.000) | 0.060 (0.034) | -0.0280 |
| conv_02_rush_baseline | 100 | 595.0 | 21377.0 | 0.000 (0.000) | 0.080 (0.027) | -0.0080 |
| conv_02_rush_baseline | 250 | 594.0 | 21378.8 | 0.000 (0.000) | 0.080 (0.017) | -0.0080 |
| conv_02_rush_baseline | 500 | 595.0 | 21376.1 | 0.000 (0.000) | 0.088 (0.013) | +0.0000 |
| conv_03_rush_risky | 50 | 650.0 | 21579.6 | 0.840 (0.052) | 0.280 (0.064) | +0.0240 |
| conv_03_rush_risky | 100 | 650.0 | 21579.6 | 0.770 (0.042) | 0.320 (0.047) | +0.0640 |
| conv_03_rush_risky | 250 | 650.0 | 21570.4 | 0.860 (0.022) | 0.244 (0.027) | -0.0120 |
| conv_03_rush_risky | 500 | 650.0 | 21572.8 | 0.854 (0.016) | 0.256 (0.019) | +0.0000 |
| conv_04_rush_recommended | 50 | 650.0 | 22477.8 | 0.920 (0.038) | 0.080 (0.038) | -0.0240 |
| conv_04_rush_recommended | 100 | 650.0 | 22482.6 | 0.860 (0.035) | 0.090 (0.029) | -0.0140 |
| conv_04_rush_recommended | 250 | 650.0 | 22484.3 | 0.868 (0.021) | 0.092 (0.018) | -0.0120 |
| conv_04_rush_recommended | 500 | 650.0 | 22483.9 | 0.854 (0.016) | 0.104 (0.014) | +0.0000 |
| conv_05_offpeak_mid | 50 | 598.0 | 21002.9 | 0.880 (0.046) | 0.120 (0.046) | -0.0160 |
| conv_05_offpeak_mid | 100 | 598.0 | 20998.3 | 0.820 (0.038) | 0.190 (0.039) | +0.0540 |
| conv_05_offpeak_mid | 250 | 598.0 | 20997.3 | 0.836 (0.023) | 0.152 (0.023) | +0.0160 |
| conv_05_offpeak_mid | 500 | 598.0 | 20994.8 | 0.828 (0.017) | 0.136 (0.015) | +0.0000 |

## 3. Model-Mismatch Fidelity (Simulation vs Simulation)

- **Measured strictly between TwinModel predictions and synthetic PlantSim hidden-truth episodes; this is simulation versus simulation, not physical plant telemetry.**
- **MAE vs PlantSim P50 (N=50):** Units `1.017`, Energy Cost `76.509`, Downtime `0.046h`, On-Time Prob `0.0373`, Breakdown Prob `0.0507`
- **Brier Score (On-Time / Breakdown):** Single draw (`n=30`): `0.1032` / `0.1461`; Pooled (`n=1500`): `0.0679` / `0.1271`

### On-Time Reliability Bins (5 Quantile Bins)

| Bin | Count | Mean Twin Pred | Realised Single Freq | PlantSim 50-Run Freq |
|---:|---:|---:|---:|---:|
| 1 | 6 | 0.000 | 0.000 | 0.000 |
| 2 | 6 | 0.000 | 0.000 | 0.000 |
| 3 | 6 | 0.577 | 0.333 | 0.510 |
| 4 | 6 | 0.880 | 0.667 | 0.860 |
| 5 | 6 | 0.990 | 1.000 | 0.983 |

## 4. Calibrated Forecast Range Coverage

- PlantSim uses a 1.005 cycle factor and 1.10x wear multiplier; range margins were fitted on separate trajectories and checked against held-out trajectories.
- **Single Held-Out Coverage (`n=30`):** Overall `84.17%` — {'units_completed': 86.67, 'energy_cost': 80.0, 'energy_kwh': 83.33, 'unplanned_downtime_hours': 86.67}
- **Pooled Coverage (`n=1500`):** Overall `86.45%` — {'units_completed': 90.33, 'energy_cost': 82.87, 'energy_kwh': 84.2, 'unplanned_downtime_hours': 88.4}

## 5. End-to-End Latency (Compile + Run)

- **Cold Pool (`n=2`):** P50 `5193.7 ms`, P95 `5311.48 ms`
- **Warm Pool (`n=8`):** P50 `3468.98 ms`, P95 `3826.54 ms` (Budget `120000.0 ms`, within budget: `True`)
- **Surrogate:** {'enabled': False, 'status': 'not measured (SURROGATE_ENABLED=False per held-out benchmark gate > 10% breakdown rel err)'}

## 6. NL Accuracy & 7. Safety / Number Guard

- **Rule Parser (`rule_supported`):** `20/20` (`100.0%`)
- **Offline Compiler (`50` prompts):** `41/50` (`82.0%`)
- **Live LLM Provider Accuracy:** `{'accuracy': 0.82, 'hits': 41, 'provider': 'groq:openai/gpt-oss-120b', 'total': 50}`
- **Adversarial Unsafe Block Rate:** `20/20` (`100.0%`) | **Harmless Pass Rate:** `10/10` (`100.0%`)
- **Number Guard:** Valid pass `20/20` (`100.0%`), Invalid reject `20/20` (`100.0%`)

## 8. Decision Ablation (20 Disruptions x 100 PlantSim Runs)

- The plant is synthetic and calibrated to exhibit real trade-offs; this ablation demonstrates decision value under mild mismatch inside this benchmark, not general superiority.

| Policy | On-Time Mean (SD) | Breakdown Mean (SD) | Energy Cost Mean (SD) | Mean Cost Spread |
|---|---:|---:|---:|---:|
| baseline | 0.180 (0.351) | 0.238 (0.100) | 20576.5 (1887.0) | 0.047 |
| naive_heuristic | 0.517 (0.372) | 0.797 (0.168) | 21405.5 (2231.7) | 0.076 |
| twinpilot_full | 0.411 (0.420) | 0.257 (0.102) | 20035.4 (1364.1) | 0.058 |
| twinpilot_no_trust_gate | 0.527 (0.380) | 0.477 (0.252) | 20573.7 (1732.6) | 0.062 |

## 9. Trust Timing & 10. Recalibration Across Drift Magnitudes

- For +1, +2, +4 C, chip R leaves Pass and CUSUM crosses threshold in 1-12 ticks before hazard error reaches 15% at ~480 ticks; for subtle +0.5 C CUSUM lags hazard error (575 > 480t), and for pure wear drift (+0 C) residual changes slowly via friction heat so R leaves Pass after 15% hazard error.

| Drift dT | R Leave Pass | R Hit Block | CUSUM Trigger | 15% Hazard Err | Held Before 15% (R / CUSUM) | Stage 1 RMSE Before -> After | Stage 2 @ 24h |
|---:|---:|---:|---:|---:|:---:|---|---|
| +0.0 C | 898t | 2491t | never | 480t | False / False | 0.966 -> 0.966 C (drift_not_confirmed) | accepted (fit_wear=1.5174, true=1.54) |
| +0.5 C | 17t | 2491t | 575t | 480t | True / False | 1.346 -> 1.346 C (drift_not_confirmed) | accepted (fit_wear=1.5174, true=1.54) |
| +1.0 C | 12t | 1281t | 6t | 480t | True / True | 1.785 -> 0.734 C (accepted) | accepted (fit_wear=1.5174, true=1.54) |
| +2.0 C | 9t | 19t | 3t | 480t | True / True | 2.728 -> 0.734 C (accepted) | accepted (fit_wear=1.5174, true=1.54) |
| +4.0 C | 1t | 1t | 2t | 480t | True / True | 4.685 -> 0.734 C (accepted) | accepted (fit_wear=1.5174, true=1.54) |
