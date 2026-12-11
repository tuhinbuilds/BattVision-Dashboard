"""REST API and WebSocket routes for the BattVision offline edge backend."""
from __future__ import annotations

import json
from dataclasses import asdict
from datetime import datetime, timezone
from typing import Any, Dict, Optional
from urllib.parse import urlsplit

from fastapi import APIRouter, Body, Depends, HTTPException, Query, Request, WebSocket, WebSocketDisconnect
from fastapi.responses import Response
from fastapi.concurrency import run_in_threadpool
from pydantic import ValidationError
from sqlalchemy import desc, func
from sqlalchemy.orm import Session

from app.config import get_hardware_document, settings
from app.database.connection import DB_SCHEMA_VERSION, check_database, get_db
from app.deployment import deployment_identity
from app.telemetry.polarity import CANONICAL_CURRENT_CONVENTION
from app.database.models import (
    CapacityTestRunORM,
    DiagnosticEventORM,
    ExperimentSessionORM,
    TelemetryMinuteORM,
    TelemetryRecordORM,
)
from app.ml import calibration
from app.ml.dataset_replay import dataset_replay_status
from app.ml.pack_history import cycle_history
from app.ml.presentation import (
    apply_presentation_ml_fallback,
    hardware_presentation_enabled,
    presentation_calibration_summary,
)
from app.schemas.telemetry import (
    CalibrationRollbackSchema,
    CapacityTestStartSchema,
    DataSourceType,
    ExperimentCreateSchema,
    TelemetryPacketV1,
    TimeSyncSchema,
)
from app.services import history, pack_export, pack_usage
from app.services.capacity_tests import STATUS_COMPLETED, CapacityTestError
from app.services.state_store import state_store
from app.telemetry.ingestion import IngestionError
from app.utils.clock import MIN_PLAUSIBLE_TIME, epoch_ms, parse_time_param
from app.utils.logging_config import emit_log, log_buffer

router = APIRouter()

LOOPBACK_HOSTS = frozenset({"127.0.0.1", "::1", "localhost"})


# ----------------------------------------------------------------- helpers
def _db_connected() -> bool:
    return check_database(state_store.session_factory)


def _database_size() -> Dict[str, Any]:
    """Size of the SQLite file plus its write-ahead log (null when unreadable)."""
    path = settings.database_path
    total = 0
    found = False
    for p in (path, path.with_name(path.name + "-wal")):
        try:
            total += p.stat().st_size
            found = True
        except OSError:
            pass
    return {"size_mb": round(total / 1e6, 2) if found else None, "file": path.name}


def _time_sync_status() -> Dict[str, Any]:
    st = state_store.clock.state()
    return {
        "offset_ms": st.offset_ms,
        "offset_applied": st.applied,
        "synced_at": st.synced_at,
        "last_difference_ms": st.last_difference_ms,
        "threshold_s": settings.runtime.time_sync_threshold_seconds,
        "note": "The Pi has no RTC; a DS3231 module is the hardware fix.",
    }


def backend_status_payload() -> Dict[str, Any]:
    return {
        "system_id": settings.system_id,
        "active_source": (
            state_store.ingestion.active_source.value if state_store.ingestion.active_source else None
        ),
        "freshness": state_store.ingestion.freshness_state(),
        "ml_status": state_store.ml_engine.get_status()["status"],
        "bms_status": state_store.bms_adapter.get_status()["status"],
        "link": state_store.link_monitor.status(),
        "time_sync": _time_sync_status(),
        "capacity_test_running": state_store.capacity.running_id,
        "deployment": deployment_identity(state_store, state_store.session_factory),
    }


def origin_allowed(origin: Optional[str], host_header: Optional[str]) -> bool:
    """Non-browser clients send no Origin; browsers must be same-origin or listed."""
    if not origin:
        return True
    normalised = origin.rstrip("/")
    if normalised in settings.runtime.cors_origins:
        return True
    try:
        return bool(host_header) and urlsplit(normalised).netloc == host_header
    except ValueError:
        return False


def _range(from_: Optional[str], to: Optional[str], default_span_ms: int) -> tuple[int, int]:
    try:
        parsed_to = parse_time_param(to)
        to_ms = parsed_to if parsed_to is not None else state_store.clock.now_ms()
        parsed_from = parse_time_param(from_)
        from_ms = parsed_from if parsed_from is not None else to_ms - default_span_ms
    except ValueError as exc:
        raise HTTPException(status_code=422, detail=f"Invalid time: {exc}") from exc
    if to_ms <= from_ms:
        raise HTTPException(status_code=422, detail="'to' must be after 'from'")
    return from_ms, to_ms


