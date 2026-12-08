#!/usr/bin/env python3
"""Daily consistent snapshot of the BattVision telemetry database (Python standard library only).

Run by battvision-backup.service (timer: battvision-backup.timer) as the service user. It reads the live
database through a read-only connection with the SQLite backup API (committed WAL content included, the
running service is never paused), checks PRAGMA integrity_check, writes the file atomically with a
.sha256 beside it, and keeps the newest BV_BACKUP_KEEP (default 14) daily_*.db files. It never touches the
live database, its sidecars, or any other file in the backups directory.
"""
import datetime
import hashlib
import os
import sqlite3
import sys
from pathlib import Path

SRC = Path(os.environ.get("BV_BACKUP_SRC", "/opt/battvision/data/telemetry/battvision.db"))
OUT = Path(os.environ.get("BV_BACKUP_DIR", "/opt/battvision/data/backups/daily"))
KEEP = int(os.environ.get("BV_BACKUP_KEEP", "14"))


def main() -> int:
    if not SRC.is_file():
        print(f"no database at {SRC}", file=sys.stderr)
        return 1
    OUT.mkdir(parents=True, exist_ok=True)
    stamp = datetime.datetime.now().strftime("%Y%m%d-%H%M%S")
    dst = OUT / f"daily_{stamp}.db"
    tmp = OUT / f".daily_{stamp}.partial"
    has_wal = Path(str(SRC) + "-wal").exists()
    src = sqlite3.connect(f"file:{SRC}?mode=ro" + ("" if has_wal else "&immutable=1"), uri=True)
    out = sqlite3.connect(tmp)
    try:
        src.backup(out)
        out.execute("PRAGMA journal_mode=DELETE")
        out.commit()
        integrity = out.execute("PRAGMA integrity_check").fetchone()[0]
        rows = out.execute("SELECT COUNT(*) FROM telemetry_records").fetchone()[0]
    finally:
        out.close()
        src.close()
    if integrity != "ok":
        tmp.unlink()
        print(f"snapshot failed integrity_check: {integrity}", file=sys.stderr)
        return 1
    os.replace(tmp, dst)
    digest = hashlib.sha256(dst.read_bytes()).hexdigest()
    (OUT / f"{dst.name}.sha256").write_text(f"{digest}  {dst.name}\n")
    for old in sorted(OUT.glob("daily_*.db"))[:-KEEP] if KEEP > 0 else []:
        old.unlink()
        Path(str(old) + ".sha256").unlink(missing_ok=True)
    print(f"{dst} rows={rows} sha256={digest}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
