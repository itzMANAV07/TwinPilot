"""Number guard verifying every metric number in explanations comes from RunResponse/Deltas."""

from __future__ import annotations

from dataclasses import dataclass
import math
import re
from typing import Any

from backend.config import (
    LLM_NON_METRIC_PATTERNS,
    LLM_NON_METRIC_TOKENS,
    NUMBER_GUARD_MAX_PCT_BASE,
    PCT_SCALE,
)
from backend.plans.runner import compute_counterfactual_delta
from backend.schemas import RunResponse

_NUM_RE = re.compile(r"(?<![A-Za-z0-9_.%])([+-]?\d+(?:\.\d+)?)|(?<=%)(\d+(?:\.\d+)?)")


@dataclass(frozen=True)
class NumberGuardResult:
    """Outcome of validating an explanation against allowed RunResponse/Deltas numbers."""

    passed: bool
    extracted_tokens: list[str]
    unmatched_tokens: list[str]
    stripped_text: str


def strip_non_metric_tokens(text: str) -> str:
    """Strip registered non-metric identifiers (assets, percentiles, Option N, N=k) first."""
    cleaned = text
    for pat in LLM_NON_METRIC_PATTERNS:
        cleaned = re.sub(pat, " ", cleaned, flags=re.IGNORECASE)
    for tok in LLM_NON_METRIC_TOKENS:
        escaped = re.escape(tok)
        cleaned = re.sub(rf"\b{escaped}\b", " ", cleaned)
    return cleaned


def _walk_numeric_leaves(obj: Any) -> list[float]:
    """Recursively collect all non-boolean numeric leaves inside a RunResponse dict."""
    vals: list[float] = []
    if isinstance(obj, bool):
        return vals
    if isinstance(obj, (int, float)):
        fval = float(obj)
        if math.isfinite(fval):
            vals.append(fval)
    elif isinstance(obj, dict):
        for v in obj.values():
            vals.extend(_walk_numeric_leaves(v))
    elif isinstance(obj, list):
        for item in obj:
            vals.extend(_walk_numeric_leaves(item))
    return vals


def build_allowed_numbers(run_response: RunResponse) -> list[float]:
    """Build allowed numbers: raw JSON values, percentage forms, speed deltas, Deltas, counts."""
    raw_dict = run_response.model_dump(mode="python")
    allowed: set[float] = set()

    def _add(val: float, *, include_abs: bool = False) -> None:
        if not math.isfinite(val):
            return
        allowed.add(float(val))
        if include_abs:
            allowed.add(abs(float(val)))

    # 1. Raw JSON leaves + percentage forms (x 100) for probabilities / normalized ratios
    for leaf in _walk_numeric_leaves(raw_dict):
        _add(leaf)
        if abs(leaf) <= NUMBER_GUARD_MAX_PCT_BASE:
            _add(leaf * PCT_SCALE)

    # 2. Speed deltas ((s - 1) * 100) and scenario percentages across all scenarios
    scenarios = [b.scenario for b in run_response.branches]
    if run_response.counterfactual and run_response.counterfactual.scenario:
        scenarios.append(run_response.counterfactual.scenario)
    for scen in scenarios:
        s_delta_pct = (float(scen.speed_multiplier) - 1.0) * PCT_SCALE
        _add(s_delta_pct, include_abs=True)
        _add(float(scen.speed_multiplier) * PCT_SCALE)
        _add(float(scen.shift_hours), include_abs=True)
        _add(float(scen.order_quantity_delta_pct), include_abs=True)

    # 3. Deltas (raw, signed, magnitude, and x100 percentage forms)
    delta_objs = [
        run_response.deltas.operator_vs_baseline,
        run_response.deltas.recommended_vs_baseline,
        run_response.deltas.recommended_vs_operator,
    ]
    cf_delta = compute_counterfactual_delta(run_response)
    if cf_delta is not None:
        delta_objs.append(cf_delta)

    for d in delta_objs:
        for dv in _walk_numeric_leaves(d.model_dump(mode="python")):
            _add(dv, include_abs=True)
            if abs(dv) <= NUMBER_GUARD_MAX_PCT_BASE:
                _add(dv * PCT_SCALE, include_abs=True)

    # 4. Run counts and branch counts
    branch_count = len(run_response.branches)
    alt_count = len(run_response.alternatives)
    _add(float(branch_count))
    _add(float(alt_count))
    total_runs = 0
    for b in run_response.branches:
        _add(float(b.sim_result.n_runs))
        total_runs += int(b.sim_result.n_runs)
    _add(float(total_runs))

    return sorted(allowed)


def _token_tolerance(token: str) -> float:
    """Compute rounding tolerance matching displayed precision of the number token."""
    unsigned = token.lstrip("+-")
    if "." in unsigned:
        decimals = len(unsigned.split(".", 1)[1])
    else:
        decimals = 0
    return 0.5 * (10.0 ** (-decimals)) + 1e-6


def extract_metric_number_tokens(text: str) -> list[str]:
    """Strip non-metric identifiers and extract all numeric metric tokens from text."""
    stripped = strip_non_metric_tokens(text)
    tokens: list[str] = []
    for m in _NUM_RE.finditer(stripped):
        tok = m.group(1) if m.group(1) is not None else m.group(2)
        if tok is not None:
            tokens.append(tok)
    return tokens


def check_explanation_numbers(
    text: str, run_response: RunResponse
) -> NumberGuardResult:
    """Verify every numeric token in text matches RunResponse/Deltas within rounding."""
    stripped = strip_non_metric_tokens(text)
    tokens = extract_metric_number_tokens(text)
    allowed = build_allowed_numbers(run_response)

    unmatched: list[str] = []
    for tok in tokens:
        val = float(tok)
        tol = _token_tolerance(tok)
        if not any(abs(val - ref) <= tol for ref in allowed):
            unmatched.append(tok)

    return NumberGuardResult(
        passed=(len(unmatched) == 0),
        extracted_tokens=tokens,
        unmatched_tokens=unmatched,
        stripped_text=stripped,
    )
