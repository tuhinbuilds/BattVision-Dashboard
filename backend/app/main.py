"""FastAPI entry point for the BattVision offline edge backend."""
from __future__ import annotations

import asyncio
import contextlib
from contextlib import asynccontextmanager
from typing import Any, Dict, Optional

from fastapi import FastAPI, HTTPException
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse
from sqlalchemy.orm import sessionmaker

from app.api.routes import router
from app.config import settings
from app.database import connection
from app.database.connection import get_db, init_database
from app.hardware.serial_bridge import SerialBridge
from app.ml import calibration
from app.ml.presentation import hardware_presentation_enabled
from app.services import history, pack_usage, rule_health
from starlette.concurrency import run_in_threadpool

from app.services.state_store import state_store
from app.utils.logging_config import emit_log


async def _link_loop() -> None:
    """Every 2 s: abort a running capacity test on a lost link, and push link health."""
    while True:
        await asyncio.sleep(settings.runtime.link_broadcast_seconds)
        try:
            state_store.capacity.check_link(state_store.link_monitor.pi_link_lost())
            await state_store.ws_hub.broadcast("link_status", state_store.link_monitor.status())
            # Time-based rules (Pi link, BMS link) change without a packet: push the full set.
            rules = await run_in_threadpool(_evaluate_rules_once)
            await state_store.ws_hub.broadcast("alert_rules", {"rules": [r.to_dict() for r in rules]})
        except Exception as exc:  # noqa: BLE001 - keep the loop alive
            emit_log("LINK", f"Link loop error: {exc}", level="WARNING")


def _evaluate_rules_once():
    db = state_store.session_factory()
    try:
        return state_store.ingestion.evaluate_rules_now(db)
    finally:
        db.close()


def _maintenance_once() -> Dict[str, Any]:
    db = state_store.session_factory()
    try:
        # Pack usage first: equivalent full cycles, observations and labels are built from raw
        # rows, which the retention step below may delete.
        usage = pack_usage.update(db)
        # Per-pack calibration: refit when a label was added or the model changed, and nightly.
        # Never while BV_HARDWARE_PRESENTATION=1: calibration is frozen like the manual refit and
        # rollback routes, and catches up at the first maintenance run after presentation mode.
        try:
            if hardware_presentation_enabled():
                cal = {"changed": False, "result": "skipped: hardware presentation mode"}
            else:
                cal = calibration.refresh(db, state_store.ml_engine)
            if cal.get("changed"):
                emit_log("ML", f"Calibration: {cal['result']}")
        except Exception as exc:  # noqa: BLE001 - calibration must never stop retention
            cal = {"changed": False, "result": f"failed: {exc}"}
            emit_log("ML", f"Calibration refit failed: {exc}", level="WARNING")
        _refresh_rule_health(db)
        return {**history.run_maintenance(db, state_store.clock.now_ms(), settings.runtime.raw_retention_days),
                "pack_usage": usage, "calibration": cal}
    finally:
        db.close()


def _refresh_rule_health(db) -> None:
    """SoH and internal-resistance inputs of the alert rules (slow: not computed per packet)."""
    try:
        state_store.ingestion.health_inputs = rule_health.health_inputs(db, state_store.ml_engine)
    except Exception as exc:  # noqa: BLE001 - the rules then report those two as NOT_EVALUATED
        emit_log("ALERTS", f"Rule health inputs not refreshed: {exc}", level="WARNING")


def _seed_rule_state() -> None:
    """After a restart: the vibration baseline from the stored resting minutes, and the health inputs."""
    db = state_store.session_factory()
    try:
        state_store.alert_rules.seed_vibration(rule_health.resting_vibration_minutes(db, state_store.clock.now_ms()))
        _refresh_rule_health(db)
    except Exception as exc:  # noqa: BLE001 - the baseline is then learned live
        emit_log("ALERTS", f"Rule state not seeded: {exc}", level="WARNING")
    finally:
        db.close()


async def _maintenance_loop() -> None:
    """Rolls raw telemetry into per-minute aggregates and applies the raw retention window."""
    while True:
        try:
            result = await asyncio.to_thread(_maintenance_once)
            if result.get("raw_rows_deleted"):
                emit_log("DATABASE", f"Retention: deleted {result['raw_rows_deleted']} raw rows")
        except Exception as exc:  # noqa: BLE001
            emit_log("DATABASE", f"Maintenance failed: {exc}", level="WARNING")
        await asyncio.sleep(settings.runtime.maintenance_interval_seconds)


