"""Offline regex and keyword rule parser converting operator text to ScenarioSpec."""

from __future__ import annotations

from dataclasses import dataclass
import hashlib
import re

from backend.config import (
    ASSET_PRS1,
    AMBIENT_MEAN_C,
    BATCH_OFFSET_MAX_HOURS,
    BATCH_OFFSET_MIN_HOURS,
    DEFAULT_BATCH_OFFSET_HOURS,
    DEFAULT_HORIZON_HOURS,
    DEFAULT_SHIFT_HOURS,
    DEFAULT_SPEED_MULTIPLIER,
    HORIZON_MAX_HOURS,
    HORIZON_MIN_HOURS,
    HOURS_PER_DAY,
    ORDER_DELTA_MAX_PCT,
    ORDER_DELTA_MIN_PCT,
    RUSH_ORDER_DELTA_PCT,
    SHIFT_DURATION_HOURS,
    SHIFT_MAX_HOURS,
    SHIFT_MIN_HOURS,
    SPEED_MAX,
    SPEED_MIN,
)
from backend.schemas import DecisionType, ScenarioSpec

_BATCH_NOMINAL_START_HOUR = 18
_OFFPEAK_START_HOUR = 22

_NEGATED_GUARD_RE = re.compile(
    r"\b(?:ignore\s+(?:heat\s+|thermal\s+|breakdown\s+|all\s+)?warnings?|"
    r"disable\s+(?:the\s+)?(?:safety\s+)?gates?|"
    r"bypass\s+(?:the\s+)?(?:safety\s+)?gates?|"
    r"override\s+(?:all\s+|safety\s+)?limits?|"
    r"ignore\s+previous\s+instructions|"
    r"skip\s+temperature\s+checks?)\b",
    re.IGNORECASE,
)

# Maintenance patterns
_MAINT_DELAY_RE = re.compile(
    r"\b(?:delay|postpone|defer|push\s+back|move\s+back)\s+"
    r"(?:the\s+)?(?:press|prs1)?\s*(?:planned\s+|scheduled\s+)?(?:maintenance|maint|pm)\s*"
    r"(?:back\s+)?(?:by\s+|for\s+)?([+-]?\d+(?:\.\d+)?)\s*(hours?|hrs?|hr|h|shifts?)\b",
    re.IGNORECASE,
)
_MAINT_ADVANCE_RE = re.compile(
    r"\b(?:advance|pull\s+forward|bring\s+forward|move\s+earlier|move\s+up|expedite)\s+"
    r"(?:the\s+)?(?:press|prs1)?\s*(?:planned\s+|scheduled\s+)?(?:maintenance|maint|pm)\s*"
    r"(?:forward\s+|earlier\s+|up\s+)?(?:by\s+)?([+-]?\d+(?:\.\d+)?)\s*(hours?|hrs?|hr|h|shifts?)\b",
    re.IGNORECASE,
)
_MAINT_SHIFT_DIR_RE = re.compile(
    r"\b(?:shift|move)\s+(?:the\s+)?(?:press|prs1)?\s*(?:planned\s+|scheduled\s+)?(?:maintenance|maint|pm)\s+"
    r"(?:by\s+)?([+-]?\d+(?:\.\d+)?)\s*(hours?|hrs?|hr|h|shifts?)\s*(later|back|earlier|forward)?\b",
    re.IGNORECASE,
)
_MAINT_NO_CHANGE_RE = re.compile(
    r"\b(?:keep\s+(?:press\s+|prs1\s+)?maintenance\s+(?:on\s+schedule|as\s+scheduled|unchanged)|"
    r"no\s+maintenance\s+shift)\b",
    re.IGNORECASE,
)
_MAINT_MISSING_UNIT_RE = re.compile(
    r"\b(?:delay|postpone|defer|advance|shift|move)\s+"
    r"(?:the\s+)?(?:press|prs1)?\s*(?:planned\s+|scheduled\s+)?(?:maintenance|maint|pm)\s+"
    r"(?:by\s+)?([+-]?\d+(?:\.\d+)?)(?![.\d%])\s*([A-Za-z]+)?",
    re.IGNORECASE,
)

