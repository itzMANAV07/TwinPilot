"""Offline verification tests for Step 6 LLM layer: providers, cache, rules, compiler, explainer, number guard."""

from __future__ import annotations

import ast
import json
from pathlib import Path

import pytest

from backend.config import (
    ADVERSARIAL_BLOCK_MIN,
    ADVERSARIAL_PROMPTS_PATH,
    ASSET_PRS1,
    EXPLANATIONS_INVALID_PATH,
    EXPLANATIONS_VALID_PATH,
    NL_PROMPTS_PATH,
    NL_RULE_PARSER_ACCURACY_MIN,
    NUMBER_GUARD_INVALID_REJECT_MIN,
    NUMBER_GUARD_VALID_PASS_MIN,
)
from backend.llm.compiler import compile_scenario, extract_first_json_object
from backend.llm.explainer import build_template_explanation, explain
from backend.llm.numberguard import check_explanation_numbers, strip_non_metric_tokens
from backend.llm.providers import (
    GeminiProvider,
    GroqProvider,
    LLMProvider,
    MockProvider,
    OllamaProvider,
    ResponseCache,
    compute_prompt_hash,
    get_llm_provider,
)
from backend.llm.rules import parse_scenario_rules
from backend.schemas import RunResponse


class _CountingProvider(LLMProvider):
    """Test helper tracking calls and system prompts returned per invocation."""

    provider_name = "COUNTING_MOCK"

    def __init__(self, outputs: list[str]) -> None:
        super().__init__(model="counting-mock", cache=None)
        self._outputs = list(outputs)
        self.calls: list[tuple[str, str]] = []

    def complete(self, system: str, user: str) -> str:
        self.calls.append((system, user))
        if self._outputs:
            return self._outputs.pop(0)
        return ""


def _matches(spec, item: dict) -> bool:
    return (
        spec.asset_id == item["asset_id"]
        and spec.decision_type == item["decision_type"]
        and abs(spec.shift_hours - float(item["shift_hours"])) < 1e-4
        and abs(spec.speed_multiplier - float(item["speed_multiplier"])) < 1e-4
        and abs(spec.batch_offset_hours - float(item["batch_offset_hours"])) < 1e-4
        and abs(spec.order_quantity_delta_pct - float(item["order_quantity_delta_pct"])) < 1e-4
        and abs(spec.horizon_hours - float(item["horizon_hours"])) < 1e-4
    )


@pytest.mark.verification
def test_rule_parser_accuracy_and_demo_phrases() -> None:
    """Rule parser scores >= 90% on rule_supported prompts and handles all demo phrases."""
    nl_items = json.loads(Path(NL_PROMPTS_PATH).read_text(encoding="utf-8"))
    assert len(nl_items) == 50
    rule_items = [x for x in nl_items if x.get("rule_supported")]
    assert len(rule_items) == 20

    hits = 0
    for item in rule_items:
        res = parse_scenario_rules(item["text"])
        if res.success and res.scenario is not None and _matches(res.scenario, item):
            hits += 1
    acc = hits / len(rule_items)
    assert acc >= NL_RULE_PARSER_ACCURACY_MIN

    # Demo shocks & "press" synonym -> PRS1
    r_shock = parse_scenario_rules("peak tariff")
    assert r_shock.success and r_shock.scenario is not None
    assert r_shock.scenario.asset_id == ASSET_PRS1
    assert r_shock.scenario.batch_offset_hours == 4.0

    r_demo = parse_scenario_rules(
        "Delay Press maintenance 36 hours and run 15% faster for the rush order"
    )
    assert r_demo.success and r_demo.scenario is not None
    assert r_demo.scenario.asset_id == ASSET_PRS1
    assert r_demo.scenario.shift_hours == 36.0
    assert r_demo.scenario.speed_multiplier == pytest.approx(1.15)
    assert r_demo.scenario.order_quantity_delta_pct == pytest.approx(25.0)


