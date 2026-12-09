"""
Reconciles several BattVision databases (e.g. the old production service's v8 file and the
temporary v9 deployment's file) into ONE new candidate database at schema 10, without touching
any input.

1. Each input is converted on a private copy with tools/migrate_current_convention.py
   (version aware; canonical + = charge afterwards).
2. Rows are split into boot sessions per input and device (uptime or sequence going back).
   The Pi wall clock is not trusted for identity or order (it steps back and forward).
3. A row is a DUPLICATE of an already merged row only when device, sequence, uptime AND the
   payload (voltage, raw current, cells, BMS block) are identical; never by device + sequence
   alone and never by wall clock alone (sequence and uptime repeat after every reboot).
   Same device + sequence + uptime with a different payload is a CONFLICT: the later row is put
   in reconciliation_quarantine, not merged.
   Twin sessions of one physical boot form a cluster: a later copy is compared with every row the
   cluster already merged (inputs cut at different moments, e.g. a backup and a fresh snapshot of the
   same file, never merge a row twice). A short session is a twin only when every row of the shorter
   side matches.
4. Sessions are merged in order of their first wall time (input order breaks ties); a session
   whose wall range overlaps another one is reported as clock-uncertain. Integration never
   crosses sessions (pack_usage sees an uptime/sequence reset or a > 10 s gap there).
5. Derived tables are rebuilt in the candidate (minutes, pack usage, EFC, SoC estimate in the
   merged order); the report has before / after metrics per input and for the candidate.
6. Everything else an input holds (diagnostic events / alert history, sensor and system events,
   inference records, experiments, capacity tests and labels, its own migration log) is copied
   AS STORED into legacy_archive with its input, table, row id, schema and the note that it was
   evaluated under the legacy current convention. Nothing from it becomes a live diagnostic,
   label or capacity measurement of the candidate.

    python -m tools.reconcile_databases --input prod=/path/a.db --input temp=/path/b.db \\
        --out /path/candidate.db --report /path/report.json
"""
from __future__ import annotations

import argparse
import hashlib
import json
import sqlite3
import sys
import tempfile
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

from sqlalchemy import text
from sqlalchemy.orm import Session

BACKEND_DIR = Path(__file__).resolve().parents[1]
if str(BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(BACKEND_DIR))

from app.database.connection import DB_SCHEMA_VERSION, build_engine, init_database  # noqa: E402
from app.services import history, pack_usage  # noqa: E402
from tools import migrate_current_convention as mig  # noqa: E402

TOOL_ID = "tools/reconcile_databases.py 1.2.0"
MIN_SESSION_MATCH = 10  # rows of one boot session that must match another input's session exactly
# Rebuilt from telemetry in the candidate, so not archived; everything else is.
REBUILT_TABLES = {"telemetry_records", "telemetry_minute", "pack_usage", "pack_cycle_observations",
                  "schema_migrations", "sqlite_sequence", "reconciliation_quarantine", "legacy_archive"}
PAYLOAD_COLS = ("pack_voltage", "raw_pack_current", "cell_voltages_json", "bms_json", "temp_01", "temp_02",
                "temp_03", "temp_04")


def _telemetry_columns(con: sqlite3.Connection) -> List[str]:
    return [r[1] for r in con.execute("PRAGMA table_info(telemetry_records)") if r[1] != "id"]


def _payload_hash(row: Dict[str, Any]) -> str:
    return hashlib.sha256(json.dumps([row.get(c) for c in PAYLOAD_COLS], default=str).encode()).hexdigest()


def _sessions(rows: List[Dict[str, Any]]) -> List[Dict[str, Any]]:
    """Boot sessions per device in stored (id) order."""
    out: List[Dict[str, Any]] = []
    last: Dict[str, Dict[str, Any]] = {}
    current: Dict[str, Dict[str, Any]] = {}
    for r in rows:
        dev = r["device_id"]
        p = last.get(dev)
        reset = p is None or (r["uptime_ms"] is not None and p["uptime_ms"] is not None and r["uptime_ms"] < p["uptime_ms"]) \
            or (r["sequence"] is not None and p["sequence"] is not None and r["sequence"] <= p["sequence"])
        if reset:
            s = {"device_id": dev, "rows": [], "first_wall": r["ts_ms"], "last_wall": r["ts_ms"]}
            out.append(s)
            current[dev] = s
        s = current[dev]
        s["rows"].append(r)
        if r["ts_ms"] is not None:
            s["first_wall"] = r["ts_ms"] if s["first_wall"] is None else min(s["first_wall"], r["ts_ms"])
            s["last_wall"] = r["ts_ms"] if s["last_wall"] is None else max(s["last_wall"], r["ts_ms"])
        last[dev] = r
    return out


