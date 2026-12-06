"""FastAPI application exposing TwinPilot live twin, planner, trust, and ledger."""

from __future__ import annotations

import asyncio
from contextlib import asynccontextmanager, suppress
from dataclasses import dataclass, field
import importlib.util
import logging
import os
from pathlib import Path
import sqlite3
import sys
from typing import Any
from uuid import uuid4

from fastapi import FastAPI, HTTPException, Request, WebSocket, WebSocketDisconnect
from fastapi.exceptions import RequestValidationError
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse

from backend.api.ledger import (
    TAMPER_EVIDENT_NOTE,
    LedgerStore,
    LedgerVerifyResult,
    utc_now_iso,
)
from backend.api.models import (
    CompileRequest,
    DemoSetupRequest,
    HttpTelemetryPayload,
    RecalibrateRequest,
    ShockRequest,
    VirtualSensorRequest,
)
from backend.api.validation import compute_validation_results, load_validation_results
from backend.config import (
    API_CORS_ORIGINS,
    API_TITLE,
    API_VERSION,
    ASSET_PRS1,
    DEFAULT_HORIZON_HOURS,
    DEFAULT_MASTER_SEED,
    DEFAULT_ORDER_DUE_HOURS,
    DEFAULT_ORDER_QTY,
    DEMO_TELEMETRY_SLEEP_FLOOR_S,
    DEMO_TIME_WARP,
    ENV_ENABLE_HTTP_TELEMETRY,
    ENV_OFFLINE_MODE,
    GOLDEN_CACHE_DIR,
    INJECT_DRIFT_TEMP_BIAS_ADD_C,
    INJECT_DRIFT_WEAR_MULT_FACTOR,
    LEDGER_DB_PATH,
    LOG_FILE_PATH,
    MINUTES_PER_HOUR,
    N_RUNS_FINAL,
    N_RUNS_SCREENING,
    OPTUNA_BUDGET_S,
    PCT_SCALE,
    PLANNER_BUDGET_S,
    PLANTSIM_SEED,
    RUSH_ORDER_DELTA_PCT,
    R_HISTORY_LENGTH,
    SURROGATE_ENABLED,
    TWIN_INIT_CYCLE_FACTOR,
    TWIN_INIT_TEMP_BIAS_C,
    TWIN_INIT_WEAR_MULTIPLIER,
    WORK_ORDERS_DIR,
)
from backend.llm.compiler import compile_scenario
from backend.llm.explainer import explain_run_response
from backend.llm.providers import (
    LLMProvider,
    MockProvider,
    ResponseCache,
    get_llm_provider,
    load_dotenv_map,
)
from backend.ml.router import route_and_optimize
from backend.api.golden import load_golden_run_response, resolve_golden_scenario_key
from backend.plans.runner import OrderDuePassedError, run_scenario
from backend.schemas import (
    AssetId,
    ApproveRequest,
    BranchResult,
    CompileResponse,
    GateResult,
    OptimizeRequest,
    OptimizeResponse,
    ProgressResponse,
    RunRequest,
    RunResponse,
    ScenarioSpec,
    ShockName,
    TrustChip,
    TrustResult,
    ValidationResults,
    WorkOrder,
)
from backend.sim import montecarlo
from backend.sim.montecarlo import create_pool, shutdown_pool
from backend.trust.chips import evaluate_r_chip
from backend.trust.drift import recalibrate, rollback
from backend.trust.envelope import ValidatedEnvelope, get_default_envelope
from backend.trust.overall import assemble_trust_result, evaluate_trust
from backend.twin.plantsim import PlantSim
from backend.twin.state import TwinState
from backend.twin.telemetry import TelemetryFrame

_VALID_SHOCK_NAMES: set[str] = {s.value for s in ShockName}
_TRUST_RANK: dict[str, int] = {"Pass": 0, "Warn": 1, "Block": 2}


class ApiDomainError(Exception):
    """Structured domain/API exception rendered cleanly as {code, message} JSON."""

    def __init__(self, status_code: int, code: str, message: str) -> None:
        super().__init__(message)
        self.status_code = status_code
        self.code = code
        self.message = message


def _build_file_logger(log_file_path: Path) -> tuple[logging.Logger, logging.Handler]:
    """Create a per-app timestamped file logger without leaking duplicate handlers."""
    log_file_path.parent.mkdir(parents=True, exist_ok=True)
    logger = logging.getLogger(f"twinpilot.api.{uuid4().hex[:8]}")
    logger.setLevel(logging.INFO)
    logger.propagate = False
    handler = logging.FileHandler(log_file_path, encoding="utf-8")
    handler.setLevel(logging.INFO)
    handler.setFormatter(
        logging.Formatter(
            "%(asctime)s | %(levelname)s | %(message)s",
            datefmt="%Y-%m-%dT%H:%M:%S",
        )
    )
    logger.addHandler(handler)
    return logger, handler


def _check_websocket_support() -> tuple[bool, str]:
    """Detect whether websockets or wsproto is importable for Uvicorn WS transport."""
    for pkg in ("websockets", "wsproto"):
        if pkg in sys.modules:
            if sys.modules[pkg] is not None:
                return True, pkg
            continue
        if importlib.util.find_spec(pkg) is not None:
            return True, pkg
    return False, "none"