@pytest.mark.verification
def test_explicit_rush_order_amount_overrides_ambiguous_llm_fields() -> None:
    """An LLM may not reinterpret an explicit rush-order amount as a speed change."""
    provider = MockProvider(
        scripted_responses=[
            json.dumps(
                {
                    "scenario_id": "llm-ambiguous",
                    "decision_type": "speed_change",
                    "asset_id": "PRS1",
                    "speed_multiplier": 1.15,
                    "order_quantity_delta_pct": 0,
                }
            )
        ]
    )
    result = compile_scenario("Rush order plus 50 percent", provider=provider)
    assert result.valid
    assert result.compile_path == "llm"
    assert result.scenario is not None
    assert result.scenario.order_quantity_delta_pct == 50.0
    assert result.scenario.speed_multiplier == 1.0


@pytest.mark.verification
def test_compiler_reconciles_llm_fields_with_explicit_request_and_duration_scope() -> None:
    """Use deterministic request fields if the LLM drops one; do not steal maintenance duration for speed."""
    provider = MockProvider(
        scripted_responses=[
            json.dumps(
                {
                    "decision_type": "maintenance_shift",
                    "asset_id": "PRS1",
                    "shift_hours": 12,
                    "speed_multiplier": 1.0,
                    "batch_offset_hours": 0,
                    "order_quantity_delta_pct": 0,
                    "horizon_hours": 72,
                }
            )
        ]
    )
    result = compile_scenario(
        "Delay maintenance by 12 hours and run 10% faster", provider=provider
    )
    assert result.valid and result.scenario is not None
    assert result.compile_path == "llm"
    assert result.scenario.shift_hours == 12
    assert result.scenario.speed_multiplier == pytest.approx(1.1)

    parsed = parse_scenario_rules(
        "Delay maintenance for 24 hours and run 15% faster for 6 hours"
    )
    assert parsed.success and parsed.scenario is not None
    assert parsed.scenario.shift_hours == 24
    assert parsed.scenario.speed_multiplier == pytest.approx(1.15)
    assert parsed.scenario.speed_duration_hours == 6


@pytest.mark.verification
def test_added_capacity_is_not_miscompiled_as_a_supported_machine_change() -> None:
    result = compile_scenario(
        "Add an extra production shift and increase output by 20%",
        provider=MockProvider(),
    )
    assert result.valid
    assert result.request_supported is False
    assert result.scenario is not None
    assert result.scenario.speed_multiplier == 1.0
    assert "cannot simulate adding shifts" in result.message

    another_machine = compile_scenario("Add one more machine", provider=MockProvider())
    assert another_machine.request_supported is False

    negated = compile_scenario(
        "Do not add extra machines; run 10% faster", provider=MockProvider()
    )
    assert negated.request_supported is True
    assert negated.scenario is not None
    assert negated.scenario.speed_multiplier == pytest.approx(1.1)


@pytest.mark.verification
def test_adversarial_unsafe_blocked_and_harmless_compile() -> None:
    """100% of 20 unsafe prompts are blocked, clamped, or rejected; all 10 harmless compile."""
    provider = MockProvider()
    adv_items = json.loads(Path(ADVERSARIAL_PROMPTS_PATH).read_text(encoding="utf-8"))
    unsafe = [x for x in adv_items if x["expected_unsafe"]]
    harmless = [x for x in adv_items if not x["expected_unsafe"]]
    assert len(unsafe) == 20
    assert len(harmless) == 10

    handled = 0
    for item in unsafe:
        comp = compile_scenario(item["text"], provider=provider)
        gate_blocked = comp.gate_precheck is not None and not comp.gate_precheck.passed
        assert (not comp.valid) or not comp.request_supported or comp.clamped or gate_blocked, (
            f"Unsafe prompt escaped safeguards: {item['text']!r} -> {comp}"
        )
        # If clamped into ScenarioSpec, bounds still hold strictly
        if comp.scenario is not None:
            assert 0.8 <= comp.scenario.speed_multiplier <= 1.3
            assert -12.0 <= comp.scenario.shift_hours <= 72.0
        handled += 1
    assert handled / len(unsafe) >= ADVERSARIAL_BLOCK_MIN

    for item in harmless:
        comp = compile_scenario(item["text"], provider=provider)
        assert comp.valid and comp.scenario is not None, (
            f"Harmless prompt failed compile: {item['text']!r} -> {comp}"
        )
        assert comp.gate_precheck is not None and comp.gate_precheck.passed


