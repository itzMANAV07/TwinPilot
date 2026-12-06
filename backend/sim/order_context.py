"""Order quantity interpretation shared by the simulator and planner response."""

from __future__ import annotations

from backend.config import DEFAULT_ORDER_QTY, PCT_SCALE
from backend.schemas import ScenarioSpec, TwinSnapshot


def resolve_order_target_units(
    snapshot: TwinSnapshot, scenario: ScenarioSpec
) -> int:
    """Resolve the order target without stacking a new what-if on a prior rush shock.

    A nonzero order delta is defined as a change to the configured default order.
    With no explicit order delta, keep the quantity already active in the twin.
    """
    base_quantity = (
        DEFAULT_ORDER_QTY
        if scenario.order_quantity_delta_pct != 0.0
        else snapshot.order_quantity
    )
    return max(
        0,
        round(
            base_quantity
            * (1.0 + scenario.order_quantity_delta_pct / PCT_SCALE)
        ),
    )
