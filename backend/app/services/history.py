"""
Long-running history on a Pi that is never wiped:

- ``run_maintenance``: rolls complete minutes of raw telemetry into ``telemetry_minute``
  (kept forever) and deletes raw rows older than the retention window (90 days by default).
- ``aggregate``: min / mean / max per time bucket, from raw rows where they still exist and
  from the minute table for older ranges (buckets that are whole minutes only).
- ``detect_cycles``: charge / discharge sessions from the sign of the measured current.
"""
from __future__ import annotations

from dataclasses import dataclass
from typing import Any, Dict, Iterable, List, Optional, Tuple

from sqlalchemy import func, text
from sqlalchemy.orm import Session

from app.config import CURRENT_SIGN_CONVENTION, settings
from app.database.models import AGGREGATED_CHANNELS, TelemetryMinuteORM, TelemetryRecordORM
from app.telemetry.polarity import split_trapezoid
from app.utils.clock import iso_from_ms

MINUTE_MS = 60_000
MAX_BUCKETS = 5000
# Integration and session detection
MAX_SAMPLE_GAP_S = 10.0          # consecutive samples further apart are not integrated
# |I| below this is "rest": the dead-band from shared/hardware.json (usage_tracking, 0.3 A)
SESSION_CURRENT_THRESHOLD_A = settings.usage.current_dead_band_a
SESSION_BREAK_GAP_S = 60.0       # a data gap this long ends a session
SESSION_REST_END_S = 30.0        # this much continuous rest ends a session

# Public channel names in API responses -> raw column / minute-table prefix
CHANNEL_NAMES = {
    "pack_voltage": "v",
    "pack_current": "i",
    "power": "p",
    "state_of_charge": "soc",
    "T1": "t1",
    "T2": "t2",
    "T3": "t3",
    "T4": "t4",
    "imbalance_mv": "imb",
}
_RAW_COLUMN_BY_PREFIX = {prefix: column for column, prefix in AGGREGATED_CHANNELS}


# ------------------------------------------------------------------ maintenance
def _aggregated_until(db: Session) -> Optional[int]:
    last = db.query(func.max(TelemetryMinuteORM.minute_ms)).scalar()
    return None if last is None else int(last) + MINUTE_MS


def same_boot_step(prev_dev: Any, prev_up: Any, dev: Any, up: Any, max_gap_s: float) -> bool:
    """True when two wall-ordered samples are consecutive samples of ONE boot of one device.

    The Pi wall clock steps back and forth, so rows of different boots can interleave in wall
    order; their uptimes then jump arbitrarily. With both uptimes known, the uptime must advance
    by more than 0 and at most max_gap_s. Without uptime (HTTP / simulation) only the device is
    compared.
    """
    if dev != prev_dev:
        return False
    if up is None or prev_up is None:
        return True
    du = int(up) - int(prev_up)
    return 0 < du <= max_gap_s * 1000


