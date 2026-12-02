"""TwinModel one-step and 30-tick-ahead predictor using believed parameters theta."""

from __future__ import annotations

from dataclasses import dataclass

from backend.config import (
    ALL_ASSETS,
    AMBIENT_MEAN_C,
    ASSET_CHL1,
    ASSET_CNC1,
    ASSET_CNV1,
    ASSET_PRS1,
    ASSET_TABLE,
    BUFFER_CAPACITY_UNITS,
    CLOCK_START_MINUTE,
    DEFAULT_SPEED_MULTIPLIER,
    MINUTES_PER_HOUR,
    PRODUCTION_ASSETS,
    TWIN_INIT_WEAR_MULTIPLIER,
    TWIN_PREDICT_HORIZON_TICKS,
    WEAR_MAX,
    WEAR_MIN,
)
from backend.schemas import AssetId
from backend.sim.cell import CellFlowState, step_cell_flow
from backend.sim.physics import (
    compute_ambient_temp_c,
    compute_chiller_power_kw,
    compute_machine_power_kw,
    compute_steady_state_temp_c,
    compute_vibration_mm_s,
    compute_wear_rate_per_hour,
    step_thermal_lag_c,
)
from backend.twin.parameters import TwinTheta
from backend.twin.telemetry import TelemetryFrame


@dataclass(frozen=True)
class AssetPrediction:
    """TwinModel prediction for a single asset at a single tick."""

    tick: int
    asset_id: AssetId
    temperature: float
    vibration: float
    power_kw: float
    wear_index: float


@dataclass
class _TwinAssetBelief:
    """Internal mutable TwinModel belief state for one asset."""

    temp_c: float
    wear: float
    active_minutes_hour: float = 0.0