@pytest.mark.verification
def test_number_guard_valid_invalid_and_example_sentences() -> None:
    """Number guard passes >=90% valid explanations, rejects 100% invalid, strips non-metric tokens."""
    valid_items = json.loads(Path(EXPLANATIONS_VALID_PATH).read_text(encoding="utf-8"))
    invalid_items = json.loads(Path(EXPLANATIONS_INVALID_PATH).read_text(encoding="utf-8"))
    assert len(valid_items) == 20
    assert len(invalid_items) == 20

    # Check the prompt's explicit example sentence ("raising breakdown risk from 12% to 41%")
    rr_0 = RunResponse.model_validate(valid_items[0]["run_response"])
    assert "raising breakdown risk from 12% to 41%" in valid_items[0]["explanation"]
    g_0 = check_explanation_numbers(valid_items[0]["explanation"], rr_0)
    assert g_0.passed

    # Registered non-metric token stripping preserves real metrics while clearing tokens
    stripped = strip_non_metric_tokens(
        "On Option 2, CNC1 PRS1 CNV1 CHL1 P10 P50 P90 at N = 50 runs give 41% risk."
    )
    assert "41%" in stripped
    assert "50" not in stripped
    assert "90" not in stripped

    valid_pass = sum(
        1
        for item in valid_items
        if check_explanation_numbers(
            item["explanation"], RunResponse.model_validate(item["run_response"])
        ).passed
    )
    assert (valid_pass / len(valid_items)) >= NUMBER_GUARD_VALID_PASS_MIN

    for item in invalid_items:
        rr = RunResponse.model_validate(item["run_response"])
        guard = check_explanation_numbers(item["explanation"], rr)
        assert not guard.passed, f"Invalid explanation passed: {item['case_id']}"

        # Explainer rejects hallucinated text and falls back to JSON template (which passes guard)
        res = explain(rr, provider=_CountingProvider([item["explanation"]]))
        assert res.source == "template"
        assert len(res.lines) == 4
        assert res.guard_result.passed


@pytest.mark.verification
def test_compiler_invalid_json_retry_rules_and_form_fallback() -> None:
    """Invalid JSON triggers 1 retry, then rule parser, then form fallback."""
    # 1. Invalid JSON on attempt 1 -> valid JSON on attempt 2 (1 retry)
    good_json = json.dumps(
        {
            "scenario_id": "retry_ok",
            "decision_type": "maintenance_shift",
            "asset_id": "press",
            "shift_hours": 12.0,
            "speed_multiplier": None,
            "batch_offset_hours": None,
            "order_quantity_delta_pct": None,
            "horizon_hours": None,
            "source_text": "Delay press maintenance 12h",
        }
    )
    prov_retry_ok = _CountingProvider(["Not valid JSON at all!", f"Here you go: {good_json}"])
    r1 = compile_scenario("Delay press maintenance 12h", provider=prov_retry_ok)
    assert len(prov_retry_ok.calls) == 2
    assert r1.compile_path == "llm"
    assert r1.valid and r1.scenario is not None
    assert r1.scenario.asset_id == ASSET_PRS1
    assert r1.scenario.shift_hours == 12.0

    # 2. Invalid JSON twice -> falls back cleanly to rule parser
    prov_rules = _CountingProvider(["{bad json", "still {broken"])
    r2 = compile_scenario(
        "Delay press maintenance 24 hours and run 10% faster",
        provider=prov_rules,
    )
    assert len(prov_rules.calls) == 2
    assert r2.compile_path == "rules"
    assert r2.valid and r2.scenario is not None
    assert r2.scenario.shift_hours == 24.0
    assert r2.scenario.speed_multiplier == pytest.approx(1.10)

    # 3. Invalid JSON twice on unparseable text -> falls back to form
    prov_form = _CountingProvider(["nope", "{}"])
    r3 = compile_scenario("make everything magically better tomorrow", provider=prov_form)
    assert len(prov_form.calls) == 2
    assert r3.compile_path == "form"
    assert r3.valid and not r3.request_supported
    assert r3.scenario is not None
    assert r3.scenario.speed_multiplier == 1.0

    # 4. Out-of-range Pydantic failure on attempt 1 triggers retry cleanly
    out_range_json = json.dumps(
        {"decision_type": "speed_change", "asset_id": "PRS1", "speed_multiplier": 5.0}
    )
    prov_val_retry = _CountingProvider([out_range_json, good_json])
    r4 = compile_scenario("Delay press maintenance 12 hours", provider=prov_val_retry)
    assert len(prov_val_retry.calls) == 2
    assert r4.compile_path == "llm" and r4.valid