# ------------------------------------------------------------------ status
@router.get("/api/v1/health")
def get_health(db: Session = Depends(get_db)) -> Dict[str, Any]:
    connected = _db_connected()
    total_records = db.query(func.count(TelemetryRecordORM.id)).scalar() if connected else None
    return {
        "status": "OK" if connected else "DEGRADED",
        "system_id": settings.system_id,
        "api_version": settings.api_version,
        "schema_version": settings.schema_version,
        "db_schema_version": DB_SCHEMA_VERSION,
        "database_connected": connected,
        "telemetry_records_count": total_records,
        "active_source": (
            state_store.ingestion.active_source.value if state_store.ingestion.active_source else None
        ),
        "freshness": state_store.ingestion.freshness_state(),
        "freshness_age_seconds": state_store.ingestion.freshness_age_seconds(),
        "websocket_clients": state_store.ws_hub.client_count,
        "ml_status": state_store.ml_engine.get_status()["status"],
        "bms_status": state_store.bms_adapter.get_status()["status"],
        "esp32_link": state_store.link_monitor.state(),
        "hardware_presentation_mode": hardware_presentation_enabled(),
        "canonical_current_convention": CANONICAL_CURRENT_CONVENTION,
        "deployment": deployment_identity(state_store, state_store.session_factory),
        "timestamp": state_store.clock.now().isoformat(),
    }


@router.get("/api/v1/config")
def get_hardware_config() -> Dict[str, Any]:
    """Returns shared/hardware.json exactly as loaded (same keys, same values, no wrapping)."""
    return get_hardware_document()


@router.get("/api/v1/status")
def get_system_status(db: Session = Depends(get_db)) -> Dict[str, Any]:
    total_records = db.query(func.count(TelemetryRecordORM.id)).scalar() or 0
    minute_rows = db.query(func.count(TelemetryMinuteORM.minute_ms)).scalar() or 0
    rows = cycle_history(db)
    label = pack_usage.latest_label(db)
    ml = _pack_ml_status(db, rows)
    rul = state_store.rul_service.evaluate(
        validated_ageing_records=len(rows), model_deployed=bool(ml["deployed"]),
    )
    if ml["rul_cycles"] is not None:
        rul.update(available=True, status="ESTIMATED", remaining_cycles=ml["rul_cycles"], note=ml["note"],
                   stage=ml.get("stage"), confidence=ml.get("confidence"),
                   mae_band_cycles=ml.get("rul_mae_band_cycles"),
                   prediction_source=ml.get("prediction_source"),
                   is_reference_fallback=bool(ml.get("is_reference_fallback", False)))
    else:
        rul["note"] = ml["note"]
        rul["prediction_source"] = ml.get("prediction_source")
        rul["is_reference_fallback"] = bool(ml.get("is_reference_fallback", False))
    completed_count = (
        db.query(func.count(CapacityTestRunORM.test_id))
        .filter(CapacityTestRunORM.status == STATUS_COMPLETED)
        .scalar()
        or 0
    )
    return {
        "system_id": settings.system_id,
        "battery_spec": asdict(settings.battery),
        "hardware_config": asdict(settings.hardware),
        "active_source": (
            state_store.ingestion.active_source.value if state_store.ingestion.active_source else "NONE"
        ),
        "freshness": state_store.ingestion.freshness_state(),
        "freshness_age_seconds": state_store.ingestion.freshness_age_seconds(),
        "ingestion_stats": {
            "accepted": state_store.ingestion.accepted_count,
            "rejected": state_store.ingestion.rejected_count,
            "duplicates": state_store.ingestion.duplicate_count,
            "sequence_gaps": state_store.ingestion.sequence_gap_count,
        },
        "link": state_store.link_monitor.status(),
        "serial_bridge": state_store.bridge.health() if state_store.bridge else None,
        "device_status": state_store.device_status,
        "time_sync": _time_sync_status(),
        "database": {
            "engine": "SQLite",
            "connected": _db_connected(),
            "schema_version": DB_SCHEMA_VERSION,
            "telemetry_records": total_records,
            "minute_aggregates": minute_rows,
            "raw_retention_days": settings.runtime.raw_retention_days,
            "completed_capacity_tests": completed_count,
        },
        "bms": state_store.bms_adapter.get_status(),
        "edge_metrics": state_store.edge_metrics.read_metrics(),
        "soc": asdict(state_store.soc_service.snapshot()),
        # Measured SoH: the latest capacity label (manual / load-bank test, or full -> cut-off).
        "soh": {
            **state_store.soh_service.evaluate_from_capacity_test(
                measured_usable_capacity_ah=label.capacity_ah if label else None,
                reference_capacity_ah=settings.battery.pack_nominal_capacity_ah,
                validated=False,
            ),
            "label": pack_usage.label_dict(label) if label else None,
        },
        "rul": rul,
        "ml": ml,
        "hardware_presentation_mode": bool(ml.get("hardware_presentation_mode", False)),
        "prediction_source": ml.get("prediction_source"),
        "is_reference_fallback": bool(ml.get("is_reference_fallback", False)),
        "capacity_test_running": state_store.capacity.running_id,
        "deployment": deployment_identity(state_store, state_store.session_factory),
    }


