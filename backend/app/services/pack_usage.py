"""
Pack usage from stored HARDWARE telemetry: equivalent full cycles (EFC), one cycle
observation per EFC for the SoH / RUL model, and automatic capacity labels.

The pack is shared and mostly used in partial cycles (e.g. 100 -> 15 %, charge to 60 %,
60 -> 20 %), so cycles are counted by throughput, not by full charge / discharge pairs:

  EFC  = discharge Ah / pack nominal capacity (shared/hardware.json, 18 Ah). Charging never
         adds. Canonical current (+ = charge, - = discharge): charge Ah += max(I, 0) dt,
         discharge Ah += max(-I, 0) dt (trapezoid, split at a sign change). |I| below
         usage_tracking.current_dead_band_a counts as 0 A (exactly 0.3 A integrates).
  cycle number = max(EFC, DALY cycle counter). A counter above our EFC means the pack was
         used while the Pi was not recording ("cycles while unmonitored").

Each time the EFC passes the next whole number the open window closes into one observation:
  ir    median of the load-step resistances in the window, R = dV/dI (canonical current, so a
        discharge step makes dI < 0 and the voltage sag dV < 0: R > 0) with V = the sum of the
        4 group voltages (mV resolution) and |dI| >= observation_min_load_step_a; null when
        the window had no valid step (the row is stored, but the model skips it);
  tavg / tmax  mean and max of the BMS probes over samples where current flows;
  avg_dod_pct  mean depth of the discharge excursions (discharge between two charges) that
        ended in the window. Recorded only; not a model input.
  rest_imbalance_mv  mean max - min of the 4 group voltages over samples at rest
        (|I| < alerts.rest_current_a): the resting imbalance trend per cycle. Not a model input.

Automatic capacity label: a full charge (pack >= label_full_pack_v with |I| below the
charger's taper current), then a discharge with no charging in between that takes the lowest
group to label_end_cell_v or below under load. Capacity = Ah from full to that point. The
BMS SoC is never used (it is coulomb counting itself).

Everything runs incrementally on rows not processed yet (by row id), from the maintenance
job and before the API reports usage; the running state lives in ``pack_usage`` so a restart
loses nothing. Raw rows are kept 90 days by default, so a window must close within that.
"""
from __future__ import annotations

import json
import threading
from statistics import median
from typing import Any, Dict, List, Optional, Sequence

from sqlalchemy import desc, func, or_, text
from sqlalchemy.orm import Session

from app.config import settings
from app.telemetry.full_charge import full_charge_reached
from app.database.models import (CapacityLabelORM, CapacityTestRunORM, PackCycleObservationORM, PackUsageORM,
                                 utc_now_iso)
from app.schemas.telemetry import DataSourceType
from app.telemetry.polarity import split_trapezoid
from app.services.history import LOAD_STEP_MAX_GAP_S, LOAD_STEP_R_RANGE_OHM, MAX_SAMPLE_GAP_S, _probe_columns
from app.utils.clock import iso_from_ms

HARDWARE_SOURCES = (DataSourceType.SERIAL_HARDWARE.value, DataSourceType.NETWORK_HARDWARE.value)
BATCH_ROWS = 20_000

LABEL_AUTO = "AUTO_FULL_TO_CUTOFF"
LABEL_MANUAL = "MANUAL_TEST"
LABEL_LOAD_BANK = "LOAD_BANK_TEST"

NO_STEP_NOTE = "No load step of at least {a:g} A in this window, so no internal resistance: not used by the model."

_lock = threading.RLock()


def _round(value: Optional[float], digits: int) -> Optional[float]:
    return None if value is None else round(float(value), digits)


def _groups(raw: Optional[str]) -> Optional[List[float]]:
    """All series-group voltages, or None when any is missing (a partial sum is not a pack voltage)."""
    if not raw:
        return None
    try:
        values = json.loads(raw)
    except ValueError:
        return None
    if not isinstance(values, list) or len(values) != settings.battery.series_groups:
        return None
    if any(not isinstance(v, (int, float)) or isinstance(v, bool) for v in values):
        return None
    return [float(v) for v in values]