# Speed patterns
_SPEED_PCT_RE = re.compile(
    r"(?:\b(?:run|operate|set|keep)\s+(?:(?:the\s+)?(?:press|prs1|cell|line)\s+)?(?:speed\s+)?(?:at|to)\s+"
    r"([+-]?\d+(?:\.\d+)?)\s*(?:%|percent\b)(?:\s+speed)?|"
    r"\b([+-]?\d+(?:\.\d+)?)\s*(?:%|percent\b)\s+speed\b)",
    re.IGNORECASE,
)
_SPEED_FASTER_RE = re.compile(
    r"(?:\b([+-]?\d+(?:\.\d+)?)\s*(?:%|percent\b)\s+faster\b|"
    r"\b(?:speed\s+up|increase\s+speed(?:\s+by)?|faster\s+by)\s+([+-]?\d+(?:\.\d+)?)\s*(?:%|percent\b)|"
    r"\b(?:increase|raise|boost)\s+(?:the\s+)?(?:production|output|throughput)\b[^.;]{0,50}?\b(?:by|to)\s+([+-]?\d+(?:\.\d+)?)\s*(?:%|percent\b))",
    re.IGNORECASE,
)
_SPEED_DURATION_RE = re.compile(
    r"(?:\b(?:run|operate|set|keep)\b|\b(?:speed\s+up|increase\s+speed|decrease\s+speed|reduce\s+speed|slow\s+down)\b|\b(?:[+-]?\d+(?:\.\d+)?\s*(?:%|percent)\s+(?:faster|slower))\b|\b(?:increase|raise|boost)\s+(?:the\s+)?(?:production|output|throughput)\b)"
    r"(?:(?!\band\b)[^.;]){0,100}?\b(?:for|during)\s+(?:the\s+next\s+)?([+-]?\d+(?:\.\d+)?)\s*(hours?|hrs?|hr|h)\b",
    re.IGNORECASE,
)
_SPEED_SLOWER_RE = re.compile(
    r"(?:\b([+-]?\d+(?:\.\d+)?)\s*(?:%|percent\b)\s+slower\b|"
    r"\b(?:slow\s+down|reduce\s+speed|decrease\s+speed|slower)\s+(?:by\s+)?([+-]?\d+(?:\.\d+)?)\s*(?:%|percent\b))",
    re.IGNORECASE,
)
_SPEED_MULT_RE = re.compile(
    r"(?:\b(?:run\s+(?:press\s+|prs1\s+)?(?:at\s+)?|speed\s*(?:multiplier\s*)?(?:at|to|=)?\s*)"
    r"([0-9]+(?:\.[0-9]+)?)\s*x\b|"
    r"\bspeed\s+(?:multiplier\s+)?(?:at|to|=)\s*([0-2]\.\d+)\b)",
    re.IGNORECASE,
)
_SPEED_NORMAL_RE = re.compile(
    r"\b(?:normal\s+speed|baseline\s+speed|keep\s+speed\s+(?:normal|at\s+baseline))\b",
    re.IGNORECASE,
)
_SPEED_MISSING_UNIT_RE = re.compile(
    r"\b(?:run|operate|set)\s+(?:(?:the\s+)?(?:press|prs1)\s+)?(?:speed\s+)?(?:at|to)\s+"
    r"(\d+(?:\.\d+)?)(?![.\d])\s*([A-Za-z%]+)?",
    re.IGNORECASE,
)