def _archive_rows(path: Path) -> Tuple[Optional[int], List[Tuple[str, int, str]]]:
    """(schema, [(table, rowid, row_json)]) of every non-rebuilt table, read as stored (read only)."""
    con = sqlite3.connect(mig.ro_uri(path), uri=True)
    con.row_factory = sqlite3.Row
    try:
        tables = [r[0] for r in con.execute("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name")]
        schema = con.execute("SELECT MAX(version) FROM schema_migrations").fetchone()[0] \
            if "schema_migrations" in tables else None
        out: List[Tuple[str, int, str]] = []
        for t in tables:
            if t in REBUILT_TABLES:
                continue
            for r in con.execute(f'SELECT rowid AS _rowid_, * FROM "{t}" ORDER BY rowid'):
                d = dict(r)
                rid = d.pop("_rowid_")
                out.append((t, int(rid), json.dumps(d, default=str)))
        return schema, out
    finally:
        con.close()


def reconcile(inputs: List[Tuple[str, Path]], out: Path) -> Dict[str, Any]:
    if out.exists():
        raise SystemExit(f"--out {out} already exists; choose a new path (never overwritten).")
    report: Dict[str, Any] = {"tool": TOOL_ID, "created_at": datetime.now(timezone.utc).isoformat(),
                              "inputs": [], "candidate": str(out)}
    sessions: List[Dict[str, Any]] = []
    archives: List[Tuple[str, Path, Optional[int], List[Tuple[str, int, str]]]] = []
    with tempfile.TemporaryDirectory(prefix="bv_reconcile_", dir=str(out.parent)) as tmp:
        for k, (label, path) in enumerate(inputs):
            converted = Path(tmp) / f"in{k}.db"
            info = mig.inspect(path)
            needed, status = mig.migration_needed(info)
            if needed:
                r = mig.run(path, out=converted)
            else:
                mig.snapshot_copy(path, converted)
                r = {"status": status, "source_fingerprint_before": mig.file_fingerprint(path)}
            con = sqlite3.connect(f"file:{converted}?mode=ro", uri=True)
            con.row_factory = sqlite3.Row
            try:
                cols = _telemetry_columns(con)
                rows = [dict(x) for x in con.execute(f"SELECT {', '.join(cols)} FROM telemetry_records ORDER BY id")]
                metrics = mig.stored_metrics(con)
            finally:
                con.close()
            ss = _sessions(rows)
            for s in ss:
                s["input"], s["input_order"] = label, k
            sessions.extend(ss)
            src_schema, archived = _archive_rows(path)
            archives.append((label, path, src_schema, archived))
            report["inputs"].append({
                "label": label, "path": str(path), "status": r.get("status"),
                "fingerprint": r.get("source_fingerprint_before"),
                "unchanged": mig.file_fingerprint(path) == r.get("source_fingerprint_before"),
                "rows": len(rows), "boot_sessions": len(ss), "converted_metrics": metrics,
                "conversion": (r.get("conversion") or {}).get("rows"),
                "dead_band_sensitivity": r.get("dead_band_sensitivity"),
                "clock": {k2: v for k2, v in (r.get("clock_and_boot_sessions") or {}).items() if k2 != "sessions"},
                "columns": cols,
            })

        sessions.sort(key=lambda s: (s["first_wall"] if s["first_wall"] is not None else 0, s["input_order"]))
        # clock-uncertain: wall ranges of sessions from different inputs overlap
        for s in sessions:
            s["overlaps"] = [
                f"{o['input']}:{o['device_id']}@{o['first_wall']}" for o in sessions
                if o is not s and o["input"] != s["input"] and o["first_wall"] is not None and s["first_wall"] is not None
                and o["first_wall"] <= s["last_wall"] and s["first_wall"] <= o["last_wall"]
            ]

        engine = build_engine(out)
        try:
            init_database(engine)
        finally:
            engine.dispose()
        con = sqlite3.connect(out)
        target_cols = [c for c in _telemetry_columns(con)]
        con.execute(
            "CREATE TABLE IF NOT EXISTS reconciliation_quarantine (id INTEGER PRIMARY KEY, input VARCHAR(64), "
            "reason VARCHAR(64), device_id VARCHAR(64), sequence INTEGER, uptime_ms INTEGER, ts_ms INTEGER, row_json TEXT)")
        # Index of every merged row by (device, sequence, uptime, payload) -> its session. Sequence and
        # uptime repeat after every reboot, so a match only means "same boot recorded twice" when a
        # whole run of rows of one session matches one earlier session (>= MIN_SESSION_MATCH rows).
        con.execute(
            "CREATE TABLE IF NOT EXISTS legacy_archive (id INTEGER PRIMARY KEY, input VARCHAR(64), input_path TEXT, "
            "input_sha256 VARCHAR(64), input_schema INTEGER, source_table VARCHAR(64), source_rowid INTEGER, "
            "evaluated_under VARCHAR(64), archived_at VARCHAR(40), row_json TEXT)")
        index: Dict[Tuple, int] = {}
        # One physical boot recorded by several inputs (each possibly cut at a different moment) is ONE
        # cluster: a later copy is compared with every row the cluster already merged, not only with the
        # first twin, so rows past the first twin's end are never merged twice.
        cluster_of: Dict[int, int] = {}
        cluster_rows: Dict[int, Dict[Tuple, str]] = {}
        cluster_comparable: Dict[int, int] = {}
        merged = dupes = conflicts = exact_outside = 0
        per_input = {label: {"merged": 0, "duplicates": 0, "conflicts": 0, "exact_match_quarantined": 0,
                             "sessions": 0, "duplicate_sessions": 0, "partial_duplicate_sessions": 0}
                     for label, _ in inputs}
        try:
            con.execute("BEGIN IMMEDIATE")
            for sid, s in enumerate(sessions):
                matches: Dict[int, int] = {}  # cluster id -> identical rows
                for r in s["rows"]:
                    if r.get("uptime_ms") is None or r.get("pack_voltage") is None:
                        continue
                    other = index.get((r["device_id"], r["sequence"], r["uptime_ms"], _payload_hash(r)))
                    if other is not None and sessions[other]["input"] != s["input"]:
                        c = cluster_of[other]
                        matches[c] = matches.get(c, 0) + 1
                twin = max(matches, key=matches.get) if matches else None
                comparable_s = sum(1 for r in s["rows"] if r.get("uptime_ms") is not None and r.get("pack_voltage") is not None)
                if twin is not None and matches[twin] < MIN_SESSION_MATCH:
                    # a short session (e.g. cut by a snapshot) is a twin only if EVERY row of the shorter one matches
                    if matches[twin] < min(comparable_s, cluster_comparable[twin]):
                        twin = None
                per_input[s["input"]]["sessions"] += 1
                if twin is not None:
                    per_input[s["input"]]["duplicate_sessions" if matches[twin] >= comparable_s
                                          else "partial_duplicate_sessions"] += 1
                    cid = twin
                else:
                    cid = sid
                    cluster_rows[cid], cluster_comparable[cid] = {}, 0
                cluster_of[sid] = cid
                s["duplicate_of"] = None if twin is None else f"{sessions[twin]['input']}#{twin}"
                twin_ids = cluster_rows[cid]
                for r in s["rows"]:
                    if twin is not None:
                        key = (r["device_id"], r["sequence"], r["uptime_ms"])
                        if key in twin_ids:
                            if twin_ids[key] == _payload_hash(r):
                                dupes += 1
                                per_input[s["input"]]["duplicates"] += 1
                            else:
                                conflicts += 1
                                per_input[s["input"]]["conflicts"] += 1
                                con.execute(
                                    "INSERT INTO reconciliation_quarantine (input, reason, device_id, sequence, uptime_ms, "
                                    "ts_ms, row_json) VALUES (?, 'SAME_BOOT_ROW_DIFFERENT_PAYLOAD', ?, ?, ?, ?, ?)",
                                    (s["input"], r["device_id"], r["sequence"], r["uptime_ms"], r["ts_ms"],
                                     json.dumps(r, default=str)))
                            continue
                    elif r.get("uptime_ms") is not None and r.get("pack_voltage") is not None:
                        other = index.get((r["device_id"], r["sequence"], r["uptime_ms"], _payload_hash(r)))
                        if other is not None and sessions[other]["input"] != s["input"]:
                            # identical to a row of another input, but the sessions are not twins:
                            # never counted twice, never dropped silently
                            exact_outside += 1
                            per_input[s["input"]]["exact_match_quarantined"] += 1
                            con.execute(
                                "INSERT INTO reconciliation_quarantine (input, reason, device_id, sequence, uptime_ms, "
                                "ts_ms, row_json) VALUES (?, 'EXACT_MATCH_OUTSIDE_TWIN_SESSION', ?, ?, ?, ?, ?)",
                                (s["input"], r["device_id"], r["sequence"], r["uptime_ms"], r["ts_ms"],
                                 json.dumps(r, default=str)))
                            continue
                    if r.get("uptime_ms") is not None:
                        index[(r["device_id"], r["sequence"], r["uptime_ms"], _payload_hash(r))] = sid
                    twin_ids[(r["device_id"], r["sequence"], r["uptime_ms"])] = _payload_hash(r)
                    if r.get("uptime_ms") is not None and r.get("pack_voltage") is not None:
                        cluster_comparable[cid] += 1
                    use = [c for c in target_cols if c in r]
                    con.execute(f"INSERT INTO telemetry_records ({', '.join(use)}) VALUES ({', '.join('?' * len(use))})",
                                [r[c] for c in use])
                    merged += 1
                    per_input[s["input"]]["merged"] += 1
            # SoC estimate in the merged order (the per-input values came from separate counters)
            soc_changed, soc_policy = mig.recompute_soc(con)
            # legacy history, as stored, never as live diagnostics / labels / measurements
            at = datetime.now(timezone.utc).isoformat()
            archived_counts: Dict[str, Dict[str, int]] = {}
            for label, path, src_schema, rows_ in archives:
                sha = mig.sha256_of(path)
                under = (f"LEGACY_CONVENTION_SCHEMA_{src_schema}" if src_schema is not None and src_schema < DB_SCHEMA_VERSION
                         else "CONVENTION_2")
                counts: Dict[str, int] = {}
                for table, rid, row_json in rows_:
                    con.execute("INSERT INTO legacy_archive (input, input_path, input_sha256, input_schema, source_table, "
                                "source_rowid, evaluated_under, archived_at, row_json) VALUES (?,?,?,?,?,?,?,?,?)",
                                (label, str(path), sha, src_schema, table, rid, under, at, row_json))
                    counts[table] = counts.get(table, 0) + 1
                archived_counts[label] = counts
            con.commit()
        except Exception:
            con.rollback()
            raise
        finally:
            con.close()

        engine = build_engine(out)
        try:
            with Session(engine) as db:
                b = db.execute(text("SELECT MIN(ts_ms), MAX(ts_ms) FROM telemetry_records WHERE ts_ms IS NOT NULL")).first()
                minutes = 0
                if b and b[0] is not None:
                    minutes = history.aggregate_minutes(db, (int(b[0]) // history.MINUTE_MS) * history.MINUTE_MS,
                                                        (int(b[1]) // history.MINUTE_MS + 1) * history.MINUTE_MS)
                    db.commit()
                usage = pack_usage.update(db)
                derived = mig.derived_after(db)
                summary = {"merged": merged, "duplicates": dupes, "conflicts": conflicts,
                           "exact_matches_quarantined": exact_outside, "per_input": per_input}
                db.execute(text("INSERT INTO data_migrations (name, applied_at, from_version, to_version, tool, report_json) "
                                "VALUES ('reconciliation', :at, 2, 2, :tool, :rep)"),
                           {"at": datetime.now(timezone.utc).isoformat(), "tool": TOOL_ID,
                            "rep": json.dumps({"inputs": [(i["label"], i["path"]) for i in report["inputs"]], **summary})})
                db.execute(text("INSERT INTO data_migrations (name, applied_at, from_version, to_version, tool, report_json) "
                                "VALUES (:n, :at, 1, 2, :tool, '{}')"),
                           {"n": mig.MIGRATION_NAME, "at": datetime.now(timezone.utc).isoformat(), "tool": TOOL_ID})
                db.commit()
        finally:
            engine.dispose()
        mig.finalize_file(out)

    con = sqlite3.connect(f"file:{out}?mode=ro", uri=True)
    try:
        report["merge"] = {"merged_rows": merged, "duplicates_dropped": dupes, "conflicts_quarantined": conflicts,
                           "exact_matches_quarantined": exact_outside,
                           "soc_estimate_rows_changed": soc_changed, "soc_anchoring": soc_policy,
                           "legacy_archive": archived_counts,
                           "per_input": per_input, "telemetry_minute_rows_rebuilt": minutes,
                           "pack_usage_replay": usage, "derived": derived}
        report["candidate_metrics"] = mig.stored_metrics(con)
        report["candidate_clock"] = {k: v for k, v in mig.boot_sessions_and_clock(con).items() if k != "sessions"}
        report["candidate_dead_band_sensitivity"] = mig.dead_band_sensitivity(con)
        report["candidate_schema"] = con.execute("SELECT MAX(version) FROM schema_migrations").fetchone()[0]
    finally:
        con.close()
    report["candidate_integrity"] = mig.integrity(out)
    report["candidate_sha256"] = mig.sha256_of(out)
    fmt = lambda ms: datetime.fromtimestamp(ms / 1000, tz=mig.IST).isoformat() if ms is not None else None  # noqa: E731
    report["sessions"] = [
        {"input": s["input"], "device_id": s["device_id"], "rows": len(s["rows"]),
         "first_wall_ist": fmt(s["first_wall"]), "last_wall_ist": fmt(s["last_wall"]),
         "first_uptime_s": (s["rows"][0]["uptime_ms"] or 0) / 1000 if s["rows"] else None,
         "last_uptime_s": (s["rows"][-1]["uptime_ms"] or 0) / 1000 if s["rows"] else None,
         "clock_uncertain": bool(s["overlaps"]), "overlaps": s["overlaps"][:5],
         "duplicate_of": s.get("duplicate_of")}
        for s in sessions
    ]
    report["clock_uncertain_sessions"] = sum(1 for s in report["sessions"] if s["clock_uncertain"])
    report["target_schema"] = DB_SCHEMA_VERSION
    return report


def main() -> None:
    ap = argparse.ArgumentParser(description="Reconcile BattVision databases into one candidate (schema 10)")
    ap.add_argument("--input", action="append", required=True, help="LABEL=PATH (read only); repeat, oldest first")
    ap.add_argument("--out", required=True, type=Path, help="new candidate database (must not exist)")
    ap.add_argument("--report", type=Path, help="write the JSON report here")
    args = ap.parse_args()
    inputs = []
    for spec in args.input:
        label, _, path = spec.partition("=")
        if not path:
            raise SystemExit(f"--input needs LABEL=PATH, got {spec!r}")
        inputs.append((label, Path(path)))
    report = reconcile(inputs, args.out)
    if args.report:
        args.report.write_text(json.dumps(report, indent=2, default=str))
    m, c = report["merge"], report["candidate_metrics"]
    print(f"candidate {report['candidate']} (schema {report['candidate_schema']}, integrity {report['candidate_integrity']})")
    print(f"  merged {m['merged_rows']} · duplicates dropped {m['duplicates_dropped']} · conflicts quarantined "
          f"{m['conflicts_quarantined']} · exact matches quarantined {m['exact_matches_quarantined']} · "
          f"per input {m['per_input']}")
    print(f"  SoC anchoring {m['soc_anchoring']} · legacy archive {m['legacy_archive']}")
    print(f"  discharge {c['pack_usage_discharge_ah']} Ah · charge {c['pack_usage_charge_ah']} Ah · EFC {c['efc']} · "
          f"sessions {m['derived']}")
    print(f"  boot sessions {len(report['sessions'])} · clock-uncertain {report['clock_uncertain_sessions']} · "
          f"inputs unchanged {[i['unchanged'] for i in report['inputs']]}")


if __name__ == "__main__":
    main()