@router.get("/api/v1/system")
def get_edge_system() -> Dict[str, Any]:
    """Real host metrics (Raspberry Pi: /proc and sysfs). Unreadable values are null."""
    return {
        **state_store.edge_metrics.read_system(),
        # The ESP32's last status line ({"type": "status", "firmware": ...}), or null if none arrived.
        "device_status": state_store.device_status,
        "database": _database_size(),
        "time_sync": _time_sync_status(),
        "timestamp": state_store.clock.now().isoformat(),
    }


# ------------------------------------------------------------------ ingest
@router.post("/api/v1/telemetry/ingest")
async def ingest_telemetry(request: Request, payload: Any = Body(...)) -> Dict[str, Any]:
    host = request.client.host if request.client else None
    if not settings.runtime.allow_lan_ingest and host not in LOOPBACK_HOSTS:
        state_store.ingestion.note_rejected()
        raise HTTPException(
            status_code=403,
            detail="Ingest is accepted only from this machine. Set BV_ALLOW_LAN_INGEST=1 to allow the LAN sender.",
        )
    try:
        packet = TelemetryPacketV1.model_validate(payload)
    except ValidationError as exc:
        state_store.ingestion.note_rejected()
        raise HTTPException(
            status_code=422, detail=json.loads(exc.json(include_input=False, include_url=False))
        ) from exc
    if packet.source == DataSourceType.SERIAL_HARDWARE:
        state_store.ingestion.note_rejected()
        raise HTTPException(
            status_code=403,
            detail="SERIAL_HARDWARE packets are accepted only from the USB serial bridge.",
        )

    try:
        outcome = await run_in_threadpool(state_store.pipeline.process, packet, "HTTP")
    except IngestionError as exc:
        raise HTTPException(status_code=503, detail=str(exc)) from exc
    res = outcome.result
    if res.duplicate:
        return {"accepted": False, "duplicate": True, "warnings": res.validation_warnings}
    await state_store.pipeline.broadcast(outcome)
    return {
        "accepted": True,
        "record_id": res.record_id,
        "sequence": packet.sequence,
        "source": packet.source.value,
        "received_at": res.snapshot["received_at"] if res.snapshot else None,
        "sequence_gap": res.sequence_gap,
        "warnings": res.validation_warnings,
        "triggered_rules": len(res.triggered_rules),
        "new_alerts": len(res.new_alerts),
    }


# --------------------------------------------------------------- telemetry
@router.get("/api/v1/telemetry/latest")
def get_latest_telemetry() -> Dict[str, Any]:
    if state_store.ingestion.last_snapshot is None:
        return {
            "available": False,
            "freshness": "OFFLINE",
            "active_source": None,
            "data": None,
            "message": "No telemetry packets received yet.",
        }
    snap = dict(state_store.ingestion.last_snapshot)
    snap["freshness"] = state_store.ingestion.freshness_state()
    snap["freshness_age_seconds"] = state_store.ingestion.freshness_age_seconds()
    return {"available": True, "freshness": snap["freshness"], "active_source": snap["source"], "data": snap}