def _start_bridge(loop: asyncio.AbstractEventLoop, port: str) -> SerialBridge:
    def on_packet(packet) -> None:
        outcome = state_store.pipeline.process(packet, "BRIDGE")
        if outcome.messages:
            asyncio.run_coroutine_threadsafe(state_store.pipeline.broadcast(outcome), loop)

    def on_bad_line(_reason: str) -> None:
        state_store.link_monitor.note_bad_frame()
        state_store.ingestion.note_rejected()

    bridge = SerialBridge(
        port=port,
        baud=settings.hardware.serial_baud_rate,
        transport=state_store.serial_transport,
        on_packet=on_packet,
        on_bad_line=on_bad_line,
        on_port_state=state_store.link_monitor.set_port_open,
        on_device_message=state_store.on_device_message,
        reconnect_s=settings.runtime.serial_reconnect_seconds,
        heartbeat_s=settings.runtime.serial_heartbeat_seconds,
    )
    state_store.bridge = bridge
    state_store.link_monitor.serial_port = port
    bridge.start()
    return bridge


def create_app(
    db_engine: Any = None,
    serial_port: Optional[str] = None,
    background_tasks: bool = True,
) -> FastAPI:
    """
    db_engine:   SQLAlchemy engine to use (tests pass a temporary one; default: the configured DB).
    serial_port: overrides BV_SERIAL_PORT (tests pass a pty; "" means no serial bridge).
    """
    engine = db_engine or connection.engine
    session_factory = (
        sessionmaker(bind=engine, autoflush=False, autocommit=False, expire_on_commit=False)
        if db_engine is not None
        else connection.SessionLocal
    )
    state_store.reset(session_factory)
    port = (serial_port if serial_port is not None else settings.hardware.serial_port) or None

    @asynccontextmanager
    async def lifespan(_app: FastAPI):
        init_database(engine)
        await asyncio.to_thread(_seed_rule_state)
        recovered = state_store.capacity.recover_on_startup()
        if recovered:
            emit_log("CAPACITY_TEST", f"{recovered} interrupted capacity test(s) marked ABORTED")
        loop = asyncio.get_running_loop()

        def push_capacity(payload: Dict[str, Any]) -> None:
            asyncio.run_coroutine_threadsafe(state_store.ws_hub.broadcast("capacity_test", payload), loop)

        state_store.capacity.listeners.append(push_capacity)
        bridge = _start_bridge(loop, port) if port else None
        tasks = []
        if background_tasks:
            tasks = [asyncio.create_task(_link_loop()), asyncio.create_task(_maintenance_loop())]
        emit_log(
            "SYSTEM",
            f"BattVision Edge Backend started ({settings.system_id}, pack={settings.battery.pack_id}, "
            f"serial={'on ' + port if port else 'off'})",
        )
        try:
            yield
        finally:
            for task in tasks:
                task.cancel()
                with contextlib.suppress(asyncio.CancelledError):
                    await task
            state_store.capacity.abort_running("Backend shutting down")
            if bridge is not None:
                await asyncio.to_thread(bridge.stop)
            emit_log("SYSTEM", "BattVision Edge Backend shutting down")

    app = FastAPI(
        title="BattVision Offline Edge Backend",
        version=settings.api_version,
        description=(
            "Offline telemetry ingestion, SQLite persistence, diagnostics, and Edge-AI API for "
            f"{settings.battery.pack_id} ({settings.battery.topology} {settings.battery.chemistry})."
        ),
        lifespan=lifespan,
    )

    # Explicit origins only and no credentials: the dashboard uses no cookies. When the Pi
    # serves the built dashboard itself, page and API share one origin and need no entry.
    app.add_middleware(
        CORSMiddleware,
        allow_origins=list(settings.runtime.cors_origins),
        allow_credentials=False,
        allow_methods=["GET", "POST"],
        allow_headers=["Content-Type"],
    )

    if db_engine is not None:
        def _get_test_db():
            db = session_factory()
            try:
                yield db
            finally:
                db.close()

        app.dependency_overrides[get_db] = _get_test_db

    app.include_router(router)

    # Serve the built dashboard (single-process Pi hosting). Real files are served as they
    # are; any other non-API path returns index.html so deep links (/live, /history ...)
    # and reloads work with client-side routing.
    dist = settings.frontend_dist_dir.resolve()
    if (dist / "index.html").exists():
        index = dist / "index.html"

        @app.get("/{full_path:path}", include_in_schema=False)
        def spa(full_path: str) -> FileResponse:
            if full_path.startswith(("api/", "ws/")) or full_path in ("api", "ws"):
                raise HTTPException(status_code=404, detail="Not found")
            candidate = (dist / full_path).resolve()
            if full_path and candidate.is_file() and dist in candidate.parents:
                return FileResponse(candidate)
            if full_path.startswith("assets/"):
                raise HTTPException(status_code=404, detail="Not found")  # missing bundle file, not a route
            return FileResponse(index, headers={"Cache-Control": "no-cache"})

    return app


app = create_app()
