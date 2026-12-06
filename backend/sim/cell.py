"""SimPy discrete-event cell model and v4 physics functions for TwinPilot."""

from __future__ import annotations

from dataclasses import dataclass, field
import math
from typing import Callable, Iterable

import numpy as np
import simpy

import backend.config as cfg
from backend.config import (
    AMBIENT_AMP_C,
    AMBIENT_MEAN_C,
    AMBIENT_NOISE_SIGMA_C,
    AMBIENT_PEAK_OFFSET_MIN,
    ASSET_CNC1,
    ASSET_CNV1,
    ASSET_PRS1,
    BATCH_DURATION_HOURS,
    BATCH_EXTRA_POWER_KW,
    BUFFER_CAPACITY_UNITS,
    DEFAULT_SPEED_MULTIPLIER,
    HOURS_PER_DAY,
    MAINTENANCE_DURATION_HOURS,
    MAINTENANCE_RESET_WEAR,
    MIN_REPAIR_TICKS,
    MINUTES_PER_DAY,
    MINUTES_PER_HOUR,
    PCT_SCALE,
    PRODUCTION_ASSETS,
    REPAIR_LOGNORMAL_SIGMA,
    REPAIR_RESET_WEAR,
    TARIFF_BANDS,
    WEAR_MAX,
    WEAR_MIN,
)
from backend.schemas import ScenarioSpec, TwinSnapshot
from backend.sim.order_context import resolve_order_target_units
from backend.sim.physics import (
    compute_chiller_power_from_loads_kw,
    compute_heat_load_kw,
    compute_hourly_failure_prob,
    compute_machine_power_kw,
    compute_steady_state_temp_c,
    compute_wear_rate_per_hour,
    step_thermal_lag_c,
    tariff_start_offset_minutes,
)
from backend.twin.parameters import TwinTheta, theta_from_snapshot


def _require_cycle_time(asset_id: str) -> float:
    """Return configured cycle time (min/unit) for a production asset."""
    cycle = cfg.ASSET_TABLE[asset_id].cycle_time_min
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