def _record_dict(r: TelemetryRecordORM) -> Dict[str, Any]:
    groups = json.loads(r.cell_voltages_json) if r.cell_voltages_json else None
    return {
        "id": r.id,
        "device_id": r.device_id,
        "sequence": r.sequence,
        "timestamp": r.timestamp,
        "ts_ms": r.ts_ms,
        "received_at": r.received_at,
        "source": r.source,
        "pack_voltage": r.pack_voltage,
        "pack_current": r.pack_current,
        "power": r.power,
        "raw_pack_current": r.raw_pack_current,
        "raw_power": r.raw_power,
        "raw_bms_current": r.raw_bms_current,
        "input_current_convention": r.input_current_convention,
        "current_sign_inverted": r.current_sign_inverted,
        "current_convention": CANONICAL_CURRENT_CONVENTION,
        "state_of_charge": r.soc_estimate,
        "temperatures": {
            "TEMP-01": r.temp_01,
            "TEMP-02": r.temp_02,
            "TEMP-03": r.temp_03,
            "TEMP-04": r.temp_04,
        },
        "accelerometer": {"x": r.accel_x, "y": r.accel_y, "z": r.accel_z},
        "gyroscope": {"x": r.gyro_x, "y": r.gyro_y, "z": r.gyro_z},
        "vibration": {"rms_g": r.vib_rms_g, "peak_g": r.vib_peak_g},
        "cell_voltages": groups,
        "group_voltages": groups,
        "imbalance_mv": r.imbalance_mv,
        "current_acs758": r.current_acs758,
        "load_on": r.load_on,
        "bms": json.loads(r.bms_json) if r.bms_json else None,
    }


@router.get("/api/v1/telemetry/history")
def get_telemetry_history(
    limit: int = Query(default=120, ge=1, le=900),
    source: Optional[str] = Query(default=None),
    since: Optional[str] = Query(default=None, description="ISO-8601 or epoch ms"),
    db: Session = Depends(get_db),
) -> Dict[str, Any]:
    q = db.query(TelemetryRecordORM)
    if source:
        q = q.filter(TelemetryRecordORM.source == source.upper())
    if since:
        try:
            since_ms = parse_time_param(since)
        except ValueError as exc:
            raise HTTPException(status_code=422, detail=f"Invalid 'since': {exc}") from exc
        q = q.filter(TelemetryRecordORM.ts_ms >= since_ms)

    rows = q.order_by(desc(TelemetryRecordORM.ts_ms), desc(TelemetryRecordORM.id)).limit(limit).all()
    rows.reverse()
    items = [_record_dict(r) for r in rows]
    return {
        "record_count": len(items),
        "limit": limit,
        "source_filter": source,
        "time_range": {
            "start": items[0]["timestamp"] if items else None,
            "end": items[-1]["timestamp"] if items else None,
        },
        "freshness": state_store.ingestion.freshness_state(),
        "records": items,
    }


@router.get("/api/v1/history/aggregate")
def get_history_aggregate(
    from_: Optional[str] = Query(default=None, alias="from", description="ISO-8601 or epoch ms; default to - 1 h"),
    to: Optional[str] = Query(default=None, description="ISO-8601 or epoch ms; default now"),
    bucket: int = Query(default=60, ge=1, le=86_400, description="bucket size in seconds"),
    db: Session = Depends(get_db),
) -> Dict[str, Any]:
    from_ms, to_ms = _range(from_, to, 3_600_000)
    try:
        return history.aggregate(db, from_ms, to_ms, bucket)
    except ValueError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc


@router.get("/api/v1/cycles")
def get_cycles(
    from_: Optional[str] = Query(default=None, alias="from", description="ISO-8601 or epoch ms; default to - 7 d"),
    to: Optional[str] = Query(default=None),
    min_duration_s: float = Query(default=60.0, ge=0, le=86_400),
    db: Session = Depends(get_db),
) -> Dict[str, Any]:
    from_ms, to_ms = _range(from_, to, 7 * 86_400_000)
    return history.detect_cycles(db, from_ms, to_ms, min_duration_s)


@router.get("/api/v1/health/load-steps")
def get_load_steps(
    from_: Optional[str] = Query(default=None, alias="from", description="ISO-8601 or epoch ms; default to - 7 d"),
    to: Optional[str] = Query(default=None),
    db: Session = Depends(get_db),
) -> Dict[str, Any]:
    """Load-bank on/off steps in the raw data, with R = -dV/dI (internal resistance, voltage sag)."""
    from_ms, to_ms = _range(from_, to, 7 * 86_400_000)
    return history.detect_load_steps(db, from_ms, to_ms)