@dataclass
class TwinPilotRuntime:
    """In-process runtime container initialized and cleaned up by FastAPI lifespan."""

    plant: PlantSim
    twin_state: TwinState
    ledger: LedgerStore
    envelope: ValidatedEnvelope
    work_orders_dir: Path
    tick_rate_hz: float
    offline_override: bool | None = None
    http_telemetry_override: bool | None = None
    env_path: str | Path = ".env"
    log_file_path: Path = field(default_factory=lambda: Path(LOG_FILE_PATH))
    golden_dir: Path = field(default_factory=lambda: Path(GOLDEN_CACHE_DIR))
    planner_budget_s: float = PLANNER_BUDGET_S
    demo_order_due_hours: float | None = None
    demo_scenario_press_wear: float | None = None
    runs_by_id: dict[str, RunResponse] = field(default_factory=dict)
    optimizations_by_id: dict[str, OptimizeResponse] = field(default_factory=dict)
    progress_by_id: dict[str, ProgressResponse] = field(default_factory=dict)
    active_scenario: ScenarioSpec | None = None
    validation_cache: ValidationResults | None = None
    ws_queues: set[asyncio.Queue[dict[str, Any]]] = field(default_factory=set)
    tick_task: asyncio.Task[None] | None = None
    virtual_sensor_enabled: bool = True
    missed_telemetry_ticks: int = 0
    llm_fallback_active: bool = False
    llm_fallback_reason: str = ""
    last_llm_error: str = ""
    startup_ledger_verify: LedgerVerifyResult | None = None
    logger: logging.Logger | None = None
    log_handler: logging.Handler | None = None

    def current_eval_tick(self) -> int:
        """Return effective tick accounting for elapsed missed telemetry ticks."""
        return int(self.twin_state.tick) + max(0, int(self.missed_telemetry_ticks))

    def resolve_provider_metadata(self) -> tuple[str, str]:
        """Return non-secret configured LLM provider name and model identifier."""
        if self.is_offline_mode():
            return ("MOCK", "mock-offline")
        dot = load_dotenv_map(self.env_path)
        provider = (dot.get("LLM_PROVIDER", "MOCK") or "MOCK").strip().upper()
        model = dot.get("LLM_MODEL", "").strip()
        if provider == "MOCK" and not model:
            model = "mock-offline"
        return (provider, model or "unspecified")

    def is_offline_mode(self) -> bool:
        """Return whether offline mode is forced via override, env, or .env."""
        if self.offline_override is not None:
            return self.offline_override
        env_val = os.environ.get(ENV_OFFLINE_MODE)
        if env_val is not None:
            return env_val.strip().lower() == "true"
        dot = load_dotenv_map(self.env_path)
        return dot.get(ENV_OFFLINE_MODE, "false").strip().lower() == "true"

    def is_http_telemetry_enabled(self) -> bool:
        """Return whether optional ESP32 HTTP telemetry adapter is enabled."""
        if self.http_telemetry_override is not None:
            return self.http_telemetry_override
        env_val = os.environ.get(ENV_ENABLE_HTTP_TELEMETRY)
        if env_val is not None:
            return env_val.strip().lower() == "true"
        dot = load_dotenv_map(self.env_path)
        return dot.get(ENV_ENABLE_HTTP_TELEMETRY, "false").strip().lower() == "true"


def _resolve_llm_provider_safe(
    runtime: TwinPilotRuntime, *, offline: bool
) -> tuple[LLMProvider, bool, str]:
    """Resolve active LLM provider, falling back cleanly if config or key is invalid."""
    if offline:
        return (MockProvider(model="mock-offline", cache=ResponseCache()), False, "")
    try:
        provider = get_llm_provider(env_path=runtime.env_path)
        return (provider, False, "")
    except Exception as exc:
        reason = f"LLM provider unavailable ({exc})"
        if runtime.logger is not None:
            runtime.logger.warning("%s; falling back to offline rules/template.", reason)
        return (
            MockProvider(model="mock-fallback", cache=ResponseCache()),
            True,
            reason,
        )


def _default_state_scenario(runtime: TwinPilotRuntime) -> ScenarioSpec:
    """Return active ScenarioSpec or a clean baseline ScenarioSpec for E chip evaluation."""
    if runtime.active_scenario is not None:
        return runtime.active_scenario
    return ScenarioSpec(
        scenario_id="live_state",
        decision_type="speed_change",
        asset_id=ASSET_PRS1,
        horizon_hours=DEFAULT_HORIZON_HOURS,
    )


def _frame_to_dict(frame: TelemetryFrame) -> dict[str, Any]:
    """Serialize TelemetryFrame dataclass cleanly for JSON/WebSocket responses."""
    return {
        "tick": frame.tick,
        "asset_id": frame.asset_id,
        "rpm_multiplier": frame.rpm_multiplier,
        "temperature": frame.temperature,
        "vibration": frame.vibration,
        "power_kw": frame.power_kw,
        "wear_index": frame.wear_index,
        "queue_length": frame.queue_length,
        "tariff_tier": frame.tariff_tier,
        "ambient_temp_c": frame.ambient_temp_c,
    }


def _broadcast_tick(runtime: TwinPilotRuntime, frames: list[TelemetryFrame]) -> None:
    """Push latest telemetry tick payload to all connected WebSocket clients."""
    if not runtime.ws_queues or not frames:
        return
    r_chip = runtime.twin_state.latest_r_chip
    health = runtime.twin_state.latest_sensor_health
    payload: dict[str, Any] = {
        "tick": runtime.twin_state.tick,
        "frame_tick": frames[0].tick,
        "tariff_tier": frames[0].tariff_tier,
        "ambient_temp_c": frames[0].ambient_temp_c,
        "drift_flag": runtime.twin_state.drift_flag,
        "sensor_healthy": health.healthy if health is not None else True,
        "r_chip": r_chip.model_dump(mode="json") if r_chip is not None else None,
        "frames": {f.asset_id: _frame_to_dict(f) for f in frames},
    }
    for queue in list(runtime.ws_queues):
        if queue.full():
            with suppress(asyncio.QueueEmpty):
                queue.get_nowait()
        with suppress(asyncio.QueueFull):
            queue.put_nowait(payload)


def _advance_single_tick(
    runtime: TwinPilotRuntime,
    *,
    prs1_override: tuple[float, float] | None = None,
) -> list[TelemetryFrame]:
    """Step PlantSim by 1 tick, apply optional PRS1 temp/vib override, and ingest."""
    frames = runtime.plant.step_tick()
    if prs1_override is not None:
        temp_c, vib_mm_s = prs1_override
        updated: list[TelemetryFrame] = []
        for frame in frames:
            if frame.asset_id == ASSET_PRS1:
                updated.append(
                    TelemetryFrame(
                        tick=frame.tick,
                        asset_id=frame.asset_id,
                        rpm_multiplier=frame.rpm_multiplier,
                        temperature=float(temp_c),
                        vibration=float(vib_mm_s),
                        power_kw=frame.power_kw,
                        wear_index=frame.wear_index,
                        queue_length=frame.queue_length,
                        tariff_tier=frame.tariff_tier,
                        ambient_temp_c=frame.ambient_temp_c,
                    )
                )
            else:
                updated.append(frame)
        frames = updated
    runtime.missed_telemetry_ticks = 0
    runtime.twin_state.ingest_tick_frames(frames)
    _broadcast_tick(runtime, frames)
    return frames


def _broadcast_stale_tick(runtime: TwinPilotRuntime) -> None:
    """Push staleness status update when virtual telemetry is paused without external frames."""
    if not runtime.ws_queues:
        return
    latest = runtime.twin_state.get_latest_frames()
    if not latest:
        return
    eval_tick = runtime.current_eval_tick()
    r_chip, health, _ = evaluate_r_chip(runtime.twin_state, current_tick=eval_tick)
    sample = next(iter(latest.values()))
    payload: dict[str, Any] = {
        "tick": eval_tick,
        "frame_tick": sample.tick,
        "tariff_tier": sample.tariff_tier,
        "ambient_temp_c": sample.ambient_temp_c,
        "drift_flag": runtime.twin_state.drift_flag,
        "sensor_healthy": health.healthy,
        "r_chip": r_chip.model_dump(mode="json"),
        "frames": {aid: _frame_to_dict(fr) for aid, fr in latest.items()},
    }
    for queue in list(runtime.ws_queues):
        if queue.full():
            with suppress(asyncio.QueueEmpty):
                queue.get_nowait()
        with suppress(asyncio.QueueFull):
            queue.put_nowait(payload)