def _build_tariff_schedule(
    start_clock_min: int,
    horizon_ticks: int,
    tariff_override: str | None = None,
) -> np.ndarray:
    """Precompute per-tick tariff rate array for fast energy cost accumulation."""
    if tariff_override is not None:
        start_clock_min += tariff_start_offset_minutes(start_clock_min, tariff_override)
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
    record_trace: bool = False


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
    asset_utilization: dict[str, float] = field(default_factory=dict)
    power_trace_kw: list[float] = field(default_factory=list)
    hourly_trace: list[dict[str, float | int | str]] = field(default_factory=list)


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
    speed_minutes_hour: float = 0.0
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
                sigma=cfg.PROC_TIME_LOGNORMAL_SIGMA,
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
    speed_multiplier: float,
    speed_duration_ticks: int,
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
            active_speed = (
                speed_multiplier
                if seg_start < speed_duration_ticks
                else DEFAULT_SPEED_MULTIPLIER
            )
            until_speed_change = max(0.0, speed_duration_ticks - seg_start)
            segment_work = remaining / active_speed
            segment_minutes = (
                min(segment_work, until_speed_change)
                if until_speed_change > 0.0
                else segment_work
            )
            segment_finishes_unit = (
                until_speed_change <= 0.0 or segment_work <= until_speed_change
            )
            try:
                yield env.timeout(segment_minutes)
                machine.busy_time_total += float(env.now) - seg_start
                if segment_finishes_unit:
                    remaining = 0.0
                else:
                    remaining = max(
                        0.0,
                        remaining - (float(env.now) - seg_start) * active_speed,
                    )
            except simpy.Interrupt:
                elapsed = float(env.now) - seg_start
                machine.busy_time_total += elapsed
                remaining = max(0.0, remaining - elapsed * active_speed)
                if remaining <= 1e-9:
                    remaining = 0.0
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
    speed_duration_ticks = round(
        min(scenario.speed_duration_hours or scenario.horizon_hours, scenario.horizon_hours)
        * MINUTES_PER_HOUR
    )

    order_qty_total = resolve_order_target_units(snapshot, scenario)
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

    tariff_rates = _build_tariff_schedule(
        snapshot.clock_minutes, horizon_ticks, snapshot.tariff_override
    )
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
        asset_cfg = cfg.ASSET_TABLE[asset_id]
        cycle_min = (asset_cfg.cycle_time_min or 1.0) * active_theta.cycle_factor
        chunk_est = max(64, math.ceil(horizon_ticks * max(speed, 1.0) / max(0.5, cycle_min)) + 32)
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
                speed_multiplier=speed,
                speed_duration_ticks=speed_duration_ticks,
                max_units_to_start=max_starts,
                stop_flag=stop_flag,
                on_complete_callback=callback,
            )
        )

    power_trace_kw: list[float] = []
    hourly_trace: list[dict[str, float | int | str]] = []
    prs_failure_survival = 1.0
    buf_cnc_prs: simpy.Container | None = None
    buf_prs_cnv: simpy.Container | None = None

    # Pre-hoist tick-invariant machine coefficients so the inner minute loop stays lightweight
    tau_alpha = 1.0 - math.exp(-1.0 / cfg.THERMAL_LAG_TAU_MIN)
    chiller_on = snapshot.chiller_on
    chiller_factor = (1.0 - cfg.CHILLER_COOLING_REDUCTION) if chiller_on else 1.0
    dt_fric_c = cfg.DT_FRIC_C
    heat_frac = cfg.HEAT_FRACTION
    batch_extra_kw = BATCH_EXTRA_POWER_KW
    cop_base = cfg.CHILLER_COP_BASE
    cop_slope = cfg.CHILLER_COP_SLOPE
    cop_ref = cfg.CHILLER_COP_REF_AMBIENT_C
    cop_min = cfg.CHILLER_COP_MIN
    cop_max = cfg.CHILLER_COP_MAX
    inv_min_per_hr = 1.0 / float(MINUTES_PER_HOUR)

    machine_const: list[
        tuple[
            str,
            _MachineRuntime,
            float,  # p_idle
            float,  # p_run
            float,  # p_batch
            float,  # q_idle
            float,  # q_run
            float,  # q_batch
            float,  # r_th_q_run_chiller
            float,  # r_th_q_default_chiller
        ]
    ] = []
    for asset_id, machine in machines.items():
        asset_cfg = cfg.ASSET_TABLE[asset_id]
        p_idle_i = asset_cfg.idle_power_kw or 0.0
        p_run_i = compute_machine_power_kw(asset_id, speed)
        q_idle_i = compute_heat_load_kw(asset_id, 0.0)
        q_run_i = compute_heat_load_kw(asset_id, speed)
        r_th_i = cfg.R_TH[asset_id]
        q_default_i = compute_heat_load_kw(asset_id, DEFAULT_SPEED_MULTIPLIER)
        machine_const.append(
            (
                asset_id,
                machine,
                p_idle_i,
                p_run_i,
                p_idle_i + batch_extra_kw,
                q_idle_i,
                q_run_i,
                q_idle_i + heat_frac * batch_extra_kw,
                r_th_i * q_run_i * chiller_factor,
                r_th_i * q_default_i * chiller_factor,
            )
        )

    def physics_and_clock() -> Iterable[simpy.Event]:
        nonlocal batch_remaining_ticks, prs_failure_survival
        repair_log_mean = math.log(cfg.REPAIR_MEDIAN_HOURS)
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
            p_assets_sum = 0.0
            q_cnc = 0.0
            q_prs = 0.0

            now_val = float(env.now)
            active_speed = (
                speed if tick < speed_duration_ticks else DEFAULT_SPEED_MULTIPLIER
            )
            for (
                asset_id,
                machine,
                p_idle_i,
                p_run_i,
                p_batch_i,
                q_idle_i,
                q_run_i,
                q_batch_i,
                r_th_q_run_c,
                r_th_q_def_c,
            ) in machine_const:
                p_run_i = compute_machine_power_kw(asset_id, active_speed)
                q_run_i = compute_heat_load_kw(asset_id, active_speed)
                r_th_q_run_c = cfg.R_TH[asset_id] * q_run_i * chiller_factor
                busy_now = machine.current_busy_time(now_val)
                busy_frac = busy_now - machine.prev_busy_snapshot
                if busy_frac < 0.0:
                    busy_frac = 0.0
                elif busy_frac > 1.0:
                    busy_frac = 1.0
                machine.prev_busy_snapshot = busy_now

                if machine.under_maint or machine.under_repair:
                    p_asset = 0.0
                    q_asset = 0.0
                    t_ss = t_amb
                elif machine.in_batch:
                    p_asset = p_batch_i
                    q_asset = q_batch_i
                    machine.active_minutes_hour += 1.0
                    t_ss = t_amb + r_th_q_def_c + dt_fric_c * machine.wear
                elif busy_frac > 0.0:
                    p_asset = p_idle_i + (p_run_i - p_idle_i) * busy_frac
                    q_asset = busy_frac * q_run_i + (1.0 - busy_frac) * q_idle_i
                    machine.active_minutes_hour += busy_frac
                    machine.speed_minutes_hour += busy_frac * active_speed
                    t_ss = t_amb + (r_th_q_run_c + dt_fric_c * machine.wear) * busy_frac
                else:
                    p_asset = p_idle_i
                    q_asset = q_idle_i
                    t_ss = t_amb

                p_assets_sum += p_asset
                if asset_id == ASSET_CNC1:
                    q_cnc = q_asset
                elif asset_id == ASSET_PRS1:
                    q_prs = q_asset

                new_temp = machine.temp_c + (t_ss - machine.temp_c) * tau_alpha
                machine.temp_c = new_temp
                if asset_id == ASSET_PRS1 and new_temp > float(stats["prs1_max_temp_c"]):
                    stats["prs1_max_temp_c"] = new_temp

            q_cool_sum = q_cnc + q_prs
            if chiller_on and q_cool_sum > 0.0:
                cop_raw = cop_base - cop_slope * (t_amb - cop_ref)
                if cop_raw < cop_min:
                    cop = cop_min
                elif cop_raw > cop_max:
                    cop = cop_max
                else:
                    cop = cop_raw
                p_chl = q_cool_sum / cop
            else:
                p_chl = 0.0
            p_total = p_assets_sum + p_chl
            if opts.record_trace:
                power_trace_kw.append(p_total)
            kwh_tick = p_total * inv_min_per_hr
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
                    mean_active_speed = (
                        machine.speed_minutes_hour / machine.active_minutes_hour
                        if machine.active_minutes_hour > 0.0
                        else DEFAULT_SPEED_MULTIPLIER
                    )
                    machine.active_minutes_hour = 0.0
                    machine.speed_minutes_hour = 0.0
                    if (
                        active_frac > 0.0
                        and not machine.under_maint
                        and not machine.under_repair
                    ):
                        s_wear = DEFAULT_SPEED_MULTIPLIER if machine.in_batch else mean_active_speed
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
                        if asset_id == ASSET_PRS1:
                            prs_failure_survival *= 1.0 - p_fail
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
                                rep_hours = cfg.REPAIR_MEDIAN_HOURS
                            rep_ticks = max(
                                MIN_REPAIR_TICKS, round(rep_hours * MINUTES_PER_HOUR)
                            )
                            machine.under_repair = True
                            machine.repair_remaining_ticks = rep_ticks
                            if machine.in_batch:
                                machine.in_batch = False
                            _interrupt_if_running(machine)

                if opts.record_trace and (tick + 1) % MINUTES_PER_HOUR == 0:
                    hour = (tick + 1) // MINUTES_PER_HOUR
                    prs = machines.get(ASSET_PRS1)
                    rate = float(tariff_rates[tick])
                    tariff_tier = "peak" if rate >= 10.0 else "mid" if rate >= 7.0 else "off_peak"
                    hourly_trace.append(
                        {
                            "hour": hour,
                            "prs1_temperature_c": float(prs.temp_c if prs else snapshot.ambient_temp_c),
                            "prs1_wear": float(prs.wear if prs else snapshot.assets[ASSET_PRS1].wear),
                            "cumulative_units": int(snapshot.order_completed_units) + int(stats["completed_in_horizon"]),
                            "buffer_cnc_to_prs": int(buf_cnc_prs.level) if buf_cnc_prs is not None else 0,
                            "buffer_prs_to_cnv": int(buf_prs_cnv.level) if buf_prs_cnv is not None else 0,
                            "cumulative_failure_risk": float(1.0 - prs_failure_survival),
                            "tariff_tier": tariff_tier,
                        }
                    )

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

    asset_utilization = {
        asset_id: min(1.0, machine.current_busy_time(float(horizon_ticks)) / float(horizon_ticks))
        for asset_id, machine in machines.items()
    }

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
        asset_utilization=asset_utilization,
        power_trace_kw=power_trace_kw,
        hourly_trace=hourly_trace,
    )