# --------------------------------------------------------- sensors & links
@router.get("/api/v1/sensors")
def get_sensor_statuses() -> Dict[str, Any]:
    pkt = state_store.ingestion.last_packet
    freshness = state_store.ingestion.freshness_state()
    src = pkt.source.value if pkt else "UNAVAILABLE"
    default_state = (
        "NOT_CONNECTED"
        if pkt is None
        else "STALE"
        if freshness == "STALE"
        else "SIMULATED"
        if pkt.source.value == "SIMULATION"
        else "ONLINE"
    )
    document = get_hardware_document()
    catalog = {entry["id"]: entry for entry in document["sensors"]}
    probe_labels = {p["packet_key"]: p for p in document["temperature_probes"]}
    hw = settings.hardware

    def interface_of(sensor_id: str) -> str:
        entry = catalog[sensor_id]
        bus, address = entry["bus"], entry["address"]
        return bus if address in bus else f"{bus} ({address})"

    def status_of(sensor_id: str, value_present: bool = True) -> str:
        """NOT_FITTED comes from shared/hardware.json and wins over anything in the packet."""
        if sensor_id in catalog and not hw.sensor_fitted(sensor_id):
            return "NOT_FITTED"
        if pkt is None:
            return "NOT_CONNECTED"
        if not value_present:
            return "UNAVAILABLE"
        reported = pkt.sensor_status.get(hw.sensor_status_keys.get(sensor_id, sensor_id))
        return reported or pkt.sensor_status.get(sensor_id, default_state)

    def entry(sensor_id: str, value_present: bool, last_value: Any, unit: str, **extra: Any) -> Dict[str, Any]:
        fitted = hw.sensor_fitted(sensor_id)
        return {
            "sensor_id": sensor_id,
            "fitted": fitted,
            "interface": interface_of(sensor_id),
            "role": catalog[sensor_id]["role"],
            "status": status_of(sensor_id, value_present),
            # A sensor that is not fitted has no reading, whatever the packet carries.
            "last_value": last_value if fitted else None,
            "unit": unit,
            **({k: (v if fitted else None) for k, v in extra.items()}),
            "data_source": src if fitted else "UNAVAILABLE",
        }

    groups = (pkt.group_voltages if pkt else None) or None
    bms = state_store.bms_adapter.get_status()
    pack_v = pkt.pack_voltage if pkt else None
    pack_i = pkt.pack_current if pkt else None
    probe_interface = "1-Wire (DS18B20)" if hw.temperature_source == "DS18B20" else "DALY NTC (CAN)"
    daly = {
        "sensor_id": "DALY",
        "fitted": hw.sensor_fitted("DALY"),
        "interface": interface_of("DALY"),
        "role": catalog["DALY"]["role"],
        "status": bms["status"] if hw.sensor_fitted("DALY") else "NOT_FITTED",
        "last_value": (bms.get("latest") or {}).get("cell_voltages") if bms.get("latest") else None,
        "unit": "V (cell voltages)",
        "data_source": src if bms["status"] == "CONNECTED" else "UNAVAILABLE",
    }
    if hw.pack_source == "DALY":
        # No INA226 in this build: the packet's pack voltage and current are the DALY's,
        # in the canonical convention (+ = charge, - = discharge; the DALY's native one).
        daly["pack_voltage_v"] = pack_v
        daly["pack_current_a"] = pack_i
        daly["current_sign_verified"] = hw.current_sign_verified
        daly["current_convention"] = hw.current_sign_convention
        daly["raw_current_convention"] = hw.raw_current_convention
    sensors = [
        entry("INA226", pack_v is not None, pack_v, "V", pack_current_a=pack_i),
        entry("ACS758-50B", bool(pkt and pkt.current_acs758 is not None), pkt.current_acs758 if pkt else None, "A"),
        entry("ADS1115", bool(groups and any(g is not None for g in groups)), groups, "V (group voltages)"),
        *[
            {
                "sensor_id": probe,
                "fitted": True,
                "interface": probe_interface,
                "role": probe_labels[probe]["role"],
                "label": probe_labels[probe]["label"],
                "status": status_of(probe, bool(pkt and pkt.temperatures.get(probe) is not None)),
                "last_value": pkt.temperatures.get(probe) if pkt else None,
                "unit": "°C",
                "data_source": src,
            }
            for probe in probe_labels
        ],
        entry("MPU6050", bool(pkt and pkt.accelerometer.z is not None), pkt.accelerometer.model_dump() if pkt else None, "g"),
        daly,
    ]
    return {"freshness": freshness, "sensors": sensors}


