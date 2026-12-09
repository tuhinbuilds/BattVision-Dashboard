"""
Current convention 2 migration: converts a BattVision SQLite database stored under schema 1-9
to schema 10, where every stored pack current, power and BMS current is canonical
(+ = charge, - = discharge; the DALY's native convention).

Version aware, never a blanket inversion. Per telemetry row, the value the DEVICE SENT is
recovered first, then normalized exactly as live ingestion does (app/telemetry/polarity.py):

* row with v9 provenance (input_current_convention set): the device value is raw_pack_current
  (or, if that is null, -pack_current when current_sign_inverted else pack_current); the v9
  normalization (+ = discharge) is discarded, never re-inverted;
* row without provenance (schema <= 8, or written by v8 code into a v9 file): pack_current,
  power and bms_json.current ARE the device values (v8 stored packets as sent);
* the input convention then comes only from the device / source contract in
  shared/hardware.json; no contract -> AMBIGUOUS (raw kept, canonical values null, never
  integrated). The DALY's own state is compared afterwards and only flagged.

After the rows, everything derived from current is rebuilt from scratch: soc_estimate,
telemetry_minute, pack_usage (EFC / Ah), pack_cycle_observations and automatic capacity labels.
Manual / load-bank labels, capacity_test_runs and diagnostic events are kept and counted in the
report (they were computed under the old convention: review them).

Modes (the source database is only ever read, except by --apply):
  --dry-run (default)  migrate a private copy, print the report, delete the copy
  --out PATH           migrate into a new file PATH (must not exist): a candidate database
  --apply --backup B   migrate a copy next to --db, verify it, write a backup B (must not
                       exist), then atomically replace --db. Stop the backend first.

Idempotent: a database that already records the migration (data_migrations) or was created at
schema 10 is reported as such and left untouched.

    python -m tools.migrate_current_convention --db data/telemetry/battvision.db --dry-run --json
"""
from __future__ import annotations

import argparse
import hashlib
import json
import os
import sqlite3
import sys
import tempfile
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any, Dict, Iterable, List, Optional, Tuple

from sqlalchemy import text
from sqlalchemy.orm import Session

BACKEND_DIR = Path(__file__).resolve().parents[1]
if str(BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(BACKEND_DIR))

from app.config import HARDWARE_CONFIG_PATH, settings  # noqa: E402
from app.database.connection import (  # noqa: E402
    CURRENT_CONVENTION_SCHEMA,
    DB_SCHEMA_VERSION,
    build_engine,
    init_database,
)
from app.services import history, pack_usage  # noqa: E402
from app.telemetry.polarity import (  # noqa: E402
    CANONICAL_CURRENT_CONVENTION,
    CURRENT_CONVENTION_VERSION,
    normalize_values,
    resolve_record_polarity,
    split_trapezoid,
)
from app.telemetry.soc_service import CoulombCountingSoCService  # noqa: E402

MIGRATION_NAME = "current_convention_v2"
TOOL_ID = "tools/migrate_current_convention.py 1.0.0"
IST = timezone(timedelta(hours=5, minutes=30))
SENSITIVITY_BANDS_A = (0.0, 0.1, 0.2, 0.25, 0.3, 0.35, 0.4, 0.5)


