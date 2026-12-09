"""SQLite database engine, session factory, and schema versioning."""
from __future__ import annotations

from pathlib import Path
from typing import Generator

from sqlalchemy import create_engine, event, text
from sqlalchemy.orm import DeclarativeBase, Session, sessionmaker

from app.config import settings
from app.utils.logging_config import emit_log

DB_SCHEMA_VERSION = 10
# Schema 10 = current convention version 2 (stored + = charge, - = discharge). Schemas <= 9 stored
# + = discharge (v9) or the raw DALY value without provenance (v8 and older).
CURRENT_CONVENTION_SCHEMA = 10


class LegacyCurrentConventionError(RuntimeError):
    """The database holds telemetry stored before current convention 2; it must be migrated
    with tools/migrate_current_convention.py before this backend may use it."""


class Base(DeclarativeBase):
    pass


def build_engine(db_path: Path):
    if str(db_path) != ":memory:":
        db_path.parent.mkdir(parents=True, exist_ok=True)
        url = f"sqlite:///{db_path}"
    else:
        url = "sqlite:///:memory:"

    engine = create_engine(
        url,
        connect_args={"check_same_thread": False},
        future=True,
    )

    @event.listens_for(engine, "connect")
    def _set_sqlite_pragmas(dbapi_connection, _connection_record):
        cursor = dbapi_connection.cursor()
        if str(db_path) != ":memory:":
            cursor.execute("PRAGMA journal_mode=WAL;")
        cursor.execute("PRAGMA foreign_keys=ON;")
        cursor.close()

    return engine


engine = build_engine(settings.database_path)
SessionLocal = sessionmaker(bind=engine, autoflush=False, autocommit=False, expire_on_commit=False)


# Columns added in schema v2 to tables that may already exist (SQLite ALTER TABLE ADD COLUMN).
_V2_TELEMETRY_COLUMNS = {
    "ts_ms": "INTEGER",
    "device_timestamp": "VARCHAR(64)",
    "uptime_ms": "INTEGER",
    "ingest_channel": "VARCHAR(16)",
    "current_acs758": "FLOAT",
    "load_on": "BOOLEAN",
    "imbalance_mv": "FLOAT",
    "bms_json": "TEXT",
}


def _migrate_to_v2(conn) -> None:
    columns = {row[1] for row in conn.execute(text("PRAGMA table_info(telemetry_records)"))}
    for name, sql_type in _V2_TELEMETRY_COLUMNS.items():
        if name not in columns:
            conn.execute(text(f"ALTER TABLE telemetry_records ADD COLUMN {name} {sql_type}"))
    conn.execute(text("CREATE INDEX IF NOT EXISTS ix_telemetry_records_ts_ms ON telemetry_records (ts_ms)"))
    # Back-fill ts_ms for v1 rows from their ISO timestamp.
    from app.utils.clock import epoch_ms, parse_iso_utc

    rows = conn.execute(
        text("SELECT id, timestamp FROM telemetry_records WHERE ts_ms IS NULL")
    ).fetchall()
    for row_id, ts in rows:
        try:
            value = epoch_ms(parse_iso_utc(ts))
        except (TypeError, ValueError):
            continue
        conn.execute(
            text("UPDATE telemetry_records SET ts_ms = :ms WHERE id = :id"),
            {"ms": value, "id": row_id},
        )


def _migrate_to_v3(conn) -> None:
    columns = {row[1] for row in conn.execute(text("PRAGMA table_info(telemetry_minute)"))}
    if columns and "sim_count" not in columns:
        conn.execute(text("ALTER TABLE telemetry_minute ADD COLUMN sim_count INTEGER NOT NULL DEFAULT 0"))


_V4_CAPACITY_COLUMNS = {
    "cycles_at_start": "REAL",
    "bms_cycles_at_start": "INTEGER",
    "curve_json": "TEXT",
}


def _migrate_to_v4(conn) -> None:
    columns = {row[1] for row in conn.execute(text("PRAGMA table_info(capacity_test_runs)"))}
    if not columns:
        return
    for name, sql_type in _V4_CAPACITY_COLUMNS.items():
        if name not in columns:
            conn.execute(text(f"ALTER TABLE capacity_test_runs ADD COLUMN {name} {sql_type}"))