@router.get("/api/v1/communication")
def get_communication_status() -> Dict[str, Any]:
    return {
        "esp32_transport": asdict(state_store.serial_transport.get_health()),
        "serial_bridge": state_store.bridge.health() if state_store.bridge else None,
        "link": state_store.link_monitor.status(),
        "bms": state_store.bms_adapter.get_status(),
        "device_status": state_store.device_status,
        "websocket_clients": state_store.ws_hub.client_count,
        "freshness": state_store.ingestion.freshness_state(),
        "last_received_at": state_store.ingestion.last_received_iso,
    }


@router.post("/api/v1/time/sync")
def sync_time(body: TimeSyncSchema) -> Dict[str, Any]:
    """Called by the dashboard on connect with the browser's clock (the Pi has no RTC)."""
    if body.client_epoch_ms < epoch_ms(MIN_PLAUSIBLE_TIME):
        raise HTTPException(status_code=422, detail="Client time is before 2020; refusing to sync.")
    st = state_store.clock.sync(body.client_epoch_ms, settings.runtime.time_sync_threshold_seconds)
    if st.applied:
        emit_log("TIME", f"Pi clock differs from the browser by {st.offset_ms / 1000:.0f} s; offset applied to received_at")
    return {
        "server_time": datetime.now(timezone.utc).isoformat(),
        "corrected_time": state_store.clock.now().isoformat(),
        **_time_sync_status(),
    }


# ------------------------------------------------------------- diagnostics
@router.get("/api/v1/alerts/rules")
def get_alert_rules() -> Dict[str, Any]:
    """The shared rule set evaluated now on the latest packet (same ids as the dashboard)."""
    return {"rules": [r.to_dict() for r in state_store.ingestion.evaluate_rules_now()], "timestamp": state_store.clock.now().isoformat()}


@router.get("/api/v1/diagnostics/events")
def get_diagnostic_events(
    limit: int = Query(default=50, ge=1, le=200),
    db: Session = Depends(get_db),
) -> Dict[str, Any]:
    rows = db.query(DiagnosticEventORM).order_by(desc(DiagnosticEventORM.id)).limit(limit).all()
    current_eval = [r.to_dict() for r in state_store.ingestion.evaluate_rules_now()]
    return {
        "current_evaluation": current_eval,
        "stored_events": [
            {
                "event_id": r.event_id,
                "rule_id": r.rule_id,
                "severity": r.severity,
                "source_component": r.source_component,
                "timestamp": r.timestamp,
                "observed_value": r.observed_value,
                "configured_threshold": r.configured_threshold,
                "explanation": r.explanation,
                "data_source": r.data_source,
                "event_state": r.event_state,
            }
            for r in rows
        ],
    }


# -------------------------------------------------------------- experiments
@router.get("/api/v1/experiments")
def list_experiments(db: Session = Depends(get_db)) -> Dict[str, Any]:
    rows = db.query(ExperimentSessionORM).order_by(desc(ExperimentSessionORM.start_timestamp)).all()
    return {
        "count": len(rows),
        "sessions": [
            {
                "id": r.id,
                "title": r.title,
                "pack_id": r.pack_id,
                "category": r.category,
                "description": r.description,
                "test_conditions": r.test_conditions,
                "data_source": r.data_source,
                "status": r.status,
                "start_timestamp": r.start_timestamp,
                "end_timestamp": r.end_timestamp,
                "notes": json.loads(r.notes_json or "[]"),
            }
            for r in rows
        ],
    }


@router.post("/api/v1/experiments")
def create_experiment(body: ExperimentCreateSchema, db: Session = Depends(get_db)) -> Dict[str, Any]:
    import uuid

    exp_id = f"EXP-{uuid.uuid4().hex[:10]}"
    db.add(
        ExperimentSessionORM(
            id=exp_id,
            title=body.title,
            pack_id=settings.battery.pack_id,
            category=body.category,
            description=body.description,
            test_conditions=body.test_conditions,
            data_source=body.data_source.value,
            status="ACTIVE",
        )
    )
    db.commit()
    emit_log("EXPERIMENT", f"Created experiment session {exp_id}: {body.title}")
    return {"created": True, "id": exp_id}


