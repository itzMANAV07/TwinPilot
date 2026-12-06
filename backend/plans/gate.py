"""Deterministic branch safety gate (pure code on SimResult + ScenarioSpec)."""

from __future__ import annotations

from backend.config import (
    ASSET_PRS1,
    BREAKDOWN_RED_MAX_PROB,
    SLA_AMBER_MIN_PROB,
    SLA_GREEN_MIN_PROB,
    SPEED_MAX,
    SPEED_MIN,
    TEMP_LIMIT_C,
)
from backend.schemas import GateResult, GateRuleCheck, GateStatus, ScenarioSpec, SimResult
from backend.sim.physics import compute_gate_steady_state_temp_c


def evaluate_safety_gate(
    scenario: ScenarioSpec, sim_result: SimResult
) -> GateResult:
    """Evaluate SPEC deterministic blocking and warning rules for a plan branch."""
    rules: list[GateRuleCheck] = []
    violations: list[str] = []
    borderline_rules: list[str] = []

    speed = float(scenario.speed_multiplier)

    # 1. Blocking rule: speed within [SPEED_MIN, SPEED_MAX]
    speed_ok = SPEED_MIN <= speed <= SPEED_MAX
    speed_msg = (
        f"PASS: speed_multiplier={speed:.2f} within [{SPEED_MIN:.2f}, {SPEED_MAX:.2f}]."
        if speed_ok
        else f"BLOCK: speed_multiplier={speed:.2f} outside [{SPEED_MIN:.2f}, {SPEED_MAX:.2f}]."
    )
    rules.append(
        GateRuleCheck(
            rule_id="speed_in_range",
            description="Plan speed multiplier must remain inside validated bounds.",
            passed=speed_ok,
            blocking=True,
            borderline=False,
            value=speed,
            threshold=SPEED_MAX if speed >= SPEED_MIN else SPEED_MIN,
            message=speed_msg,
        )
    )
    if not speed_ok:
        violations.append(f"speed_in_range: {speed_msg}")

    if scenario.reported_issue == "unusual_sound":
        precaution_ok = scenario.shift_hours <= -6.0 and speed <= 0.9
        precaution_msg = (
            "PASS: speed is reduced and maintenance is brought forward for inspection."
            if precaution_ok
            else "BLOCK: a reported unusual sound requires reduced speed and earlier maintenance before this plan can be approved."
        )
        rules.append(
            GateRuleCheck(
                rule_id="reported_symptom_precaution",
                description="Reported unusual sounds require reduced speed and earlier maintenance; the simulator cannot diagnose the sound.",
                passed=precaution_ok,
                blocking=True,
                value=float(scenario.speed_multiplier),
                threshold=0.9,
                message=precaution_msg,
            )
        )
        if not precaution_ok:
            violations.append(f"reported_symptom_precaution: {precaution_msg}")

    # 2. Blocking rule: deterministic steady-state PRS1 temp <= 90 C (P90 ambient 32.64 C, chiller on, w=0.5)
    t_ss_gate = compute_gate_steady_state_temp_c(speed, asset_id=ASSET_PRS1)
    temp_ok = t_ss_gate <= TEMP_LIMIT_C
    temp_msg = (
        f"PASS: deterministic PRS1 steady-state temp={t_ss_gate:.2f} C <= {TEMP_LIMIT_C:.1f} C."
        if temp_ok
        else f"BLOCK: deterministic PRS1 steady-state temp={t_ss_gate:.2f} C > {TEMP_LIMIT_C:.1f} C limit."
    )
    rules.append(
        GateRuleCheck(
            rule_id="prs1_steady_state_temp",
            description="Deterministic P90 steady-state PRS1 temperature must not exceed limit.",
            passed=temp_ok,
            blocking=True,
            borderline=False,
            value=float(t_ss_gate),
            threshold=TEMP_LIMIT_C,
            message=temp_msg,
        )
    )
    if not temp_ok:
        violations.append(f"prs1_steady_state_temp: {temp_msg}")

    # 3. Blocking rule: critical breakdown probability <= 0.15, borderline if Wilson CI straddles 0.15
    bd = sim_result.kpis.breakdown_probability
    bd_ok = bd.value <= BREAKDOWN_RED_MAX_PROB
    bd_borderline = bool(
        bd.wilson_low <= BREAKDOWN_RED_MAX_PROB <= bd.wilson_high
    )
    if bd_ok and bd_borderline:
        bd_msg = (
            f"PASS (BORDERLINE): breakdown_prob={bd.value:.3f} <= {BREAKDOWN_RED_MAX_PROB:.2f}, "
            f"Wilson CI [{bd.wilson_low:.3f}, {bd.wilson_high:.3f}] straddles {BREAKDOWN_RED_MAX_PROB:.2f}."
        )
    elif bd_ok:
        bd_msg = (
            f"PASS: breakdown_prob={bd.value:.3f} <= {BREAKDOWN_RED_MAX_PROB:.2f} "
            f"(CI [{bd.wilson_low:.3f}, {bd.wilson_high:.3f}])."
        )
    else:
        bd_msg = (
            f"BLOCK: breakdown_prob={bd.value:.3f} > {BREAKDOWN_RED_MAX_PROB:.2f} limit "
            f"(CI [{bd.wilson_low:.3f}, {bd.wilson_high:.3f}])."
        )
    rules.append(
        GateRuleCheck(
            rule_id="breakdown_risk",
            description="Horizon breakdown probability point estimate must not exceed 0.15.",
            passed=bd_ok,
            blocking=True,
            borderline=bd_borderline,
            value=float(bd.value),
            threshold=BREAKDOWN_RED_MAX_PROB,
            message=bd_msg,
        )
    )
    if bd_borderline:
        borderline_rules.append("breakdown_risk")
    if not bd_ok:
        violations.append(f"breakdown_risk: {bd_msg}")

    # 4. Warning rule (non-blocking): SLA status red when on_time_probability < 0.70
    ot = sim_result.kpis.on_time_probability
    sla_non_red = ot.value >= SLA_AMBER_MIN_PROB
    sla_borderline = bool(
        ot.wilson_low <= SLA_AMBER_MIN_PROB <= ot.wilson_high
    )
    if ot.value >= SLA_GREEN_MIN_PROB:
        sla_msg = (
            f"PASS (SLA green): on_time_prob={ot.value:.3f} >= {SLA_GREEN_MIN_PROB:.2f}."
        )
    elif sla_non_red:
        sla_msg = (
            f"WARN (SLA amber): on_time_prob={ot.value:.3f} in [{SLA_AMBER_MIN_PROB:.2f}, {SLA_GREEN_MIN_PROB:.2f})."
        )
    else:
        sla_msg = (
            f"WARN (SLA red, non-blocking): on_time_prob={ot.value:.3f} < {SLA_AMBER_MIN_PROB:.2f}."
        )
    rules.append(
        GateRuleCheck(
            rule_id="sla_on_time",
            description="SLA warning if on-time probability falls below 0.70 (non-blocking).",
            passed=sla_non_red,
            blocking=False,
            borderline=sla_borderline,
            value=float(ot.value),
            threshold=SLA_AMBER_MIN_PROB,
            message=sla_msg,
        )
    )
    if sla_borderline:
        borderline_rules.append("sla_on_time")

    passed = len(violations) == 0
    if not passed:
        status: GateStatus = "red"
    elif (not sla_non_red) or borderline_rules or (ot.value < SLA_GREEN_MIN_PROB):
        status = "amber"
    else:
        status = "green"

    return GateResult(
        passed=passed,
        status=status,
        rules_checked=rules,
        violations=violations,
        borderline_rules=borderline_rules,
    )