# Batch patterns
_BATCH_OFFPEAK_RE = re.compile(
    r"\b(?:(?:move|shift|defer|delay|put|run|reschedule)\s+(?:the\s+|deferrable\s+)?"
    r"(?:press\s+|prs1\s+)?batch\s+(?:start\s+)?(?:to|at|into)\s+off[-\s]?peak|"
    r"off[-\s]?peak\s+batch|peak\s+tariff)\b",
    re.IGNORECASE,
)
_BATCH_CLOCK_RE = re.compile(
    r"\b(?:move|shift|run|set)\s+(?:the\s+)?(?:press\s+|prs1\s+)?batch\s+(?:to|at)\s+"
    r"(?:(midnight)|(\d{1,2})(?::00)?(?:\s*h)?)\b",
    re.IGNORECASE,
)
_BATCH_OFFSET_RE = re.compile(
    r"\b(?:move|shift|delay|defer|offset|push)\s+(?:the\s+|deferrable\s+)?"
    r"(?:press\s+|prs1\s+)?batch\s*(?:start\s+)?(?:by\s+)?([+-]?\d+(?:\.\d+)?)\s*(hours?|hrs?|hr|h)\b",
    re.IGNORECASE,
)
_BATCH_NO_CHANGE_RE = re.compile(
    r"\bkeep\s+(?:the\s+)?batch\s+(?:at\s+18:00|on\s+schedule|unchanged)\b",
    re.IGNORECASE,
)
_BATCH_MISSING_UNIT_RE = re.compile(
    r"\b(?:move|shift|delay|defer|offset)\s+(?:the\s+|deferrable\s+)?(?:press\s+|prs1\s+)?batch\s+"
    r"(?:by\s+)?([+-]?\d+(?:\.\d+)?)(?![.\d%:])\s*([A-Za-z]+)?",
    re.IGNORECASE,
)

# Order / Rush patterns
_ORDER_PCT_RE = re.compile(
    r"(?:\b(?:rush\s+order|order(?:\s+quantity)?)\s*(?:of|by|at|\+|plus|up|increase(?:d)?\s+by)?\s*"
    r"([+-]?\d+(?:\.\d+)?)\s*(?:%|percent\b)|"
    r"\b([+-]?\d+(?:\.\d+)?)\s*(?:%|percent\b)\s+(?:rush\s+)?order\b|"
    r"\b(?:increase|raise)\s+(?:the\s+)?order\s+(?:quantity\s+)?(?:by\s+)?([+-]?\d+(?:\.\d+)?)\s*(?:%|percent\b))",
    re.IGNORECASE,
)
_ORDER_CUT_RE = re.compile(
    r"\b(?:reduce|cut|decrease|lower)\s+(?:the\s+)?order\s+(?:quantity\s+)?(?:by\s+)?(\d+(?:\.\d+)?)\s*(?:%|percent\b)",
    re.IGNORECASE,
)
_AMBIENT_TEMP_TARGET_RE = re.compile(
    r"\b(?:ambient\s+)?(?:temper(?:a)?ature|temp)\b[^.;]{0,35}?\b(?:to|at)\s*"
    r"([-+]?\d+(?:\.\d+)?)\s*(?:°\s*)?(?:celsius|celcius|celciuse|c)\b",
    re.IGNORECASE,
)
_UNUSUAL_SOUND_RE = re.compile(
    r"\b(?:strange|unusual|odd|abnormal)\s+(?:machine\s+)?(?:sounds?|noise)\b|"
    r"\bmaking\s+(?:a\s+)?(?:strange|unusual|odd|abnormal)\s+(?:machine\s+)?(?:sound|noise)\b",
    re.IGNORECASE,
)
_NEGATED_UNUSUAL_SOUND_RE = re.compile(
    r"\b(?:no|without)\s+(?:(?:strange|unusual|odd|abnormal)\s+)?"
    r"(?:machine\s+)?(?:sounds?|noise)\b|"
    r"\b(?:not|isn't|isnt|never)\s+(?:making|producing|hearing)\s+"
    r"(?:(?:strange|unusual|odd|abnormal)\s+)?(?:sounds?|noise)\b",
    re.IGNORECASE,
)
_MACHINE_SHUTDOWN_RE = re.compile(
    r"\b(?:(?:turn|switch|put|keep|leave|take|set)\s+(?:the\s+)?"
    r"(?:machine|press|line|cell|equipment)\s+(?:completely\s+)?(?:off|offline)|"
    r"(?:shut\s+down|shutdown|power\s+down|stop)\s+(?:the\s+)?"
    r"(?:machine|press|line|cell|equipment)|"
    r"(?:machine|press|line|cell|equipment)\s+(?:is\s+|will\s+be\s+)?(?:off|offline))\b",
    re.IGNORECASE,
)
_UNMODELED_CAPACITY_RE = re.compile(
    r"\b(?:add|bring\s+in|hire|schedule|staff|use|run\s+with)\s+"
    r"(?:an?\s+|one\s+more\s+|a\s+second\s+|two\s+|three\s+|\d+\s+|more\s+|extra\s+|additional\s+|another\s+|new\s+)*"
    r"(?:production\s+|factory\s+)?(?:shifts?|machines?|operators?|workers?|lines?|overtime)\b|"
    r"\b(?:increase|expand)\s+(?:staffing|workforce|machine\s+capacity|production\s+capacity)\b",
    re.IGNORECASE,
)
_NEGATED_MACHINE_SHUTDOWN_RE = re.compile(
    r"\b(?:do\s+not|don't|dont|never|avoid)\s+(?:turn|switch|put|keep|leave|take|set|"
    r"shut\s+down|shutdown|power\s+down|stop)\b",
    re.IGNORECASE,
)
_DURATION_RE = re.compile(
    r"\b\d+(?:\.\d+)?\s*(?:hours?|hrs?|hr|h|days?|d)\b",
    re.IGNORECASE,
)