# ----------------------------------------------------------- capacity tests
@router.get("/api/v1/capacity-tests")
def list_capacity_tests(db: Session = Depends(get_db)) -> Dict[str, Any]:
    tests = state_store.capacity.list_runs(db)
    return {"count": len(tests), "running": state_store.capacity.current(), "tests": tests}


@router.get("/api/v1/capacity-tests/{test_id}")
def get_capacity_test(test_id: str, db: Session = Depends(get_db)) -> Dict[str, Any]:
    """One test with its V-vs-Ah curve (downsampled to <= 600 points once finished)."""
    run = state_store.capacity.get_run(db, test_id)
    if run is None:
        raise HTTPException(status_code=404, detail=f"Capacity test {test_id} not found.")
    return run


@router.post("/api/v1/capacity-tests/start")
async def start_capacity_test(
    body: Optional[CapacityTestStartSchema] = None, db: Session = Depends(get_db)
) -> Dict[str, Any]:
    if hardware_presentation_enabled():
        raise HTTPException(
            status_code=409,
            detail="Capacity tests are disabled while BV_HARDWARE_PRESENTATION=1 is active.",
        )
    body = body or CapacityTestStartSchema()
    active_critical = [
        rule_id for (_dev, rule_id), severity in state_store.ingestion.active_rules.items() if severity == "CRITICAL"
    ]
    last = state_store.ingestion.last_packet
    # Where the pack is in its life: equivalent full cycles (app/services/pack_usage.py), and
    # the DALY's own counter when it reports one.
    usage = await run_in_threadpool(pack_usage.usage_status, db)
    efc = usage["efc"]
    bms_cycles = last.bms.cycles if last is not None and last.bms is not None else None
    # A manual test measures capacity from the last detected full charge.
    ah_before = await run_in_threadpool(pack_usage.full_charge_state, db) if body.manual else None
    try:
        summary = await run_in_threadpool(
            state_store.capacity.start,
            body.reference_capacity_ah,
            body.notes,
            not state_store.link_monitor.pi_link_lost(),
            last.source.value if last else None,
            last.pack_voltage if last else None,
            active_critical,
            efc,
            bms_cycles,
            state_store.soc_service.snapshot().soc_pct,
            body.manual,
            ah_before,
        )
    except CapacityTestError as exc:
        raise HTTPException(status_code=exc.status_code, detail=str(exc)) from exc
    return summary


@router.post("/api/v1/capacity-tests/{test_id}/stop")
async def stop_capacity_test(test_id: str) -> Dict[str, Any]:
    try:
        summary = await run_in_threadpool(state_store.capacity.stop, test_id)
    except CapacityTestError as exc:
        raise HTTPException(status_code=exc.status_code, detail=str(exc)) from exc
    return summary


# ------------------------------------------------------------------- misc
@router.get("/api/v1/ml/replay")
def get_ml_replay() -> Dict[str, Any]:
    return dataset_replay_status()


@router.get("/api/v1/ml/replay/timeline")
def get_ml_replay_timeline() -> Dict[str, Any]:
    return dataset_replay_status(timeline=True)


@router.get("/api/v1/ml/status")
def get_ml_status(db: Session = Depends(get_db)) -> Dict[str, Any]:
    return _pack_ml_status(db)


@router.get("/api/v1/pack/usage")
def get_pack_usage(db: Session = Depends(get_db)) -> Dict[str, Any]:
    """Equivalent full cycles, the DALY counter, cycle observations and capacity labels."""
    return pack_usage.usage_status(db)


def _pack_ml_status(db: Session, rows=None) -> Dict[str, Any]:
    """The model on this pack's cycle observations, from the first valid one, with this pack's
    calibration applied when it is ON (app/ml/calibration.py)."""
    engine = state_store.ml_engine
    if rows is None:
        rows = cycle_history(db)
    active = calibration.active(engine) if engine.has_pack_models else None
    status = engine.get_status(rows if engine.has_pack_models else None, calibration=active)
    status["observations_used"] = len(rows)
    status["calibration"] = calibration.summary(engine, labels_available=calibration.label_count(db))
    pres_on = hardware_presentation_enabled()
    status["hardware_presentation_mode"] = pres_on
    if status.get("soh_pct") is not None:
        status["prediction_source"] = "PACK_MODEL"
        status["is_reference_fallback"] = False
        return status
    if pres_on:
        return apply_presentation_ml_fallback(status, engine)
    status["prediction_source"] = None
    status["is_reference_fallback"] = False
    return status


