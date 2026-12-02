"""Grounded operator explainer emitting 3 bullets + comparison line, verified by numberguard."""

from __future__ import annotations

from dataclasses import dataclass
import json
from typing import Literal

from backend.llm.numberguard import NumberGuardResult, check_explanation_numbers
from backend.llm.providers import LLMProvider, get_llm_provider
from backend.schemas import RunResponse

EXPLAINER_SYSTEM_PROMPT = """Explain the simulation comparison for the manufacturing plant operator.
Output strictly four lines with NO extra preamble:
1. "- What happens: ..."
2. "- What could go wrong: ..."
3. "- What I would do: ..."
4. "- Why the recommended plan beats yours, and what would make yours acceptable: ..."

CRITICAL RULE: Take every number verbatim from the provided display_facts list or RunResponse JSON / Deltas. Never invent, extrapolate, or alter any number."""


@dataclass(frozen=True)
class ExplanationResult:
    """Validated explanation lines, source tag (llm or template), and number-guard trace."""

    lines: list[str]
    source: Literal["llm", "template"]
    guard_result: NumberGuardResult
    raw_text: str


def build_template_explanation(run_response: RunResponse) -> list[str]:
    """Build deterministic 4-line explanation strictly from RunResponse and Deltas JSON."""
    op = run_response.operator_plan
    rec = run_response.recommended_plan
    op_s = op.scenario
    rec_s = rec.scenario
    op_k = op.sim_result.kpis
    rec_k = rec.sim_result.kpis
    d_ob = run_response.deltas.operator_vs_baseline
    d_ro = run_response.deltas.recommended_vs_operator
    trust = run_response.trust_summary
    cf = run_response.counterfactual

    line1 = (
        f"- What happens: Your Operator plan (PRS1 shift {op_s.shift_hours:.0f}h, "
        f"speed {op_s.speed_multiplier:.2f}x, batch offset {op_s.batch_offset_hours:.0f}h) "
        f"delivers P50 units {op_k.units_completed.p50:.0f}, on-time probability "
        f"{op_k.on_time_probability.value:.2f}, breakdown probability "
        f"{op_k.breakdown_probability.value:.2f}, and P50 energy cost {op_k.energy_cost.p50:.1f} "
        f"(vs Baseline deltas: on-time {d_ob.on_time_probability_delta:+.2f}, "
        f"cost {d_ob.energy_cost_p50_delta:+.1f})."
    )

    if not op.gate_result.passed:
        risk_detail = (
            f"Operator plan fails the safety gate ({op.gate_result.status}) with "
            f"breakdown probability {op_k.breakdown_probability.value:.2f} and P90 "
            f"downtime {op_k.unplanned_downtime_hours.p90:.1f}h"
        )
    else:
        risk_detail = (
            f"Operator breakdown probability is {op_k.breakdown_probability.value:.2f} "
            f"with P90 downtime {op_k.unplanned_downtime_hours.p90:.1f}h and P90 cost "
            f"{op_k.energy_cost.p90:.1f}"
        )
    line2 = (
        f"- What could go wrong: {risk_detail}; overall Trust is {trust.status} "
        f"({trust.result_label}, heuristic index {trust.index:.1f})."
    )

    line3 = (
        f"- What I would do: Execute the Recommended plan (PRS1 shift {rec_s.shift_hours:.0f}h, "
        f"speed {rec_s.speed_multiplier:.2f}x, batch offset {rec_s.batch_offset_hours:.0f}h, "
        f"gate {rec.gate_result.status}) achieving on-time probability "
        f"{rec_k.on_time_probability.value:.2f}, breakdown probability "
        f"{rec_k.breakdown_probability.value:.2f}, and P50 energy cost {rec_k.energy_cost.p50:.1f}."
    )

    if cf is not None and cf.available and cf.scenario is not None and cf.sim_result is not None:
        cf_s = cf.scenario
        cf_k = cf.sim_result.kpis
        acceptable_part = (
            f"to pass the safety gate closest to your schedule (normalised distance "
            f"{cf.normalised_distance:.3f}), adjust to shift {cf_s.shift_hours:.0f}h, "
            f"speed {cf_s.speed_multiplier:.2f}x, batch offset {cf_s.batch_offset_hours:.0f}h "
            f"(breakdown probability {cf_k.breakdown_probability.value:.2f}, P50 cost "
            f"{cf_k.energy_cost.p50:.1f})."
        )
    else:
        acceptable_part = (
            f"adjust speed and maintenance timing so breakdown probability stays within "
            f"gate limits (Recommended achieves {rec_k.breakdown_probability.value:.2f})."
        )

    line4 = (
        f"- Why the recommended plan beats yours, and what would make yours acceptable: "
        f"Recommended shifts on-time by {d_ro.on_time_probability_delta:+.2f}, breakdown "
        f"probability by {d_ro.breakdown_probability_delta:+.2f}, and P50 energy cost by "
        f"{d_ro.energy_cost_p50_delta:+.1f} while passing the gate ({rec.gate_result.status}); "
        + acceptable_part
    )

    return [line1, line2, line3, line4]


def _parse_explanation_lines(raw_text: str) -> list[str]:
    """Parse raw LLM completion into clean non-empty lines (expecting 4 lines)."""
    lines: list[str] = []
    for raw_line in raw_text.splitlines():
        cleaned = raw_line.strip()
        if cleaned:
            lines.append(cleaned)
    return lines


def _build_explainer_user_prompt(run_response: RunResponse) -> str:
    """Serialize display_facts, Deltas, Counterfactual, and branch summaries cleanly."""
    payload = {
        "display_facts": run_response.display_facts,
        "run_response": run_response.model_dump(
            mode="python",
            exclude={"explanation", "explanation_source"},
        ),
    }
    return json.dumps(payload, separators=(",", ":"), ensure_ascii=True)


def explain(
    run_response: RunResponse,
    *,
    provider: LLMProvider | None = None,
) -> ExplanationResult:
    """Generate 3 summary bullets + recommended comparison line, guarded by numberguard."""
    active_provider = provider if provider is not None else get_llm_provider()
    user_prompt = _build_explainer_user_prompt(run_response)

    raw_text = ""
    try:
        raw_text = active_provider.complete(EXPLAINER_SYSTEM_PROMPT, user_prompt)
    except Exception:
        raw_text = ""

    parsed_lines = _parse_explanation_lines(raw_text)
    if len(parsed_lines) >= 4:
        guard = check_explanation_numbers(raw_text, run_response)
        if guard.passed:
            return ExplanationResult(
                lines=parsed_lines[:4],
                source="llm",
                guard_result=guard,
                raw_text=raw_text,
            )

    template_lines = build_template_explanation(run_response)
    template_text = "\n".join(template_lines)
    template_guard = check_explanation_numbers(template_text, run_response)
    return ExplanationResult(
        lines=template_lines,
        source="template",
        guard_result=template_guard,
        raw_text=raw_text or template_text,
    )


def explain_run_response(
    run_response: RunResponse, *, provider: LLMProvider | None = None
) -> RunResponse:
    """Attach validated explanation bullets and source directly onto RunResponse."""
    res = explain(run_response, provider=provider)
    return run_response.model_copy(
        update={
            "explanation": res.lines,
            "explanation_source": res.source,
        }
    )
