"""SimPy discrete-event cell model and v4 physics functions for TwinPilot."""

from __future__ import annotations

from dataclasses import dataclass, field
import math
from typing import Callable, Iterable

import numpy as np
import simpy

from backend.config import (
    AMBIENT_AMP_C,
    AMBIENT_MEAN_C,
    AMBIENT_NOISE_SIGMA_C,
    AMBIENT_P90_C,
    AMBIENT_PEAK_OFFSET_MIN,
    ASSET_CNC1,
    ASSET_CNV1,
    ASSET_PRS1,
    ASSET_TABLE,
    BATCH_DURATION_HOURS,
    BATCH_EXTRA_POWER_KW,
    BUFFER_CAPACITY_UNITS,
    CELSIUS_TO_KELVIN,
    CHILLER_COOLING_REDUCTION,
    CHILLER_COP_BASE,
    CHILLER_COP_MAX,
    CHILLER_COP_MIN,
    CHILLER_COP_REF_AMBIENT_C,
    CHILLER_COP_SLOPE,
    CHILLER_HEAT_FRACTION,
    DEFAULT_SPEED_MULTIPLIER,
    DT_FRIC_C,
    HAZARD_C,
    HAZARD_H0_PER_HOUR,
    HOURS_PER_DAY,
    MAINTENANCE_DURATION_HOURS,
    MAINTENANCE_RESET_WEAR,
    MIN_REPAIR_TICKS,
    MINUTES_PER_DAY,
    MINUTES_PER_HOUR,
    PCT_SCALE,
    POWER_LINEAR_WEIGHT,
    POWER_QUADRATIC_WEIGHT,
    PROC_TIME_LOGNORMAL_SIGMA,
    PRODUCTION_ASSETS,
    REPAIR_LOGNORMAL_SIGMA,
    REPAIR_MEDIAN_HOURS,
    REPAIR_RESET_WEAR,
    SPEED_THERMAL_EXPONENT,
    TARIFF_BANDS,
    THERMAL_LAG_TAU_MIN,
    VIB_BASE_MM_S,
    VIB_SPEED_COEFF,
    VIB_WEAR_COEFF,
    W_GATE,
    WEAR_EA_OVER_R_K,
    WEAR_MAX,
    WEAR_MIN,
    WEAR_SPEED_EXPONENT,
    WEAR_T_REF_K,
)
from backend.schemas import ScenarioSpec, TwinSnapshot
from backend.twin.parameters import TwinTheta, theta_from_snapshot


def compute_machine_power_kw(asset_id: str, speed: float) -> float:
    """Compute running electric power (kW) using the v4 power law (no cubic law)."""
    cfg = ASSET_TABLE[asset_id]
    if cfg.rated_power_kw is None or cfg.idle_power_kw is None:
        return 0.0
    p_idle = cfg.idle_power_kw
    p_rated = cfg.rated_power_kw
    if asset_id in (ASSET_CNC1, ASSET_PRS1):
        scale = POWER_LINEAR_WEIGHT * speed + POWER_QUADRATIC_WEIGHT * (speed**2)
        return p_idle + (p_rated - p_idle) * scale
    if asset_id == ASSET_CNV1:
        return p_idle + (p_rated - p_idle) * speed
    return 0.0


def compute_chiller_cop(ambient_temp_c: float) -> float:
    """Compute chiller COP clipped to [CHILLER_COP_MIN, CHILLER_COP_MAX]."""
    raw = CHILLER_COP_BASE - CHILLER_COP_SLOPE * (
        ambient_temp_c - CHILLER_COP_REF_AMBIENT_C
    )
    return min(CHILLER_COP_MAX, max(CHILLER_COP_MIN, raw))


def compute_chiller_power_kw(
    p_cnc1_kw: float, p_prs1_kw: float, ambient_temp_c: float
) -> float:
    """Compute CHL1 electric power from CNC1 and PRS1 power and ambient COP."""
    cop = compute_chiller_cop(ambient_temp_c)
    return CHILLER_HEAT_FRACTION * (p_cnc1_kw + p_prs1_kw) / cop


def compute_ambient_temp_c(
    clock_min: int, ambient_offset_c: float = 0.0, noise_c: float = 0.0
) -> float:
    """Compute ambient temperature (C) from diurnal cycle, forecast offset, and noise."""
    phase = (
        2.0 * math.pi * (clock_min - AMBIENT_PEAK_OFFSET_MIN) / float(MINUTES_PER_DAY)
    )
    return AMBIENT_MEAN_C + ambient_offset_c + AMBIENT_AMP_C * math.sin(phase) + noise_c