@router.get("/api/v1/ml/calibration")
def get_ml_calibration(db: Session = Depends(get_db)) -> Dict[str, Any]:
    """This pack's calibration: the active version, every stored version and the change log."""
    cal = calibration.summary(state_store.ml_engine, labels_available=calibration.label_count(db), full=True)
    if hardware_presentation_enabled():
        return presentation_calibration_summary(cal, state_store.ml_engine)
    return cal


@router.post("/api/v1/ml/calibration/refit")
def refit_ml_calibration(db: Session = Depends(get_db)) -> Dict[str, Any]:
    """Refit now from the stored labels (adds a version only if the fit changes)."""
    if hardware_presentation_enabled():
        raise HTTPException(
            status_code=409,
            detail="Calibration modifications are disabled while BV_HARDWARE_PRESENTATION=1 is active.",
        )
    engine = state_store.ml_engine
    pack_usage.update(db)
    result = calibration.refit(db, engine, reason="manual")
    return {"result": result, **calibration.summary(engine, labels_available=calibration.label_count(db), full=True)}


@router.post("/api/v1/ml/calibration/rollback")
def rollback_ml_calibration(body: CalibrationRollbackSchema, db: Session = Depends(get_db)) -> Dict[str, Any]:
    if hardware_presentation_enabled():
        raise HTTPException(
            status_code=409,
            detail="Calibration modifications are disabled while BV_HARDWARE_PRESENTATION=1 is active.",
        )
    try:
        calibration.rollback(state_store.ml_engine, body.version)
    except calibration.CalibrationError as exc:
        raise HTTPException(status_code=exc.status_code, detail=str(exc)) from exc
    emit_log("ML", f"Calibration rolled back to version {body.version}")
    return calibration.summary(state_store.ml_engine, labels_available=calibration.label_count(db), full=True)


@router.get("/api/v1/ml/export")
def export_pack_data(format: str = Query(default="json", pattern="^(json|csv)$"),
                     db: Session = Depends(get_db)) -> Response:
    """Every pack's cycle observations and capacity labels, for ml/train.py --pack-data."""
    doc = pack_export.export(db, state_store.ml_engine.deployed_version())
    stamp = backend_now_stamp()
    if format == "csv":
        return Response(pack_export.to_csv(doc), media_type="text/csv",
                        headers={"Content-Disposition": f'attachment; filename="battvision-pack-data-{stamp}.csv"'})
    return Response(json.dumps(doc, indent=1, allow_nan=False), media_type="application/json",
                    headers={"Content-Disposition": f'attachment; filename="battvision-pack-data-{stamp}.json"'})


def backend_now_stamp() -> str:
    return state_store.clock.now().strftime("%Y%m%d-%H%M%S")


@router.get("/api/v1/logs")
def get_backend_logs(
    limit: int = Query(default=100, ge=1, le=300),
    category: Optional[str] = Query(default=None),
) -> Dict[str, Any]:
    logs = log_buffer.list_recent(limit=limit, category=category)
    return {"count": len(logs), "limit": limit, "logs": logs}


@router.websocket("/ws/telemetry")
async def websocket_telemetry(ws: WebSocket) -> None:
    if not origin_allowed(ws.headers.get("origin"), ws.headers.get("host")):
        emit_log("WEBSOCKET", f"Refused WebSocket from origin {ws.headers.get('origin')}", level="WARNING")
        await ws.close(code=1008)
        return
    await state_store.ws_hub.connect(ws)
    try:
        await ws.send_json({"event": "backend_status", "data": backend_status_payload()})
        if state_store.ingestion.last_snapshot is not None:
            await ws.send_json({"event": "telemetry", "data": state_store.ingestion.last_snapshot})
        while True:
            msg = await ws.receive_text()
            if msg.strip().lower() == "ping":
                await ws.send_json({"event": "pong", "data": {"ok": True}})
    except WebSocketDisconnect:
        state_store.ws_hub.disconnect(ws)
    except Exception as exc:  # noqa: BLE001
        emit_log("WEBSOCKET", f"WebSocket error: {exc}", level="WARNING")
        state_store.ws_hub.disconnect(ws)