def _migrate_to_v5(conn) -> None:
    columns = {row[1] for row in conn.execute(text("PRAGMA table_info(capacity_test_runs)"))}
    if columns and "start_soc_pct" not in columns:
        conn.execute(text("ALTER TABLE capacity_test_runs ADD COLUMN start_soc_pct REAL"))


_V6_TELEMETRY_COLUMNS = {
    "vib_rms_g": "FLOAT",
    "vib_peak_g": "FLOAT",
}


def _migrate_to_v6(conn) -> None:
    """Vibration RMS / peak from the firmware's adc_channels. Old rows keep null (never 0)."""
    columns = {row[1] for row in conn.execute(text("PRAGMA table_info(telemetry_records)"))}
    for name, sql_type in _V6_TELEMETRY_COLUMNS.items():
        if columns and name not in columns:
            conn.execute(text(f"ALTER TABLE telemetry_records ADD COLUMN {name} {sql_type}"))


_V7_CAPACITY_COLUMNS = {
    "kind": "VARCHAR(16) NOT NULL DEFAULT 'LOAD_BANK'",
    "ah_before_start": "FLOAT",
    "measured_capacity_ah": "FLOAT",
}


def _migrate_to_v7(conn) -> None:
    """Manual capacity tests. The new tables (pack_usage, pack_cycle_observations,
    capacity_labels) come from create_all; old runs are LOAD_BANK runs."""
    columns = {row[1] for row in conn.execute(text("PRAGMA table_info(capacity_test_runs)"))}
    for name, sql_type in _V7_CAPACITY_COLUMNS.items():
        if columns and name not in columns:
            conn.execute(text(f"ALTER TABLE capacity_test_runs ADD COLUMN {name} {sql_type}"))


_V8_COLUMNS = {
    "pack_usage": {
        "window_rest_imb_sum": "FLOAT NOT NULL DEFAULT 0",
        "window_rest_imb_n": "INTEGER NOT NULL DEFAULT 0",
    },
    "pack_cycle_observations": {
        "rest_imbalance_mv": "FLOAT",
        "rest_imbalance_n": "INTEGER NOT NULL DEFAULT 0",
    },
}


def _migrate_to_v8(conn) -> None:
    """Resting imbalance per cycle observation. Older observations keep null (never 0)."""
    for table, cols in _V8_COLUMNS.items():
        columns = {row[1] for row in conn.execute(text(f"PRAGMA table_info({table})"))}
        for name, sql_type in cols.items():
            if columns and name not in columns:
                conn.execute(text(f"ALTER TABLE {table} ADD COLUMN {name} {sql_type}"))


_V9_TELEMETRY_COLUMNS = {
    "raw_pack_current": "FLOAT",
    "raw_power": "FLOAT",
    "raw_bms_current": "FLOAT",
    "input_current_convention": "VARCHAR(40)",
    "current_sign_inverted": "BOOLEAN",
}


def _migrate_to_v9(conn) -> None:
    """Raw current/power provenance and input sign convention on telemetry_records."""
    columns = {row[1] for row in conn.execute(text("PRAGMA table_info(telemetry_records)"))}
    for name, sql_type in _V9_TELEMETRY_COLUMNS.items():
        if columns and name not in columns:
            conn.execute(text(f"ALTER TABLE telemetry_records ADD COLUMN {name} {sql_type}"))


_V10_TELEMETRY_COLUMNS = {
    # Convention of pack_current / power / bms_json.current in this row (canonical after v10).
    "stored_current_convention": "VARCHAR(40)",
    # How the input convention was decided (EXPLICIT_PACKET, DEVICE_CONTRACT, SOURCE_CONTRACT,
    # NO_CONTRACT, or MIGRATED_<...> for rows converted by tools/migrate_current_convention.py).
    "polarity_basis": "VARCHAR(48)",
    # The canonical current contradicts the DALY's own state outside the dead band (flag only).
    "current_state_conflict": "BOOLEAN",
}