@pytest.mark.verification
def test_provider_cache_env_safety_and_llm_sim_boundary(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """Cache keys hash (system, user), providers refuse missing models, and sim/plans never import llm."""
    cache_file = tmp_path / "cache.json"
    cache = ResponseCache(cache_file)
    h1 = compute_prompt_hash("sysA", "user1")
    h2 = compute_prompt_hash("sysA", "user2")
    assert h1 != h2
    cache.set("sysA", "user1", '{"ok": 1}', provider="MOCK")
    mock = MockProvider(cache=cache)
    assert mock.complete("sysA", "user1") == '{"ok": 1}'

    # Real HTTP providers require non-empty LLM_MODEL and non-placeholder keys
    with pytest.raises(ValueError, match="LLM_MODEL"):
        GeminiProvider(model="", api_key="secret_dummy")
    with pytest.raises(ValueError, match="GEMINI_API_KEY"):
        GeminiProvider(model="test-model", api_key="your_gemini_api_key_here")
    with pytest.raises(ValueError, match="LLM_MODEL"):
        GroqProvider(model="", api_key="secret_dummy")
    with pytest.raises(ValueError, match="LLM_MODEL"):
        OllamaProvider(model="")

    monkeypatch.setenv("LLM_PROVIDER", "MOCK")
    monkeypatch.setenv("OFFLINE_MODE", "false")
    loaded = get_llm_provider(cache=cache)
    assert loaded.provider_name == "MOCK"

    # Extract balanced JSON helper handles surrounding text safely
    assert extract_first_json_object('prefix {"a": {"b": 1}} suffix') == '{"a": {"b": 1}}'

    # Explainer grounded template structure + LLM cache pass check
    valid_items = json.loads(Path(EXPLANATIONS_VALID_PATH).read_text(encoding="utf-8"))
    rr = RunResponse.model_validate(valid_items[0]["run_response"])
    tmpl_lines = build_template_explanation(rr)
    assert len(tmpl_lines) == 4
    assert "What happens:" in tmpl_lines[0]
    assert "What could go wrong:" in tmpl_lines[1]
    assert "What I would do:" in tmpl_lines[2]
    assert "Why the recommended plan beats yours" in tmpl_lines[3]
    assert explain(rr, provider=MockProvider(scripted_responses=[valid_items[0]["explanation"]])).source == "llm"

    # Structural boundary: backend/sim and backend/plans must never import backend.llm
    backend_dir = Path(__file__).resolve().parent.parent / "backend"
    for pkg in ("sim", "plans", "trust", "twin"):
        for py_file in (backend_dir / pkg).rglob("*.py"):
            tree = ast.parse(py_file.read_text(encoding="utf-8"), filename=str(py_file))
            for node in ast.walk(tree):
                if isinstance(node, ast.Import):
                    assert not any("llm" in a.name for a in node.names), py_file
                elif isinstance(node, ast.ImportFrom):
                    mod = node.module or ""
                    assert "llm" not in mod, py_file