def _bms_cycles(raw: Optional[str]) -> Optional[int]:
    if not raw:
        return None
    try:
        cycles = json.loads(raw).get("cycles")
    except (ValueError, AttributeError):
        return None
    return int(cycles) if isinstance(cycles, int) and not isinstance(cycles, bool) and cycles >= 0 else None


def _is_abnormal_protection_or_overtemp(bms_json: Optional[str], temps: Sequence[float]) -> bool:
    """True when abnormal (non-under-voltage) BMS protection or critical overtemperature is present."""
    if temps and max(temps) >= settings.thresholds.cell_over_temperature_c.critical:
        return True
    if not bms_json:
        return False
    try:
        bms = json.loads(bms_json)
    except (ValueError, AttributeError):
        return False
    if not isinstance(bms, dict):
        return False
    flags = [str(f) for f in (bms.get("protection_flags") or []) if f]
    abnormal = [
        f for f in flags
        if "_UV_" not in f.upper() and "UNDER_V" not in f.upper()
        and f.upper() not in ("CELL_UV_L1", "CELL_UV_L2", "PACK_UV_L1", "PACK_UV_L2")
    ]
    if abnormal:
        return True
    if bms.get("dsg_mos") is False and bool(bms.get("fault_code")):
        return True
    return False


def _state(db: Session) -> PackUsageORM:
    row = db.get(PackUsageORM, settings.battery.pack_id)
    if row is None:
        row = PackUsageORM(pack_id=settings.battery.pack_id, discharge_ah=0.0, charge_ah=0.0, windows_closed=0,
                           window_ir_json="[]", window_t_sum=0.0, window_t_n=0, window_dod_sum=0.0,
                           window_dod_n=0, window_rest_imb_sum=0.0, window_rest_imb_n=0, excursion_ah=0.0,
                           last_record_id=0)
        db.add(row)
        db.flush()
    return row


def efc_of(state: PackUsageORM) -> float:
    return state.discharge_ah / settings.battery.pack_nominal_capacity_ah


def cycle_number(efc: float, bms_cycles: Optional[int]) -> float:
    """The larger of our EFC and the DALY counter (the counter wins after unmonitored use)."""
    return max(efc, float(bms_cycles)) if bms_cycles is not None else efc


def _close_window(db: Session, st: PackUsageORM, ts_ms: int, steps: List[float]) -> PackCycleObservationORM:
    window = st.windows_closed + 1
    efc = efc_of(st)
    unmonitored = st.bms_cycles is not None and st.bms_cycles > efc
    obs = PackCycleObservationORM(
        pack_id=st.pack_id,
        window=window,
        cycle=round(cycle_number(float(window), st.bms_cycles), 3),
        efc=round(efc, 4),
        bms_cycles=st.bms_cycles,
        cycles_while_unmonitored=unmonitored,
        started_ms=st.window_started_ms,
        ended_ms=ts_ms,
        ir_ohm=_round(median(steps), 6) if steps else None,
        ir_steps=len(steps),
        ir_note=None if steps else NO_STEP_NOTE.format(a=settings.usage.observation_min_load_step_a),
        tavg=_round(st.window_t_sum / st.window_t_n, 3) if st.window_t_n else None,
        tmax=_round(st.window_t_max, 3),
        avg_dod_pct=_round(st.window_dod_sum / st.window_dod_n, 2) if st.window_dod_n else None,
        dod_excursions=st.window_dod_n,
        rest_imbalance_mv=_round(st.window_rest_imb_sum / st.window_rest_imb_n, 1) if st.window_rest_imb_n else None,
        rest_imbalance_n=st.window_rest_imb_n or 0,
    )
    db.add(obs)
    st.windows_closed = window
    st.window_started_ms = ts_ms
    st.window_ir_json = "[]"
    st.window_t_sum, st.window_t_n, st.window_t_max = 0.0, 0, None
    st.window_dod_sum, st.window_dod_n = 0.0, 0
    st.window_rest_imb_sum, st.window_rest_imb_n = 0.0, 0
    return obs


