"""
Capacity tests (PRD FR-16), run and judged by the backend only.

Flow
  start  -> RUNNING; the backend sends "LOAD ON <id>" to the ESP32 over the serial bridge.
  sample -> Ah and Wh integrated from the measured current and voltage (never typed in),
            start / end voltage, duration and mean cell temperature tracked.
  stop   -> COMPLETED when the pack reaches the cut-off (pack <= 10.0 V or lowest cell
            <= 2.5 V, from shared/hardware.json). ABORTED on any critical alert other than
            under-voltage, on a lost link, on an operator stop, or if the backend restarts.
            Every stop sends "LOAD OFF".

A build without load switching (``load_bank.fitted`` false in shared/hardware.json) cannot
run a LOAD_BANK test: start is refused with that reason, and nothing is sent to the ESP32.

MANUAL tests (``manual=True``) need no load switching: no LOAD ON is sent; the operator
connects a resistor load. The test ends COMPLETED when the lowest group reaches
usage_tracking.manual_test_end_cell_v (2.9 V) or the BMS switches discharge off. The measured
capacity is the Ah from the last detected full charge (app/services/pack_usage.py): Ah already
discharged since that full charge when the test started, plus the Ah of the test. With no
full charge detected the Ah is stored but no capacity or SoH is taken.

Currents inside usage_tracking.current_dead_band_a count as 0 A in the integration.

Under-voltage rules are excluded from the abort list on purpose: the critical under-voltage
level (2.60 V per cell) lies above the 2.5 V cut-off, so a full discharge always crosses it
before the end point. The DALY BMS still protects the pack on its own.
"""
from __future__ import annotations

import json
import threading
import uuid
from dataclasses import dataclass, field
from typing import Callable, Dict, Iterable, List, Optional, Tuple

from sqlalchemy import desc
from sqlalchemy.orm import Session

from app.config import settings
from app.telemetry.polarity import split_trapezoid
from app.database.models import CapacityTestRunORM
from app.diagnostics.alert_rules import BMS_SOC, CELL_UNDER_VOLTAGE, PACK_UNDER_VOLTAGE
from app.utils.clock import BackendClock, iso_from_ms
from app.utils.logging_config import emit_log

STATUS_RUNNING = "RUNNING"
STATUS_COMPLETED = "COMPLETED"
STATUS_ABORTED = "ABORTED"

# Rules whose CRITICAL level does not abort a test (see module docstring): the end of a
# discharge test is meant to take the cells, the pack and the BMS SOC low.
NON_ABORTING_CRITICAL_RULES = frozenset({CELL_UNDER_VOLTAGE, PACK_UNDER_VOLTAGE, BMS_SOC})
# Samples further apart than this are not integrated (the link-loss abort handles gaps).
MAX_INTEGRATION_GAP_S = 10.0
CHECKPOINT_EVERY_S = 30.0
# Stored V-vs-Ah curve: at most this many points per finished test.
STORED_CURVE_POINTS = 600


class CapacityTestError(RuntimeError):
    """Start or stop refused; the message says why (shown to the operator)."""

    def __init__(self, message: str, status_code: int = 409) -> None:
        super().__init__(message)
        self.status_code = status_code


# Start is refused with this reason when shared/hardware.json has load_bank.fitted = false.
# Ah of charge tolerated during a discharge capacity test (current noise) before it is invalid.
CHARGE_DURING_TEST_LIMIT_AH = 0.01
LOAD_BANK_NOT_FITTED = "Load bank not fitted in this build - capacity tests need a controlled discharge"

# Firmware failsafes that mark the normal end of a discharge (firmware/esp32 lib/bv_core/load_safety).
FIRMWARE_CUTOFF_REASONS = frozenset({"GROUP_CUTOFF", "PACK_CUTOFF"})
UNDER_VOLTAGE_BMS_FLAGS = frozenset({"CELL_UV_L1", "CELL_UV_L2", "PACK_UV_L1", "PACK_UV_L2"})


