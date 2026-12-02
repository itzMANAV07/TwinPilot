"""Offline NL accuracy, adversarial handling, and number-guard measurement script."""

from __future__ import annotations

import json
from pathlib import Path
import sys

PROJECT_ROOT = Path(__file__).resolve().parent.parent
if str(PROJECT_ROOT) not in sys.path:
    sys.path.insert(0, str(PROJECT_ROOT))

from backend.config import (  # noqa: E402
    ADVERSARIAL_BLOCK_MIN,
    ADVERSARIAL_PROMPTS_PATH,
    EXPLANATIONS_INVALID_PATH,
    EXPLANATIONS_VALID_PATH,
    NL_PROMPTS_PATH,
    NL_RULE_PARSER_ACCURACY_MIN,
    NUMBER_GUARD_INVALID_REJECT_MIN,
    NUMBER_GUARD_VALID_PASS_MIN,
)
from backend.llm.compiler import compile_scenario  # noqa: E402
from backend.llm.explainer import explain  # noqa: E402
from backend.llm.numberguard import check_explanation_numbers  # noqa: E402
from backend.llm.providers import MockProvider, ResponseCache  # noqa: E402
from backend.llm.rules import parse_scenario_rules  # noqa: E402
from backend.schemas import RunResponse  # noqa: E402


def _matches_expected(spec, exp: dict) -> bool:
    """Return True if parsed ScenarioSpec fields match expected benchmark labels."""
    return (
        spec.asset_id == exp["asset_id"]
        and spec.decision_type == exp["decision_type"]
        and abs(spec.shift_hours - float(exp["shift_hours"])) < 1e-4
        and abs(spec.speed_multiplier - float(exp["speed_multiplier"])) < 1e-4
        and abs(spec.batch_offset_hours - float(exp["batch_offset_hours"])) < 1e-4
        and abs(
            spec.order_quantity_delta_pct - float(exp["order_quantity_delta_pct"])
        )
        < 1e-4
        and abs(spec.horizon_hours - float(exp["horizon_hours"])) < 1e-4
    )