def add_label(db: Session, kind: str, at_ms: int, capacity_ah: float, *, full_at_ms: Optional[int] = None,
              end_min_cell_v: Optional[float] = None, end_current_a: Optional[float] = None,
              test_id: Optional[str] = None, note: str = "") -> CapacityLabelORM:
    """Stores one measured capacity, with where the pack was in its life at that moment."""
    st = _state(db)
    efc = efc_of(st)
    label = CapacityLabelORM(
        pack_id=st.pack_id, kind=kind, at_ms=int(at_ms), capacity_ah=round(float(capacity_ah), 4),
        reference_capacity_ah=settings.battery.pack_nominal_capacity_ah, efc=round(efc, 4),
        cycle=round(cycle_number(efc, st.bms_cycles), 3), full_at_ms=full_at_ms,
        end_min_cell_v=end_min_cell_v, end_current_a=end_current_a, test_id=test_id, note=note,
    )
    db.add(label)
    if kind in (LABEL_MANUAL, LABEL_LOAD_BANK):
        # Consume the full-charge marker so subsequent pack_usage updates never emit a duplicate AUTO label.
        st.full_at_ms = None
        st.ah_since_full = None
    return label


def _capacity_test_at(db: Session, ts_ms: int) -> bool:
    """True when a capacity test (running or finished, not aborted) covers this instant."""
    at = iso_from_ms(ts_ms)
    run = (db.query(CapacityTestRunORM.test_id)
           .filter(CapacityTestRunORM.pack_id == settings.battery.pack_id,
                   CapacityTestRunORM.status != "ABORTED",
                   CapacityTestRunORM.started_at <= at,
                   or_(CapacityTestRunORM.ended_at.is_(None), CapacityTestRunORM.ended_at >= at))
           .first())
    return run is not None


def _sample_dt_seconds(
    ts: int,
    last_ts: Optional[int],
    prev_meta: Optional[Tuple[Optional[str], Optional[int], Optional[int]]],
    cur_meta: Tuple[Optional[str], Optional[int], Optional[int]],
) -> Tuple[Optional[float], bool, int]:
    """
    Returns ``(effective_dt_s, is_reboot, next_last_ts_ms)``.

    Normally ``effective_dt_s`` is ``(ts - last_ts) / 1000.0``. When a headless SBC lacks an RTC
    and NTP steps the wall clock (backward or forward) between two consecutive ESP32 frames on
    the same boot (``seq == prev_seq + 1`` and ``0 < delta_uptime_ms <= MAX_SAMPLE_GAP_S * 1000``),
    the hardware ``uptime_ms`` delta gives the true ~1 s sample interval and ``next_last_ts_ms``
    resets to the newly synchronized ``ts`` so subsequent rows are never starved by ``max(last_ts, ts)``.
    Genuine reboots (``uptime_ms`` decreases or ``sequence`` resets) and uptime gaps over
    MAX_SAMPLE_GAP_S never integrate (whatever the wall clock says); a reboot resets
    ``next_last_ts_ms`` when the wall clock stepped backward across the restart.
    """
    if last_ts is None:
        return None, False, ts

    raw_dt_s = (ts - last_ts) / 1000.0
    is_seq_step = False
    is_reboot = False
    du_ms: Optional[int] = None
    if prev_meta is not None:
        p_dev, p_seq, p_up = prev_meta
        c_dev, c_seq, c_up = cur_meta
        if p_dev is not None and p_dev == c_dev:
            if p_up is not None and c_up is not None:
                du_ms = int(c_up) - int(p_up)
                if du_ms < 0:
                    is_reboot = True
            if p_seq is not None and c_seq is not None:
                if int(c_seq) <= int(p_seq):
                    is_reboot = True
                elif int(c_seq) == int(p_seq) + 1:
                    is_seq_step = True

    # Mid-stream NTP wall-clock jump while the ESP32 kept running monotonically.
    if (
        not is_reboot
        and is_seq_step
        and du_ms is not None
        and 0 < du_ms <= MAX_SAMPLE_GAP_S * 1000
        and (raw_dt_s <= 0 or raw_dt_s > MAX_SAMPLE_GAP_S)
    ):
        return du_ms / 1000.0, False, ts

    # Genuine device reboot with unsynced backward wall clock: skip integration across the
    # reboot, and accept the new wall-clock anchor so subsequent frames still integrate.
    if is_reboot and raw_dt_s <= 0:
        return None, True, ts

    next_ts = max(last_ts, ts)
    # Never across a reboot, and never across an uptime gap the wall clock hides (the ESP32's
    # uptime is the reference: > MAX_SAMPLE_GAP_S of uptime is a gap whatever the wall clock says).
    if is_reboot or (du_ms is not None and du_ms > MAX_SAMPLE_GAP_S * 1000):
        return None, is_reboot, next_ts
    if 0 < raw_dt_s <= MAX_SAMPLE_GAP_S:
        return raw_dt_s, is_reboot, next_ts
    return None, is_reboot, next_ts