# ------------------------------------------------------------------ file helpers
def sha256_of(path: Path) -> Optional[str]:
    if not path.is_file():
        return None
    h = hashlib.sha256()
    with path.open("rb") as fh:
        for chunk in iter(lambda: fh.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def file_fingerprint(db_path: Path) -> Dict[str, Optional[str]]:
    """Checksums of the database and its WAL / SHM sidecars (to prove a read left them as they were)."""
    return {suffix or "db": sha256_of(Path(str(db_path) + suffix)) for suffix in ("", "-wal", "-shm")}


def ro_uri(path: Path) -> str:
    """Read-only URI that never creates files: immutable when there is no WAL (no writer can be
    attached then; a WAL-mode writer always keeps a -wal file), plain read-only otherwise."""
    has_wal = Path(str(path) + "-wal").exists()
    return f"file:{path}?mode=ro" + ("" if has_wal else "&immutable=1")


def snapshot_copy(src: Path, dst: Path) -> None:
    """Consistent copy of src (including committed WAL content) via the SQLite backup API.

    The source is opened read-only (immutable when it has no WAL, so not even a -shm is created).
    """
    s = sqlite3.connect(ro_uri(src), uri=True)
    d = sqlite3.connect(dst)
    try:
        s.backup(d)
        d.execute("PRAGMA journal_mode=DELETE")
        d.commit()
    finally:
        d.close()
        s.close()


def integrity(path: Path) -> str:
    con = sqlite3.connect(ro_uri(path), uri=True)
    try:
        row = con.execute("PRAGMA integrity_check").fetchone()
        return str(row[0]) if row else "unknown"
    finally:
        con.close()


def finalize_file(path: Path) -> None:
    """Checkpoint and leave a single self-contained file (no -wal / -shm)."""
    con = sqlite3.connect(path)
    try:
        con.execute("PRAGMA wal_checkpoint(TRUNCATE)")
        con.execute("PRAGMA journal_mode=DELETE")
        con.commit()
    finally:
        con.close()
    for suffix in ("-wal", "-shm"):
        side = Path(str(path) + suffix)
        if side.exists() and side.stat().st_size == 0:
            side.unlink()


# ------------------------------------------------------------------ inspection
def _table_exists(con: sqlite3.Connection, name: str) -> bool:
    return con.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?", (name,)).fetchone() is not None


def _columns(con: sqlite3.Connection, table: str) -> set:
    return {r[1] for r in con.execute(f"PRAGMA table_info({table})")} if _table_exists(con, table) else set()


def inspect(path: Path) -> Dict[str, Any]:
    con = sqlite3.connect(ro_uri(path), uri=True)
    try:
        schema = 0
        if _table_exists(con, "schema_migrations"):
            schema = int(con.execute("SELECT COALESCE(MAX(version), 0) FROM schema_migrations").fetchone()[0] or 0)
        migrated = False
        if _table_exists(con, "data_migrations"):
            migrated = con.execute("SELECT 1 FROM data_migrations WHERE name=?", (MIGRATION_NAME,)).fetchone() is not None
        rows = int(con.execute("SELECT COUNT(*) FROM telemetry_records").fetchone()[0]) if _table_exists(con, "telemetry_records") else 0
        cols = _columns(con, "telemetry_records")
        with_prov = 0
        if "input_current_convention" in cols:
            with_prov = int(con.execute(
                "SELECT COUNT(*) FROM telemetry_records WHERE input_current_convention IS NOT NULL").fetchone()[0])
        by_device = [
            {"source": r[0], "device_id": r[1], "rows": r[2]}
            for r in con.execute("SELECT source, device_id, COUNT(*) FROM telemetry_records GROUP BY 1, 2 ORDER BY 3 DESC")
        ] if rows else []
        return {
            "recorded_schema_version": schema,
            "already_migrated": migrated,
            "telemetry_rows": rows,
            "rows_with_v9_provenance": with_prov,
            "rows_without_provenance": rows - with_prov,
            "by_source_device": by_device,
        }
    finally:
        con.close()


def migration_needed(info: Dict[str, Any]) -> Tuple[bool, str]:
    if info["already_migrated"]:
        return False, "ALREADY_MIGRATED"
    if info["recorded_schema_version"] >= CURRENT_CONVENTION_SCHEMA:
        return False, "CREATED_AT_CONVENTION_2"
    if info["telemetry_rows"] == 0 and info["recorded_schema_version"] == 0:
        return False, "EMPTY_DATABASE"
    return True, "LEGACY_CONVENTION"


# ------------------------------------------------------------------ metrics (plain SQL: valid before and after)
def stored_metrics(con: sqlite3.Connection) -> Dict[str, Any]:
    nominal = settings.battery.pack_nominal_capacity_ah
    out: Dict[str, Any] = {}
    out["telemetry_rows"] = int(con.execute("SELECT COUNT(*) FROM telemetry_records").fetchone()[0])
    hw = "('SERIAL_HARDWARE', 'NETWORK_HARDWARE')"
    out["hardware_rows"] = int(con.execute(f"SELECT COUNT(*) FROM telemetry_records WHERE source IN {hw}").fetchone()[0])
    out["hardware_rows_with_current"] = int(con.execute(
        f"SELECT COUNT(*) FROM telemetry_records WHERE source IN {hw} AND pack_current IS NOT NULL").fetchone()[0])
    pu = con.execute("SELECT discharge_ah, charge_ah, bms_cycles FROM pack_usage LIMIT 1").fetchone() \
        if _table_exists(con, "pack_usage") else None
    out["pack_usage_discharge_ah"] = round(float(pu[0]), 6) if pu and pu[0] is not None else None
    out["pack_usage_charge_ah"] = round(float(pu[1]), 6) if pu and pu[1] is not None else None
    out["efc"] = round(float(pu[0]) / nominal, 6) if pu and pu[0] is not None and nominal else None
    out["bms_cycles"] = pu[2] if pu else None
    out["cycle_observations"] = int(con.execute("SELECT COUNT(*) FROM pack_cycle_observations").fetchone()[0]) \
        if _table_exists(con, "pack_cycle_observations") else 0
    if "model_input" in _columns(con, "pack_cycle_observations"):
        out["ml_valid_observations"] = int(con.execute(
            "SELECT COUNT(*) FROM pack_cycle_observations WHERE model_input = 1").fetchone()[0])
    labels = con.execute("SELECT kind, COUNT(*) FROM capacity_labels GROUP BY kind").fetchall() \
        if _table_exists(con, "capacity_labels") else []
    out["capacity_labels"] = {k: n for k, n in labels}
    out["capacity_test_runs"] = int(con.execute("SELECT COUNT(*) FROM capacity_test_runs").fetchone()[0]) \
        if _table_exists(con, "capacity_test_runs") else 0
    out["diagnostic_events"] = int(con.execute("SELECT COUNT(*) FROM diagnostic_events").fetchone()[0]) \
        if _table_exists(con, "diagnostic_events") else 0
    out["telemetry_minute_rows"] = int(con.execute("SELECT COUNT(*) FROM telemetry_minute").fetchone()[0]) \
        if _table_exists(con, "telemetry_minute") else 0
    last = con.execute(
        "SELECT soc_estimate, bms_json, timestamp FROM telemetry_records WHERE ts_ms IS NOT NULL ORDER BY id DESC LIMIT 1"
    ).fetchone()
    out["final_soc_estimate"] = last[0] if last else None
    try:
        out["final_bms_soc"] = (json.loads(last[1]) or {}).get("soc") if last and last[1] else None
    except (TypeError, ValueError):
        out["final_bms_soc"] = None
    return out


# ------------------------------------------------------------------ row conversion
@dataclass
class DeviceValues:
    raw_i: Optional[float]
    raw_p: Optional[float]
    raw_bms_i: Optional[float]
    origin: str  # V9_RAW_COLUMNS | V9_UNINVERTED_STORED | V8_STORED_AS_SENT | NO_CURRENT_MEASURED (no DALY frame: nothing to recover)


def _num(x: Any) -> Optional[float]:
    if x is None or isinstance(x, bool):
        return None
    try:
        v = float(x)
    except (TypeError, ValueError):
        return None
    return v if v == v and v not in (float("inf"), float("-inf")) else None


def device_values(row: Dict[str, Any], bms: Optional[Dict[str, Any]]) -> DeviceValues:
    """The current / power / BMS current exactly as the device sent them (see module docstring)."""
    stored_i, stored_p = _num(row["pack_current"]), _num(row["power"])
    stored_bms_i = _num(bms.get("current")) if bms else None
    if row.get("input_current_convention") is not None:
        inverted = bool(row.get("current_sign_inverted"))

        def back(raw_col: Optional[float], stored: Optional[float]) -> Optional[float]:
            if raw_col is not None:
                return raw_col
            if stored is None:
                return None
            return -stored if inverted else stored

        raw_i = back(_num(row.get("raw_pack_current")), stored_i)
        return DeviceValues(raw_i, back(_num(row.get("raw_power")), stored_p),
                            back(_num(row.get("raw_bms_current")), stored_bms_i),
                            "V9_RAW_COLUMNS" if row.get("raw_pack_current") is not None
                            else ("NO_CURRENT_MEASURED" if stored_i is None and stored_bms_i is None
                                  else "V9_UNINVERTED_STORED"))
    if stored_i is None and stored_bms_i is None:
        return DeviceValues(None, stored_p, None, "NO_CURRENT_MEASURED")
    return DeviceValues(stored_i, stored_p, stored_bms_i, "V8_STORED_AS_SENT")


def _sql_rows(con: sqlite3.Connection, sql: str, params: Iterable = ()) -> Iterable[Dict[str, Any]]:
    cur = con.execute(sql, tuple(params))
    names = [d[0] for d in cur.description]
    for r in cur:
        yield dict(zip(names, r))


def convert_rows(con: sqlite3.Connection) -> Dict[str, Any]:
    """Rewrites pack_current / power / bms_json.current / provenance on every row (one transaction)."""
    cols = _columns(con, "telemetry_records")
    want = ["id", "source", "device_id", "sequence", "uptime_ms", "ts_ms", "timestamp", "pack_voltage",
            "pack_current", "power", "bms_json", "input_current_convention",
            "current_sign_inverted", "raw_pack_current", "raw_power", "raw_bms_current"]
    select = ", ".join(c if c in cols else f"NULL AS {c}" for c in want)
    band = settings.thresholds.alerts.state_dead_band_a
    stats: Dict[str, Any] = {"rows": 0, "by_origin": {}, "by_basis": {}, "inverted": 0, "ambiguous": 0,
                             "state_conflicts": 0, "sign_changed": 0, "bms_current_rewritten": 0,
                             "per_device": {}}
    updates: List[Tuple] = []
    for row in _sql_rows(con, f"SELECT {select} FROM telemetry_records ORDER BY id"):
        try:
            bms = json.loads(row["bms_json"]) if row["bms_json"] else None
            bms = bms if isinstance(bms, dict) else None
        except (TypeError, ValueError):
            bms = None
        dv = device_values(row, bms)
        res = resolve_record_polarity(source=row["source"], device_id=row["device_id"], hw_config=settings.hardware)
        norm = normalize_values(
            res, pack_voltage=_num(row["pack_voltage"]), raw_pack_current=dv.raw_i, raw_power=dv.raw_p,
            raw_bms_current=dv.raw_bms_i, bms_state=(bms or {}).get("state"), state_dead_band_a=band,
        )
        new_bms_json = row["bms_json"]
        if bms is not None and "current" in bms and bms.get("current") != norm.bms_current:
            bms["current"] = norm.bms_current
            new_bms_json = json.dumps(bms)
            stats["bms_current_rewritten"] += 1
        old_i = _num(row["pack_current"])
        if old_i is not None and norm.pack_current is not None and old_i * norm.pack_current < 0:
            stats["sign_changed"] += 1
        stats["rows"] += 1
        stats["by_origin"][dv.origin] = stats["by_origin"].get(dv.origin, 0) + 1
        stats["by_basis"][norm.basis] = stats["by_basis"].get(norm.basis, 0) + 1
        stats["inverted"] += int(norm.inverted)
        stats["ambiguous"] += int(norm.ambiguous)
        stats["state_conflicts"] += int(norm.state_conflict)
        key = f"{row['source']}/{row['device_id']}"
        dev = stats["per_device"].setdefault(key, {"rows": 0, "input_convention": norm.input_convention,
                                                   "inverted": norm.inverted, "basis": norm.basis})
        dev["rows"] += 1
        updates.append((
            norm.pack_current, norm.power, new_bms_json, norm.raw_pack_current, norm.raw_power, norm.raw_bms_current,
            norm.input_convention, int(norm.inverted), CANONICAL_CURRENT_CONVENTION, f"MIGRATED_{norm.basis}"[:48],
            int(norm.state_conflict), row["id"],
        ))
    con.executemany(
        "UPDATE telemetry_records SET pack_current=?, power=?, bms_json=?, raw_pack_current=?, raw_power=?, "
        "raw_bms_current=?, input_current_convention=?, current_sign_inverted=?, stored_current_convention=?, "
        "polarity_basis=?, current_state_conflict=? WHERE id=?",
        updates,
    )
    return stats


def recompute_soc(con: sqlite3.Connection) -> Tuple[int, Dict[str, int]]:
    """soc_estimate as live ingestion computes it (uptime-aware dt; hold across gaps / reboots)."""
    soc = CoulombCountingSoCService()
    changed = 0
    updates: List[Tuple] = []
    policy: Dict[str, int] = {"rows_missing_current_held": 0, "reseeded_from_daly_after_gap": 0,
                              "invalidated_without_daly_soc": 0, "full_charge_anchors": 0, "initial_seeds": 0}
    for row in _sql_rows(con, "SELECT id, device_id, uptime_ms, ts_ms, pack_current, pack_voltage, "
                              "bms_json, soc_estimate FROM telemetry_records "
                              "WHERE ts_ms IS NOT NULL ORDER BY id"):
        hint = None  # the packet's own SoC is not stored; the DALY SoC seeds the counter, as at ingestion
        if row["bms_json"]:
            try:
                hint = (json.loads(row["bms_json"]) or {}).get("soc")
            except (TypeError, ValueError):
                hint = None
        ts = datetime.fromtimestamp(row["ts_ms"] / 1000.0, tz=timezone.utc)
        up = int(row["uptime_ms"]) if row["uptime_ms"] is not None else None
        step = soc.prepare(ts, _num(row["pack_current"]), _num(row["pack_voltage"]), _num(hint),
                           device_id=row["device_id"], uptime_ms=up)
        soc.apply(step)
        r = step.result
        if r.status == "MISSING_CURRENT_HELD":
            policy["rows_missing_current_held"] += 1
        key = {"SEED": "initial_seeds", "RESEED_AFTER_GAP": "reseeded_from_daly_after_gap",
               "INVALIDATED_AFTER_GAP": "invalidated_without_daly_soc",
               "FULL_CHARGE_ANCHOR": "full_charge_anchors"}.get(step.event or "")
        if key:
            policy[key] += 1
        new = r.soc_pct
        if new != row["soc_estimate"]:
            changed += 1
            updates.append((new, row["id"]))
    con.executemany("UPDATE telemetry_records SET soc_estimate=? WHERE id=?", updates)
    return changed, policy


# ------------------------------------------------------------------ analysis (read-only, canonical rows)
def boot_sessions_and_clock(con: sqlite3.Connection) -> Dict[str, Any]:
    """Boot sessions per device (uptime or sequence going back) and wall-clock anomalies."""
    sessions: List[Dict[str, Any]] = []
    back_jumps, fwd_jumps, min_jump_s, max_jump_s = 0, 0, 0.0, 0.0
    prev: Dict[str, Dict[str, Any]] = {}
    for row in _sql_rows(con, "SELECT id, device_id, sequence, uptime_ms, ts_ms FROM telemetry_records "
                              "WHERE source IN ('SERIAL_HARDWARE','NETWORK_HARDWARE') AND ts_ms IS NOT NULL ORDER BY id"):
        dev = row["device_id"]
        p = prev.get(dev)
        new_session = p is None or (
            row["uptime_ms"] is not None and p["uptime_ms"] is not None and row["uptime_ms"] < p["uptime_ms"]
        ) or (row["sequence"] is not None and p["sequence"] is not None and row["sequence"] <= p["sequence"])
        if p is not None and not new_session:
            dt = (row["ts_ms"] - p["ts_ms"]) / 1000.0
            if dt < 0:
                back_jumps += 1
                min_jump_s = min(min_jump_s, dt)
            elif dt > 10.0 and row["uptime_ms"] is not None and p["uptime_ms"] is not None \
                    and (row["uptime_ms"] - p["uptime_ms"]) <= 10_000:
                fwd_jumps += 1
                max_jump_s = max(max_jump_s, dt)
        if new_session:
            sessions.append({"device_id": dev, "first_id": row["id"], "rows": 0,
                             "first_wall": row["ts_ms"], "last_wall": row["ts_ms"],
                             "first_uptime_ms": row["uptime_ms"], "last_uptime_ms": row["uptime_ms"]})
        s = sessions[-1] if sessions and sessions[-1]["device_id"] == dev else next(
            x for x in reversed(sessions) if x["device_id"] == dev)
        s["rows"] += 1
        s["last_wall"], s["last_uptime_ms"] = row["ts_ms"], row["uptime_ms"]
        prev[dev] = row
    fmt = lambda ms: datetime.fromtimestamp(ms / 1000, tz=IST).isoformat() if ms is not None else None  # noqa: E731
    for s in sessions:
        s["first_wall_ist"], s["last_wall_ist"] = fmt(s.pop("first_wall")), fmt(s.pop("last_wall"))
    bounds = con.execute("SELECT MIN(ts_ms), MAX(ts_ms), (SELECT ts_ms FROM telemetry_records ORDER BY id DESC LIMIT 1) "
                         "FROM telemetry_records").fetchone()
    return {
        "boot_sessions": len(sessions),
        "sessions": sessions[:200],
        "wall_clock_backward_steps_within_a_boot": back_jumps,
        "largest_backward_step_s": round(min_jump_s, 3),
        "wall_clock_forward_jumps_within_a_boot": fwd_jumps,
        "largest_forward_jump_s": round(max_jump_s, 3),
        "min_wall_ist": fmt(bounds[0]) if bounds else None,
        "max_wall_ist": fmt(bounds[1]) if bounds else None,
        "last_inserted_wall_ist": fmt(bounds[2]) if bounds else None,
        "note": "The Pi wall clock steps back and forward (no RTC, NTP corrections); wall time is not an order. "
                "Integration uses uptime within a boot session and never crosses a reboot or a > 10 s gap.",
    }


def dead_band_sensitivity(con: sqlite3.Connection, bands: Iterable[float] = SENSITIVITY_BANDS_A) -> Dict[str, Any]:
    """Discharge / charge Ah and EFC of the canonical hardware rows for several dead bands, with
    the same dt rules as pack_usage (uptime-aware, no reboot, no > 10 s gap)."""
    nominal = settings.battery.pack_nominal_capacity_ah
    rows = list(_sql_rows(con, "SELECT ts_ms, device_id, sequence, uptime_ms, pack_current, bms_json FROM telemetry_records "
                               "WHERE source IN ('SERIAL_HARDWARE','NETWORK_HARDWARE') AND ts_ms IS NOT NULL ORDER BY id"))
    for r in rows:
        try:
            b = json.loads(r["bms_json"]) if r["bms_json"] else None
        except (TypeError, ValueError):
            b = None
        b = b if isinstance(b, dict) else {}
        r["daly_idle"] = b.get("state") == "IDLE"
        r["dsg_off"] = b.get("dsg_mos") is False
    exact = sum(1 for r in rows if r["pack_current"] is not None and abs(abs(r["pack_current"]) - 0.3) < 1e-9)
    band_now = settings.usage.current_dead_band_a
    idle_active = sum(1 for r in rows if r["pack_current"] is not None and abs(r["pack_current"]) >= band_now and r["daly_idle"])
    hist: Dict[str, int] = {}
    for r in rows:
        i = r["pack_current"]
        if i is None:
            key = "null"
        else:
            key = f"{round(i, 1):+.1f}" if abs(i) <= 1.0 else ("<-1.0" if i < 0 else ">+1.0")
        hist[key] = hist.get(key, 0) + 1
    out: Dict[str, Any] = {"exact_0_3_a_samples": exact, "configured_dead_band_a": band_now,
                           "samples_at_or_above_band_while_daly_idle": idle_active, "current_histogram": dict(sorted(hist.items())), "bands": []}
    for band in bands:
        dsg = chg = dsg_idle = dsg_off = 0.0
        last_ts: Optional[int] = None
        prev_row: Optional[Dict[str, Any]] = None
        prev_meta = None
        last_i: Optional[float] = None
        for r in rows:
            i = r["pack_current"]
            i = None if i is None else (0.0 if abs(i) < band else float(i))
            cur_meta = (r["device_id"], r["sequence"], r["uptime_ms"])
            dt, _reboot, last_ts_new = pack_usage._sample_dt_seconds(r["ts_ms"], last_ts, prev_meta, cur_meta)
            if dt is not None and 0 < dt <= history.MAX_SAMPLE_GAP_S and i is not None and last_i is not None:
                c, d = split_trapezoid(last_i, i, dt)
                chg += c
                dsg += d
                if prev_row is not None and prev_row["daly_idle"] and r["daly_idle"]:
                    dsg_idle += d
                if prev_row is not None and prev_row["dsg_off"] and r["dsg_off"]:
                    dsg_off += d
            last_ts, prev_meta, last_i, prev_row = last_ts_new, cur_meta, i, r
        out["bands"].append({"dead_band_a": band, "discharge_ah": round(dsg, 6), "charge_ah": round(chg, 6),
                             "efc": round(dsg / nominal, 6) if nominal else None,
                             # discharge integrated while the DALY itself said IDLE / had its discharge MOSFET off:
                             # an upper bound on discharge that is offset rather than load (reported, never removed)
                             "discharge_ah_while_daly_idle": round(dsg_idle, 6),
                             "discharge_ah_while_dsg_mos_off": round(dsg_off, 6)})
    return out


def derived_after(db: Session) -> Dict[str, Any]:
    b = db.execute(text("SELECT MIN(ts_ms), MAX(ts_ms) FROM telemetry_records WHERE ts_ms IS NOT NULL")).first()
    if not b or b[0] is None:
        return {"charge_sessions": 0, "discharge_sessions": 0, "load_steps": 0}
    t0, t1 = int(b[0]), int(b[1]) + 1
    cyc = history.detect_cycles(db, t0, t1)
    sessions = cyc.get("sessions", [])
    ch = [s for s in sessions if s["type"] == "CHARGE"]
    dis = [s for s in sessions if s["type"] == "DISCHARGE"]
    steps = history.detect_load_steps(db, t0, t1, limit=10_000)
    return {
        "charge_sessions": len(ch), "charge_session_ah": round(sum(s["ah"] for s in ch), 4),
        "discharge_sessions": len(dis), "discharge_session_ah": round(sum(s["ah"] for s in dis), 4),
        "load_steps": int(steps["count"]),
    }


# ------------------------------------------------------------------ the migration on one working file
def migrate_file(work: Path) -> Dict[str, Any]:
    """Converts `work` in place (a private copy). Returns the conversion summary."""
    engine = build_engine(work)
    try:
        # schema columns up to v10; schema 10 stays unrecorded until the data is converted
        init_database(engine, allow_legacy_current_convention=True)
    finally:
        engine.dispose()
    con = sqlite3.connect(work)
    try:
        con.execute("BEGIN IMMEDIATE")
        rows = convert_rows(con)
        soc_rows, soc_policy = recompute_soc(con)
        # derived tables are rebuilt from the canonical rows
        con.execute("DELETE FROM telemetry_minute")
        con.execute("DELETE FROM pack_cycle_observations")
        con.execute("DELETE FROM capacity_labels WHERE kind = ?", (pack_usage.LABEL_AUTO,))
        con.execute("DELETE FROM pack_usage")
        con.commit()
    except Exception:
        con.rollback()
        raise
    finally:
        con.close()
    engine = build_engine(work)
    try:
        with Session(engine) as db:
            b = db.execute(text("SELECT MIN(ts_ms), MAX(ts_ms) FROM telemetry_records WHERE ts_ms IS NOT NULL")).first()
            minutes = 0
            if b and b[0] is not None:
                start = (int(b[0]) // history.MINUTE_MS) * history.MINUTE_MS
                end = (int(b[1]) // history.MINUTE_MS + 1) * history.MINUTE_MS
                minutes = history.aggregate_minutes(db, start, end)
                db.commit()
            usage = pack_usage.update(db)
            derived = derived_after(db)
            db.execute(text(
                "INSERT INTO data_migrations (name, applied_at, from_version, to_version, tool, report_json) "
                "VALUES (:n, :at, :f, :t, :tool, :rep)"), {
                "n": MIGRATION_NAME, "at": datetime.now(timezone.utc).isoformat(),
                "f": 1, "t": CURRENT_CONVENTION_VERSION, "tool": TOOL_ID,
                "rep": json.dumps({"rows": rows, "soc_rows_changed": soc_rows}, default=str)})
            for v in range(1, DB_SCHEMA_VERSION + 1):
                db.execute(text("INSERT OR IGNORE INTO schema_migrations (version, applied_at) VALUES (:v, datetime('now'))"),
                           {"v": v})
            db.commit()
    finally:
        engine.dispose()
    finalize_file(work)
    return {"rows": rows, "soc_estimate_rows_changed": soc_rows, "soc_anchoring": soc_policy, "telemetry_minute_rows_rebuilt": minutes,
            "pack_usage_replay": usage, "derived": derived}


def run(db_path: Path, *, out: Optional[Path] = None, apply: bool = False, backup: Optional[Path] = None) -> Dict[str, Any]:
    if not db_path.is_file():
        raise FileNotFoundError(db_path)
    if apply and (backup is None or backup.exists()):
        raise SystemExit("--apply needs --backup PATH for a backup file that does not exist yet.")
    if out is not None and out.exists():
        raise SystemExit(f"--out {out} already exists; choose a new path (never overwritten).")
    fp_before = file_fingerprint(db_path)
    info = inspect(db_path)
    needed, reason = migration_needed(info)
    report: Dict[str, Any] = {
        "tool": TOOL_ID, "mode": "APPLY" if apply else ("CANDIDATE" if out else "DRY_RUN"),
        "database": str(db_path), "hardware_config": str(HARDWARE_CONFIG_PATH),
        "canonical_convention": CANONICAL_CURRENT_CONVENTION, "target_schema": DB_SCHEMA_VERSION,
        "source_fingerprint_before": fp_before, "inspection": info, "status": reason,
        "source_integrity": integrity(db_path),
    }
    if report["source_integrity"].lower() != "ok":
        raise RuntimeError(f"integrity_check failed on {db_path}: {report['source_integrity']}")
    if not needed:
        report["source_fingerprint_after"] = file_fingerprint(db_path)
        return report
    work_dir = out.parent if out is not None else (db_path.parent if apply else None)  # same filesystem for os.replace
    with tempfile.TemporaryDirectory(prefix="bv_migrate_", dir=str(work_dir) if work_dir else None) as tmp:
        work = Path(tmp) / "work.db"
        snapshot_copy(db_path, work)
        con = sqlite3.connect(f"file:{work}?mode=ro", uri=True)
        try:
            report["before"] = stored_metrics(con)
        finally:
            con.close()
        report["conversion"] = migrate_file(work)
        con = sqlite3.connect(f"file:{work}?mode=ro", uri=True)
        try:
            report["after"] = stored_metrics(con)
            report["clock_and_boot_sessions"] = boot_sessions_and_clock(con)
            report["dead_band_sensitivity"] = dead_band_sensitivity(con)
        finally:
            con.close()
        report["result_integrity"] = integrity(work)
        if report["result_integrity"].lower() != "ok":
            raise RuntimeError(f"integrity_check failed on the migrated copy: {report['result_integrity']}")
        b, a = report["before"], report["after"]
        report["diff"] = {k: (round(a[k] - b[k], 6) if isinstance(a.get(k), (int, float)) and isinstance(b.get(k), (int, float))
                              else None) for k in ("pack_usage_discharge_ah", "pack_usage_charge_ah", "efc",
                                                   "cycle_observations", "telemetry_minute_rows")}
        if out is not None:
            os.replace(work, out)
            report["candidate_database"] = str(out)
            report["candidate_sha256"] = sha256_of(out)
        elif apply:
            snapshot_copy(db_path, backup)
            report["backup"] = str(backup)
            report["backup_sha256"] = sha256_of(backup)
            report["backup_integrity"] = integrity(backup)
            # the live WAL was folded into the backup and the work copy; remove it so the swapped
            # file never meets a stale log
            con = sqlite3.connect(db_path)
            try:
                con.execute("PRAGMA wal_checkpoint(TRUNCATE)")
                con.execute("PRAGMA journal_mode=DELETE")
            finally:
                con.close()
            os.replace(work, db_path)
            for suffix in ("-wal", "-shm"):
                side = Path(str(db_path) + suffix)
                if side.exists():
                    side.unlink()
            report["applied_sha256"] = sha256_of(db_path)
    report["source_fingerprint_after"] = file_fingerprint(db_path)
    if not apply:
        report["source_unchanged"] = report["source_fingerprint_after"] == fp_before
    return report


def _print_human(r: Dict[str, Any]) -> None:
    print(f"BattVision current-convention migration ({r['mode']}): {r['database']}")
    print(f"  status: {r['status']} · schema recorded v{r['inspection']['recorded_schema_version']} -> target v{r['target_schema']}")
    if "before" not in r:
        print("  nothing to convert.")
        return
    c = r["conversion"]["rows"]
    print(f"  rows {c['rows']}: origin {c['by_origin']} · basis {c['by_basis']}")
    print(f"  inverted {c['inverted']} · ambiguous {c['ambiguous']} · state conflicts {c['state_conflicts']} · sign changed {c['sign_changed']}")
    for k in ("pack_usage_discharge_ah", "pack_usage_charge_ah", "efc", "cycle_observations", "telemetry_minute_rows"):
        print(f"  {k}: {r['before'].get(k)} -> {r['after'].get(k)}")
    print(f"  sessions/load steps: {r['conversion']['derived']}")
    for b in r["dead_band_sensitivity"]["bands"]:
        print(f"  dead band {b['dead_band_a']:.2f} A: discharge {b['discharge_ah']:.4f} Ah, charge {b['charge_ah']:.4f} Ah, "
              f"EFC {b['efc']} (while DALY IDLE {b['discharge_ah_while_daly_idle']:.4f} Ah, DSG off {b['discharge_ah_while_dsg_mos_off']:.4f} Ah)")
    cl = r["clock_and_boot_sessions"]
    print(f"  boot sessions {cl['boot_sessions']} · backward wall steps {cl['wall_clock_backward_steps_within_a_boot']} "
          f"(largest {cl['largest_backward_step_s']} s) · wall range {cl['min_wall_ist']} .. {cl['max_wall_ist']}")
    print(f"  integrity: source {r['source_integrity']}, result {r['result_integrity']} · source unchanged: {r.get('source_unchanged')}")


def main() -> None:
    ap = argparse.ArgumentParser(description="BattVision current convention 2 migration (schema 10)")
    ap.add_argument("--db", required=True, type=Path)
    mode = ap.add_mutually_exclusive_group()
    mode.add_argument("--dry-run", action="store_true", help="migrate a private copy and report (default)")
    mode.add_argument("--out", type=Path, help="write the migrated database to this new file")
    mode.add_argument("--apply", action="store_true", help="replace --db (needs --backup; stop the backend first)")
    ap.add_argument("--backup", type=Path, help="backup file written before --apply (must not exist)")
    ap.add_argument("--json", action="store_true", help="print the full JSON report")
    ap.add_argument("--report", type=Path, help="also write the JSON report to this file")
    args = ap.parse_args()
    report = run(args.db, out=args.out, apply=args.apply, backup=args.backup)
    if args.report:
        args.report.write_text(json.dumps(report, indent=2, default=str))
    if args.json:
        print(json.dumps(report, indent=2, default=str))
    else:
        _print_human(report)


if __name__ == "__main__":
    main()
