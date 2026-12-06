"""SQLite database engine, session factory, and schema versioning."""
from __future__ import annotations

from pathlib import Path
from typing import Generator

from sqlalchemy import create_engine, event, text
from sqlalchemy.orm import DeclarativeBase, Session, sessionmaker

from app.config import settings
from app.utils.logging_config import emit_log

DB_SCHEMA_VERSION = 8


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


def init_database(target_engine=None) -> None:
    """Creates all SQLite tables, applies migrations and records the schema version idempotently."""
    from app.database import models  # noqa: F401

    eng = target_engine or engine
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
        for version in range(1, DB_SCHEMA_VERSION + 1):
            conn.execute(
                text(
                    """
                    INSERT OR IGNORE INTO schema_migrations (version, applied_at)
                    VALUES (:ver, datetime('now'))
                    """
                ),
                {"ver": version},
            )
    emit_log("DATABASE", f"SQLite initialized (schema v{DB_SCHEMA_VERSION})")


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