def _process(
    db: Session,
    st: PackUsageORM,
    rows: Sequence[Any],
    cell_cols: List[str],
    prev_meta: Optional[Tuple[Optional[str], Optional[int], Optional[int]]] = None,
) -> Tuple[Dict[str, int], Optional[Tuple[Optional[str], Optional[int], Optional[int]]]]:
    usage = settings.usage
    nominal = settings.battery.pack_nominal_capacity_ah
    rest_a = settings.thresholds.alerts.rest_current_a
    ir_list: List[float] = json.loads(st.window_ir_json or "[]")
    closed = labels = 0
    for row in rows:
        rid, ts, dev_id, seq, up_ms, v, i_raw, groups_json, bms_json = row[:9]
        temps = [t for t in row[9:9 + len(cell_cols)] if t is not None]
        ts = int(ts)
        st.last_record_id = int(rid)
        if st.first_ts_ms is None:
            st.first_ts_ms = ts
        if st.window_started_ms is None:
            st.window_started_ms = ts
        i = usage.dead_banded(i_raw)
        groups = _groups(groups_json)
        group_sum = sum(groups) if groups else None
        lowest = min(groups) if groups else None
        cycles = _bms_cycles(bms_json)
        if cycles is not None:
            st.bms_cycles = cycles
            if st.bms_cycles_first is None:
                st.bms_cycles_first = cycles

        cur_meta = (dev_id, seq, up_ms)
        dt_s, is_reboot, next_last_ts = _sample_dt_seconds(ts, st.last_ts_ms, prev_meta, cur_meta)
        # Invalidate any armed full-charge reference across genuine gaps (> 10 s), reboots, or missing current
        # once discharge has started so missing telemetry can never produce an underestimated label.
        if st.full_at_ms is not None and (
            is_reboot
            or (st.last_ts_ms is not None and dt_s is None)
            or (st.ah_since_full and (i is None or st.last_current_a is None))
        ):
            st.full_at_ms, st.ah_since_full = None, None
        # Charge moved since the previous sample (trapezoid; gaps and reboots skipped).
        if dt_s is not None and 0 < dt_s <= MAX_SAMPLE_GAP_S and i is not None and st.last_current_a is not None:
            chg_ah, dsg_ah = split_trapezoid(st.last_current_a, i, dt_s)
            if dsg_ah > 0:
                st.discharge_ah += dsg_ah
                st.excursion_ah += dsg_ah
                if st.ah_since_full is not None:
                    st.ah_since_full += dsg_ah
            if chg_ah > 0:
                st.charge_ah += chg_ah
                if st.excursion_ah > 0:  # a charge ends the discharge excursion
                    st.window_dod_sum += st.excursion_ah / nominal * 100.0
                    st.window_dod_n += 1
                    st.excursion_ah = 0.0
                if st.ah_since_full:  # charged after discharging began: no longer "from full"
                    st.full_at_ms, st.ah_since_full = None, None

        # Load step for the internal resistance (raw current: the step itself is the signal).
        if (not is_reboot and dt_s is not None and 0 < dt_s <= LOAD_STEP_MAX_GAP_S and group_sum is not None
                and st.last_group_sum_v is not None and i_raw is not None and st.last_raw_current_a is not None):
            d_i = i_raw - st.last_raw_current_a
            if abs(d_i) >= usage.observation_min_load_step_a:
                r = (group_sum - st.last_group_sum_v) / d_i  # V = OCV + I*R with + = charge
                if LOAD_STEP_R_RANGE_OHM[0] <= r <= LOAD_STEP_R_RANGE_OHM[1]:
                    ir_list.append(round(r, 6))

        # Probe temperatures while current flows (idle hours would only measure the room).
        if temps and i:
            mean_t = sum(temps) / len(temps)
            st.window_t_sum += mean_t
            st.window_t_n += 1
            st.window_t_max = max(temps) if st.window_t_max is None else max(st.window_t_max, max(temps))

        # Resting imbalance: the group spread without current sag.
        if groups and i_raw is not None and abs(i_raw) < rest_a:
            st.window_rest_imb_sum = (st.window_rest_imb_sum or 0.0) + (max(groups) - min(groups)) * 1000.0
            st.window_rest_imb_n = (st.window_rest_imb_n or 0) + 1

        # Full charge: pack at the label voltage with the charger's current tapered off.
        pack_v = v if v is not None else group_sum
        if full_charge_reached(pack_v, i_raw):
            st.full_at_ms, st.ah_since_full = ts, 0.0
        # Automatic label: from full to the end voltage under load, with no charge in between.
        # Abnormal BMS protection shutdowns or critical overtemperature invalidate the label.
        # A capacity test running at that moment makes its own label for this discharge.
        if (st.full_at_ms is not None and st.ah_since_full and i is not None and i < 0
                and lowest is not None and lowest <= usage.label_end_cell_v):
            if _is_abnormal_protection_or_overtemp(bms_json, temps):
                st.full_at_ms, st.ah_since_full = None, None
            else:
                if not _capacity_test_at(db, ts):
                    add_label(db, LABEL_AUTO, ts, st.ah_since_full, full_at_ms=st.full_at_ms, end_min_cell_v=lowest,
                              end_current_a=i_raw,
                              note=f"Full charge at {iso_from_ms(st.full_at_ms)}, then discharged to the lowest group "
                                   f"{lowest:.3f} V <= {usage.label_end_cell_v:g} V at {i_raw:.1f} A.")
                    labels += 1
                st.full_at_ms, st.ah_since_full = None, None

        st.last_ts_ms = next_last_ts
        st.last_current_a = i
        st.last_raw_current_a = i_raw
        st.last_group_sum_v = group_sum
        prev_meta = cur_meta

        while efc_of(st) >= st.windows_closed + 1:
            _close_window(db, st, ts, ir_list)
            ir_list = []
            closed += 1
    st.window_ir_json = json.dumps(ir_list)
    return {"observations": closed, "labels": labels}, prev_meta


