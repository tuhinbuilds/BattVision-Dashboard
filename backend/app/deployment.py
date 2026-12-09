"""
Deployment identification: which release, database and conventions this backend is running.

Shown by /health and /api/v1/status so an outdated deployment is obvious at a glance (for
example the pre-convention-2 service in /opt/battvision, which reports no ``deployment`` block
and db_schema_version 8).

The release id comes from BV_RELEASE_ID, else from release_id= in backend/BUILD_INFO (written by
deploy/build_bundle.sh and installed by setup_pi.sh), else "unreleased-dev".
"""
from __future__ import annotations

import json
import os
from typing import Any, Dict, Optional

from sqlalchemy import text

from app.config import PROJECT_ROOT, CURRENT_SIGN_CONVENTION, get_hardware_document, settings


def release_id() -> str:
    env = os.getenv("BV_RELEASE_ID")
    if env:
        return env.strip()
    try:
        for line in (PROJECT_ROOT / "backend" / "BUILD_INFO").read_text(encoding="utf-8").splitlines():
            key, _, value = line.partition("=")
            if key.strip() == "release_id" and value.strip():
                return value.strip()
    except OSError:
        pass
    return "unreleased-dev"


def database_identity(session_factory) -> Dict[str, Any]:
    """Schema version recorded in the database and the current-convention data migrations."""
    out: Dict[str, Any] = {"recorded_schema_version": None, "current_convention_version": None, "data_migrations": []}
    try:
        db = session_factory()
        try:
            out["recorded_schema_version"] = db.execute(text("SELECT MAX(version) FROM schema_migrations")).scalar()
            rows = db.execute(text(
                "SELECT name, applied_at, from_version, to_version, tool FROM data_migrations ORDER BY id")).all()
            out["data_migrations"] = [
                {"name": r[0], "applied_at": r[1], "from_version": r[2], "to_version": r[3], "tool": r[4]} for r in rows
            ]
        finally:
            db.close()
    except Exception:  # noqa: BLE001 - identity is best effort; /health reports the DB separately
        return out
    from app.database.connection import CURRENT_CONVENTION_SCHEMA
    ver = out["recorded_schema_version"]
    out["current_convention_version"] = 2 if ver is not None and int(ver) >= CURRENT_CONVENTION_SCHEMA else 1
    return out


def deployment_identity(state_store, session_factory) -> Dict[str, Any]:
    from app.database.connection import DB_SCHEMA_VERSION
    from app.ml.presentation import hardware_presentation_enabled

    hw = settings.hardware
    device_status: Optional[Dict[str, Any]] = getattr(state_store, "device_status", None)
    last_polarity: Optional[Dict[str, Any]] = getattr(state_store.ingestion, "last_polarity", None)
    firmware = device_status.get("firmware") if device_status else None
    device_id = (last_polarity or {}).get("device_id") or (device_status or {}).get("device_id")
    contract = hw.device_current_contracts.get(device_id) if device_id else None
    declared = (last_polarity or {}).get("declared_convention")
    return {
        "release_id": release_id(),
        "api_version": settings.api_version,
        "hardware_config_version": get_hardware_document().get("config_version"),
        "code_schema_version": DB_SCHEMA_VERSION,
        "database": database_identity(session_factory),
        "canonical_current_convention": CURRENT_SIGN_CONVENTION,
        "canonical_current_convention_version": hw.current_convention_version,
        "current_sign_verified": hw.current_sign_verified,
        "firmware_version": firmware,
        "device_id": device_id,
        "declared_firmware_convention": declared,
        "device_contract_convention": contract,
        "last_packet_polarity": last_polarity,
        "active_source": state_store.ingestion.active_source.value if state_store.ingestion.active_source else None,
        "hardware_presentation_mode": hardware_presentation_enabled(),
        "demo_replay_enabled": os.getenv("BV_DEMO_REPLAY", "0").strip().lower() in ("1", "true", "yes", "on"),
    }


def identity_json(state_store, session_factory) -> str:
    return json.dumps(deployment_identity(state_store, session_factory), default=str)