class TwinModel:
    """Believed-physics predictor driven strictly by theta (never reads PlantSim)."""

    def __init__(
        self,
        *,
        theta: TwinTheta | None = None,
        chiller_on: bool = True,
        initial_ambient_c: float = AMBIENT_MEAN_C,
    ) -> None:
        self._theta = theta if theta is not None else TwinTheta()
        self._chiller_on = chiller_on
        self._tick = 0
        self._flow = CellFlowState()
        self._beliefs: dict[str, _TwinAssetBelief] = {
            asset: _TwinAssetBelief(
                temp_c=initial_ambient_c,
                wear=ASSET_TABLE[asset].w0,
            )
            for asset in ALL_ASSETS
        }

    @property
    def theta(self) -> TwinTheta:
        """Return current believed parameter vector theta."""
        return self._theta

    def set_theta(self, theta: TwinTheta) -> None:
        """Update believed parameter vector theta (e.g. after recalibration/rollback)."""
        self._theta = theta

    def set_chiller(self, chiller_on: bool) -> None:
        """Update chiller active flag."""
        self._chiller_on = chiller_on

    def _clone_beliefs(self) -> dict[str, _TwinAssetBelief]:
        """Return a deep copy of internal belief states for pure lookahead rollouts."""
        return {
            asset: _TwinAssetBelief(
                temp_c=b.temp_c,
                wear=b.wear,
                active_minutes_hour=b.active_minutes_hour,
            )
            for asset, b in self._beliefs.items()
        }

    @staticmethod
    def _advance_beliefs(
        beliefs: dict[str, _TwinAssetBelief],
        *,
        tick: int,
        ambient_temp_c: float,
        speeds_by_asset: dict[str, float],
        theta: TwinTheta,
        chiller_on: bool,
    ) -> dict[str, AssetPrediction]:
        """Advance one tick using the exact cell thermal, vibration, power, wear laws."""
        clean_powers: dict[str, float] = {}
        preds: dict[str, AssetPrediction] = {}

        for asset_id in PRODUCTION_ASSETS:
            belief = beliefs[asset_id]
            s_eff = float(speeds_by_asset.get(asset_id, 0.0))
            cfg = ASSET_TABLE[asset_id]

            if s_eff > 0.0:
                belief.active_minutes_hour += 1.0
                p_kw = compute_machine_power_kw(asset_id, s_eff)
            else:
                p_kw = cfg.idle_power_kw or 0.0
            clean_powers[asset_id] = p_kw

            t_ss = compute_steady_state_temp_c(
                asset_id=asset_id,
                ambient_temp_c=ambient_temp_c,
                speed=s_eff,
                chiller_on=chiller_on,
                wear=belief.wear,
            )
            belief.temp_c = step_thermal_lag_c(belief.temp_c, t_ss)
            applied_bias = theta.temp_bias if asset_id == ASSET_PRS1 else 0.0
            meas_temp_pred = belief.temp_c + applied_bias
            vib_pred = compute_vibration_mm_s(belief.wear, s_eff)

            preds[asset_id] = AssetPrediction(
                tick=tick,
                asset_id=asset_id,  # type: ignore[arg-type]
                temperature=meas_temp_pred,
                vibration=vib_pred,
                power_kw=p_kw,
                wear_index=belief.wear,
            )

        if (tick + 1) % MINUTES_PER_HOUR == 0:
            for asset_id in PRODUCTION_ASSETS:
                belief = beliefs[asset_id]
                active_frac = min(
                    1.0, belief.active_minutes_hour / float(MINUTES_PER_HOUR)
                )
                belief.active_minutes_hour = 0.0
                if active_frac > 0.0:
                    s_nom = float(speeds_by_asset.get(ASSET_PRS1, DEFAULT_SPEED_MULTIPLIER))
                    s_wear = s_nom if s_nom > 0.0 else DEFAULT_SPEED_MULTIPLIER
                    applied_wear_mult = (
                        theta.wear_multiplier
                        if asset_id == ASSET_PRS1
                        else TWIN_INIT_WEAR_MULTIPLIER
                    )
                    dw = (
                        compute_wear_rate_per_hour(
                            asset_id=asset_id,
                            temp_c=belief.temp_c,
                            speed=s_wear,
                            wear_multiplier=applied_wear_mult,
                        )
                        * active_frac
                    )
                    belief.wear = min(WEAR_MAX, max(WEAR_MIN, belief.wear + dw))

        p_chl = (
            compute_chiller_power_kw(
                float(speeds_by_asset.get(ASSET_CNC1, 0.0)),
                float(speeds_by_asset.get(ASSET_PRS1, 0.0)),
                ambient_temp_c,
            )
            if chiller_on
            else 0.0
        )
        beliefs[ASSET_CHL1].temp_c = ambient_temp_c
        preds[ASSET_CHL1] = AssetPrediction(
            tick=tick,
            asset_id=ASSET_CHL1,  # type: ignore[arg-type]
            temperature=ambient_temp_c,
            vibration=0.0,
            power_kw=p_chl,
            wear_index=0.0,
        )
        return preds

    def predict_one_step(
        self,
        *,
        ambient_temp_c: float,
        speeds_by_asset: dict[str, float],
        advance_state: bool = True,
    ) -> dict[str, AssetPrediction]:
        """Predict next-tick temperature, vibration, and power using believed theta."""
        target_beliefs = self._beliefs if advance_state else self._clone_beliefs()
        tick_idx = self._tick
        preds = self._advance_beliefs(
            target_beliefs,
            tick=tick_idx,
            ambient_temp_c=ambient_temp_c,
            speeds_by_asset=speeds_by_asset,
            theta=self._theta,
            chiller_on=self._chiller_on,
        )
        if advance_state:
            self._tick += 1
        return preds

    def step_from_frames(
        self, frames: list[TelemetryFrame]
    ) -> dict[str, AssetPrediction]:
        """Advance TwinModel by one tick using only ambient input and speed commands."""
        if not frames:
            return {}
        ambient_temp_c = frames[0].ambient_temp_c
        speeds_by_asset = {
            f.asset_id: f.rpm_multiplier
            for f in frames
            if f.asset_id in PRODUCTION_ASSETS
        }
        for f in frames:
            if f.asset_id == ASSET_PRS1:
                self._flow.buf_cnc_prs = f.queue_length
            elif f.asset_id == ASSET_CNV1:
                self._flow.buf_prs_cnv = f.queue_length
        return self.predict_one_step(
            ambient_temp_c=ambient_temp_c,
            speeds_by_asset=speeds_by_asset,
            advance_state=True,
        )

    def predict_ahead(
        self,
        *,
        n_steps: int = TWIN_PREDICT_HORIZON_TICKS,
        ambient_temps: list[float] | None = None,
        ambient_offset_c: float = 0.0,
        speeds_by_asset: dict[str, float] | None = None,
        nominal_speed: float = DEFAULT_SPEED_MULTIPLIER,
    ) -> list[dict[str, AssetPrediction]]:
        """Roll forward n_steps (default 30) without mutating internal TwinModel beliefs."""
        sim_beliefs = self._clone_beliefs()
        sim_flow = self._flow.clone()
        cycle_f = self._theta.cycle_factor

        trajectory: list[dict[str, AssetPrediction]] = []
        for step_offset in range(n_steps):
            tick_idx = self._tick + step_offset
            if ambient_temps is not None and step_offset < len(ambient_temps):
                t_amb = ambient_temps[step_offset]
            else:
                t_amb = compute_ambient_temp_c(
                    CLOCK_START_MINUTE + tick_idx, ambient_offset_c, 0.0
                )

            step_speeds = (
                speeds_by_asset
                if speeds_by_asset is not None
                else step_cell_flow(sim_flow, nominal_speed, cycle_f)
            )

            preds = self._advance_beliefs(
                sim_beliefs,
                tick=tick_idx,
                ambient_temp_c=t_amb,
                speeds_by_asset=step_speeds,
                theta=self._theta,
                chiller_on=self._chiller_on,
            )
            trajectory.append(preds)
        return trajectory
