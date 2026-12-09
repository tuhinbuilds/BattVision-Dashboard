"""
Verifies a reconciled candidate database BEFORE it replaces the live one (read only; changes nothing).

    python -m tools.verify_candidate --candidate /path/candidate.db --report /path/reconcile.json \\
        --input production=/path/production_final.db --input viva=/path/viva_final.db ...

Passes (exit 0) only when ALL hold:
  1. the candidate's PRAGMA integrity_check is ok, its schema is the code's (10) and its data_migrations
     record both current_convention_v2 and reconciliation;
  2. the candidate's SHA-256 equals the one in the reconcile report (nothing touched it since);
  3. the report says every input was unchanged by the reconciliation;
  4. EVERY telemetry row of every input, identified by (device, sequence, uptime, wall time), is in the
     candidate or in reconciliation_quarantine: no row is lost, including the newest one of each input
     (printed with its wall time, so the operator sees the last recorded moment is there);
  5. the candidate's row count equals the report's merged rows, and every stored current is canonical
     (POSITIVE_CHARGE_NEGATIVE_DISCHARGE) or null.
"""
from __future__ import annotations

import argparse
import hashlib
import json
import sqlite3
import sys
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any, Dict, List, Tuple

BACKEND_DIR = Path(__file__).resolve().parents[1]
if str(BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(BACKEND_DIR))

from app.database.connection import DB_SCHEMA_VERSION  # noqa: E402

CANONICAL = "POSITIVE_CHARGE_NEGATIVE_DISCHARGE"
IST = timezone(timedelta(hours=5, minutes=30))


def _ro(path: Path) -> sqlite3.Connection:
    has_wal = Path(str(path) + "-wal").exists()
    return sqlite3.connect(f"file:{path}?mode=ro" + ("" if has_wal else "&immutable=1"), uri=True)


def _sha256(path: Path) -> str:
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def _keys(con: sqlite3.Connection, table: str, dev: str = "device_id") -> set:
    return {tuple(r) for r in con.execute(f"SELECT {dev}, sequence, uptime_ms, ts_ms FROM {table}")}


def _ist(ts_ms: Any) -> str:
    return datetime.fromtimestamp(ts_ms / 1000, tz=IST).isoformat(timespec="seconds") if ts_ms is not None else "?"


def verify(candidate: Path, report_path: Path, inputs: List[Tuple[str, Path]]) -> Dict[str, Any]:
    failures: List[str] = []
    out: Dict[str, Any] = {"candidate": str(candidate), "inputs": {}}
    report = json.loads(report_path.read_text())

    con = _ro(candidate)
    try:
        integ = con.execute("PRAGMA integrity_check").fetchone()[0]
        schema = con.execute("SELECT MAX(version) FROM schema_migrations").fetchone()[0]
        migrations = {r[0] for r in con.execute("SELECT name FROM data_migrations")}
        rows = con.execute("SELECT COUNT(*) FROM telemetry_records").fetchone()[0]
        bad_sign = con.execute(
            "SELECT COUNT(*) FROM telemetry_records WHERE pack_current IS NOT NULL "
            "AND COALESCE(stored_current_convention, '') != ?", (CANONICAL,)).fetchone()[0]
        kept = _keys(con, "telemetry_records")
        has_q = con.execute("SELECT 1 FROM sqlite_master WHERE name='reconciliation_quarantine'").fetchone()
        quarantined = _keys(con, "reconciliation_quarantine") if has_q else set()
        usage = con.execute("SELECT discharge_ah, charge_ah FROM pack_usage LIMIT 1").fetchone()
    finally:
        con.close()
    out.update({"integrity": integ, "schema": schema, "data_migrations": sorted(migrations), "rows": rows,
                "quarantined": len(quarantined), "non_canonical_rows": bad_sign,
                "discharge_ah": usage[0] if usage else None, "charge_ah": usage[1] if usage else None})
    if integ != "ok":
        failures.append(f"candidate integrity_check: {integ}")
    if schema != DB_SCHEMA_VERSION:
        failures.append(f"candidate schema {schema}, code expects {DB_SCHEMA_VERSION}")
    for name in ("current_convention_v2", "reconciliation"):
        if name not in migrations:
            failures.append(f"data_migrations lacks {name}")
    sha = _sha256(candidate)
    out["sha256"] = sha
    if report.get("candidate_sha256") != sha:
        failures.append("candidate SHA-256 differs from the reconcile report (file changed after it was built)")
    if not all(i.get("unchanged") for i in report.get("inputs", [])):
        failures.append("the reconcile report says an input changed during reconciliation")
    if report.get("merge", {}).get("merged_rows") != rows:
        failures.append(f"candidate has {rows} rows, the report merged {report.get('merge', {}).get('merged_rows')}")
    if bad_sign:
        failures.append(f"{bad_sign} rows are not stored in the canonical convention")

    for label, path in inputs:
        icon = _ro(path)
        try:
            keys = _keys(icon, "telemetry_records")
            last = icon.execute("SELECT device_id, sequence, uptime_ms, ts_ms FROM telemetry_records "
                                "ORDER BY id DESC LIMIT 1").fetchone()
        finally:
            icon.close()
        missing = keys - kept - quarantined
        out["inputs"][label] = {"rows": len(keys), "missing": len(missing),
                                "last_row_wall_ist": _ist(last[3]) if last else None,
                                "last_row_present": bool(last) and (tuple(last) in kept or tuple(last) in quarantined)}
        if missing:
            failures.append(f"{label}: {len(missing)} telemetry rows are in neither the candidate nor quarantine")
        if last and tuple(last) not in kept and tuple(last) not in quarantined:
            failures.append(f"{label}: its newest row ({_ist(last[3])}) is missing")
    out["failures"] = failures
    out["status"] = "PASS" if not failures else "FAIL"
    return out


def main() -> int:
    ap = argparse.ArgumentParser(description="Verify a reconciled BattVision candidate before installing it")
    ap.add_argument("--candidate", required=True, type=Path)
    ap.add_argument("--report", required=True, type=Path)
    ap.add_argument("--input", action="append", default=[], help="label=path of every reconciliation input")
    a = ap.parse_args()
    inputs = []
    for item in a.input:
        label, _, p = item.partition("=")
        inputs.append((label, Path(p)))
    res = verify(a.candidate, a.report, inputs)
    print(json.dumps(res, indent=2))
    print(f"VERIFY {res['status']}")
    return 0 if res["status"] == "PASS" else 1


if __name__ == "__main__":
    raise SystemExit(main())