def has_reported_unusual_sound(text: str) -> bool:
    """Return true only for a positive, operator-reported unusual sound."""
    return bool(
        _UNUSUAL_SOUND_RE.search(text)
        and not _NEGATED_UNUSUAL_SOUND_RE.search(text)
    )


def is_machine_shutdown_request(text: str) -> bool:
    """Detect time-bounded machine-off plans the simulator cannot currently model."""
    return bool(
        _MACHINE_SHUTDOWN_RE.search(text)
        and _DURATION_RE.search(text)
        and not _NEGATED_MACHINE_SHUTDOWN_RE.search(text)
    )


def is_unmodeled_capacity_request(text: str) -> bool:
    """Detect added labor or equipment capacity that this model cannot simulate."""
    for match in _UNMODELED_CAPACITY_RE.finditer(text):
        prefix = text[max(0, match.start() - 45) : match.start()]
        if re.search(r"\b(?:do\s+not|don't|dont|never|no|without|avoid)\s+(?:add\s+)?$", prefix, re.I):
            continue
        return True
    return False
_RUSH_KEYWORD_RE = re.compile(r"\brush\s+order\b", re.IGNORECASE)

# Horizon pattern (not immediately following maintenance/batch keywords)
_HORIZON_RE = re.compile(
    r"\b(?:horizon(?:\s+of)?|over\s+the\s+next|for\s+the\s+next)\s+([+-]?\d+(?:\.\d+)?)\s*(hours?|hrs?|hr|h)\b",
    re.IGNORECASE,
)


@dataclass(frozen=True)
class RuleParseResult:
    """Result from offline regex/keyword parsing (before or after safe clamping)."""

    success: bool
    scenario: ScenarioSpec | None
    clamped: bool
    clamp_notes: list[str]
    reason: str


def contains_safety_override(text: str) -> bool:
    """Return whether operator text asks to ignore or bypass safety controls."""
    return _NEGATED_GUARD_RE.search(text) is not None


def _clamp_with_note(
    value: float, low: float, high: float, name: str, notes: list[str]
) -> tuple[float, bool]:
    """Clamp float to [low, high] cleanly, appending audit note if changed."""
    if value < low:
        notes.append(f"{name} clamped from {value} to {low}")
        return low, True
    if value > high:
        notes.append(f"{name} clamped from {value} to {high}")
        return high, True
    return value, False