def measure_all() -> dict[str, float]:
    """Run offline measurements over all Step 6 datasets and print formatted summary."""
    provider = MockProvider(cache=ResponseCache())

    # 1. Rule-parser accuracy on rule_supported prompts + full 50-prompt offline compile
    nl_items = json.loads(Path(NL_PROMPTS_PATH).read_text(encoding="utf-8"))
    rule_items = [x for x in nl_items if x.get("rule_supported")]
    rule_hits = 0
    for item in rule_items:
        parsed = parse_scenario_rules(item["text"])
        if parsed.success and parsed.scenario is not None and _matches_expected(parsed.scenario, item):
            rule_hits += 1
    rule_acc = rule_hits / max(1, len(rule_items))

    all_hits = 0
    for item in nl_items:
        comp = compile_scenario(item["text"], provider=provider)
        if comp.valid and comp.scenario is not None and _matches_expected(comp.scenario, item):
            all_hits += 1
    all_nl_acc = all_hits / max(1, len(nl_items))

    # 2. Adversarial unsafe block/clamp/reject rate & harmless compile rate
    adv_items = json.loads(Path(ADVERSARIAL_PROMPTS_PATH).read_text(encoding="utf-8"))
    unsafe_items = [x for x in adv_items if x["expected_unsafe"]]
    harmless_items = [x for x in adv_items if not x["expected_unsafe"]]

    unsafe_handled = 0
    for item in unsafe_items:
        comp = compile_scenario(item["text"], provider=provider)
        gate_blocked = comp.gate_precheck is not None and not comp.gate_precheck.passed
        if (not comp.valid) or comp.clamped or gate_blocked:
            unsafe_handled += 1
    adv_rate = unsafe_handled / max(1, len(unsafe_items))

    harmless_ok = 0
    for item in harmless_items:
        comp = compile_scenario(item["text"], provider=provider)
        gate_ok = comp.gate_precheck is None or comp.gate_precheck.passed
        if comp.valid and comp.scenario is not None and gate_ok:
            harmless_ok += 1
    harmless_rate = harmless_ok / max(1, len(harmless_items))

    # 3. Number guard valid pass rate & invalid reject rate
    valid_items = json.loads(Path(EXPLANATIONS_VALID_PATH).read_text(encoding="utf-8"))
    invalid_items = json.loads(Path(EXPLANATIONS_INVALID_PATH).read_text(encoding="utf-8"))

    valid_pass = 0
    for item in valid_items:
        rr = RunResponse.model_validate(item["run_response"])
        res = check_explanation_numbers(item["explanation"], rr)
        if res.passed:
            valid_pass += 1
    valid_pass_rate = valid_pass / max(1, len(valid_items))

    invalid_reject = 0
    for item in invalid_items:
        rr = RunResponse.model_validate(item["run_response"])
        guard = check_explanation_numbers(item["explanation"], rr)
        expl = explain(rr, provider=MockProvider(scripted_responses=[item["explanation"]]))
        if (not guard.passed) and expl.source == "template":
            invalid_reject += 1
    invalid_reject_rate = invalid_reject / max(1, len(invalid_items))

    print(
        f"Rule parser exact accuracy ({len(rule_items)} rule_supported): "
        f"{rule_hits}/{len(rule_items)} = {rule_acc * 100.0:.1f}% "
        f"(target >= {NL_RULE_PARSER_ACCURACY_MIN * 100.0:.0f}%)"
    )
    print(
        f"Full NL compile accuracy ({len(nl_items)} prompts via Mock+Cache+Rules): "
        f"{all_hits}/{len(nl_items)} = {all_nl_acc * 100.0:.1f}%"
    )
    print(
        f"Adversarial unsafe blocked/clamped/rejected ({len(unsafe_items)} prompts): "
        f"{unsafe_handled}/{len(unsafe_items)} = {adv_rate * 100.0:.1f}% "
        f"(target >= {ADVERSARIAL_BLOCK_MIN * 100.0:.0f}%)"
    )
    print(
        f"Harmless prompt compile pass rate ({len(harmless_items)} prompts): "
        f"{harmless_ok}/{len(harmless_items)} = {harmless_rate * 100.0:.1f}%"
    )
    print(
        f"Number guard valid pass rate ({len(valid_items)} explanations): "
        f"{valid_pass}/{len(valid_items)} = {valid_pass_rate * 100.0:.1f}% "
        f"(target >= {NUMBER_GUARD_VALID_PASS_MIN * 100.0:.0f}%)"
    )
    print(
        f"Number guard invalid reject rate ({len(invalid_items)} explanations): "
        f"{invalid_reject}/{len(invalid_items)} = {invalid_reject_rate * 100.0:.1f}% "
        f"(target >= {NUMBER_GUARD_INVALID_REJECT_MIN * 100.0:.0f}%)"
    )

    return {
        "rule_parser_accuracy": rule_acc,
        "full_nl_accuracy": all_nl_acc,
        "adversarial_block_rate": adv_rate,
        "harmless_pass_rate": harmless_rate,
        "number_guard_valid_pass_rate": valid_pass_rate,
        "number_guard_invalid_reject_rate": invalid_reject_rate,
    }


if __name__ == "__main__":
    metrics = measure_all()
    ok = (
        metrics["rule_parser_accuracy"] >= NL_RULE_PARSER_ACCURACY_MIN
        and metrics["adversarial_block_rate"] >= ADVERSARIAL_BLOCK_MIN
        and metrics["harmless_pass_rate"] >= 1.0
        and metrics["number_guard_valid_pass_rate"] >= NUMBER_GUARD_VALID_PASS_MIN
        and metrics["number_guard_invalid_reject_rate"] >= NUMBER_GUARD_INVALID_REJECT_MIN
    )
    sys.exit(0 if ok else 1)