def _throughput_per_minute(rows: Iterable[Tuple[Any, ...]]) -> Dict[int, List[float]]:
    """[Ah discharged, Ah charged, Wh discharged, Wh charged] per minute from consecutive
    canonical samples (+ = charge), all positive magnitudes.

    Trapezoid between samples, split at a sign change; gaps over MAX_SAMPLE_GAP_S, clock steps
    backwards, ESP32 reboots (uptime going back) and device changes are never integrated across.
    Rows are (ts_ms, current[, device_id, uptime_ms[, pack_voltage]]).
    """
    out: Dict[int, List[float]] = {}
    prev: Optional[Tuple[int, float, Any, Any, Optional[float]]] = None
    for row in rows:
        ts_ms, current = row[0], row[1]
        dev, up = (row[2], row[3]) if len(row) >= 4 else (None, None)
        volt = row[4] if len(row) >= 5 else None
        if current is None:
            prev = None
            continue
        current = settings.usage.dead_banded(current)
        if prev is not None:
            dt_s = (ts_ms - prev[0]) / 1000.0
            same_boot = same_boot_step(prev[2], prev[3], dev, up, MAX_SAMPLE_GAP_S)
            if same_boot and 0 < dt_s <= MAX_SAMPLE_GAP_S:
                chg, dsg = split_trapezoid(prev[1], current, dt_s)
                bucket = out.setdefault((ts_ms // MINUTE_MS) * MINUTE_MS, [0.0, 0.0, 0.0, 0.0])
                bucket[0] += dsg
                bucket[1] += chg
                if volt is not None and prev[4] is not None:
                    wh_chg, wh_dsg = split_trapezoid(prev[4] * prev[1], volt * current, dt_s)
                    bucket[2] += wh_dsg
                    bucket[3] += wh_chg
        prev = (ts_ms, current, dev, up, volt)
    return out


def _charge_per_minute(rows: Iterable[Tuple[Any, ...]]) -> Dict[int, Tuple[float, float]]:
    """(Ah discharged, Ah charged) per minute; see _throughput_per_minute."""
    return {k: (v[0], v[1]) for k, v in _throughput_per_minute(rows).items()}


def aggregate_minutes(db: Session, start_ms: int, end_ms: int) -> int:
    """Writes minute rows for raw data in [start_ms, end_ms) (both whole minutes)."""
    select_parts = [
        "(ts_ms / 60000) * 60000 AS minute_ms",
        "COUNT(*) AS n",
        "SUM(CASE WHEN source = 'SIMULATION' THEN 1 ELSE 0 END) AS sim_n",
    ]
    for column, prefix in AGGREGATED_CHANNELS:
        select_parts += [
            f"MIN({column}) AS {prefix}_min",
            f"AVG({column}) AS {prefix}_mean",
            f"MAX({column}) AS {prefix}_max",
            f"COUNT({column}) AS {prefix}_n",
        ]
    sql = (
        f"SELECT {', '.join(select_parts)} FROM telemetry_records "
        "WHERE ts_ms >= :a AND ts_ms < :b GROUP BY minute_ms ORDER BY minute_ms"
    )
    rows = db.execute(text(sql), {"a": start_ms, "b": end_ms}).mappings().all()
    if not rows:
        return 0
    current_rows = db.execute(
        text(
            "SELECT ts_ms, pack_current, device_id, uptime_ms, pack_voltage FROM telemetry_records "
            "WHERE ts_ms >= :a AND ts_ms < :b ORDER BY ts_ms, id"
        ),
        {"a": start_ms - int(MAX_SAMPLE_GAP_S * 1000), "b": end_ms},
    ).all()
    charge = _throughput_per_minute((int(r[0]), r[1], r[2], r[3], r[4]) for r in current_rows)
    for row in rows:
        minute = int(row["minute_ms"])
        values: Dict[str, Any] = {"minute_ms": minute, "sample_count": int(row["n"]), "sim_count": int(row["sim_n"] or 0)}
        for _, prefix in AGGREGATED_CHANNELS:
            for suffix in ("min", "mean", "max", "n"):
                values[f"{prefix}_{suffix}"] = row[f"{prefix}_{suffix}"]
        dis, chg, wh_dis, wh_chg = charge.get(minute, (0.0, 0.0, 0.0, 0.0))
        values["ah_discharge"] = round(dis, 6)
        values["ah_charge"] = round(chg, 6)
        values["wh_discharge"] = round(wh_dis, 5)
        values["wh_charge"] = round(wh_chg, 5)
        db.merge(TelemetryMinuteORM(**values))
    return len(rows)


def run_maintenance(db: Session, now_ms: int, retention_days: float) -> Dict[str, Any]:
    """Aggregates complete minutes, then deletes raw rows that are aggregated AND past retention."""
    current_minute = (now_ms // MINUTE_MS) * MINUTE_MS
    written = 0
    # Bounded work per run (up to 4 x 6 h of 1 Hz data); later runs continue where this stopped.
    for _ in range(4):
        until = _aggregated_until(db) or 0
        first = (
            db.query(func.min(TelemetryRecordORM.ts_ms))
            .filter(TelemetryRecordORM.ts_ms >= until, TelemetryRecordORM.ts_ms < current_minute)
            .scalar()
        )
        if first is None:
            break
        start = (int(first) // MINUTE_MS) * MINUTE_MS
        end = min(current_minute, start + 6 * 60 * MINUTE_MS)
        written += aggregate_minutes(db, start, end)
        db.commit()
    db.commit()

    aggregated_until = _aggregated_until(db) or 0
    cutoff = min(now_ms - int(retention_days * 86_400_000), aggregated_until)
    deleted = (
        db.query(TelemetryRecordORM)
        .filter(TelemetryRecordORM.ts_ms.isnot(None), TelemetryRecordORM.ts_ms < cutoff)
        .delete(synchronize_session=False)
    )
    db.commit()
    return {
        "minutes_written": written,
        "aggregated_until": iso_from_ms(aggregated_until) if aggregated_until else None,
        "raw_rows_deleted": int(deleted),
    }


# -------------------------------------------------------------------- aggregate
@dataclass
class _Acc:
    min: Optional[float] = None
    max: Optional[float] = None
    total: float = 0.0
    n: int = 0

    def add(self, lo: Optional[float], mean: Optional[float], hi: Optional[float], n: Optional[int]) -> None:
        if not n or mean is None:
            return
        self.min = lo if self.min is None else min(self.min, lo)  # type: ignore[type-var]
        self.max = hi if self.max is None else max(self.max, hi)  # type: ignore[type-var]
        self.total += float(mean) * int(n)
        self.n += int(n)

    def out(self, decimals: int) -> Dict[str, Optional[float]]:
        if self.n == 0:
            return {"min": None, "mean": None, "max": None, "n": 0}
        return {
            "min": round(float(self.min), decimals),  # type: ignore[arg-type]
            "mean": round(self.total / self.n, decimals),
            "max": round(float(self.max), decimals),  # type: ignore[arg-type]
            "n": self.n,
        }


_DECIMALS = {"v": 3, "i": 3, "p": 2, "soc": 2, "t1": 2, "t2": 2, "t3": 2, "t4": 2, "imb": 1}


def aggregate(db: Session, from_ms: int, to_ms: int, bucket_s: int) -> Dict[str, Any]:
    if to_ms <= from_ms:
        raise ValueError("'to' must be after 'from'")
    if bucket_s < 1:
        raise ValueError("bucket must be at least 1 second")
    bucket_ms = bucket_s * 1000
    n_buckets = -(-(to_ms - from_ms) // bucket_ms)
    if n_buckets > MAX_BUCKETS:
        raise ValueError(f"{n_buckets} buckets requested; the maximum is {MAX_BUCKETS}. Use a larger bucket.")

    buckets: Dict[int, Dict[str, Any]] = {}

    def bucket_of(index: int) -> Dict[str, Any]:
        b = buckets.get(index)
        if b is None:
            b = {"count": 0, "sim": 0, "acc": {prefix: _Acc() for prefix in CHANNEL_NAMES.values()}}
            buckets[index] = b
        return b

    sources: List[str] = []
    use_minutes = bucket_s % 60 == 0
    raw_from = from_ms
    if use_minutes:
        until = _aggregated_until(db)
        if until is not None and until > from_ms:
            raw_from = min(until, to_ms)
            parts = ["(minute_ms - :f) / :b AS bi", "SUM(sample_count) AS n", "SUM(sim_count) AS sim_n"]
            for prefix in CHANNEL_NAMES.values():
                parts += [
                    f"MIN({prefix}_min) AS {prefix}_lo",
                    f"SUM({prefix}_mean * {prefix}_n) / NULLIF(SUM({prefix}_n), 0) AS {prefix}_mean",
                    f"MAX({prefix}_max) AS {prefix}_hi",
                    f"SUM({prefix}_n) AS {prefix}_n",
                ]
            rows = db.execute(
                text(
                    f"SELECT {', '.join(parts)} FROM telemetry_minute "
                    "WHERE minute_ms >= :f AND minute_ms < :t GROUP BY bi"
                ),
                {"f": from_ms, "t": raw_from, "b": bucket_ms},
            ).mappings().all()
            if rows:
                sources.append("minute")
            for row in rows:
                b = bucket_of(int(row["bi"]))
                b["count"] += int(row["n"] or 0)
                b["sim"] += int(row["sim_n"] or 0)
                for prefix in CHANNEL_NAMES.values():
                    b["acc"][prefix].add(row[f"{prefix}_lo"], row[f"{prefix}_mean"], row[f"{prefix}_hi"], row[f"{prefix}_n"])

    if raw_from < to_ms:
        parts = ["(ts_ms - :f) / :b AS bi", "COUNT(*) AS n", "SUM(CASE WHEN source = 'SIMULATION' THEN 1 ELSE 0 END) AS sim_n"]
        for prefix in CHANNEL_NAMES.values():
            column = _RAW_COLUMN_BY_PREFIX[prefix]
            parts += [
                f"MIN({column}) AS {prefix}_lo",
                f"AVG({column}) AS {prefix}_mean",
                f"MAX({column}) AS {prefix}_hi",
                f"COUNT({column}) AS {prefix}_n",
            ]
        rows = db.execute(
            text(
                f"SELECT {', '.join(parts)} FROM telemetry_records "
                "WHERE ts_ms >= :rf AND ts_ms < :t GROUP BY bi"
            ),
            {"f": from_ms, "rf": raw_from, "t": to_ms, "b": bucket_ms},
        ).mappings().all()
        if rows:
            sources.append("raw")
        for row in rows:
            b = bucket_of(int(row["bi"]))
            b["count"] += int(row["n"] or 0)
            b["sim"] += int(row["sim_n"] or 0)
            for prefix in CHANNEL_NAMES.values():
                b["acc"][prefix].add(row[f"{prefix}_lo"], row[f"{prefix}_mean"], row[f"{prefix}_hi"], row[f"{prefix}_n"])

    points = []
    for index in sorted(buckets):
        b = buckets[index]
        point: Dict[str, Any] = {
            "t_ms": from_ms + index * bucket_ms,
            "t": iso_from_ms(from_ms + index * bucket_ms),
            "sample_count": b["count"],
            # rows from the simulated sender; the rest came from hardware
            "simulated_count": b["sim"],
        }
        for name, prefix in CHANNEL_NAMES.items():
            point[name] = b["acc"][prefix].out(_DECIMALS[prefix])
        points.append(point)

    return {
        "from_ms": from_ms,
        "to_ms": to_ms,
        "from": iso_from_ms(from_ms),
        "to": iso_from_ms(to_ms),
        "bucket_s": bucket_s,
        "sources": sources,
        "raw_retention_days": settings.runtime.raw_retention_days,
        "channels": list(CHANNEL_NAMES),
        "points": points,
    }


# ----------------------------------------------------------------------- cycles
@dataclass
class _Session:
    kind: str
    start_ms: int
    end_ms: int
    start_v: Optional[float]
    end_v: Optional[float]
    ah: float = 0.0
    wh: float = 0.0
    i_sum: float = 0.0
    i_n: int = 0
    max_cell_t: Optional[float] = None
    max_heatsink_t: Optional[float] = None
    last_active_ms: int = 0


def _probe_columns() -> Tuple[List[str], List[str]]:
    """Raw temperature columns of the pack probes and of the load heatsink probe.

    Pack probes are the cell probes or, in a build without them, the DALY's NTC probes (their
    position in the pack is not mapped). ``max_cell_temp_c`` in a session is the hottest of
    these. With no heatsink probe fitted the second list is empty and ``max_heatsink_temp_c``
    stays null."""
    pack_keys = set(settings.thresholds.pack_probe_keys)
    cell, heatsink = [], []
    for packet_key, role in settings.thresholds.probe_roles.items():
        column = "temp_" + packet_key.split("-")[-1].zfill(2)
        (heatsink if role == "LOAD_HEATSINK" else cell if packet_key in pack_keys else []).append(column)
    return cell, heatsink


def lifetime_throughput_full(db: Session) -> Tuple[float, float, float, float]:
    """(Ah discharged, Ah charged, Wh discharged, Wh charged) over the pack's whole recorded
    life, all positive magnitudes: the minute table (kept forever) plus raw rows not yet rolled up."""
    until = _aggregated_until(db)
    sums = db.query(
        func.coalesce(func.sum(TelemetryMinuteORM.ah_discharge), 0.0),
        func.coalesce(func.sum(TelemetryMinuteORM.ah_charge), 0.0),
        func.coalesce(func.sum(TelemetryMinuteORM.wh_discharge), 0.0),
        func.coalesce(func.sum(TelemetryMinuteORM.wh_charge), 0.0),
    ).one()
    totals = [float(v or 0.0) for v in sums]
    tail_rows = db.execute(
        text("SELECT ts_ms, pack_current, device_id, uptime_ms, pack_voltage FROM telemetry_records "
             "WHERE ts_ms >= :u ORDER BY ts_ms, id"),
        {"u": until or 0},
    ).all()
    for v in _throughput_per_minute((int(r[0]), r[1], r[2], r[3], r[4]) for r in tail_rows).values():
        for k in range(4):
            totals[k] += v[k]
    return totals[0], totals[1], totals[2], totals[3]


def lifetime_throughput(db: Session) -> Tuple[float, float]:
    """(Ah discharged, Ah charged) over the pack's whole recorded life."""
    dis, chg, _, _ = lifetime_throughput_full(db)
    return dis, chg


def equivalent_full_cycles(db: Session) -> Optional[float]:
    capacity = settings.battery.pack_nominal_capacity_ah
    if not capacity:
        return None
    return round(lifetime_throughput(db)[0] / capacity, 3)


# Load steps (the load bank switching on or off): the basis of the internal-resistance and
# voltage-sag estimates. Same rules as the dashboard (src/health/indicators.ts).
LOAD_STEP_MIN_DELTA_A = 2.0
LOAD_STEP_MAX_GAP_S = 2.5
LOAD_STEP_R_RANGE_OHM = (0.005, 1.0)


def detect_load_steps(db: Session, from_ms: int, to_ms: int, limit: int = 200, *, source_filter: Optional[str] = None) -> Dict[str, Any]:
    """Consecutive samples whose current changes by >= 2 A within 2.5 s. R = dV/dI with the
    canonical current (+ = charge): V = OCV + I*R, so a discharge step (dI < 0) sags dV < 0."""
    rows = db.execute(
        text(
            "SELECT ts_ms, pack_voltage, pack_current, source, device_id, uptime_ms FROM telemetry_records "
            "WHERE ts_ms >= :f AND ts_ms <= :t AND (:source IS NULL OR source = :source) ORDER BY ts_ms, id"
        ),
        {"f": from_ms, "t": to_ms, "source": source_filter},
    )
    steps: List[Dict[str, Any]] = []
    prev = None
    for ts, v, i, source, dev_id, up_ms in rows:
        ts = int(ts)
        if prev is not None and v is not None and i is not None and prev[1] is not None and prev[2] is not None:
            dt_s = (ts - prev[0]) / 1000.0
            cross_boot = not same_boot_step(prev[4], prev[5], dev_id, up_ms, LOAD_STEP_MAX_GAP_S)
            d_i = i - prev[2]
            d_v = v - prev[1]
            if not cross_boot and 0 < dt_s <= LOAD_STEP_MAX_GAP_S and abs(d_i) >= LOAD_STEP_MIN_DELTA_A:
                r = d_v / d_i
                if LOAD_STEP_R_RANGE_OHM[0] <= r <= LOAD_STEP_R_RANGE_OHM[1]:
                    steps.append(
                        {
                            "t_ms": ts,
                            "t": iso_from_ms(ts),
                            "kind": "LOAD_ON" if abs(i) > abs(prev[2]) else "LOAD_OFF",
                            "delta_i_a": round(d_i, 4),
                            "delta_v_v": round(d_v, 4),
                            "r_ohm": round(r, 5),
                            "v_before": prev[1],
                            "v_after": v,
                            "i_before": prev[2],
                            "i_after": i,
                            "simulated": source == "SIMULATION" or prev[3] == "SIMULATION",
                        }
                    )
        prev = (ts, v, i, source, dev_id, up_ms)
    return {
        "from": iso_from_ms(from_ms),
        "to": iso_from_ms(to_ms),
        "rule": {
            "min_delta_current_a": LOAD_STEP_MIN_DELTA_A,
            "max_sample_gap_s": LOAD_STEP_MAX_GAP_S,
            "plausible_r_ohm": list(LOAD_STEP_R_RANGE_OHM),
        },
        "count": len(steps),
        "steps": steps[-limit:],
    }


def detect_cycles(db: Session, from_ms: int, to_ms: int, min_duration_s: float = 60.0) -> Dict[str, Any]:
    cell_cols, hs_cols = _probe_columns()
    cols = ["ts_ms", "pack_voltage", "pack_current", "device_id", "uptime_ms", *cell_cols, *hs_cols]
    result = db.execute(
        text(
            f"SELECT {', '.join(cols)} FROM telemetry_records "
            "WHERE ts_ms >= :f AND ts_ms < :t ORDER BY ts_ms"
        ).execution_options(yield_per=5000),
        {"f": from_ms, "t": to_ms},
    )

    sessions: List[_Session] = []
    current: Optional[_Session] = None
    prev: Optional[Tuple[int, Optional[float], Optional[float], Any, Any]] = None

    def close() -> None:
        nonlocal current
        if current is not None and (current.end_ms - current.start_ms) / 1000.0 >= min_duration_s:
            sessions.append(current)
        current = None

    for row in result:
        ts, v, i, dev, up = int(row[0]), row[1], row[2], row[3], row[4]
        temps_cell = [t for t in row[5:5 + len(cell_cols)] if t is not None]
        temps_hs = [t for t in row[5 + len(cell_cols):] if t is not None]
        if prev is not None and (ts - prev[0]) / 1000.0 > SESSION_BREAK_GAP_S:
            close()
        i = settings.usage.dead_banded(i)
        kind = None  # canonical current: + = charge, - = discharge (after the dead band)
        if i is not None and i > 0:
            kind = "CHARGE"
        elif i is not None and i < 0:
            kind = "DISCHARGE"

        if current is not None and kind is not None and kind != current.kind:
            close()
        if current is None and kind is not None:
            current = _Session(kind=kind, start_ms=ts, end_ms=ts, start_v=v, end_v=v, last_active_ms=ts)

        if current is not None:
            if prev is not None and i is not None and prev[2] is not None:
                dt_s = (ts - prev[0]) / 1000.0
                if 0 < dt_s <= MAX_SAMPLE_GAP_S and same_boot_step(prev[3], prev[4], dev, up, MAX_SAMPLE_GAP_S):
                    current.ah += abs((i + prev[2]) / 2.0) * dt_s / 3600.0
                    if v is not None and prev[1] is not None:
                        current.wh += abs((v * i + prev[1] * prev[2]) / 2.0) * dt_s / 3600.0
            if kind is not None:
                current.last_active_ms = ts
                current.end_ms = ts
                if v is not None:
                    current.end_v = v
                if i is not None:
                    current.i_sum += i
                    current.i_n += 1
                if temps_cell:
                    current.max_cell_t = max([*temps_cell, *([current.max_cell_t] if current.max_cell_t is not None else [])])
                if temps_hs:
                    current.max_heatsink_t = max([*temps_hs, *([current.max_heatsink_t] if current.max_heatsink_t is not None else [])])
            elif (ts - current.last_active_ms) / 1000.0 > SESSION_REST_END_S:
                close()
        prev = (ts, v, i, dev, up)
    close()

    out = []
    for s in sessions:
        duration = (s.end_ms - s.start_ms) / 1000.0
        out.append(
            {
                "type": s.kind,
                "start": iso_from_ms(s.start_ms),
                "end": iso_from_ms(s.end_ms),
                "start_ms": s.start_ms,
                "end_ms": s.end_ms,
                "duration_s": round(duration, 1),
                "ah": round(s.ah, 4),
                "wh": round(s.wh, 3),
                "mean_current_a": round(s.i_sum / s.i_n, 3) if s.i_n else None,
                "start_voltage": s.start_v,
                "end_voltage": s.end_v,
                "max_cell_temp_c": s.max_cell_t,
                "max_heatsink_temp_c": s.max_heatsink_t,
            }
        )

    dis, chg, wh_dis, wh_chg = lifetime_throughput_full(db)
    capacity = settings.battery.pack_nominal_capacity_ah

    return {
        "from": iso_from_ms(from_ms),
        "to": iso_from_ms(to_ms),
        "detection": {
            "current_threshold_a": SESSION_CURRENT_THRESHOLD_A,
            "rest_ends_session_after_s": SESSION_REST_END_S,
            "gap_ends_session_after_s": SESSION_BREAK_GAP_S,
            "min_duration_s": min_duration_s,
            "sign_convention": CURRENT_SIGN_CONVENTION,
        },
        "count": len(out),
        "discharge_sessions": sum(1 for s in out if s["type"] == "DISCHARGE"),
        "charge_sessions": sum(1 for s in out if s["type"] == "CHARGE"),
        "sessions": out,
        "lifetime": {
            "discharge_ah": round(float(dis), 3),
            "charge_ah": round(float(chg), 3),
            "discharge_wh": round(float(wh_dis), 2),
            "charge_wh": round(float(wh_chg), 2),
            "equivalent_full_cycles": round(float(dis) / capacity, 3) if capacity else None,
            "reference_capacity_ah": capacity,
        },
        "raw_retention_days": settings.runtime.raw_retention_days,
    }
