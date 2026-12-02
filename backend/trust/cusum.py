"""Validation-only CUSUM tracker on PRS1 temperature residuals and 300-tick R history."""

from __future__ import annotations

from collections import deque
from dataclasses import dataclass

from backend.config import (
    CUSUM_SLACK_K_SIGMA,
    CUSUM_THRESHOLD_H_SIGMA,
    R_HISTORY_LENGTH,
    TAG_SIGMAS,
)
from backend.schemas import OverallTrustStatus, ResidualPoint


@dataclass(frozen=True)
class CusumStatus:
    """Snapshot of two-sided tabular CUSUM state on PRS1 temperature residuals."""

    s_pos: float
    s_neg: float
    statistic: float
    triggered: bool
    first_trigger_tick: int | None
    last_tick: int | None
    slack_k: float
    threshold_h: float


class CusumMonitor:
    """Tabular CUSUM statistic on PRS1 temperature residuals (Prompt 10 validation only).

    Strictly observational: it never reads, raises, or clears the live drift flag.
    """

    def __init__(
        self,
        *,
        slack_k: float | None = None,
        threshold_h: float | None = None,
    ) -> None:
        sigma_t = TAG_SIGMAS["PRS1_temp_c"]
        self.slack_k = float(
            slack_k if slack_k is not None else CUSUM_SLACK_K_SIGMA * sigma_t
        )
        self.threshold_h = float(
            threshold_h if threshold_h is not None else CUSUM_THRESHOLD_H_SIGMA * sigma_t
        )
        self._s_pos: float = 0.0
        self._s_neg: float = 0.0
        self._triggered: bool = False
        self._first_trigger_tick: int | None = None
        self._last_tick: int | None = None
        self._history: deque[CusumStatus] = deque(maxlen=R_HISTORY_LENGTH)

    def reset(self) -> None:
        """Reset cumulative CUSUM accumulators."""
        self._s_pos = 0.0
        self._s_neg = 0.0
        self._triggered = False
        self._first_trigger_tick = None
        self._last_tick = None
        self._history.clear()

    def update(self, tick: int, residual_c: float) -> CusumStatus:
        """Advance CUSUM accumulators by one tick given PRS1 temperature residual."""
        r = float(residual_c)
        self._s_pos = max(0.0, self._s_pos + r - self.slack_k)
        self._s_neg = max(0.0, self._s_neg - r - self.slack_k)
        stat = max(self._s_pos, self._s_neg)
        self._triggered = stat > self.threshold_h
        if self._triggered and self._first_trigger_tick is None:
            self._first_trigger_tick = tick
        self._last_tick = tick
        snap = self.status
        self._history.append(snap)
        return snap

    @property
    def status(self) -> CusumStatus:
        """Return immutable current CUSUM status."""
        return CusumStatus(
            s_pos=self._s_pos,
            s_neg=self._s_neg,
            statistic=max(self._s_pos, self._s_neg),
            triggered=self._triggered,
            first_trigger_tick=self._first_trigger_tick,
            last_tick=self._last_tick,
            slack_k=self.slack_k,
            threshold_h=self.threshold_h,
        )

    def get_history(self) -> list[CusumStatus]:
        """Return recent CUSUM status history."""
        return list(self._history)


class ResidualHistoryTracker:
    """Stores the trailing 300 tick-stamped ResidualPoint records with event markers."""

    def __init__(self, maxlen: int = R_HISTORY_LENGTH) -> None:
        self._points: deque[ResidualPoint] = deque(maxlen=maxlen)
        self._pending_markers: deque[str] = deque()

    def schedule_marker(self, marker: str) -> None:
        """Queue an event marker to tag the next ingested tick (e.g. inject_drift)."""
        self._pending_markers.append(marker)

    def record(
        self,
        *,
        tick: int,
        r_value: float,
        status: OverallTrustStatus,
        tag_errors: dict[str, float],
        event_marker: str | None = None,
    ) -> ResidualPoint:
        """Append a ResidualPoint for the current tick, consuming queued markers if present."""
        marker = event_marker
        if marker is None and self._pending_markers:
            marker = self._pending_markers.popleft()
        point = ResidualPoint(
            tick=tick,
            r_value=max(0.0, min(1.0, float(r_value))),
            status=status,
            event_marker=marker,
            tag_errors=dict(tag_errors),
        )
        self._points.append(point)
        return point

    def attach_marker_latest(
        self,
        marker: str,
        *,
        r_value: float | None = None,
        status: OverallTrustStatus | None = None,
        tag_errors: dict[str, float] | None = None,
    ) -> ResidualPoint | None:
        """Attach an immediate marker (e.g. recalibrate, rollback) to the latest point."""
        if not self._points:
            self.schedule_marker(marker)
            return None
        latest = self._points[-1]
        combined_marker = (
            marker
            if latest.event_marker is None or latest.event_marker == marker
            else f"{latest.event_marker},{marker}"
        )
        updated = ResidualPoint(
            tick=latest.tick,
            r_value=(
                max(0.0, min(1.0, float(r_value)))
                if r_value is not None
                else latest.r_value
            ),
            status=status if status is not None else latest.status,
            event_marker=combined_marker,
            tag_errors=dict(tag_errors) if tag_errors is not None else dict(latest.tag_errors),
        )
        self._points[-1] = updated
        return updated

    def get_history(self, limit: int | None = None) -> list[ResidualPoint]:
        """Return copies of recent ResidualPoint entries."""
        items = list(self._points)
        if limit is not None and limit >= 0:
            items = items[-limit:]
        return [p.model_copy(deep=True) for p in items]