async def _telemetry_loop(runtime: TwinPilotRuntime) -> None:
    """Background async ticker stepping PlantSim and TwinState at DEMO_TIME_WARP."""
    period_s = (
        max(DEMO_TELEMETRY_SLEEP_FLOOR_S, 1.0 / runtime.tick_rate_hz)
        if runtime.tick_rate_hz > 0.0
        else 0.0
    )
    try:
        while True:
            if runtime.virtual_sensor_enabled:
                _advance_single_tick(runtime)
            else:
                runtime.missed_telemetry_ticks += 1
                _broadcast_stale_tick(runtime)
            if period_s > 0.0:
                await asyncio.sleep(period_s)
            else:
                await asyncio.sleep(0.05)
    except asyncio.CancelledError:
        return


def _pick_stricter_trust(branch: BranchResult, live_trust: TrustResult) -> TrustResult:
    """Combine branch-time trust (including E/D) with live R/sensor_health gates cleanly."""
    if _TRUST_RANK[live_trust.status] >= _TRUST_RANK[branch.trust_result.status]:
        # Preserve D chip metadata from branch when surrogate was evaluated at run time
        branch_d = next((c for c in branch.trust_result.chips if c.name == "D"), None)
        if branch_d is not None and branch_d.active:
            chips: list[TrustChip] = [
                branch_d if c.name == "D" else c for c in live_trust.chips
            ]
            combined_gates = (
                branch.gate_result
                if not branch.gate_result.passed and live_trust.gates.passed
                else live_trust.gates
            )
            return assemble_trust_result(
                gates=combined_gates,
                chips=chips,
                sensor_health=live_trust.sensor_health,
                sim_result=branch.sim_result,
            )
        return live_trust
    return branch.trust_result


def _serialize_snapshot_summary(snap: Any) -> dict[str, Any]:
    """Extract concise UI-ready summary fields from a TwinSnapshot."""
    prs = snap.assets[ASSET_PRS1]
    cnc = snap.assets["CNC1"]
    return {
        "snapshot_id": snap.snapshot_id,
        "tick": snap.tick,
        "clock_minutes": snap.clock_minutes,
        "ambient_temp_c": snap.ambient_temp_c,
        "order_quantity": snap.order_quantity,
        "order_due_tick": snap.order_due_tick,
        "maintenance_start_tick": snap.maintenance_start_tick,
        "batch_start_tick": snap.batch_start_tick,
        "chiller_on": snap.chiller_on,
        "drift_active": snap.drift_active,
        "peak_tariff_active": snap.peak_tariff_active,
        "tariff_override": snap.tariff_override,
        "sensor_fault_active": snap.sensor_fault_active,
        "prs1_temp_c": prs.temp_c,
        "prs1_wear": prs.wear,
        "prs1_vib_mm_s": prs.vibration_mm_s,
        "cnc1_temp_c": cnc.temp_c,
        "twin_params": snap.twin_params.model_dump(mode="json"),
    }


def _run_scenario_sync(
    runtime: TwinPilotRuntime,
    req: RunRequest,
    *,
    offline: bool,
) -> RunResponse:
    """Synchronous Monte Carlo scenario run + grounded explanation executed off-loop."""
    snap = runtime.twin_state.snapshot()
    if runtime.demo_scenario_press_wear is not None:
        scenario_assets = dict(snap.assets)
        scenario_assets[ASSET_PRS1] = scenario_assets[ASSET_PRS1].model_copy(
            update={"wear": runtime.demo_scenario_press_wear}
        )
        snap = snap.model_copy(update={"assets": scenario_assets})
    if req.scenario.ambient_offset_c is not None:
        ambient_delta = req.scenario.ambient_offset_c - snap.ambient_offset_c
        snap = snap.model_copy(
            update={
                "ambient_offset_c": req.scenario.ambient_offset_c,
                "ambient_temp_c": snap.ambient_temp_c + ambient_delta,
            }
        )
    sid = req.scenario.scenario_id
    n_runs_final = req.n_runs if req.n_runs is not None else N_RUNS_FINAL

    def _on_progress(
        phase: str,
        runs_done: int,
        runs_total: int,
        partial_branches: list[BranchResult],
    ) -> None:
        runtime.progress_by_id[sid] = ProgressResponse(
            scenario_id=sid,
            phase=phase,
            runs_done=int(runs_done),
            runs_total=max(1, int(runs_total)),
            completed=False,
            budget_exceeded=False,
            partial_branches=list(partial_branches),
        )

    try:
        run_res = run_scenario(
            snap,
            req.scenario,
            base_seed=DEFAULT_MASTER_SEED,
            progress_cb=_on_progress,
            state=runtime.twin_state,
            budget_s=runtime.planner_budget_s,
            use_pool=True,
            n_runs_final=n_runs_final,
            n_runs_screening=N_RUNS_SCREENING,
            request_supported=req.request_supported,
            request_message=req.request_message,
            operator_guidance=req.operator_guidance,
        )
    except OrderDuePassedError as exc:
        runtime.progress_by_id.pop(sid, None)
        raise ApiDomainError(409, exc.code, exc.message) from exc
    if (
        run_res.budget_exceeded
        and offline
        and req.request_supported
        and req.scenario.reported_issue is None
    ):
        golden_key = resolve_golden_scenario_key(req.scenario, snap)
        golden_resp = load_golden_run_response(
            golden_key,
            scenario_id=sid,
            golden_dir=runtime.golden_dir,
            budget_degradation=run_res.degradation_applied,
        )
        if golden_resp is not None:
            if runtime.logger is not None:
                runtime.logger.warning(
                    "Planner budget exceeded in OFFLINE_MODE for scenario=%s; serving cached golden=%s.",
                    sid,
                    golden_key,
                )
            eval_tick = runtime.current_eval_tick()
            live_trust = evaluate_trust(
                runtime.twin_state,
                golden_resp.recommended_plan.scenario,
                golden_resp.recommended_plan.sim_result,
                envelope=runtime.envelope,
                current_tick=eval_tick,
            )
            effective_summary = _pick_stricter_trust(
                golden_resp.recommended_plan, live_trust
            )
            return golden_resp.model_copy(update={"trust_summary": effective_summary})

    provider, fallback_used, fallback_err = _resolve_llm_provider_safe(
        runtime, offline=offline
    )
    explained = explain_run_response(run_res, provider=provider)
    if not offline and (fallback_used or explained.explanation_source == "template"):
        runtime.llm_fallback_active = True
        runtime.llm_fallback_reason = (
            "The configured AI provider was unavailable; TwinPilot used its checked planner summary."
            if fallback_used
            else "The AI explanation did not pass validation; TwinPilot used its checked planner summary."
        )
        if fallback_err:
            runtime.last_llm_error = fallback_err
    return explained