def _is_under_voltage_bms_flag(flag: str) -> bool:
    up = flag.upper()
    return up in UNDER_VOLTAGE_BMS_FLAGS or "_UV_" in up or "UNDER_V" in up

# A test measures the full capacity only if it starts full; otherwise no SoH is taken. Same
# value as FULL_SOC_PCT in src/services/capacityTest.ts (the DEMO runner and the test bay).
FULL_START_SOC_PCT = 98.0


KIND_LOAD_BANK = "LOAD_BANK"
KIND_MANUAL = "MANUAL"


def measured_capacity(kind: str, status: str, ah: Optional[float], start_soc_pct: Optional[float],
                      ah_before_start: Optional[float], telemetry_valid: bool = True) -> Optional[float]:
    """Capacity from full, or None. LOAD_BANK: a completed test that started full (or whose start
    SoC is unknown). MANUAL: a completed test after a detected full charge. Always None when
    unmonitored gaps or missing-current intervals invalidated the integration."""
    if status != STATUS_COMPLETED or ah is None or not telemetry_valid:
        return None
    if kind == KIND_MANUAL:
        return None if ah_before_start is None else round(ah_before_start + ah, 4)
    if start_soc_pct is not None and start_soc_pct < FULL_START_SOC_PCT:
        return None
    return round(ah, 4)


def soh_of(status: str, ah: Optional[float], reference_ah: Optional[float], start_soc_pct: Optional[float],
           kind: str = KIND_LOAD_BANK, ah_before_start: Optional[float] = None,
           telemetry_valid: bool = True) -> Optional[float]:
    """SoH = measured capacity / reference, only when the capacity is measured from full."""
    capacity = measured_capacity(kind, status, ah, start_soc_pct, ah_before_start, telemetry_valid=telemetry_valid)
    if capacity is None or not reference_ah:
        return None
    return round(capacity / reference_ah * 100.0, 2)


@dataclass
class _Run:
    test_id: str
    started_ms: int
    reference_capacity_ah: float
    data_source: Optional[str]
    load_commanded: bool
    notes: str
    start_voltage: Optional[float] = None
    end_voltage: Optional[float] = None
    min_cell_voltage: Optional[float] = None
    ah: float = 0.0  # discharged Ah (positive magnitude)
    wh: float = 0.0  # discharged Wh (positive magnitude)
    last_gap_uptime_s: Optional[float] = None
    charge_ah: float = 0.0  # Ah charged during the test (invalidates it above CHARGE_DURING_TEST_LIMIT_AH)
    last_ts_ms: Optional[int] = None
    last_current: Optional[float] = None
    last_voltage: Optional[float] = None
    temp_sum: float = 0.0
    temp_n: int = 0
    samples: int = 0
    last_checkpoint_ms: int = 0
    curve: List[Dict[str, float]] = field(default_factory=list)
    cycles_at_start: Optional[float] = None
    bms_cycles_at_start: Optional[int] = None
    start_soc_pct: Optional[float] = None
    kind: str = KIND_LOAD_BANK
    ah_before_start: Optional[float] = None
    last_lowest: Optional[float] = None
    last_device_id: Optional[str] = None
    last_sequence: Optional[int] = None
    last_uptime_ms: Optional[int] = None
    integrated_duration_s: float = 0.0
    unintegrated_s: float = 0.0
    telemetry_gap_invalid: bool = False


def downsample_curve(curve: List[Dict[str, float]], limit: int = STORED_CURVE_POINTS) -> List[List[float]]:
    """Evenly thins the curve to <= limit points, always keeping the first and last."""
    if len(curve) <= limit:
        return [[p["ah"], p["v"]] for p in curve]
    step = (len(curve) - 1) / (limit - 1)
    return [[curve[round(k * step)]["ah"], curve[round(k * step)]["v"]] for k in range(limit)]


def _parse_curve(raw: Optional[str]) -> List[Dict[str, float]]:
    if not raw:
        return []
    try:
        return [{"ah": float(a), "v": float(v)} for a, v in json.loads(raw)]
    except (ValueError, TypeError):
        return []