def compute_steady_state_temp_c(
    asset_id: str,
    ambient_temp_c: float,
    speed: float,
    chiller_on: bool,
    wear: float,
) -> float:
    """Compute steady-state asset temperature (C) for active speed and wear."""
    if speed <= 0.0:
        return ambient_temp_c
    dt_asset = ASSET_TABLE[asset_id].dt_c
    chiller_factor = (1.0 - CHILLER_COOLING_REDUCTION) if chiller_on else 1.0
    return (
        ambient_temp_c
        + dt_asset * (speed**SPEED_THERMAL_EXPONENT) * chiller_factor
        + DT_FRIC_C * wear
    )


def compute_gate_steady_state_temp_c(
    speed: float, asset_id: str = ASSET_PRS1
) -> float:
    """Compute deterministic steady-state gate temperature at P90 ambient and w_gate."""
    return compute_steady_state_temp_c(
        asset_id=asset_id,
        ambient_temp_c=AMBIENT_P90_C,
        speed=speed,
        chiller_on=True,
        wear=W_GATE,
    )


def step_thermal_lag_c(
    current_temp_c: float,
    steady_state_temp_c: float,
    tau_min: float = THERMAL_LAG_TAU_MIN,
) -> float:
    """Advance first-order thermal lag by one tick (1 minute)."""
    alpha = 1.0 - math.exp(-1.0 / tau_min)
    return current_temp_c + (steady_state_temp_c - current_temp_c) * alpha


def compute_vibration_mm_s(
    wear: float, speed: float, noise_mm_s: float = 0.0
) -> float:
    """Compute vibration RMS (mm/s) from wear index, speed, and noise."""
    return max(
        0.0,
        VIB_BASE_MM_S
        + VIB_WEAR_COEFF * wear
        + VIB_SPEED_COEFF * (speed - DEFAULT_SPEED_MULTIPLIER)
        + noise_mm_s,
    )


def compute_wear_rate_per_hour(
    asset_id: str,
    temp_c: float,
    speed: float,
    wear_multiplier: float = 1.0,
) -> float:
    """Compute Arrhenius-style hourly wear rate dw/dt using Kelvin temperature."""
    k0 = ASSET_TABLE[asset_id].k0_per_hour
    if k0 <= 0.0 or speed <= 0.0:
        return 0.0
    temp_k = temp_c + CELSIUS_TO_KELVIN
    arrhenius = math.exp(
        WEAR_EA_OVER_R_K * ((1.0 / WEAR_T_REF_K) - (1.0 / temp_k))
    )
    return wear_multiplier * k0 * arrhenius * (speed**WEAR_SPEED_EXPONENT)


def compute_hourly_failure_prob(wear: float) -> float:
    """Convert hourly exponential hazard h(w) into 1-hour failure probability."""
    hazard = HAZARD_H0_PER_HOUR * math.exp(HAZARD_C * wear)
    return 1.0 - math.exp(-hazard)