def update(db: Session, max_rows: Optional[int] = None) -> Dict[str, int]:
    """Processes stored hardware rows not seen yet. Safe to call from any thread."""
    cell_cols, _ = _probe_columns()
    cols = ["id", "ts_ms", "device_id", "sequence", "uptime_ms", "pack_voltage", "pack_current", "cell_voltages_json", "bms_json", *cell_cols]
    placeholders = ", ".join(f":s{k}" for k in range(len(HARDWARE_SOURCES)))
    sql = text(
        f"SELECT {', '.join(cols)} FROM telemetry_records WHERE id > :after AND ts_ms IS NOT NULL "
        f"AND source IN ({placeholders}) ORDER BY id LIMIT :n"
    )
    prev_sql = text(
        f"SELECT device_id, sequence, uptime_ms FROM telemetry_records WHERE id = :rid AND source IN ({placeholders})"
    )
    params = {f"s{k}": s for k, s in enumerate(HARDWARE_SOURCES)}
    totals = {"rows": 0, "observations": 0, "labels": 0}
    with _lock:
        st = _state(db)
        prev_meta: Optional[Tuple[Optional[str], Optional[int], Optional[int]]] = None
        if st.last_record_id:
            prow = db.execute(prev_sql, {**params, "rid": st.last_record_id}).first()
            if prow is not None:
                prev_meta = (prow[0], prow[1], prow[2])
        while True:
            st = _state(db)
            rows = db.execute(sql, {**params, "after": st.last_record_id, "n": BATCH_ROWS}).all()
            if not rows:
                break
            done, prev_meta = _process(db, st, rows, cell_cols, prev_meta=prev_meta)
            st.updated_at = utc_now_iso()
            db.commit()
            totals["rows"] += len(rows)
            totals["observations"] += done["observations"]
            totals["labels"] += done["labels"]
            if len(rows) < BATCH_ROWS or (max_rows is not None and totals["rows"] >= max_rows):
                break
        db.commit()
    return totals