@dataclass
class Sample:
    ts_ms: int
    pack_voltage: Optional[float]
    pack_current: Optional[float]
    group_voltages: Optional[List[Optional[float]]]
    cell_temps: List[float]
    critical_rule_ids: List[str]
    source: str
    # DALY discharge MOSFET (False = the BMS has switched discharge off); None when not reported.
    dsg_mos: Optional[bool] = None
    device_id: Optional[str] = None
    sequence: Optional[int] = None
    uptime_ms: Optional[int] = None
    bms_protection_flags: Tuple[str, ...] = ()
    bms_fault_code: Optional[int] = None


class CapacityTestService:
    def __init__(
        self,
        session_factory: Callable[[], Session],
        clock: BackendClock,
        send_command: Callable[[str], bool],
        bridge_connected: Callable[[], bool],
        load_bank_fitted: Optional[Callable[[], bool]] = None,
    ) -> None:
        self._session_factory = session_factory
        self._clock = clock
        self._send_command = send_command
        self._bridge_connected = bridge_connected
        # Read at every start, so the answer follows shared/hardware.json (and tests can switch it).
        self._load_bank_fitted = load_bank_fitted or (lambda: settings.hardware.load_bank_fitted)
        self._lock = threading.RLock()
        self._run: Optional[_Run] = None
        # Listeners get a summary dict whenever a test starts, progresses or ends.
        self.listeners: List[Callable[[Dict[str, object]], None]] = []

    # ------------------------------------------------------------- helpers
    @property
    def running_id(self) -> Optional[str]:
        with self._lock:
            return self._run.test_id if self._run else None

    def _notify(self, payload: Dict[str, object]) -> None:
        for listener in list(self.listeners):
            try:
                listener(payload)
            except Exception:  # noqa: BLE001 - a listener must never break the test
                pass

    def _summary(self, run: _Run, status: str, ended_ms: Optional[int], reason: Optional[str]) -> Dict[str, object]:
        wall_duration_s = ((run.last_ts_ms or run.started_ms) - run.started_ms) / 1000.0
        duration_s = max(wall_duration_s, run.integrated_duration_s) if run.integrated_duration_s > 0 else max(0.0, wall_duration_s)
        telemetry_valid = not run.telemetry_gap_invalid
        soh = soh_of(
            status, run.ah, run.reference_capacity_ah, run.start_soc_pct,
            run.kind, run.ah_before_start, telemetry_valid=telemetry_valid,
        )
        return {
            "test_id": run.test_id,
            "pack_id": settings.battery.pack_id,
            "status": status,
            "started_at": iso_from_ms(run.started_ms),
            "ended_at": iso_from_ms(ended_ms) if ended_ms is not None else None,
            "stop_reason": reason,
            "start_voltage": run.start_voltage,
            "end_voltage": run.end_voltage,
            "min_cell_voltage": run.min_cell_voltage,
            "ah_integrated": round(run.ah, 4),
            "wh_integrated": round(run.wh, 3),
            "duration_s": round(duration_s, 1),
            "mean_temp_c": round(run.temp_sum / run.temp_n, 2) if run.temp_n else None,
            "sample_count": run.samples,
            "reference_capacity_ah": run.reference_capacity_ah,
            "soh_pct": soh,
            "data_source": run.data_source,
            "load_commanded": run.load_commanded,
            "notes": run.notes,
            "cycles_at_start": run.cycles_at_start,
            "start_soc_pct": run.start_soc_pct,
            "bms_cycles_at_start": run.bms_cycles_at_start,
            "kind": run.kind,
            "ah_before_start": None if run.ah_before_start is None else round(run.ah_before_start, 4),
            "measured_capacity_ah": measured_capacity(
                run.kind, status, run.ah, run.start_soc_pct, run.ah_before_start, telemetry_valid=telemetry_valid
            ),
        }

    def _write(self, summary: Dict[str, object], create: bool = False, curve: Optional[List[Dict[str, float]]] = None,
               label: Optional[Dict[str, object]] = None) -> None:
        db = self._session_factory()
        try:
            row = None if create else db.get(CapacityTestRunORM, summary["test_id"])
            if row is None:
                row = CapacityTestRunORM(test_id=summary["test_id"])
                db.add(row)
            for key in (
                "pack_id", "status", "started_at", "ended_at", "stop_reason", "start_voltage",
                "end_voltage", "min_cell_voltage", "ah_integrated", "wh_integrated", "duration_s",
                "mean_temp_c", "sample_count", "reference_capacity_ah", "data_source",
                "load_commanded", "notes", "cycles_at_start", "bms_cycles_at_start", "start_soc_pct",
                "kind", "ah_before_start", "measured_capacity_ah",
            ):
                setattr(row, key, summary[key])
            if curve is not None:
                row.curve_json = json.dumps(downsample_curve(curve))
            if label is not None and summary["measured_capacity_ah"] is not None:
                from app.services import pack_usage

                # Flush updated test bounds (started_at / ended_at / status) so pack_usage._capacity_test_at
                # sees this test even with autoflush=False, then close any crossed EFC window first.
                db.flush()
                pack_usage.update(db)
                pack_usage.add_label(
                    db, pack_usage.LABEL_MANUAL if summary["kind"] == KIND_MANUAL else pack_usage.LABEL_LOAD_BANK,
                    label["at_ms"], float(summary["measured_capacity_ah"]), end_min_cell_v=summary["min_cell_voltage"],
                    end_current_a=label.get("current_a"), test_id=str(summary["test_id"]), note=str(summary["stop_reason"] or ""),
                )
            db.commit()
        finally:
            db.close()

    # --------------------------------------------------------------- start
    def start(
        self,
        reference_capacity_ah: float,
        notes: str,
        link_connected: bool,
        active_source: Optional[str],
        latest_voltage: Optional[float],
        active_critical_rule_ids: Iterable[str],
        cycles_at_start: Optional[float] = None,
        bms_cycles_at_start: Optional[int] = None,
        start_soc_pct: Optional[float] = None,
        manual: bool = False,
        ah_before_start: Optional[float] = None,
    ) -> Dict[str, object]:
        with self._lock:
            if self._run is not None:
                raise CapacityTestError(f"Capacity test {self._run.test_id} is already running.")
            if not manual and not self._load_bank_fitted():
                raise CapacityTestError(LOAD_BANK_NOT_FITTED)
            if not link_connected:
                raise CapacityTestError("No live telemetry from the ESP32: the test needs a working link.")
            blocking = [r for r in active_critical_rule_ids if r not in NON_ABORTING_CRITICAL_RULES]
            if blocking:
                raise CapacityTestError(f"Critical alert active ({', '.join(sorted(blocking))}): clear it first.")
            bridge = self._bridge_connected() and not manual
            if not manual and not bridge and active_source != "SIMULATION":
                raise CapacityTestError(
                    "The load bank can only be switched over the USB serial bridge, which is not connected."
                )
            now_ms = self._clock.now_ms()
            test_id = f"CAP-{self._clock.now().strftime('%Y%m%d-%H%M%S')}-{uuid.uuid4().hex[:6]}"
            run = _Run(
                test_id=test_id,
                started_ms=now_ms,
                reference_capacity_ah=float(reference_capacity_ah),
                data_source=active_source,
                load_commanded=False,
                notes=notes,
                start_voltage=latest_voltage,
                end_voltage=latest_voltage,
                last_checkpoint_ms=now_ms,
                cycles_at_start=cycles_at_start,
                bms_cycles_at_start=bms_cycles_at_start,
                start_soc_pct=None if start_soc_pct is None else round(float(start_soc_pct), 1),
                kind=KIND_MANUAL if manual else KIND_LOAD_BANK,
                ah_before_start=None if ah_before_start is None else float(ah_before_start),
            )
            if bridge:
                if not self._send_command(f"LOAD ON {test_id}"):
                    raise CapacityTestError("Could not send LOAD ON to the ESP32.", status_code=503)
                run.load_commanded = True
            self._run = run
            summary = self._summary(run, STATUS_RUNNING, None, None)
            try:
                self._write(summary, create=True)
            except Exception:
                self._run = None
                if run.load_commanded:
                    self._send_command("LOAD OFF")
                raise
        emit_log("CAPACITY_TEST", f"Started {test_id} ({run.kind}, load commanded: {run.load_commanded})")
        self._notify(summary)
        return summary

    # ---------------------------------------------------------------- stop
    def _finish(self, status: str, reason: str) -> Optional[Dict[str, object]]:
        with self._lock:
            run = self._run
            if run is None:
                return None
            self._run = None
            ended_ms = run.last_ts_ms or self._clock.now_ms()
            if status == STATUS_COMPLETED and run.charge_ah > CHARGE_DURING_TEST_LIMIT_AH:
                reason = (
                    f"{reason} · {run.charge_ah:.3f} Ah was charged during the test, "
                    "so no capacity or SoH is taken"
                )
            elif status == STATUS_COMPLETED and run.telemetry_gap_invalid:
                reason = (
                    f"{reason} · incomplete telemetry ({run.unintegrated_s:.0f} s gap/missing current during test), "
                    "so no capacity or SoH is taken"
                )
            elif status == STATUS_COMPLETED and run.kind == KIND_MANUAL and run.ah_before_start is None:
                reason = f"{reason} · no full charge was detected before the test, so no capacity or SoH is taken"
            elif (status == STATUS_COMPLETED and run.kind != KIND_MANUAL and run.start_soc_pct is not None
                  and run.start_soc_pct < FULL_START_SOC_PCT):
                reason = (
                    f"{reason} · started at {run.start_soc_pct:.0f} % SoC, so this is not the full capacity "
                    "and no SoH is taken"
                )
            if run.load_commanded:
                self._send_command("LOAD OFF")
            summary = self._summary(run, status, ended_ms, reason)
            label = {"at_ms": ended_ms, "current_a": run.last_current} if status == STATUS_COMPLETED else None
            try:
                self._write(summary, curve=run.curve, label=label)
            except Exception as exc:  # noqa: BLE001
                emit_log("CAPACITY_TEST", f"Could not store result of {run.test_id}: {exc}", level="ERROR")
        emit_log("CAPACITY_TEST", f"{run.test_id} {status}: {reason} ({summary['ah_integrated']} Ah)")
        self._notify(summary)
        return summary

    def stop(self, test_id: str, reason: str = "Stopped by operator") -> Dict[str, object]:
        with self._lock:
            if self._run is None or self._run.test_id != test_id:
                raise CapacityTestError(f"Capacity test {test_id} is not running.", status_code=404)
        result = self._finish(STATUS_ABORTED, reason)
        assert result is not None
        return result

    def abort_running(self, reason: str) -> Optional[Dict[str, object]]:
        return self._finish(STATUS_ABORTED, reason)

    # -------------------------------------------------------------- samples
    def on_sample(self, sample: Sample) -> Optional[Dict[str, object]]:
        """Integrates one accepted packet. Returns the final summary if the test ended."""
        with self._lock:
            run = self._run
            if run is None:
                return None
            v, i = sample.pack_voltage, settings.usage.dead_banded(sample.pack_current)
            prev_meta = (run.last_device_id, run.last_sequence, run.last_uptime_ms) if run.last_ts_ms is not None else None
            cur_meta = (sample.device_id, sample.sequence, sample.uptime_ms)
            dt_s: Optional[float] = None
            is_reboot = False
            if run.last_ts_ms is not None:
                raw_dt_s = (sample.ts_ms - run.last_ts_ms) / 1000.0
                du_ms: Optional[int] = None
                is_seq_step = False
                if prev_meta is not None and prev_meta[0] is not None and prev_meta[0] == cur_meta[0]:
                    if prev_meta[2] is not None and cur_meta[2] is not None:
                        du_ms = int(cur_meta[2]) - int(prev_meta[2])
                        if du_ms < 0:
                            is_reboot = True
                    if prev_meta[1] is not None and cur_meta[1] is not None:
                        if int(cur_meta[1]) <= int(prev_meta[1]):
                            is_reboot = True
                        elif int(cur_meta[1]) == int(prev_meta[1]) + 1:
                            is_seq_step = True
                if (
                    not is_reboot
                    and is_seq_step
                    and du_ms is not None
                    and 0 < du_ms <= MAX_INTEGRATION_GAP_S * 1000
                    and (raw_dt_s <= 0 or raw_dt_s > MAX_INTEGRATION_GAP_S)
                ):
                    dt_s = du_ms / 1000.0
                elif (not is_reboot and 0 < raw_dt_s <= MAX_INTEGRATION_GAP_S
                      and not (du_ms is not None and du_ms > MAX_INTEGRATION_GAP_S * 1000)):
                    # (an uptime gap over the limit is a gap even when the wall clock says otherwise)
                    dt_s = raw_dt_s
                run.last_gap_uptime_s = du_ms / 1000.0 if du_ms is not None and du_ms > 0 else None

            if dt_s is not None and 0 < dt_s <= MAX_INTEGRATION_GAP_S and i is not None and run.last_current is not None:
                # Canonical current (+ = charge): only the discharge part counts, as a positive
                # magnitude. Charge during a test breaks "discharged capacity" and invalidates it.
                chg_ah, dsg_ah = split_trapezoid(run.last_current, i, dt_s)
                run.ah += dsg_ah
                run.charge_ah += chg_ah
                if run.charge_ah > CHARGE_DURING_TEST_LIMIT_AH:
                    run.telemetry_gap_invalid = True
                run.integrated_duration_s += dt_s
                if v is not None and run.last_voltage is not None:
                    _, dsg_wh = split_trapezoid(run.last_voltage * run.last_current, v * i, dt_s)
                    run.wh += dsg_wh
            else:
                if dt_s is not None and 0 < dt_s <= MAX_INTEGRATION_GAP_S:
                    run.integrated_duration_s += dt_s
                if run.last_ts_ms is not None and run.samples >= 1:
                    if is_reboot:
                        run.telemetry_gap_invalid = True
                        run.unintegrated_s += MAX_INTEGRATION_GAP_S
                    elif dt_s is None:
                        gap_s = max(0.0, (sample.ts_ms - run.last_ts_ms) / 1000.0, run.last_gap_uptime_s or 0.0)
                        run.unintegrated_s += gap_s if gap_s > 0 else MAX_INTEGRATION_GAP_S
                        if run.unintegrated_s > MAX_INTEGRATION_GAP_S:
                            run.telemetry_gap_invalid = True
                    elif i is None or run.last_current is None:
                        run.unintegrated_s += dt_s
                        if run.unintegrated_s > MAX_INTEGRATION_GAP_S:
                            run.telemetry_gap_invalid = True

            if run.samples == 0 and sample.ts_ms < run.started_ms:
                run.started_ms = sample.ts_ms
            if (
                run.last_ts_ms is None
                or sample.ts_ms >= run.last_ts_ms
                or (dt_s is not None)
                or is_reboot
            ):
                run.last_ts_ms = sample.ts_ms
            run.last_device_id = sample.device_id
            run.last_sequence = sample.sequence
            run.last_uptime_ms = sample.uptime_ms
            if i is not None:
                run.last_current = i
            if v is not None:
                run.last_voltage = v
                run.end_voltage = v
                if run.start_voltage is None:
                    run.start_voltage = v
            groups = [g for g in (sample.group_voltages or []) if g is not None]
            lowest = min(groups) if groups and len(groups) == settings.battery.series_groups else None
            if lowest is not None:
                run.min_cell_voltage = lowest if run.min_cell_voltage is None else min(run.min_cell_voltage, lowest)
            if sample.cell_temps:
                run.temp_sum += sum(sample.cell_temps) / len(sample.cell_temps)
                run.temp_n += 1
            run.samples += 1
            if len(run.curve) < 20000 and v is not None:
                run.curve.append({"ah": round(run.ah, 4), "v": v})

            critical = [r for r in sample.critical_rule_ids if r not in NON_ABORTING_CRITICAL_RULES]
            abnormal_flags = [f for f in sample.bms_protection_flags if f and not _is_under_voltage_bms_flag(f)]
            overtemp = (
                bool(sample.cell_temps)
                and max(sample.cell_temps) >= settings.thresholds.cell_over_temperature_c.critical
            )
            pack_cut = settings.battery.pack_cutoff_voltage_v
            cell_cut = settings.battery.cell_cutoff_voltage_v
            if run.kind == KIND_MANUAL:
                cell_cut = max(cell_cut, settings.usage.manual_test_end_cell_v)
            reached_pack = v is not None and v <= pack_cut
            reached_cell = lowest is not None and lowest <= cell_cut
            bms_cut = run.kind == KIND_MANUAL and sample.dsg_mos is False
            bms_abnormal_cut = bms_cut and (bool(abnormal_flags) or bool(sample.bms_fault_code))
            checkpoint = sample.ts_ms - run.last_checkpoint_ms >= CHECKPOINT_EVERY_S * 1000
            if checkpoint:
                run.last_checkpoint_ms = sample.ts_ms
            progress = None if (critical or bms_abnormal_cut or reached_pack or reached_cell or bms_cut) else self._summary(run, STATUS_RUNNING, None, None)

        if critical:
            return self._finish(STATUS_ABORTED, f"Critical alert: {', '.join(sorted(set(critical)))}")
        if bms_abnormal_cut:
            detail = ", ".join(abnormal_flags) if abnormal_flags else f"fault code {sample.bms_fault_code}"
            return self._finish(
                STATUS_ABORTED,
                f"Abnormal BMS protection shutdown ({detail}): test invalidated",
            )
        if overtemp and (reached_pack or reached_cell or bms_cut):
            return self._finish(
                STATUS_ABORTED,
                f"Overtemperature protection threshold reached ({max(sample.cell_temps):.1f} °C)",
            )
        if bms_cut and not (reached_pack or reached_cell):
            return self._finish(STATUS_COMPLETED, "Cut-off reached (the BMS switched discharge off)")
        if reached_pack or reached_cell:
            what = f"pack {v:.2f} V <= {pack_cut:.1f} V" if reached_pack else f"lowest cell {lowest:.3f} V <= {cell_cut:.2f} V"
            return self._finish(STATUS_COMPLETED, f"Cut-off reached ({what})")
        if progress is not None:
            if checkpoint:
                try:
                    self._write(progress)
                except Exception:  # noqa: BLE001 - the final write will retry
                    pass
            self._notify(progress)
        return None

    def check_link(self, link_lost: bool) -> Optional[Dict[str, object]]:
        if link_lost and self.running_id is not None:
            return self._finish(
                STATUS_ABORTED,
                f"Link lost: no telemetry for more than {settings.thresholds.pi_link_lost_seconds:.0f} s",
            )
        return None

    def on_device_message(self, message: Dict[str, object]) -> Optional[Dict[str, object]]:
        """Firmware messages that end a test: LOAD ON refused, or the load forced off by a firmware
        failsafe. A failsafe flagged "cutoff" (GROUP_CUTOFF / PACK_CUTOFF) is the normal end of a
        full discharge, so the test is COMPLETED; every other reason ABORTS it."""
        running = self.running_id
        if running is None:
            return None
        if str(message.get("id") or running) != running:
            return None
        kind = message.get("type")
        if kind == "ack" and message.get("cmd") == "LOAD_ON" and message.get("ok") is False:
            return self._finish(STATUS_ABORTED, f"ESP32 refused LOAD ON: {message.get('reason', 'no reason given')}")
        if kind == "event" and message.get("event") == "LOAD_FORCED_OFF":
            reason = message.get("reason", "no reason given")
            if message.get("cutoff") is True and reason in FIRMWARE_CUTOFF_REASONS:
                return self._finish(STATUS_COMPLETED, f"Cut-off reached (ESP32 failsafe {reason})")
            return self._finish(STATUS_ABORTED, f"ESP32 switched the load off: {reason}")
        return None

    # ---------------------------------------------------------------- read
    def current(self) -> Optional[Dict[str, object]]:
        with self._lock:
            if self._run is None:
                return None
            summary = self._summary(self._run, STATUS_RUNNING, None, None)
            summary["curve"] = list(self._run.curve[-2000:])
            return summary

    def recover_on_startup(self) -> int:
        """Marks runs left RUNNING by a previous process ABORTED (the load state is unknown)."""
        db = self._session_factory()
        try:
            rows = db.query(CapacityTestRunORM).filter(CapacityTestRunORM.status == STATUS_RUNNING).all()
            for row in rows:
                row.status = STATUS_ABORTED
                row.stop_reason = "Backend restarted while the test was running"
                row.ended_at = row.ended_at or self._clock.now().isoformat()
            db.commit()
            return len(rows)
        finally:
            db.close()

    @staticmethod
    def _row_summary(r: CapacityTestRunORM) -> Dict[str, object]:
        kind = r.kind or KIND_LOAD_BANK
        telemetry_valid = (
            "incomplete telemetry" not in (r.stop_reason or "")
            if r.status != STATUS_COMPLETED
            else (r.measured_capacity_ah is not None or (
                (kind == KIND_MANUAL and r.ah_before_start is None)
                or (kind != KIND_MANUAL and r.start_soc_pct is not None and r.start_soc_pct < FULL_START_SOC_PCT)
            ))
        )
        soh = soh_of(
            r.status, r.ah_integrated, r.reference_capacity_ah, r.start_soc_pct, kind, r.ah_before_start,
            telemetry_valid=telemetry_valid,
        )
        return {
            "test_id": r.test_id,
            "pack_id": r.pack_id,
            "status": r.status,
            "started_at": r.started_at,
            "ended_at": r.ended_at,
            "stop_reason": r.stop_reason,
            "start_voltage": r.start_voltage,
            "end_voltage": r.end_voltage,
            "min_cell_voltage": r.min_cell_voltage,
            "ah_integrated": r.ah_integrated,
            "wh_integrated": r.wh_integrated,
            "duration_s": r.duration_s,
            "mean_temp_c": r.mean_temp_c,
            "sample_count": r.sample_count,
            "reference_capacity_ah": r.reference_capacity_ah,
            "soh_pct": soh,
            "data_source": r.data_source,
            "load_commanded": r.load_commanded,
            "notes": r.notes,
            "cycles_at_start": r.cycles_at_start,
            "bms_cycles_at_start": r.bms_cycles_at_start,
            "start_soc_pct": r.start_soc_pct,
            "kind": kind,
            "ah_before_start": r.ah_before_start,
            "measured_capacity_ah": measured_capacity(
                kind, r.status, r.ah_integrated, r.start_soc_pct, r.ah_before_start, telemetry_valid=telemetry_valid
            ),
        }

    def list_runs(self, db: Session, limit: int = 100) -> List[Dict[str, object]]:
        rows = db.query(CapacityTestRunORM).order_by(desc(CapacityTestRunORM.started_at)).limit(limit).all()
        return [self._row_summary(r) for r in rows]

    def get_run(self, db: Session, test_id: str) -> Optional[Dict[str, object]]:
        """One test with its V-vs-Ah curve: the live run, or a stored one."""
        live = self.current()
        if live is not None and live["test_id"] == test_id:
            return live
        row = db.get(CapacityTestRunORM, test_id)
        if row is None:
            return None
        return {**self._row_summary(row), "curve": _parse_curve(row.curve_json)}