def _migrate_to_v10(conn) -> None:
    """Current convention provenance columns (structure only; data is converted by the tool)."""
    columns = {row[1] for row in conn.execute(text("PRAGMA table_info(telemetry_records)"))}
    for name, sql_type in _V10_TELEMETRY_COLUMNS.items():
        if columns and name not in columns:
            conn.execute(text(f"ALTER TABLE telemetry_records ADD COLUMN {name} {sql_type}"))
    minute_cols = {row[1] for row in conn.execute(text("PRAGMA table_info(telemetry_minute)"))}
    for name in ("wh_discharge", "wh_charge"):
        if minute_cols and name not in minute_cols:
            conn.execute(text(f"ALTER TABLE telemetry_minute ADD COLUMN {name} FLOAT"))


def recorded_schema_version(conn) -> int:
    """Highest version in schema_migrations, 0 for a new database."""
    exists = conn.execute(text("SELECT name FROM sqlite_master WHERE type='table' AND name='schema_migrations'")).first()
    if not exists:
        return 0
    return int(conn.execute(text("SELECT COALESCE(MAX(version), 0) FROM schema_migrations")).scalar() or 0)


def _has_legacy_current_data(conn) -> bool:
    for table in ("telemetry_records", "telemetry_minute", "pack_usage"):
        exists = conn.execute(text("SELECT name FROM sqlite_master WHERE type='table' AND name=:t"), {"t": table}).first()
        if exists and conn.execute(text(f"SELECT 1 FROM {table} LIMIT 1")).first():
            return True
    return False


def init_database(target_engine=None, *, allow_legacy_current_convention: bool = False) -> None:
    """Creates all SQLite tables, applies migrations and records the schema version idempotently.

    A database whose telemetry was stored before current convention 2 (schema 1-9 with data) is
    never silently treated as converted: it raises LegacyCurrentConventionError unless the caller
    is the migration tool (allow_legacy_current_convention=True), which then adds the columns but
    leaves schema 10 unrecorded until it has converted the data itself.
    """
    from app.database import models  # noqa: F401

    eng = target_engine or engine
    with eng.begin() as conn:
        prior = recorded_schema_version(conn)
        legacy = 0 < prior < CURRENT_CONVENTION_SCHEMA and _has_legacy_current_data(conn)
    if legacy and not allow_legacy_current_convention:
        raise LegacyCurrentConventionError(
            f"Database schema v{prior} holds telemetry stored before current convention 2 "
            "(+ = charge, - = discharge). Run: python -m tools.migrate_current_convention --db <path> "
            "--dry-run, then --apply on a backed-up copy."
        )
    Base.metadata.create_all(bind=eng)
    with eng.begin() as conn:
        conn.execute(
            text(
                """
                CREATE TABLE IF NOT EXISTS schema_migrations (
                    version INTEGER PRIMARY KEY,
                    applied_at TEXT NOT NULL
                )
                """
            )
        )
        _migrate_to_v2(conn)
        _migrate_to_v3(conn)
        _migrate_to_v4(conn)
        _migrate_to_v5(conn)
        _migrate_to_v6(conn)
        _migrate_to_v7(conn)
        _migrate_to_v8(conn)
        _migrate_to_v9(conn)
        _migrate_to_v10(conn)
        stamp_to = CURRENT_CONVENTION_SCHEMA - 1 if legacy else DB_SCHEMA_VERSION
        for version in range(1, stamp_to + 1):
            conn.execute(
                text(
                    """
                    INSERT OR IGNORE INTO schema_migrations (version, applied_at)
                    VALUES (:ver, datetime('now'))
                    """
                ),
                {"ver": version},
            )
    emit_log("DATABASE", f"SQLite initialized (schema v{stamp_to}{', legacy current convention: migration pending' if legacy else ''})")


def check_database(session_factory) -> bool:
    """Real connectivity check: runs SELECT 1 on a fresh session."""
    try:
        db = session_factory()
        try:
            db.execute(text("SELECT 1"))
        finally:
            db.close()
        return True
    except Exception:  # noqa: BLE001 - any failure means "not connected"
        return False


def get_db() -> Generator[Session, None, None]:
    db = SessionLocal()
    try:
        yield db
    finally:
        db.close()