def full_charge_state(db: Session) -> Optional[float]:
    """Discharge Ah since the last detected full charge, or None when no clean full charge is known."""
    with _lock:
        update(db)
        st = _state(db)
        return None if st.full_at_ms is None else float(st.ah_since_full or 0.0)


# ---------------------------------------------------------------------- reading
def observation_dict(o: PackCycleObservationORM) -> Dict[str, Any]:
    return {
        "window": o.window,
        "cycle": o.cycle,
        "efc": o.efc,
        "bms_cycles": o.bms_cycles,
        "cycles_while_unmonitored": o.cycles_while_unmonitored,
        "started_at": iso_from_ms(o.started_ms) if o.started_ms is not None else None,
        "ended_at": iso_from_ms(o.ended_ms),
        "ir_ohm": o.ir_ohm,
        "ir_steps": o.ir_steps,
        "tavg_c": o.tavg,
        "tmax_c": o.tmax,
        "avg_dod_pct": o.avg_dod_pct,
        "dod_excursions": o.dod_excursions,
        "rest_imbalance_mv": o.rest_imbalance_mv,
        "rest_imbalance_samples": o.rest_imbalance_n,
        "model_input": model_input(o),
        "skip_reason": skip_reason(o),
    }


def skip_reason(o: PackCycleObservationORM) -> Optional[str]:
    if o.ir_ohm is None:
        return o.ir_note or NO_STEP_NOTE.format(a=settings.usage.observation_min_load_step_a)
    if o.tavg is None or o.tmax is None:
        return "No BMS probe temperature while current flowed in this window: not used by the model."
    return None


def model_input(o: PackCycleObservationORM) -> bool:
    return skip_reason(o) is None


def label_dict(label: CapacityLabelORM) -> Dict[str, Any]:
    ref = label.reference_capacity_ah
    return {
        "id": label.id,
        "kind": label.kind,
        "at": iso_from_ms(label.at_ms),
        "capacity_ah": label.capacity_ah,
        "reference_capacity_ah": ref,
        "soh_pct": round(label.capacity_ah / ref * 100.0, 2) if ref else None,
        "efc": label.efc,
        "cycle": label.cycle,
        "full_at": iso_from_ms(label.full_at_ms) if label.full_at_ms is not None else None,
        "end_min_cell_v": label.end_min_cell_v,
        "end_current_a": label.end_current_a,
        "test_id": label.test_id,
        "note": label.note,
    }


def observations(db: Session) -> List[PackCycleObservationORM]:
    return list(db.query(PackCycleObservationORM).filter(PackCycleObservationORM.pack_id == settings.battery.pack_id)
                .order_by(PackCycleObservationORM.window).all())


def latest_label(db: Session) -> Optional[CapacityLabelORM]:
    return (db.query(CapacityLabelORM).filter(CapacityLabelORM.pack_id == settings.battery.pack_id)
            .order_by(desc(CapacityLabelORM.at_ms), desc(CapacityLabelORM.id)).first())