def create_app(
    *,
    ledger_db_path: str | Path = LEDGER_DB_PATH,
    work_orders_dir: str | Path = WORK_ORDERS_DIR,
    tick_rate_hz: float = float(DEMO_TIME_WARP),
    warm_start: bool = True,
    offline_mode: bool | None = None,
    enable_http_telemetry: bool | None = None,
    env_path: str | Path = ".env",
    plant_seed: int = PLANTSIM_SEED,
    start_background_ticker: bool = True,
    log_file_path: str | Path = LOG_FILE_PATH,
    golden_dir: str | Path = GOLDEN_CACHE_DIR,
    planner_budget_s: float = PLANNER_BUDGET_S,
) -> FastAPI:
    """Build configured FastAPI application with persistent process pool & WAL ledger."""
    plant = PlantSim(
        seed=plant_seed,
        wear_multiplier=TWIN_INIT_WEAR_MULTIPLIER,
        temp_bias_c=TWIN_INIT_TEMP_BIAS_C,
        cycle_factor=TWIN_INIT_CYCLE_FACTOR,
    )
    twin_state = TwinState(plant=plant, warm_start=warm_start)
    ledger = LedgerStore(db_path=ledger_db_path)
    envelope = get_default_envelope()
    log_path = Path(log_file_path)
    logger, log_handler = _build_file_logger(log_path)
    runtime = TwinPilotRuntime(
        plant=plant,
        twin_state=twin_state,
        ledger=ledger,
        envelope=envelope,
        work_orders_dir=Path(work_orders_dir),
        tick_rate_hz=float(tick_rate_hz),
        offline_override=offline_mode,
        http_telemetry_override=enable_http_telemetry,
        env_path=env_path,
        log_file_path=log_path,
        golden_dir=Path(golden_dir),
        planner_budget_s=float(planner_budget_s),
        logger=logger,
        log_handler=log_handler,
    )

    @asynccontextmanager
    async def lifespan(fastapi_app: FastAPI):
        runtime.work_orders_dir.mkdir(parents=True, exist_ok=True)
        await runtime.ledger.start()
        verify_res = runtime.ledger.verify_chain()
        runtime.startup_ledger_verify = verify_res
        pool = create_pool(warm=True)
        prov_name, prov_model = runtime.resolve_provider_metadata()
        ws_available, ws_backend = _check_websocket_support()
        logger.info(
            "WebSocket support available: %s (backend=%s)",
            ws_available,
            ws_backend,
        )
        logging.getLogger("uvicorn.error").info(
            "WebSocket support available: %s (backend=%s)",
            ws_available,
            ws_backend,
        )
        logger.info(
            "Startup complete | tick=%s | offline_mode=%s | provider=%s (%s) | "
            "surrogate_enabled=%s | pool_workers=%s | ledger_verified=%s | entries=%s | reason=%s",
            runtime.twin_state.tick,
            runtime.is_offline_mode(),
            prov_name,
            prov_model,
            SURROGATE_ENABLED,
            getattr(pool, "_max_workers", 0),
            verify_res.verified,
            verify_res.total_entries,
            verify_res.reason,
        )
        if not verify_res.verified:
            logger.error(
                "Startup ledger integrity verification FAILED at entry_id=%s: %s",
                verify_res.first_broken_entry_id,
                verify_res.reason,
            )
        if start_background_ticker:
            runtime.tick_task = asyncio.create_task(_telemetry_loop(runtime))
        try:
            yield
        finally:
            logger.info("Shutting down TwinPilot API cleanly.")
            if runtime.tick_task is not None:
                runtime.tick_task.cancel()
                with suppress(asyncio.CancelledError):
                    await runtime.tick_task
                runtime.tick_task = None
            await runtime.ledger.stop()
            shutdown_pool()
            if runtime.log_handler is not None:
                logger.removeHandler(runtime.log_handler)
                runtime.log_handler.close()
                runtime.log_handler = None

    app = FastAPI(title=API_TITLE, version=API_VERSION, lifespan=lifespan)
    app.state.runtime = runtime

    app.add_middleware(
        CORSMiddleware,
        allow_origins=list(API_CORS_ORIGINS),
        allow_credentials=True,
        allow_methods=["*"],
        allow_headers=["*"],
    )

    @app.exception_handler(ApiDomainError)
    async def _handle_domain_error(
        _request: Request, exc: ApiDomainError
    ) -> JSONResponse:
        return JSONResponse(
            status_code=exc.status_code,
            content={"code": exc.code, "message": exc.message},
        )

    @app.exception_handler(RequestValidationError)
    async def _handle_validation_error(
        _request: Request, exc: RequestValidationError
    ) -> JSONResponse:
        first = exc.errors()[0] if exc.errors() else {}
        loc = ".".join(str(p) for p in first.get("loc", ()))
        msg = first.get("msg", "Invalid request input.")
        detail = f"{loc}: {msg}" if loc else str(msg)
        return JSONResponse(
            status_code=422,
            content={"code": "INVALID_INPUT", "message": detail},
        )

    @app.exception_handler(HTTPException)
    async def _handle_http_error(
        _request: Request, exc: HTTPException
    ) -> JSONResponse:
        return JSONResponse(
            status_code=exc.status_code,
            content={"code": f"HTTP_{exc.status_code}", "message": str(exc.detail)},
        )

    @app.exception_handler(Exception)
    async def _handle_unexpected_error(
        _request: Request, _exc: Exception
    ) -> JSONResponse:
        return JSONResponse(
            status_code=500,
            content={"code": "INTERNAL_ERROR", "message": "Internal server error."},
        )

    @app.get("/health")
    async def get_health() -> dict[str, Any]:
        """Return service liveness, pool state, ledger WAL/verify status, provider & surrogate info."""
        pool = montecarlo._POOL
        workers = getattr(pool, "_max_workers", 0) if pool is not None else 0
        eval_tick = runtime.current_eval_tick()
        stale_ticks = max(0, eval_tick - int(runtime.twin_state.last_telemetry_tick))
        _, health, _ = evaluate_r_chip(runtime.twin_state, current_tick=eval_tick)
        verify_now = runtime.ledger.verify_chain()
        prov_name, prov_model = runtime.resolve_provider_metadata()
        return {
            "status": "ok",
            "tick": eval_tick,
            "pool_active": pool is not None,
            "pool_workers": workers,
            "pool_status": f"active ({workers} workers)" if pool is not None else "stopped",
            "ledger_journal_mode": runtime.ledger.journal_mode,
            "ledger_verified": verify_now.verified,
            "ledger_verify_reason": verify_now.reason,
            "offline_mode": runtime.is_offline_mode(),
            "llm_provider": prov_name,
            "llm_model": prov_model,
            "llm_fallback_active": runtime.llm_fallback_active,
            "llm_fallback_reason": runtime.llm_fallback_reason,
            "surrogate_enabled": bool(SURROGATE_ENABLED),
            "surrogate_status": (
                "enabled"
                if SURROGATE_ENABLED
                else "disabled (held-out breakdown rel err > 10% gate)"
            ),
            "http_telemetry_enabled": runtime.is_http_telemetry_enabled(),
            "virtual_sensor_active": runtime.virtual_sensor_enabled,
            "stale_ticks": stale_ticks,
            "drift_flag": runtime.twin_state.drift_flag,
            "sensor_healthy": health.healthy,
            "log_file": str(runtime.log_file_path),
            "security_note": TAMPER_EVIDENT_NOTE,
        }

    @app.get("/state")
    async def get_state() -> dict[str, Any]:
        """Return live TwinSnapshot summary, trust chips, drift/sensor status, and r_history."""
        snap = runtime.twin_state.snapshot()
        scenario = _default_state_scenario(runtime)
        eval_tick = runtime.current_eval_tick()
        trust = evaluate_trust(
            runtime.twin_state,
            scenario,
            envelope=runtime.envelope,
            current_tick=eval_tick,
        )
        latest_frames = {
            asset_id: _frame_to_dict(frame)
            for asset_id, frame in runtime.twin_state.get_latest_frames().items()
        }
        r_history = [
            pt.model_dump(mode="json")
            for pt in runtime.twin_state.get_r_history(limit=R_HISTORY_LENGTH)
        ]
        return {
            "tick": eval_tick,
            "snapshot_summary": _serialize_snapshot_summary(snap),
            "snapshot": snap.model_dump(mode="json"),
            "latest_frames": latest_frames,
            "trust_chips": [c.model_dump(mode="json") for c in trust.chips],
            "trust_status": trust.status,
            "trust_result_label": trust.result_label,
            "trust_index": trust.index,
            "trust_index_label": trust.index_label,
            "trust_policy_decision": trust.policy_decision.value,
            "trust_policy_reason": trust.policy_reason,
            "drift_flag": runtime.twin_state.drift_flag,
            "consecutive_non_pass_ticks": runtime.twin_state.consecutive_non_pass_ticks,
            "sensor_health": trust.sensor_health.model_dump(mode="json"),
            "virtual_sensor_active": runtime.virtual_sensor_enabled,
            "r_history": r_history,
            "active_scenario_id": (
                runtime.active_scenario.scenario_id
                if runtime.active_scenario is not None
                else None
            ),
        }

    @app.websocket("/ws/telemetry")
    async def ws_telemetry(websocket: WebSocket) -> None:
        """Stream live per-tick telemetry frames and R trust state over WebSocket."""
        await websocket.accept()
        queue: asyncio.Queue[dict[str, Any]] = asyncio.Queue(maxsize=32)
        runtime.ws_queues.add(queue)
        try:
            initial_frames = list(runtime.twin_state.get_latest_frames().values())
            if initial_frames:
                r_chip = runtime.twin_state.latest_r_chip
                health = runtime.twin_state.latest_sensor_health
                await websocket.send_json(
                    {
                        "tick": runtime.twin_state.tick,
                        "frame_tick": initial_frames[0].tick,
                        "tariff_tier": initial_frames[0].tariff_tier,
                        "ambient_temp_c": initial_frames[0].ambient_temp_c,
                        "drift_flag": runtime.twin_state.drift_flag,
                        "sensor_healthy": health.healthy if health is not None else True,
                        "r_chip": (
                            r_chip.model_dump(mode="json") if r_chip is not None else None
                        ),
                        "frames": {f.asset_id: _frame_to_dict(f) for f in initial_frames},
                    }
                )
            while True:
                msg = await queue.get()
                await websocket.send_json(msg)
        except WebSocketDisconnect:
            pass
        finally:
            runtime.ws_queues.discard(queue)

    @app.post("/scenario/compile", response_model=CompileResponse)
    async def post_scenario_compile(req: CompileRequest) -> CompileResponse:
        """Compile natural language request into ScenarioSpec with rule/form fallback."""
        offline = runtime.is_offline_mode()
        provider, fallback_used, fallback_err = _resolve_llm_provider_safe(
            runtime, offline=offline
        )
        comp = await asyncio.to_thread(
            compile_scenario, req.text, provider=provider, allow_clamp=False
        )

        rule_fallback_used = (
            comp.compile_path == "rules"
            and comp.request_supported
            and comp.message.startswith("Compiled via offline rule parser")
        )
        if not offline and (fallback_used or rule_fallback_used):
            runtime.llm_fallback_active = True
            reason_note = fallback_err or "LLM returned an unusable interpretation"
            runtime.llm_fallback_reason = (
                "The configured AI provider was unavailable; TwinPilot used built-in rules."
                if fallback_used
                else "The AI response could not be used; TwinPilot interpreted this request with built-in rules."
            )
            runtime.last_llm_error = reason_note
            if comp.compile_path == "rules" and fallback_used:
                comp = comp.model_copy(
                    update={"message": f"LLM fallback to rules ({reason_note}). {comp.message}"}
                )
            elif comp.compile_path == "rules":
                comp = comp.model_copy(
                    update={"message": f"LLM fallback to rules. {comp.message}"}
                )
            logger.warning(
                "Compile fallback | compile_path=%s | valid=%s | reason=%s",
                comp.compile_path,
                comp.valid,
                reason_note,
            )
        else:
            runtime.llm_fallback_active = False
            runtime.llm_fallback_reason = ""
            runtime.last_llm_error = ""

        if comp.valid and comp.scenario is not None and comp.request_supported:
            runtime.active_scenario = comp.scenario

        await runtime.ledger.log_event(
            "compile",
            {
                "text": req.text,
                "spec": comp.scenario.model_dump(mode="json") if comp.scenario else None,
                "path": comp.compile_path,
                "valid": comp.valid,
                "request_supported": comp.request_supported,
                "clamped": comp.clamped,
                "offline_mode": offline,
                "llm_fallback_active": runtime.llm_fallback_active,
            },
        )
        logger.info(
            "Compiled scenario | id=%s | path=%s | valid=%s | offline=%s",
            comp.scenario.scenario_id if comp.scenario else "none",
            comp.compile_path,
            comp.valid,
            offline,
        )
        return comp

    @app.post("/scenario/run", response_model=RunResponse)
    async def post_scenario_run(req: RunRequest) -> RunResponse:
        """Run Phase A + Phase B scenario comparison off-loop using persistent pool."""
        sid = req.scenario.scenario_id
        offline = runtime.is_offline_mode()
        n_runs_final = req.n_runs if req.n_runs is not None else N_RUNS_FINAL
        est_total = (
            2 * n_runs_final
            if not req.request_supported
            else 2 * n_runs_final
            + 18 * N_RUNS_SCREENING
            + 4 * n_runs_final
        )
        if req.request_supported:
            runtime.active_scenario = req.scenario
        runtime.progress_by_id[sid] = ProgressResponse(
            scenario_id=sid,
            phase="Phase A",
            runs_done=0,
            runs_total=est_total,
            completed=False,
            budget_exceeded=False,
            partial_branches=[],
        )

        explained = await asyncio.to_thread(
            _run_scenario_sync, runtime, req, offline=offline
        )
        runtime.runs_by_id[sid] = explained
        runtime.progress_by_id[sid] = ProgressResponse(
            scenario_id=sid,
            phase="Complete",
            runs_done=est_total,
            runs_total=est_total,
            completed=True,
            budget_exceeded=explained.budget_exceeded,
            partial_branches=list(explained.branches),
        )

        await runtime.ledger.log_event(
            "run",
            {
                "scenario_id": explained.scenario_id,
                "snapshot_tick": explained.snapshot_tick,
                "branch_ids": [b.branch_id for b in explained.branches],
                "model_path": "SimPy+ProcessPool",
                "explanation_source": explained.explanation_source,
                "offline_mode": offline,
                "request_supported": explained.request_supported,
                "request_message": explained.request_message,
                "budget_exceeded": explained.budget_exceeded,
                "trust": explained.trust_summary.model_dump(mode="json"),
            },
        )
        return explained

    @app.get("/scenario/progress/{scenario_id}", response_model=ProgressResponse)
    async def get_scenario_progress(scenario_id: str) -> ProgressResponse:
        """Return live Phase A/B progress and partial results for scenario_id."""
        progress = runtime.progress_by_id.get(scenario_id)
        if progress is None:
            raise ApiDomainError(
                404,
                "SCENARIO_NOT_FOUND",
                f"No run progress found for scenario_id={scenario_id!r}.",
            )
        return progress

    @app.post("/optimize", response_model=OptimizeResponse)
    async def post_optimize(req: OptimizeRequest) -> OptimizeResponse:
        """Run trust-routed continuous Optuna NSGA-II search with full SimPy verification."""
        snap = runtime.twin_state.snapshot()
        runtime.active_scenario = req.scenario
        opt_resp = await asyncio.to_thread(
            route_and_optimize,
            snap,
            req.scenario,
            state=runtime.twin_state,
            n_runs_final=req.n_runs,
            base_seed=req.base_seed,
            budget_s=OPTUNA_BUDGET_S,
            envelope=runtime.envelope,
        )
        runtime.optimizations_by_id[opt_resp.scenario_id] = opt_resp
        await runtime.ledger.log_event(
            "optimize",
            {
                "scenario_id": opt_resp.scenario_id,
                "snapshot_tick": opt_resp.snapshot_tick,
                "path_used": opt_resp.path_used,
                "surrogate_enabled": opt_resp.surrogate_enabled,
                "surrogate_used": opt_resp.surrogate_used,
                "n_trials": opt_resp.n_trials,
                "finalist_ids": [f.branch_id for f in opt_resp.finalists],
                "surrogate_rel_err": opt_resp.surrogate_rel_err,
                "warnings": opt_resp.warnings,
                "trust": opt_resp.trust_result.model_dump(mode="json"),
            },
        )
        return opt_resp

    @app.post("/shock/{name}")
    async def post_shock(
        name: str, req: ShockRequest | None = None
    ) -> dict[str, Any]:
        """Inject rush_order, peak_tariff, inject_drift, or sensor_fault shock."""
        if name not in _VALID_SHOCK_NAMES:
            raise ApiDomainError(
                400,
                "INVALID_SHOCK",
                f"Unknown shock {name!r}; expected one of {sorted(_VALID_SHOCK_NAMES)}.",
            )
        shock_req = req if req is not None else ShockRequest()
        details: dict[str, Any] = {"shock_name": name}

        if name == ShockName.RUSH_ORDER.value:
            new_qty = round(
                DEFAULT_ORDER_QTY * (1.0 + RUSH_ORDER_DELTA_PCT / PCT_SCALE)
            )
            due_hours = runtime.demo_order_due_hours or DEFAULT_ORDER_DUE_HOURS
            new_due = runtime.twin_state.tick + round(due_hours * MINUTES_PER_HOUR)
            runtime.twin_state.set_order(
                order_quantity=new_qty,
                order_due_tick=new_due,
                order_completed_units=0,
            )
            details.update(
                {
                    "order_quantity": new_qty,
                    "order_due_tick": new_due,
                    "delta_pct": RUSH_ORDER_DELTA_PCT,
                    "order_due_hours": due_hours,
                }
            )
        elif name == ShockName.PEAK_TARIFF.value:
            runtime.plant.set_tariff_override("peak")
            runtime.twin_state.set_tariff_override("peak")
            _advance_single_tick(runtime)
            details.update({"peak_tariff_active": True, "tariff_tier": "peak"})
        elif name == ShockName.INJECT_DRIFT.value:
            inject_tick = runtime.twin_state.tick
            runtime.plant.inject_drift()
            runtime.twin_state.set_flags(
                drift_active=True, drift_injected_tick=inject_tick
            )
            runtime.twin_state.record_event_marker("inject_drift")
            details.update(
                {
                    "drift_injected_tick": inject_tick,
                    "temperature_bias_change_c": INJECT_DRIFT_TEMP_BIAS_ADD_C,
                    "wear_multiplier_factor": INJECT_DRIFT_WEAR_MULT_FACTOR,
                }
            )
        elif name == ShockName.SENSOR_FAULT.value:
            if shock_req.clear:
                runtime.plant.clear_sensor_fault()
                runtime.twin_state.set_flags(sensor_fault_active=False)
                _advance_single_tick(runtime)
                details.update({"cleared": True})
            else:
                runtime.plant.inject_sensor_fault(
                    shock_req.fault_type,
                    asset_id=shock_req.asset_id,
                    tag=shock_req.tag,
                )
                runtime.twin_state.set_flags(sensor_fault_active=True)
                runtime.twin_state.record_event_marker("sensor_fault")
                # Emit one immediate faulty frame so live /state and /recalibrate react without lag
                _advance_single_tick(runtime)
                details.update(
                    {
                        "fault_type": shock_req.fault_type,
                        "asset_id": shock_req.asset_id,
                        "tag": shock_req.tag,
                    }
                )

        snap = runtime.twin_state.snapshot()
        await runtime.ledger.log_event(
            "shock",
            {
                "shock_name": name,
                "tick": snap.tick,
                "details": details,
            },
        )
        return {
            "status": "applied",
            "shock": name,
            "tick": snap.tick,
            "details": details,
            "snapshot_summary": _serialize_snapshot_summary(snap),
        }

    @app.post("/demo/setup")
    async def post_demo_setup(req: DemoSetupRequest) -> dict[str, Any]:
        """Set explicit press condition, tariff start tier, and order deadline for a demo."""
        now_tick = runtime.twin_state.tick
        due_tick = now_tick + round(req.order_due_hours * MINUTES_PER_HOUR)
        tariff_override = None if req.tariff_tier == "auto" else req.tariff_tier
        runtime.demo_order_due_hours = req.order_due_hours
        runtime.plant.set_tariff_override(tariff_override)
        runtime.demo_scenario_press_wear = req.scenario_press_wear
        runtime.twin_state.set_demo_setup(
            order_quantity=DEFAULT_ORDER_QTY,
            order_due_tick=due_tick,
            tariff_override=tariff_override,
        )
        _advance_single_tick(runtime)
        snap = runtime.twin_state.snapshot()
        details = {
            "scenario_press_wear": req.scenario_press_wear,
            "tariff_tier": req.tariff_tier,
            "order_due_hours": req.order_due_hours,
            "order_due_tick": due_tick,
        }
        await runtime.ledger.log_event(
            "demo_setup",
            {"tick": snap.tick, "details": details},
        )
        return {
            "status": "applied",
            "tick": snap.tick,
            "details": details,
            "snapshot_summary": _serialize_snapshot_summary(snap),
        }

    @app.post("/twin/recalibrate")
    async def post_twin_recalibrate(
        req: RecalibrateRequest | None = None,
    ) -> dict[str, Any]:
        """Assess recalibration; sensor faults remain hard refusals, while other no-change results are returned."""
        body = req if req is not None else RecalibrateRequest()
        eval_tick = runtime.current_eval_tick()
        result = await asyncio.to_thread(
            recalibrate,
            runtime.twin_state,
            fit_wear=body.fit_wear,
            current_tick=eval_tick,
        )
        if result.accepted:
            runtime.twin_state.set_flags(drift_active=False)
        logger.info(
            "Recalibrate attempt | accepted=%s | stage1=%s | stage2=%s | reason=%s",
            result.accepted,
            result.stage1_status,
            result.stage2_status,
            result.reason,
        )

        payload = {
            "accepted": result.accepted,
            "stage1_status": result.stage1_status,
            "stage2_status": result.stage2_status,
            "reason": result.reason,
            "previous_theta": {
                "wear_multiplier": result.previous_theta.wear_multiplier,
                "temp_bias_c": result.previous_theta.temp_bias,
                "cycle_time_factor": result.previous_theta.cycle_factor,
            },
            "new_theta": {
                "wear_multiplier": result.new_theta.wear_multiplier,
                "temp_bias_c": result.new_theta.temp_bias,
                "cycle_time_factor": result.new_theta.cycle_factor,
            },
            "fitted_temp_bias_c": result.fitted_temp_bias_c,
            "fitted_wear_multiplier": result.fitted_wear_multiplier,
            "temp_residual_before": result.temp_residual_before,
            "temp_residual_after": result.temp_residual_after,
            "residual_improvement_pct": result.residual_improvement_pct,
            "post_drift_ticks": result.post_drift_ticks,
            "at_bound": result.at_bound,
            "sensor_healthy": result.sensor_health.healthy,
        }
        await runtime.ledger.log_event("recalibrate", payload)

        response = {
            **payload,
            "drift_flag": runtime.twin_state.drift_flag,
            "r_history": [
                p.model_dump(mode="json")
                for p in runtime.twin_state.get_r_history(limit=R_HISTORY_LENGTH)
            ],
        }
        if result.stage1_status == "refused_sensor_fault":
            raise ApiDomainError(409, "SENSOR_FAULT_REFUSED", result.reason)

        return response

    @app.post("/twin/rollback")
    async def post_twin_rollback() -> dict[str, Any]:
        """Restore TwinState.theta back to its pre-recalibration parameters."""
        res = rollback(runtime.twin_state)
        payload = {
            "rolled_back": res.rolled_back,
            "reason": res.reason,
            "restored_theta": {
                "wear_multiplier": res.restored_theta.wear_multiplier,
                "temp_bias_c": res.restored_theta.temp_bias,
                "cycle_time_factor": res.restored_theta.cycle_factor,
            },
            "replaced_theta": {
                "wear_multiplier": res.replaced_theta.wear_multiplier,
                "temp_bias_c": res.replaced_theta.temp_bias,
                "cycle_time_factor": res.replaced_theta.cycle_factor,
            },
        }
        await runtime.ledger.log_event("rollback", payload)
        if not res.rolled_back:
            raise ApiDomainError(409, "NO_PREVIOUS_THETA", res.reason)
        return payload

    @app.post("/approve", response_model=WorkOrder)
    async def post_approve(req: ApproveRequest) -> WorkOrder:
        """Enforce backend safety gate and trust policy before issuing WorkOrder."""
        run_res = runtime.runs_by_id.get(req.scenario_id)
        opt_res = runtime.optimizations_by_id.get(req.scenario_id)
        if run_res is None and opt_res is None:
            raise ApiDomainError(
                404,
                "SCENARIO_NOT_FOUND",
                f"Scenario {req.scenario_id!r} not found; run POST /scenario/run or POST /optimize first.",
            )
        if run_res is not None and not run_res.request_supported:
            raise ApiDomainError(
                409,
                "REQUEST_NOT_SIMULATED",
                run_res.request_message
                or "This idea was not simulated, so it cannot be approved as a work order.",
            )
        candidates = (
            list(run_res.branches) if run_res is not None else []
        ) + (list(opt_res.finalists) if opt_res is not None else [])
        branch = next((b for b in candidates if b.branch_id == req.branch_id), None)
        snapshot_tick = (
            run_res.snapshot_tick
            if run_res is not None
            else opt_res.snapshot_tick  # type: ignore[union-attr]
        )
        if branch is None:
            raise ApiDomainError(
                404,
                "BRANCH_NOT_FOUND",
                f"Branch {req.branch_id!r} not found in scenario {req.scenario_id!r}.",
            )

        if not branch.gate_result.passed:
            violations = "; ".join(branch.gate_result.violations) or "blocking safety rule failed"
            cf_hint = (
                f" Closest gate-passing counterfactual: {run_res.counterfactual.summary}"
                if run_res is not None and run_res.counterfactual and run_res.counterfactual.available
                else ""
            )
            raise ApiDomainError(
                409,
                "SAFETY_GATE_BLOCKED",
                f"Approval refused: safety gate blocked ({violations}).{cf_hint}",
            )

        eval_tick = runtime.current_eval_tick()
        live_trust = evaluate_trust(
            runtime.twin_state,
            branch.scenario,
            branch.sim_result,
            envelope=runtime.envelope,
            current_tick=eval_tick,
        )
        effective_trust = _pick_stricter_trust(branch, live_trust)

        if effective_trust.status == "Block":
            logger.warning(
                "Approve refused (TRUST_BLOCKED) | scenario=%s | branch=%s | reason=%s",
                req.scenario_id,
                req.branch_id,
                effective_trust.policy_reason,
            )
            raise ApiDomainError(
                409,
                "TRUST_BLOCKED",
                f"Approval refused by trust policy (Block): {effective_trust.policy_reason}",
            )
        if effective_trust.status == "Warn" and not req.acknowledged_warnings:
            logger.warning(
                "Approve refused (WARNINGS_NOT_ACKNOWLEDGED) | scenario=%s | branch=%s",
                req.scenario_id,
                req.branch_id,
            )
            raise ApiDomainError(
                409,
                "WARNINGS_NOT_ACKNOWLEDGED",
                (
                    "Approval requires acknowledged_warnings=true because trust status is Warn. "
                    f"{effective_trust.policy_reason}"
                ),
            )

        now_iso = utc_now_iso()
        wo_id = f"wo_{uuid4().hex[:12]}"
        base_wo_payload: dict[str, Any] = {
            "work_order_id": wo_id,
            "scenario": branch.scenario.model_dump(mode="json"),
            "branch_id": branch.branch_id,
            "branch_label": branch.label,
            "snapshot_tick": snapshot_tick,
            "kpi_summary": branch.sim_result.kpis.model_dump(mode="json"),
            "gate_result": branch.gate_result.model_dump(mode="json"),
            "trust_snapshot": effective_trust.model_dump(mode="json"),
            "acknowledged_warnings": bool(req.acknowledged_warnings),
            "operator": req.operator,
            "timestamp": now_iso,
        }
        try:
            record = await runtime.ledger.log_event(
                "approve", base_wo_payload, timestamp=now_iso
            )
        except (sqlite3.Error, OSError, RuntimeError) as exc:
            logger.error(
                "Approve refused (LEDGER_WRITE_FAILED) | scenario=%s | error=%s",
                req.scenario_id,
                exc,
            )
            raise ApiDomainError(
                503,
                "LEDGER_WRITE_FAILED",
                f"Approval refused: audit ledger database write failed ({exc}); no work order was issued.",
            ) from exc
        work_order = WorkOrder(
            **base_wo_payload,
            prev_hash=record.prev_hash,
            hash=record.hash,
        )
        runtime.work_orders_dir.mkdir(parents=True, exist_ok=True)
        wo_path = runtime.work_orders_dir / f"{work_order.work_order_id}.json"
        wo_path.write_text(work_order.model_dump_json(indent=2), encoding="utf-8")
        logger.info(
            "Work order approved | work_order_id=%s | branch=%s | operator=%s",
            wo_id,
            req.branch_id,
            req.operator,
        )
        return work_order

    @app.get("/ledger")
    async def get_ledger(
        event_type: str | None = None, limit: int | None = None
    ) -> dict[str, Any]:
        """Return entries from the tamper-evident hash-chained SQLite ledger."""
        records = runtime.ledger.list_entries(event_type=event_type, limit=limit)
        return {
            "entries": [rec.to_api_dict() for rec in records],
            "count": len(records),
            "security_note": TAMPER_EVIDENT_NOTE,
        }

    @app.get("/ledger/verify")
    async def get_ledger_verify() -> dict[str, Any]:
        """Verify entire SHA-256 ledger chain and return first broken entry if tampered."""
        return runtime.ledger.verify_chain().to_api_dict()

    @app.get("/validation/results", response_model=ValidationResults)
    async def get_validation_results() -> ValidationResults:
        """Serve measured validation results from data/validation_results.json or compute dynamically."""
        if runtime.validation_cache is None:
            persisted = load_validation_results()
            if persisted is not None:
                runtime.validation_cache = persisted
            else:
                runtime.validation_cache = await asyncio.to_thread(
                    compute_validation_results, current_tick=runtime.twin_state.tick
                )
        return runtime.validation_cache

    @app.post("/telemetry")
    async def post_http_telemetry(payload: HttpTelemetryPayload) -> dict[str, Any]:
        """Optional ESP32 HTTP telemetry adapter (gated by ENABLE_HTTP_TELEMETRY)."""
        if not runtime.is_http_telemetry_enabled():
            raise ApiDomainError(
                403,
                "HTTP_TELEMETRY_DISABLED",
                (
                    "HTTP telemetry ingestion is disabled. Set "
                    f"{ENV_ENABLE_HTTP_TELEMETRY}=true to enable."
                ),
            )
        if payload.asset_id != ASSET_PRS1:
            raise ApiDomainError(
                422,
                "INVALID_TELEMETRY_ASSET",
                "Optional HTTP telemetry adapter accepts only PRS1 temperature and vibration tags.",
            )
        frames = _advance_single_tick(
            runtime,
            prs1_override=(payload.temperature, payload.vibration),
        )
        prs_frame = next((f for f in frames if f.asset_id == ASSET_PRS1), None)
        return {
            "accepted": True,
            "tick": runtime.twin_state.tick,
            "asset_id": ASSET_PRS1,
            "overridden_tags": ["temperature", "vibration"],
            "frame": _frame_to_dict(prs_frame) if prs_frame is not None else None,
        }

    @app.post("/telemetry/virtual")
    async def post_virtual_sensor_toggle(
        req: VirtualSensorRequest | None = None,
    ) -> dict[str, Any]:
        """Toggle virtual PlantSim telemetry source when no physical ESP32 is attached."""
        body = req if req is not None else VirtualSensorRequest()
        runtime.virtual_sensor_enabled = bool(body.enabled)
        if runtime.virtual_sensor_enabled:
            runtime.missed_telemetry_ticks = 0
            _advance_single_tick(runtime)
        elif body.simulate_stale_ticks is not None:
            runtime.missed_telemetry_ticks = int(body.simulate_stale_ticks)
            _broadcast_stale_tick(runtime)

        eval_tick = runtime.current_eval_tick()
        stale_ticks = max(0, eval_tick - int(runtime.twin_state.last_telemetry_tick))
        r_chip, health, _ = evaluate_r_chip(runtime.twin_state, current_tick=eval_tick)
        logger.info(
            "Virtual sensor toggled | enabled=%s | stale_ticks=%s | sensor_healthy=%s",
            runtime.virtual_sensor_enabled,
            stale_ticks,
            health.healthy,
        )
        await runtime.ledger.log_event(
            "telemetry_virtual",
            {
                "virtual_sensor_active": runtime.virtual_sensor_enabled,
                "tick": eval_tick,
                "stale_ticks": stale_ticks,
                "sensor_healthy": health.healthy,
            },
        )
        return {
            "virtual_sensor_active": runtime.virtual_sensor_enabled,
            "tick": eval_tick,
            "missed_telemetry_ticks": runtime.missed_telemetry_ticks,
            "stale_ticks": stale_ticks,
            "sensor_healthy": health.healthy,
            "r_chip": r_chip.model_dump(mode="json"),
        }

    return app


app = create_app()