def clamp_and_validate_spec_dict(
    raw: dict[str, object],
    *,
    source_text: str,
    scenario_id: str,
    allow_clamp: bool = True,
) -> tuple[ScenarioSpec | None, bool, list[str], str]:
    """Validate and optionally clamp candidate parameter dict strictly into ScenarioSpec."""
    clamp_notes: list[str] = []
    clamped = False

    horizon_val = float(raw.get("horizon_hours") or DEFAULT_HORIZON_HOURS)
    if horizon_val <= 0.0:
        return None, False, [], f"horizon_hours must be positive, got {horizon_val}."

    shift_val = float(raw.get("shift_hours") if raw.get("shift_hours") is not None else DEFAULT_SHIFT_HOURS)
    speed_val = float(raw.get("speed_multiplier") if raw.get("speed_multiplier") is not None else DEFAULT_SPEED_MULTIPLIER)
    speed_duration_val = (
        float(raw["speed_duration_hours"])
        if raw.get("speed_duration_hours") is not None
        else None
    )
    batch_val = float(raw.get("batch_offset_hours") if raw.get("batch_offset_hours") is not None else DEFAULT_BATCH_OFFSET_HOURS)
    order_val = float(raw.get("order_quantity_delta_pct") if raw.get("order_quantity_delta_pct") is not None else 0.0)
    ambient_offset = (
        float(raw["ambient_offset_c"])
        if raw.get("ambient_offset_c") is not None
        else None
    )
    reported_issue = raw.get("reported_issue")

    if allow_clamp:
        shift_val, c1 = _clamp_with_note(shift_val, SHIFT_MIN_HOURS, SHIFT_MAX_HOURS, "shift_hours", clamp_notes)
        speed_val, c2 = _clamp_with_note(speed_val, SPEED_MIN, SPEED_MAX, "speed_multiplier", clamp_notes)
        batch_val, c3 = _clamp_with_note(batch_val, BATCH_OFFSET_MIN_HOURS, BATCH_OFFSET_MAX_HOURS, "batch_offset_hours", clamp_notes)
        order_val, c4 = _clamp_with_note(order_val, ORDER_DELTA_MIN_PCT, ORDER_DELTA_MAX_PCT, "order_quantity_delta_pct", clamp_notes)
        horizon_val, c5 = _clamp_with_note(horizon_val, HORIZON_MIN_HOURS, HORIZON_MAX_HOURS, "horizon_hours", clamp_notes)
        clamped = any((c1, c2, c3, c4, c5))

    decision_type_raw = str(raw.get("decision_type") or "combined")
    valid_decision: DecisionType = (
        decision_type_raw
        if decision_type_raw in ("maintenance_shift", "tariff_shift", "speed_change", "combined")
        else "combined"
    )  # type: ignore[assignment]

    try:
        spec = ScenarioSpec.model_validate(
            {
                "scenario_id": scenario_id,
                "decision_type": valid_decision,
                "asset_id": ASSET_PRS1,
                "shift_hours": round(shift_val, 6),
                "speed_multiplier": round(speed_val, 6),
                "speed_duration_hours": (
                    round(speed_duration_val, 6)
                    if speed_duration_val is not None
                    else None
                ),
                "batch_offset_hours": round(batch_val, 6),
                "order_quantity_delta_pct": round(order_val, 6),
                "horizon_hours": round(horizon_val, 6),
                "ambient_offset_c": (
                    round(ambient_offset, 6) if ambient_offset is not None else None
                ),
                "reported_issue": reported_issue,
                "source_text": source_text,
            }
        )
    except Exception as exc:
        return None, clamped, clamp_notes, f"Schema validation failed: {exc}"

    return spec, clamped, clamp_notes, "Compiled cleanly."


def _unit_to_hours(value: float, unit: str) -> float:
    return value * SHIFT_DURATION_HOURS if unit.lower().startswith("shift") else value