def get_tariff_rate_per_kwh(clock_min: int) -> float:
    """Return ToU electricity tariff rate per kWh for the given clock minute."""
    hour = (clock_min // MINUTES_PER_HOUR) % HOURS_PER_DAY
    for band in TARIFF_BANDS:
        if band.start_hour < band.end_hour:
            if band.start_hour <= hour < band.end_hour:
                return band.rate_per_kwh
        elif hour >= band.start_hour or hour < band.end_hour:
            return band.rate_per_kwh
    return TARIFF_BANDS[0].rate_per_kwh


def _require_cycle_time(asset_id: str) -> float:
    """Return configured cycle time (min/unit) for a production asset."""
    cycle = ASSET_TABLE[asset_id].cycle_time_min
    if cycle is None or cycle <= 0.0:
        raise ValueError(f"Asset {asset_id} has no valid cycle_time_min.")
    return cycle


@dataclass
class CellFlowState:
    """Discrete 1-minute buffer flow state shared by PlantSim and TwinModel lookahead."""

    buf_cnc_prs: int = 4
    buf_prs_cnv: int = 0
    cnc_prog: float = 0.0
    prs_prog: float = 0.0
    cnv_prog: float = 0.0
    prs_has_part: bool = True
    cnv_has_part: bool = False

    def clone(self) -> CellFlowState:
        """Return an independent copy of the buffer flow state."""
        return CellFlowState(
            buf_cnc_prs=self.buf_cnc_prs,
            buf_prs_cnv=self.buf_prs_cnv,
            cnc_prog=self.cnc_prog,
            prs_prog=self.prs_prog,
            cnv_prog=self.cnv_prog,
            prs_has_part=self.prs_has_part,
            cnv_has_part=self.cnv_has_part,
        )


def step_cell_flow(
    flow: CellFlowState, speed: float, cycle_factor: float
) -> dict[str, float]:
    """Advance discrete buffer/unit progress by 1 tick and return active asset speeds."""
    cnc_rate = speed / (_require_cycle_time(ASSET_CNC1) * cycle_factor)
    prs_rate = speed / (_require_cycle_time(ASSET_PRS1) * cycle_factor)
    cnv_rate = speed / (_require_cycle_time(ASSET_CNV1) * cycle_factor)

    # 1. CNC1: processes unit and deposits into buf_cnc_prs when space exists.
    if flow.cnc_prog < 1.0:
        cnc_s = speed
        flow.cnc_prog += cnc_rate
    else:
        cnc_s = 0.0
    if flow.cnc_prog >= 1.0 and flow.buf_cnc_prs < BUFFER_CAPACITY_UNITS:
        flow.buf_cnc_prs += 1
        flow.cnc_prog -= 1.0
        if cnc_s == 0.0:
            cnc_s = speed

    # 2. PRS1: pulls from buf_cnc_prs, processes, deposits into buf_prs_cnv.
    if not flow.prs_has_part and flow.buf_cnc_prs > 0:
        flow.buf_cnc_prs -= 1
        flow.prs_has_part = True
        flow.prs_prog = 0.0
    if flow.prs_has_part:
        if flow.prs_prog < 1.0:
            prs_s = speed
            flow.prs_prog += prs_rate
        else:
            prs_s = 0.0
        if flow.prs_prog >= 1.0 and flow.buf_prs_cnv < BUFFER_CAPACITY_UNITS:
            flow.buf_prs_cnv += 1
            if flow.buf_cnc_prs > 0:
                flow.buf_cnc_prs -= 1
                flow.prs_prog -= 1.0
            else:
                flow.prs_has_part = False
                flow.prs_prog = 0.0
    else:
        prs_s = 0.0

    # 3. CNV1: pulls from buf_prs_cnv, processes, exits cell.
    if not flow.cnv_has_part and flow.buf_prs_cnv > 0:
        flow.buf_prs_cnv -= 1
        flow.cnv_has_part = True
        flow.cnv_prog = 0.0
    if flow.cnv_has_part:
        cnv_s = speed
        flow.cnv_prog += cnv_rate
        if flow.cnv_prog >= 1.0:
            if flow.buf_prs_cnv > 0:
                flow.buf_prs_cnv -= 1
                flow.cnv_prog -= 1.0
            else:
                flow.cnv_has_part = False
                flow.cnv_prog = 0.0
    else:
        cnv_s = 0.0

    return {
        ASSET_CNC1: cnc_s,
        ASSET_PRS1: prs_s,
        ASSET_CNV1: cnv_s,
    }


def _build_tariff_schedule(start_clock_min: int, horizon_ticks: int) -> np.ndarray:
    """Precompute per-tick tariff rate array for fast energy cost accumulation."""
    hours = (
        (start_clock_min + np.arange(horizon_ticks)) // MINUTES_PER_HOUR
    ) % HOURS_PER_DAY
    rates = np.empty(horizon_ticks, dtype=np.float64)
    for band in TARIFF_BANDS:
        if band.start_hour < band.end_hour:
            mask = (hours >= band.start_hour) & (hours < band.end_hour)
        else:
            mask = (hours >= band.start_hour) | (hours < band.end_hour)
        rates[mask] = band.rate_per_kwh
    return rates


@dataclass(frozen=True)
class RunRandomStreams:
    """Independent per-source numpy Generators spawned via SeedSequence for CRN."""

    proc_rngs: dict[str, np.random.Generator]
    fail_rngs: dict[str, np.random.Generator]
    repair_rngs: dict[str, np.random.Generator]
    ambient_rng: np.random.Generator


def spawn_run_streams(base_seed: int, run_index: int) -> RunRandomStreams:
    """Spawn independent CRN random streams keyed by (base_seed, run_index)."""
    root = np.random.SeedSequence([base_seed, run_index])
    proc_ss, fail_ss, repair_ss, amb_ss = root.spawn(4)
    proc_children = proc_ss.spawn(len(PRODUCTION_ASSETS))
    fail_children = fail_ss.spawn(len(PRODUCTION_ASSETS))
    repair_children = repair_ss.spawn(len(PRODUCTION_ASSETS))
    return RunRandomStreams(
        proc_rngs={
            asset: np.random.default_rng(child)
            for asset, child in zip(PRODUCTION_ASSETS, proc_children)
        },
        fail_rngs={
            asset: np.random.default_rng(child)
            for asset, child in zip(PRODUCTION_ASSETS, fail_children)
        },
        repair_rngs={
            asset: np.random.default_rng(child)
            for asset, child in zip(PRODUCTION_ASSETS, repair_children)
        },
        ambient_rng=np.random.default_rng(amb_ss),
    )


@dataclass(frozen=True)
class CellSimOptions:
    """Execution options for single-episode cell simulation and unit verification."""

    noise_enabled: bool = True
    failures_enabled: bool = True
    maintenance_enabled: bool = True
    batch_enabled: bool = True
    active_assets: tuple[str, ...] = PRODUCTION_ASSETS


@dataclass
class EpisodeResult:
    """Raw per-run output from a single SimPy simulation episode."""

    units_started: int
    units_completed_by_due: int
    units_completed_horizon: int
    completion_time_hours: float
    on_time: bool
    energy_cost: float
    energy_kwh: float
    critical_breakdown: bool
    unplanned_downtime_hours: float
    prs1_max_temp_c: float
    prs1_final_wear: float
    prs1_measured_final_temp_c: float
    proc_draws_by_asset: dict[str, list[float]] = field(default_factory=dict)


@dataclass
class _MachineRuntime:
    """Mutable SimPy runtime state for a single cell station."""

    asset_id: str
    temp_c: float
    wear: float
    is_processing: bool = False
    current_seg_start: float = 0.0
    busy_time_total: float = 0.0
    prev_busy_snapshot: float = 0.0
    under_maint: bool = False
    under_repair: bool = False
    in_batch: bool = False
    maint_remaining_ticks: int = 0
    repair_remaining_ticks: int = 0
    down_event: simpy.Event | None = None
    active_minutes_hour: float = 0.0
    started_count: int = 0
    proc_draws: list[float] = field(default_factory=list)
    process: simpy.Process | None = None

    @property
    def is_down(self) -> bool:
        """Return True while the machine cannot process order units."""
        return self.under_maint or self.under_repair or self.in_batch

    def current_busy_time(self, now: float) -> float:
        """Return exact cumulative active processing minutes up to `now`."""
        if self.is_processing:
            return self.busy_time_total + max(0.0, now - self.current_seg_start)
        return self.busy_time_total


class _ProcDrawSource:
    """Pre-buffered per-asset lognormal multiplier stream isolated for CRN."""

    def __init__(
        self,
        rng: np.random.Generator | None,
        noise_enabled: bool,
        chunk_size: int,
    ) -> None:
        self._rng = rng
        self._noise_enabled = noise_enabled
        self._chunk_size = max(1, chunk_size)
        self._buf: np.ndarray = np.empty(0, dtype=np.float64)
        self._pos = 0

    def next_factor(self) -> float:
        """Return the next lognormal processing time multiplier."""
        if not self._noise_enabled or self._rng is None:
            return 1.0
        if self._pos >= len(self._buf):
            self._buf = self._rng.lognormal(
                mean=0.0,
                sigma=PROC_TIME_LOGNORMAL_SIGMA,
                size=self._chunk_size,
            )
            self._pos = 0
        val = float(self._buf[self._pos])
        self._pos += 1
        return val


def _wait_while_down(
    env: simpy.Environment, machine: _MachineRuntime
) -> Iterable[simpy.Event]:
    """Yield until the machine leaves maintenance, repair, or batch downtime."""
    while machine.is_down:
        if machine.down_event is None or machine.down_event.triggered:
            machine.down_event = env.event()
        try:
            yield machine.down_event
        except simpy.Interrupt:
            continue


def _transfer_unit(
    env: simpy.Environment,
    machine: _MachineRuntime,
    container: simpy.Container,
    *,
    is_get: bool,
    stop_flag: dict[str, bool],
) -> Iterable[simpy.Event]:
    """Acquire or deposit one unit across a buffer cleanly across interrupts."""
    while True:
        yield from _wait_while_down(env, machine)
        if is_get and stop_flag["done"]:
            return False
        req = container.get(1) if is_get else container.put(1)
        try:
            yield req
            return True
        except simpy.Interrupt:
            if not req.triggered:
                req.cancel()
                continue
            return True


def _run_machine_process(
    env: simpy.Environment,
    machine: _MachineRuntime,
    buf_in: simpy.Container | None,
    buf_out: simpy.Container | None,
    draw_source: _ProcDrawSource,
    nominal_cycle_min: float,
    max_units_to_start: int | None,
    stop_flag: dict[str, bool],
    on_complete_callback: Callable[[float], None] | None,
) -> Iterable[simpy.Event]:
    """SimPy process modeling unit intake, processing with interrupts, and output."""
    while not stop_flag["done"]:
        if max_units_to_start is not None and machine.started_count >= max_units_to_start:
            return

        if buf_in is not None:
            acquired = yield from _transfer_unit(
                env, machine, buf_in, is_get=True, stop_flag=stop_flag
            )
            if not acquired:
                return
        else:
            yield from _wait_while_down(env, machine)

        if stop_flag["done"]:
            return

        machine.started_count += 1
        factor = draw_source.next_factor()
        machine.proc_draws.append(factor)
        remaining = nominal_cycle_min * factor

        while remaining > 0.0:
            yield from _wait_while_down(env, machine)
            machine.is_processing = True
            seg_start = float(env.now)
            machine.current_seg_start = seg_start
            try:
                yield env.timeout(remaining)
                machine.busy_time_total += float(env.now) - seg_start
                remaining = 0.0
            except simpy.Interrupt:
                elapsed = float(env.now) - seg_start
                machine.busy_time_total += elapsed
                remaining = max(0.0, remaining - elapsed)
            finally:
                machine.is_processing = False

        if buf_out is not None:
            yield from _transfer_unit(
                env, machine, buf_out, is_get=False, stop_flag=stop_flag
            )

        if on_complete_callback is not None:
            on_complete_callback(float(env.now))


def _resolve_maintenance_asset(scenario: ScenarioSpec) -> str:
    """Select which production asset receives the scenario maintenance window."""
    if scenario.asset_id in PRODUCTION_ASSETS and scenario.shift_hours != 0.0:
        return scenario.asset_id
    return ASSET_PRS1


def _interrupt_if_running(machine: _MachineRuntime) -> None:
    """Interrupt a machine SimPy process when entering downtime."""
    if machine.process is not None and machine.process.is_alive:
        machine.process.interrupt("downtime")


def _release_if_ready(machine: _MachineRuntime) -> None:
    """Wake a machine SimPy process when all downtime conditions clear."""
    if (
        not machine.is_down
        and machine.down_event is not None
        and not machine.down_event.triggered
    ):
        machine.down_event.succeed()
        machine.down_event = None


def run_cell_episode(
    snapshot: TwinSnapshot,
    scenario: ScenarioSpec,
    theta: TwinTheta | None = None,
    streams: RunRandomStreams | None = None,
    options: CellSimOptions | None = None,
) -> EpisodeResult:
    """Run one deterministic or seeded SimPy episode starting from snapshot."""
    active_theta = theta if theta is not None else theta_from_snapshot(snapshot)
    opts = options if options is not None else CellSimOptions()
    active_assets: tuple[str, ...] = tuple(opts.active_assets)

    horizon_ticks = max(1, round(scenario.horizon_hours * MINUTES_PER_HOUR))
    horizon_hours = horizon_ticks / float(MINUTES_PER_HOUR)
    n_hours = math.ceil(horizon_ticks / float(MINUTES_PER_HOUR))
    speed = scenario.speed_multiplier

    order_qty_total = max(
        0,
        round(
            snapshot.order_quantity
            * (1.0 + scenario.order_quantity_delta_pct / PCT_SCALE)
        ),
    )
    due_rel_tick = max(0, snapshot.order_due_tick - snapshot.tick)
    remaining_order_units = max(0, order_qty_total - snapshot.order_completed_units)
    in_buffers = (
        snapshot.buffer_cnc_to_prs + snapshot.buffer_prs_to_cnv
        if len(active_assets) > 1
        else 0
    )
    max_new_starts = max(0, remaining_order_units - in_buffers)

    maint_asset = _resolve_maintenance_asset(scenario)
    maint_start_abs = max(
        snapshot.tick,
        snapshot.maintenance_start_tick
        + round(scenario.shift_hours * MINUTES_PER_HOUR),
    )
    maint_start_rel = maint_start_abs - snapshot.tick
    maint_dur_ticks = round(MAINTENANCE_DURATION_HOURS * MINUTES_PER_HOUR)

    batch_start_abs = snapshot.batch_start_tick + round(
        scenario.batch_offset_hours * MINUTES_PER_HOUR
    )
    batch_dur_ticks = round(BATCH_DURATION_HOURS * MINUTES_PER_HOUR)
    batch_elapsed_before = max(0, snapshot.tick - batch_start_abs)
    batch_remaining_ticks = (
        max(0, batch_dur_ticks - batch_elapsed_before) if opts.batch_enabled else 0
    )
    batch_start_rel = max(0, batch_start_abs - snapshot.tick)

    if opts.noise_enabled and streams is not None:
        amb_noise = streams.ambient_rng.normal(
            0.0, AMBIENT_NOISE_SIGMA_C, size=horizon_ticks
        )
    else:
        amb_noise = np.zeros(horizon_ticks, dtype=np.float64)

    fail_uniforms: dict[str, np.ndarray] = {}
    for asset_id in active_assets:
        if opts.failures_enabled and streams is not None:
            fail_uniforms[asset_id] = streams.fail_rngs[asset_id].random(size=n_hours)
        else:
            fail_uniforms[asset_id] = np.ones(n_hours, dtype=np.float64)

    tariff_rates = _build_tariff_schedule(snapshot.clock_minutes, horizon_ticks)
    clock_mins = snapshot.clock_minutes + np.arange(horizon_ticks)
    phases = (
        2.0
        * math.pi
        * (clock_mins - AMBIENT_PEAK_OFFSET_MIN)
        / float(MINUTES_PER_DAY)
    )
    ambient_series = (
        AMBIENT_MEAN_C
        + snapshot.ambient_offset_c
        + AMBIENT_AMP_C * np.sin(phases)
        + amb_noise
    )

    env = simpy.Environment()
    machines: dict[str, _MachineRuntime] = {}
    for asset_id in active_assets:
        snap_asset = snapshot.assets[asset_id]
        machines[asset_id] = _MachineRuntime(
            asset_id=asset_id,
            temp_c=snap_asset.temp_c,
            wear=snap_asset.wear,
            under_maint=snap_asset.under_maintenance,
            under_repair=snap_asset.under_repair,
            maint_remaining_ticks=(
                snap_asset.remaining_downtime_ticks
                if snap_asset.under_maintenance
                else 0
            ),
            repair_remaining_ticks=(
                snap_asset.remaining_downtime_ticks
                if snap_asset.under_repair
                else 0
            ),
        )

    stop_flag = {"done": remaining_order_units == 0}
    stats: dict[str, float | int | bool | None] = {
        "completed_in_horizon": 0,
        "completed_by_due": 0,
        "completion_tick": 0.0 if remaining_order_units == 0 else None,
        "energy_kwh": 0.0,
        "energy_cost": 0.0,
        "critical_breakdown": False,
        "unplanned_downtime_ticks": 0,
        "prs1_max_temp_c": (
            machines[ASSET_PRS1].temp_c
            if ASSET_PRS1 in machines
            else snapshot.ambient_temp_c
        ),
    }

    def on_unit_completed(now_tick: float) -> None:
        stats["completed_in_horizon"] = int(stats["completed_in_horizon"]) + 1
        if now_tick <= float(due_rel_tick):
            stats["completed_by_due"] = int(stats["completed_by_due"]) + 1
        if (
            stats["completion_tick"] is None
            and int(stats["completed_in_horizon"]) >= remaining_order_units
        ):
            stats["completion_tick"] = now_tick
            stop_flag["done"] = True

    if len(active_assets) == len(PRODUCTION_ASSETS) and active_assets == PRODUCTION_ASSETS:
        buf_cnc_prs = simpy.Container(
            env, capacity=BUFFER_CAPACITY_UNITS, init=snapshot.buffer_cnc_to_prs
        )
        buf_prs_cnv = simpy.Container(
            env, capacity=BUFFER_CAPACITY_UNITS, init=snapshot.buffer_prs_to_cnv
        )
        io_map: dict[
            str,
            tuple[
                simpy.Container | None,
                simpy.Container | None,
                int | None,
                Callable[[float], None] | None,
            ],
        ] = {
            ASSET_CNC1: (None, buf_cnc_prs, max_new_starts, None),
            ASSET_PRS1: (buf_cnc_prs, buf_prs_cnv, None, None),
            ASSET_CNV1: (buf_prs_cnv, None, None, on_unit_completed),
        }
    else:
        single_asset = active_assets[0]
        io_map = {
            single_asset: (None, None, remaining_order_units, on_unit_completed)
        }

    for asset_id in active_assets:
        cfg = ASSET_TABLE[asset_id]
        cycle_min = (cfg.cycle_time_min or 1.0) * active_theta.cycle_factor / speed
        chunk_est = max(64, math.ceil(horizon_ticks / max(0.5, cycle_min)) + 32)
        draw_src = _ProcDrawSource(
            rng=streams.proc_rngs[asset_id] if streams is not None else None,
            noise_enabled=opts.noise_enabled,
            chunk_size=chunk_est,
        )
        buf_in, buf_out, max_starts, callback = io_map[asset_id]
        machine = machines[asset_id]
        machine.process = env.process(
            _run_machine_process(
                env=env,
                machine=machine,
                buf_in=buf_in,
                buf_out=buf_out,
                draw_source=draw_src,
                nominal_cycle_min=cycle_min,
                max_units_to_start=max_starts,
                stop_flag=stop_flag,
                on_complete_callback=callback,
            )
        )

    def physics_and_clock() -> Iterable[simpy.Event]:
        nonlocal batch_remaining_ticks
        repair_log_mean = math.log(REPAIR_MEDIAN_HOURS)
        for tick in range(horizon_ticks):
            if opts.maintenance_enabled and maint_asset in machines and tick == maint_start_rel:
                m_target = machines[maint_asset]
                m_target.under_maint = True
                m_target.maint_remaining_ticks = maint_dur_ticks
                if m_target.in_batch:
                    m_target.in_batch = False
                _interrupt_if_running(m_target)

            if ASSET_PRS1 in machines and batch_remaining_ticks > 0 and tick >= batch_start_rel:
                prs = machines[ASSET_PRS1]
                if not prs.under_maint and not prs.under_repair and not prs.in_batch:
                    prs.in_batch = True
                    _interrupt_if_running(prs)

            yield env.timeout(1)

            t_amb = float(ambient_series[tick])
            powers_kw: dict[str, float] = {}

            now_val = float(env.now)
            for asset_id, machine in machines.items():
                cfg = ASSET_TABLE[asset_id]
                p_idle = cfg.idle_power_kw or 0.0
                busy_now = machine.current_busy_time(now_val)
                busy_frac = min(1.0, max(0.0, busy_now - machine.prev_busy_snapshot))
                machine.prev_busy_snapshot = busy_now

                if machine.under_maint or machine.under_repair:
                    p_asset = 0.0
                    t_ss = t_amb
                elif machine.in_batch:
                    p_asset = p_idle + BATCH_EXTRA_POWER_KW
                    machine.active_minutes_hour += 1.0
                    t_ss = compute_steady_state_temp_c(
                        asset_id=asset_id,
                        ambient_temp_c=t_amb,
                        speed=DEFAULT_SPEED_MULTIPLIER,
                        chiller_on=snapshot.chiller_on,
                        wear=machine.wear,
                    )
                elif busy_frac > 0.0:
                    p_run = compute_machine_power_kw(asset_id, speed)
                    p_asset = p_idle + (p_run - p_idle) * busy_frac
                    machine.active_minutes_hour += busy_frac
                    t_ss_run = compute_steady_state_temp_c(
                        asset_id=asset_id,
                        ambient_temp_c=t_amb,
                        speed=speed,
                        chiller_on=snapshot.chiller_on,
                        wear=machine.wear,
                    )
                    t_ss = t_amb + (t_ss_run - t_amb) * busy_frac
                else:
                    p_asset = p_idle
                    t_ss = t_amb

                powers_kw[asset_id] = p_asset
                machine.temp_c = step_thermal_lag_c(machine.temp_c, t_ss)
                if asset_id == ASSET_PRS1:
                    stats["prs1_max_temp_c"] = max(
                        float(stats["prs1_max_temp_c"]), machine.temp_c
                    )

            p_cnc = powers_kw.get(ASSET_CNC1, 0.0)
            p_prs = powers_kw.get(ASSET_PRS1, 0.0)
            p_chl = (
                compute_chiller_power_kw(p_cnc, p_prs, t_amb)
                if snapshot.chiller_on and (p_cnc + p_prs) > 0.0
                else 0.0
            )
            p_total = sum(powers_kw.values()) + p_chl
            kwh_tick = p_total / float(MINUTES_PER_HOUR)
            stats["energy_kwh"] = float(stats["energy_kwh"]) + kwh_tick
            stats["energy_cost"] = float(stats["energy_cost"]) + (
                kwh_tick * float(tariff_rates[tick])
            )

            for asset_id, machine in machines.items():
                if machine.under_maint:
                    machine.maint_remaining_ticks -= 1
                    if machine.maint_remaining_ticks <= 0:
                        machine.under_maint = False
                        machine.maint_remaining_ticks = 0
                        machine.wear = MAINTENANCE_RESET_WEAR
                        _release_if_ready(machine)
                if machine.under_repair:
                    machine.repair_remaining_ticks -= 1
                    stats["unplanned_downtime_ticks"] = (
                        int(stats["unplanned_downtime_ticks"]) + 1
                    )
                    if machine.repair_remaining_ticks <= 0:
                        machine.under_repair = False
                        machine.repair_remaining_ticks = 0
                        machine.wear = REPAIR_RESET_WEAR
                        _release_if_ready(machine)
                if asset_id == ASSET_PRS1 and machine.in_batch:
                    batch_remaining_ticks -= 1
                    if batch_remaining_ticks <= 0:
                        machine.in_batch = False
                        batch_remaining_ticks = 0
                        _release_if_ready(machine)

            if (tick + 1) % MINUTES_PER_HOUR == 0:
                hour_idx = tick // MINUTES_PER_HOUR
                for asset_id, machine in machines.items():
                    active_frac = min(
                        1.0, machine.active_minutes_hour / float(MINUTES_PER_HOUR)
                    )
                    machine.active_minutes_hour = 0.0
                    if (
                        active_frac > 0.0
                        and not machine.under_maint
                        and not machine.under_repair
                    ):
                        s_wear = (
                            DEFAULT_SPEED_MULTIPLIER if machine.in_batch else speed
                        )
                        dw = (
                            compute_wear_rate_per_hour(
                                asset_id=asset_id,
                                temp_c=machine.temp_c,
                                speed=s_wear,
                                wear_multiplier=active_theta.wear_multiplier,
                            )
                            * active_frac
                        )
                        machine.wear = min(WEAR_MAX, max(WEAR_MIN, machine.wear + dw))
                        p_fail = compute_hourly_failure_prob(machine.wear)
                        if float(fail_uniforms[asset_id][hour_idx]) < p_fail:
                            if asset_id == ASSET_PRS1:
                                stats["critical_breakdown"] = True
                            if streams is not None:
                                rep_hours = float(
                                    streams.repair_rngs[asset_id].lognormal(
                                        mean=repair_log_mean,
                                        sigma=REPAIR_LOGNORMAL_SIGMA,
                                    )
                                )
                            else:
                                rep_hours = REPAIR_MEDIAN_HOURS
                            rep_ticks = max(
                                MIN_REPAIR_TICKS, round(rep_hours * MINUTES_PER_HOUR)
                            )
                            machine.under_repair = True
                            machine.repair_remaining_ticks = rep_ticks
                            if machine.in_batch:
                                machine.in_batch = False
                            _interrupt_if_running(machine)

    env.process(physics_and_clock())
    env.run(until=horizon_ticks)

    units_started = (
        snapshot.order_completed_units
        + in_buffers
        + (machines[active_assets[0]].started_count if active_assets else 0)
    )
    units_completed_by_due = snapshot.order_completed_units + int(
        stats["completed_by_due"]
    )
    units_completed_horizon = snapshot.order_completed_units + int(
        stats["completed_in_horizon"]
    )
    units_completed_by_due = min(units_completed_by_due, units_started)
    units_completed_horizon = min(units_completed_horizon, units_started)

    completion_tick = stats["completion_tick"]
    completion_time_hours = (
        float(completion_tick) / float(MINUTES_PER_HOUR)
        if completion_tick is not None
        else horizon_hours
    )
    on_time = (
        units_completed_by_due >= order_qty_total if order_qty_total > 0 else True
    )
    prs_wear = (
        machines[ASSET_PRS1].wear
        if ASSET_PRS1 in machines
        else snapshot.assets[ASSET_PRS1].wear
    )
    prs_temp = (
        machines[ASSET_PRS1].temp_c
        if ASSET_PRS1 in machines
        else snapshot.assets[ASSET_PRS1].temp_c
    )

    return EpisodeResult(
        units_started=units_started,
        units_completed_by_due=units_completed_by_due,
        units_completed_horizon=units_completed_horizon,
        completion_time_hours=completion_time_hours,
        on_time=on_time,
        energy_cost=float(stats["energy_cost"]),
        energy_kwh=float(stats["energy_kwh"]),
        critical_breakdown=bool(stats["critical_breakdown"]),
        unplanned_downtime_hours=float(stats["unplanned_downtime_ticks"])
        / float(MINUTES_PER_HOUR),
        prs1_max_temp_c=float(stats["prs1_max_temp_c"]),
        prs1_final_wear=float(prs_wear),
        prs1_measured_final_temp_c=float(prs_temp + active_theta.temp_bias),
        proc_draws_by_asset={
            asset_id: list(machine.proc_draws)
            for asset_id, machine in machines.items()
        },
    )