def usage_status(db: Session, *, refresh: bool = True, limit: int = 50) -> Dict[str, Any]:
    """Everything the Health page shows about how the pack has been used."""
    if refresh:
        update(db)
    with _lock:
        st = db.get(PackUsageORM, settings.battery.pack_id)
        obs = observations(db)
        labels = (db.query(CapacityLabelORM).filter(CapacityLabelORM.pack_id == settings.battery.pack_id)
                  .order_by(desc(CapacityLabelORM.at_ms), desc(CapacityLabelORM.id)).limit(limit).all())
        label_count = db.query(func.count(CapacityLabelORM.id)).filter(
            CapacityLabelORM.pack_id == settings.battery.pack_id).scalar() or 0
    nominal = settings.battery.pack_nominal_capacity_ah
    usage = settings.usage
    rules = {
        "current_dead_band_a": usage.current_dead_band_a,
        "observation_min_load_step_a": usage.observation_min_load_step_a,
        "label_full_pack_v": usage.label_full_pack_v,
        "label_end_cell_v": usage.label_end_cell_v,
        "manual_test_end_cell_v": usage.manual_test_end_cell_v,
        "taper_current_a": settings.charger.taper_stop_current_a,
        "raw_retention_days": settings.runtime.raw_retention_days,
    }
    used = [o for o in obs if model_input(o)]
    base = {
        "pack_id": settings.battery.pack_id,
        "nominal_capacity_ah": nominal,
        "sources": list(HARDWARE_SOURCES),
        "rules": rules,
        "observations": {
            "count": len(obs),
            "model_inputs": len(used),
            "skipped": len(obs) - len(used),
            "last_at": iso_from_ms(obs[-1].ended_ms) if obs else None,
            "items": [observation_dict(o) for o in obs[-limit:]],
        },
        "labels": {
            "count": int(label_count),
            "latest": label_dict(labels[0]) if labels else None,
            "items": [label_dict(lb) for lb in labels],
        },
    }
    if st is None or st.first_ts_ms is None:
        return {**base, "tracking": False, "efc": None, "discharge_ah": None, "charge_ah": None, "bms_cycles": None,
                "bms_cycles_first_seen": None, "cycle_number": None, "cycles_while_unmonitored": False,
                "unmonitored_cycles": None, "monitoring_since": None, "last_sample_at": None,
                "window": None, "full_charge": None,
                "note": "No hardware telemetry stored yet: equivalent full cycles start with the first hardware sample."}
    efc = efc_of(st)
    unmonitored = st.bms_cycles is not None and st.bms_cycles > efc
    return {
        **base,
        "tracking": True,
        "efc": round(efc, 4),
        "discharge_ah": round(st.discharge_ah, 4),
        "charge_ah": round(st.charge_ah, 4),
        "bms_cycles": st.bms_cycles,
        "bms_cycles_first_seen": st.bms_cycles_first,
        "cycle_number": round(cycle_number(efc, st.bms_cycles), 3),
        "cycles_while_unmonitored": unmonitored,
        "unmonitored_cycles": round(st.bms_cycles - efc, 3) if unmonitored else None,
        "monitoring_since": iso_from_ms(st.first_ts_ms),
        "last_sample_at": iso_from_ms(st.last_ts_ms) if st.last_ts_ms is not None else None,
        "window": {
            "next": st.windows_closed + 1,
            "progress_efc": round(efc - st.windows_closed, 4),
            "started_at": iso_from_ms(st.window_started_ms) if st.window_started_ms is not None else None,
            "load_steps": len(json.loads(st.window_ir_json or "[]")),
            "rest_imbalance_mv": (round(st.window_rest_imb_sum / st.window_rest_imb_n, 1)
                                  if st.window_rest_imb_n else None),
        },
        "full_charge": (
            {"at": iso_from_ms(st.full_at_ms), "ah_since": round(st.ah_since_full or 0.0, 4)}
            if st.full_at_ms is not None else None
        ),
        "note": None,
    }