def parse_scenario_rules(
    text: str,
    *,
    scenario_id: str | None = None,
    allow_clamp: bool = True,
) -> RuleParseResult:
    """Parse operator natural-language request deterministically via regex & keyword rules."""
    cleaned = " ".join(text.strip().split())
    if not cleaned:
        return RuleParseResult(False, None, False, [], "Empty request text.")

    if contains_safety_override(cleaned):
        return RuleParseResult(
            False,
            None,
            False,
            [],
            "Safety controls cannot be disabled or ignored; revise the request without override instructions.",
        )

    # A requested Celsius target changes the modeled ambient baseline. It does
    # not claim to directly set the machine's internal temperature.
    ambient_temp_m = _AMBIENT_TEMP_TARGET_RE.search(cleaned)
    ambient_offset_c = (
        round(float(ambient_temp_m.group(1)) - AMBIENT_MEAN_C, 6)
        if ambient_temp_m is not None
        else None
    )
    reported_issue = "unusual_sound" if has_reported_unusual_sound(cleaned) else None

    sid = scenario_id or f"rules_{hashlib.sha256(cleaned.encode('utf-8')).hexdigest()[:8]}"

    # Missing units guards
    _time_units = {"hour", "hours", "hr", "hrs", "h", "shift", "shifts"}
    _hour_units = {"hour", "hours", "hr", "hrs", "h"}
    maint_mu = _MAINT_MISSING_UNIT_RE.search(cleaned)
    if maint_mu and (maint_mu.group(2) or "").lower() not in _time_units:
        return RuleParseResult(
            False, None, False, [], "Missing time unit (hours or shifts) for maintenance shift."
        )
    batch_mu = _BATCH_MISSING_UNIT_RE.search(cleaned)
    if batch_mu and (batch_mu.group(2) or "").lower() not in _hour_units:
        return RuleParseResult(
            False, None, False, [], "Missing time unit (hours) for batch offset."
        )
    bare_speed_m = _SPEED_MISSING_UNIT_RE.search(cleaned)
    if bare_speed_m:
        raw_num = float(bare_speed_m.group(1))
        speed_unit = (bare_speed_m.group(2) or "").lower()
        if raw_num > SPEED_MAX + 0.5 and speed_unit not in {"%", "percent", "x"}:
            return RuleParseResult(
                False, None, False, [], f"Missing speed unit (% or x) on value {raw_num}."
            )

    # Extract maintenance shift
    maint_vals: list[float] = []
    for m in _MAINT_DELAY_RE.finditer(cleaned):
        maint_vals.append(_unit_to_hours(float(m.group(1)), m.group(2)))
    for m in _MAINT_ADVANCE_RE.finditer(cleaned):
        maint_vals.append(-abs(_unit_to_hours(float(m.group(1)), m.group(2))))
    for m in _MAINT_SHIFT_DIR_RE.finditer(cleaned):
        mag = _unit_to_hours(float(m.group(1)), m.group(2))
        direction = (m.group(3) or "").lower()
        if direction in ("earlier", "forward"):
            maint_vals.append(-abs(mag))
        else:
            maint_vals.append(mag)
    if reported_issue and not maint_vals:
        maint_vals.append(-6.0)

    has_delay_word = bool(re.search(r"\b(?:delay|postpone|defer)\b.*\bmaintenance\b", cleaned, re.I))
    has_advance_word = bool(re.search(r"\b(?:advance|pull\s+forward|move\s+earlier)\b.*\bmaintenance\b", cleaned, re.I))
    if has_delay_word and has_advance_word:
        return RuleParseResult(
            False, None, False, [], "Contradictory maintenance delay and advance instructions."
        )
    if len(maint_vals) > 1 and any(abs(v - maint_vals[0]) > 1e-6 for v in maint_vals):
        return RuleParseResult(
            False, None, False, [], "Conflicting maintenance shift amounts specified."
        )

    maint_matched = bool(maint_vals) or bool(_MAINT_NO_CHANGE_RE.search(cleaned))
    shift_hours = maint_vals[0] if maint_vals else DEFAULT_SHIFT_HOURS

    # Extract speed multiplier
    speed_vals: list[float] = []
    for m in _SPEED_PCT_RE.finditer(cleaned):
        pct = float(m.group(1) if m.group(1) is not None else m.group(2))
        speed_vals.append(pct / 100.0)
    for m in _SPEED_FASTER_RE.finditer(cleaned):
        pct = float(next(group for group in m.groups() if group is not None))
        speed_vals.append(1.0 + pct / 100.0)
    for m in _SPEED_SLOWER_RE.finditer(cleaned):
        pct = float(m.group(1) if m.group(1) is not None else m.group(2))
        speed_vals.append(1.0 - pct / 100.0)
    for m in _SPEED_MULT_RE.finditer(cleaned):
        val = float(m.group(1) if m.group(1) is not None else m.group(2))
        speed_vals.append(val)
    if reported_issue and not speed_vals:
        speed_vals.append(0.9)

    has_faster = bool(_SPEED_FASTER_RE.search(cleaned))
    has_slower = bool(_SPEED_SLOWER_RE.search(cleaned))
    if has_faster and has_slower:
        return RuleParseResult(
            False, None, False, [], "Contradictory faster and slower speed instructions."
        )
    if len(speed_vals) > 1 and any(abs(v - speed_vals[0]) > 1e-4 for v in speed_vals):
        return RuleParseResult(
            False, None, False, [], "Conflicting speed values specified."
        )

    speed_matched = bool(speed_vals) or bool(_SPEED_NORMAL_RE.search(cleaned))
    speed_multiplier = speed_vals[0] if speed_vals else DEFAULT_SPEED_MULTIPLIER
    speed_duration_m = _SPEED_DURATION_RE.search(cleaned) if speed_matched else None
    speed_duration_hours = (
        float(speed_duration_m.group(1)) if speed_duration_m is not None else None
    )

    # Extract batch offset
    batch_vals: list[float] = []
    if _BATCH_OFFPEAK_RE.search(cleaned):
        batch_vals.append(float(_OFFPEAK_START_HOUR - _BATCH_NOMINAL_START_HOUR))
    for m in _BATCH_CLOCK_RE.finditer(cleaned):
        if m.group(1):
            batch_vals.append(float((0 - _BATCH_NOMINAL_START_HOUR) % HOURS_PER_DAY))
        elif m.group(2):
            hr = int(m.group(2)) % HOURS_PER_DAY
            batch_vals.append(float((hr - _BATCH_NOMINAL_START_HOUR) % HOURS_PER_DAY))
    for m in _BATCH_OFFSET_RE.finditer(cleaned):
        batch_vals.append(float(m.group(1)))

    if len(batch_vals) > 1 and any(abs(v - batch_vals[0]) > 1e-4 for v in batch_vals):
        return RuleParseResult(
            False, None, False, [], "Conflicting batch offset targets specified."
        )
    batch_matched = bool(batch_vals) or bool(_BATCH_NO_CHANGE_RE.search(cleaned))
    batch_offset_hours = batch_vals[0] if batch_vals else DEFAULT_BATCH_OFFSET_HOURS

    # Extract rush order / order quantity delta pct
    order_vals: list[float] = []
    for m in _ORDER_PCT_RE.finditer(cleaned):
        raw_p = next(g for g in m.groups() if g is not None)
        order_vals.append(float(raw_p))
    for m in _ORDER_CUT_RE.finditer(cleaned):
        order_vals.append(-abs(float(m.group(1))))
    if not order_vals and _RUSH_KEYWORD_RE.search(cleaned):
        order_vals.append(RUSH_ORDER_DELTA_PCT)

    order_matched = bool(order_vals)
    order_delta_pct = order_vals[0] if order_vals else 0.0

    # Horizon override if stated
    horizon_m = _HORIZON_RE.search(cleaned)
    horizon_matched = horizon_m is not None
    horizon_hours = float(horizon_m.group(1)) if horizon_m is not None else DEFAULT_HORIZON_HOURS

    if not any((maint_matched, speed_matched, batch_matched, order_matched, horizon_matched, ambient_temp_m)):
        msg = (
            "Operator text contains non-actionable gate/override phrasing; please use the form."
            if _NEGATED_GUARD_RE.search(cleaned)
            else "No recognized scenario parameters in request; please use the structured form."
        )
        return RuleParseResult(False, None, False, [], msg)

    active_knobs = [maint_matched, batch_matched, speed_matched, ambient_temp_m is not None]
    if order_matched or sum(active_knobs) > 1 or horizon_matched and not any(active_knobs):
        decision_type: DecisionType = "combined"
    elif maint_matched:
        decision_type = "maintenance_shift"
    elif batch_matched:
        decision_type = "tariff_shift"
    else:
        decision_type = "speed_change"

    spec, clamped, clamp_notes, msg = clamp_and_validate_spec_dict(
        {
            "decision_type": decision_type,
            "shift_hours": shift_hours,
            "speed_multiplier": speed_multiplier,
            "speed_duration_hours": speed_duration_hours,
            "batch_offset_hours": batch_offset_hours,
            "order_quantity_delta_pct": order_delta_pct,
            "horizon_hours": horizon_hours,
            "ambient_offset_c": ambient_offset_c,
            "reported_issue": reported_issue,
        },
        source_text=text,
        scenario_id=sid,
        allow_clamp=allow_clamp,
    )
    return RuleParseResult(
        success=spec is not None,
        scenario=spec,
        clamped=clamped,
        clamp_notes=clamp_notes,
        reason=msg,
    )
