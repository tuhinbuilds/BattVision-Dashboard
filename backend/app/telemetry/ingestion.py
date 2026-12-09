"""
Telemetry ingestion: validation results -> SoC -> SQLite -> rules.

- Detects sequence duplicates and gaps per device.
- Stamps ``received_at`` on every packet (backend clock, with the browser time-sync offset).
  When the device timestamp is missing or before 2020 (the ESP32 has no clock), the
  received time is the effective sample time used for SoC integration and ordering.
- Never coerces missing values to 0; power is derived only from valid V and I.
- SoC advances only after the row is committed: a failed insert leaves SoC untouched.
- Diagnostic events are stored on transitions only (a rule starts firing or changes
  severity), with IDs that include the device and a UUID, so devices and reboots never collide.
- Thread-safe: the HTTP route and the serial bridge call it from worker threads.
"""
from __future__ import annotations

import json
import threading
import time
import uuid
from dataclasses import dataclass, field
from datetime import datetime
from typing import Any, Callable, Dict, List, Optional, Tuple

from sqlalchemy.orm import Session

from app.config import settings
from app.database.models import DiagnosticEventORM, TelemetryRecordORM
from app.diagnostics.alert_rules import CRITICAL, WARNING, AlertRuleResult, AlertRuleTracker, HealthInputs, RuleInputs
from app.schemas.telemetry import DataSourceType, TelemetryPacketV1
from app.telemetry.polarity import CANONICAL_CURRENT_CONVENTION, normalize_packet_currents
from app.telemetry.soc_service import CoulombCountingSoCService
from app.utils.clock import MIN_PLAUSIBLE_TIME, BackendClock, epoch_ms, parse_iso_utc
from app.utils.logging_config import emit_log


class IngestionError(RuntimeError):
    """The packet was valid but could not be stored (e.g. database error)."""


@dataclass
class IngestionResult:
    accepted: bool
    duplicate: bool
    sequence_gap: int
    validation_warnings: List[str] = field(default_factory=list)
    record_id: Optional[int] = None
    snapshot: Optional[Dict[str, Any]] = None
    # Every rule firing on this packet, and the subset that just started (or changed severity)
    triggered_rules: List[AlertRuleResult] = field(default_factory=list)
    new_alerts: List[AlertRuleResult] = field(default_factory=list)
    effective_ts_ms: Optional[int] = None


def group_voltages_of(packet: TelemetryPacketV1) -> Optional[List[Optional[float]]]:
    return packet.group_voltages if packet.group_voltages is not None else packet.cell_voltages


# Keys of the vibration values in the packet's adc_channels (firmware bv-can-imu-1.2).
VIB_RMS_KEY = "VIB_RMS_G"
VIB_PEAK_KEY = "VIB_PEAK_G"


def vibration_of(packet: TelemetryPacketV1) -> Tuple[Optional[float], Optional[float]]:
    """(RMS, peak) in g from adc_channels, or None where the packet does not carry them."""
    channels = packet.adc_channels or {}
    return channels.get(VIB_RMS_KEY), channels.get(VIB_PEAK_KEY)


def rule_inputs_for(
    packet: Optional[TelemetryPacketV1],
    stream_age_s: Optional[float],
    bms_age_s: Optional[float],
    health: Optional[HealthInputs] = None,
) -> RuleInputs:
    """The alert rules' view of a packet (None = no packet ever received)."""
    health = health or HealthInputs()
    if packet is None:
        return RuleInputs(None, None, None, [], [], {}, (None, None, None), None, False, None, health=health)
    stream_up = stream_age_s is not None and stream_age_s <= settings.thresholds.pi_link_lost_seconds
    if not stream_up:
        # Link lost: the last packet is history, not a reading. Only the link rules are judged;
        # the value rules become NOT_EVALUATED, as on the dashboard, whose values show "--".
        return RuleInputs(packet.source.value, None, None, [], [], {}, (None, None, None), stream_age_s, False, bms_age_s,
                          health=health)
    acc = packet.accelerometer
    bms = packet.bms
    has_bms = bms is not None and bms.has_frame()
    vib_rms, _ = vibration_of(packet)
    return RuleInputs(
        source=packet.source.value,
        pack_voltage=packet.pack_voltage,
        pack_current=packet.pack_current,
        group_voltages=list(group_voltages_of(packet) or []),
        bms_cell_voltages=list(bms.cell_voltages or []) if bms is not None else [],
        temperatures=dict(packet.temperatures),
        accel=(acc.x, acc.y, acc.z),
        stream_age_s=stream_age_s,
        stream_up=True,
        bms_age_s=bms_age_s,
        bms_present=has_bms,
        bms_soc=bms.soc if has_bms else None,
        bms_state=bms.state if has_bms else None,
        chg_mos=bms.chg_mos if has_bms else None,
        dsg_mos=bms.dsg_mos if has_bms else None,
        protection_flags=list(bms.protection_flags) if has_bms else None,
        fault_code=bms.fault_code if has_bms else None,
        vib_rms_g=vib_rms,
        health=health,
    )


def alert_message(r: AlertRuleResult, data_source: str) -> Dict[str, Any]:
    """`diagnostic_alert` WebSocket payload (rule fields plus the legacy event names)."""
    return {
        **r.to_dict(),
        "rule_id": r.id,
        "rule_name": r.name,
        "severity": r.state,
        "source_component": r.target_id,
        "observed_value": r.observed_label,
        "configured_threshold": r.threshold_label,
        "data_source": data_source,
    }


def imbalance_mv_of(groups: Optional[List[Optional[float]]]) -> Optional[float]:
    """max - min of the group voltages, only when every group of the pack has a value."""
    if not groups or len(groups) != settings.battery.series_groups:
        return None
    if any(v is None for v in groups):
        return None
    values = [float(v) for v in groups]  # type: ignore[arg-type]
    return round((max(values) - min(values)) * 1000.0, 1)


class TelemetryIngestionService:
    def __init__(
        self,
        soc_service: CoulombCountingSoCService,
        rules: AlertRuleTracker,
        clock: BackendClock,
    ) -> None:
        self.soc_service = soc_service
        self.rules = rules
        self.clock = clock
        self._lock = threading.RLock()
        self.active_source: Optional[DataSourceType] = None
        self.last_packet: Optional[TelemetryPacketV1] = None
        self.last_snapshot: Optional[Dict[str, Any]] = None
        self.last_received_monotonic: Optional[float] = None
        self.last_received_iso: Optional[str] = None
        self.last_sequence_by_device: Dict[str, int] = {}
        self.last_uptime_by_device: Dict[str, int] = {}
        # (device_id, rule_id) -> WARNING / CRITICAL for rules currently firing
        self.active_rules: Dict[Tuple[str, str], str] = {}
        self.last_bms_frame_monotonic: Optional[float] = None
        # SoH / internal-resistance inputs for the rules, refreshed by the maintenance job
        self.health_inputs: HealthInputs = HealthInputs()
        # Clock of the rules' debounce timers and 2-minute windows (tests replace it).
        self.rule_clock: Callable[[], float] = time.monotonic
        self.accepted_count: int = 0
        self.rejected_count: int = 0
        self.duplicate_count: int = 0
        self.sequence_gap_count: int = 0

    # ------------------------------------------------------------------ status
    def note_rejected(self) -> None:
        with self._lock:
            self.rejected_count += 1

    def freshness_age_seconds(self) -> Optional[float]:
        if self.last_received_monotonic is None:
            return None
        return round(time.monotonic() - self.last_received_monotonic, 2)

    def bms_age_seconds(self) -> Optional[float]:
        if self.last_bms_frame_monotonic is None:
            return None
        return round(time.monotonic() - self.last_bms_frame_monotonic, 2)

    def evaluate_rules_now(self, db: Optional[Session] = None) -> List[AlertRuleResult]:
        """Re-evaluates the rules on the last packet with the current link ages (the time-based
        rules change without a new packet). With a session, rules that start firing are stored."""
        with self._lock:
            packet = self.last_packet
            device = packet.device_id if packet is not None else "NO-DEVICE"
            results, started, nxt = self.rules.preview(
                device, rule_inputs_for(packet, self.freshness_age_seconds(), self.bms_age_seconds(), self.health_inputs),
                self.rule_clock(), new_sample=False)
            if db is not None:
                now_iso = self.clock.now().isoformat()
                for tr in started:
                    db.add(
                        DiagnosticEventORM(
                            event_id=f"EVT-{device}-{tr.id}-{uuid.uuid4().hex}",
                            rule_id=tr.id,
                            severity=tr.state,
                            source_component=tr.target_id,
                            timestamp=now_iso,
                            observed_value=tr.observed_label,
                            configured_threshold=tr.threshold_label,
                            explanation=tr.explanation,
                            data_source=packet.source.value if packet is not None else "UNAVAILABLE",
                            event_state="ACTIVE",
                        )
                    )
                db.commit()
                self.rules.commit(device, results, nxt)
                for key in [k for k in self.active_rules if k[0] == device]:
                    del self.active_rules[key]
                self.active_rules.update({(device, r.id): r.state for r in results if r.state in (WARNING, CRITICAL)})
            return results

    def freshness_state(self) -> str:
        age = self.freshness_age_seconds()
        if age is None:
            return "OFFLINE"
        if age > settings.thresholds.freshness_stale_seconds:
            return "STALE"
        return "LIVE"

    # --------------------------------------------------------------- checks
    def _check_bounds(self, packet: TelemetryPacketV1) -> List[str]:
        warnings: List[str] = []
        bounds = settings.sensor_validation_bounds

        def check(label: str, value: Optional[float], key: str, unit: str) -> None:
            if value is None:
                return
            lo, hi = bounds[key]
            if not (lo <= value <= hi):
                warnings.append(f"{label}={value} outside [{lo}, {hi}] {unit}")

        check("pack_voltage", packet.pack_voltage, "pack_voltage_v", "V")
        check("pack_current", packet.pack_current, "pack_current_a", "A")
        check("current_acs758", packet.current_acs758, "pack_current_a", "A")
        for probe_id, temp_val in packet.temperatures.items():
            check(probe_id, temp_val, "temperature_c", "C")

        groups = group_voltages_of(packet)
        if groups is not None:
            expected = settings.battery.series_groups
            if len(groups) != expected:
                warnings.append(
                    f"group_voltages has {len(groups)} value(s); expected {expected} (G1..G{expected})"
                )
            for idx, cell_v in enumerate(groups):
                check(f"group_voltages[G{idx + 1}]", cell_v, "cell_voltage_v", "V")

        if packet.bms is not None and packet.bms.cell_voltages:
            for idx, cell_v in enumerate(packet.bms.cell_voltages):
                check(f"bms.cell_voltages[{idx + 1}]", cell_v, "cell_voltage_v", "V")

        vib_rms, vib_peak = vibration_of(packet)
        for label, value in ((f"adc_channels.{VIB_RMS_KEY}", vib_rms), (f"adc_channels.{VIB_PEAK_KEY}", vib_peak)):
            check(label, value, "accel_g", "g")
        for label, vector, key, unit in (
            ("accelerometer", packet.accelerometer, "accel_g", "g"),
            ("gyroscope", packet.gyroscope, "gyro_dps", "dps"),
        ):
            for axis in ("x", "y", "z"):
                check(f"{label}.{axis}", getattr(vector, axis), key, unit)
        return warnings

    def _effective_time(self, packet: TelemetryPacketV1, received: datetime) -> Tuple[datetime, Optional[str]]:
        """Device time when it is plausible (>= 2020), otherwise the receive time."""
        if packet.timestamp is None:
            return received, None
        device_ts = parse_iso_utc(packet.timestamp)
        if device_ts < MIN_PLAUSIBLE_TIME:
            return received, packet.timestamp
        return device_ts, packet.timestamp

    # ---------------------------------------------------------------- ingest
    def ingest_packet(
        self, packet: TelemetryPacketV1, db: Session, channel: str = "HTTP"
    ) -> IngestionResult:
        with self._lock:
            return self._ingest_locked(packet, db, channel)

    def _ingest_locked(self, packet: TelemetryPacketV1, db: Session, channel: str) -> IngestionResult:
        prev_seq = self.last_sequence_by_device.get(packet.device_id)
        if prev_seq is not None and packet.sequence == prev_seq:
            self.duplicate_count += 1
            emit_log(
                "TELEMETRY",
                f"Duplicate sequence {packet.sequence} from {packet.device_id} ignored",
                level="WARNING",
            )
            return IngestionResult(
                accepted=False,
                duplicate=True,
                sequence_gap=0,
                validation_warnings=[f"Duplicate sequence number {packet.sequence}"],
            )

        gap = 0
        if prev_seq is not None and packet.sequence > prev_seq + 1:
            gap = packet.sequence - prev_seq - 1
            emit_log(
                "TELEMETRY",
                f"Sequence gap of {gap} packet(s) for {packet.device_id} ({prev_seq} -> {packet.sequence})",
                level="WARNING",
            )

        warnings = self._check_bounds(packet)
        # The one normalization boundary: everything below sees canonical current (+ = charge).
        norm = normalize_packet_currents(packet)
        if norm.ambiguous:
            warnings.append(
                "Current direction unknown (no current_convention metadata and no device or source "
                "contract): raw current kept, pack current and power not used."
            )
        if norm.state_conflict:
            warnings.append("Current sign contradicts the DALY's own state (flagged, not flipped).")
        self.last_polarity = {
            "device_id": packet.device_id,
            "source": packet.source.value,
            "declared_convention": packet.current_convention,
            "input_convention": norm.input_convention,
            "basis": norm.basis,
            "inverted": norm.inverted,
            "state_conflict": norm.state_conflict,
        }
        bms_norm = (
            packet.bms.model_copy(update={"current": norm.bms_current})
            if packet.bms is not None
            else None
        )
        packet_norm = packet.model_copy(
            update={
                "pack_current": norm.pack_current,
                "power": norm.power,
                "bms": bms_norm,
                "current_convention": CANONICAL_CURRENT_CONVENTION,
            }
        )

        received = self.clock.now()
        received_iso = received.isoformat()
        effective, device_ts = self._effective_time(packet_norm, received)
        effective_iso = effective.isoformat()
        effective_ms = epoch_ms(effective)

        derived_power: Optional[float] = norm.power

        # Starting point for an uninitialised coulomb counter: the packet's own SoC, else the
        # DALY's SoC (its own estimate). Used once; after that the backend integrates current and
        # recalibrates at full charge. The result stays ESTIMATED and uncalibrated.
        soc_hint = packet_norm.state_of_charge
        if soc_hint is None and packet_norm.bms is not None and packet_norm.bms.has_frame():
            soc_hint = packet_norm.bms.soc

        # Continuity (uptime within one boot, <= 10 s), gaps, re-seeding and the full-charge anchor
        # are decided by the SoC service from the last sample that carried current.
        soc_step = self.soc_service.prepare(
            effective,
            packet_norm.pack_current,
            packet_norm.pack_voltage,
            soc_hint,
            device_id=packet_norm.device_id,
            uptime_ms=packet_norm.uptime_ms,
        )
        groups = group_voltages_of(packet_norm)
        imbalance = imbalance_mv_of(groups)
        bms_dump = packet_norm.bms.model_dump() if packet_norm.bms is not None else None
        vib_rms, vib_peak = vibration_of(packet_norm)

        record = TelemetryRecordORM(
            schema_version=packet_norm.schema_version,
            device_id=packet_norm.device_id,
            sequence=packet_norm.sequence,
            timestamp=effective_iso,
            ts_ms=effective_ms,
            received_at=received_iso,
            device_timestamp=device_ts,
            uptime_ms=packet_norm.uptime_ms,
            source=packet_norm.source.value,
            ingest_channel=channel,
            pack_voltage=packet_norm.pack_voltage,
            pack_current=packet_norm.pack_current,
            power=derived_power,
            raw_pack_current=norm.raw_pack_current,
            raw_power=norm.raw_power,
            raw_bms_current=norm.raw_bms_current,
            input_current_convention=norm.input_convention,
            current_sign_inverted=norm.inverted,
            stored_current_convention=CANONICAL_CURRENT_CONVENTION,
            polarity_basis=norm.basis,
            current_state_conflict=norm.state_conflict,
            soc_estimate=soc_step.result.soc_pct,
            current_acs758=packet_norm.current_acs758,
            load_on=packet_norm.load_on,
            imbalance_mv=imbalance,
            temp_01=packet_norm.temperatures.get("TEMP-01"),
            temp_02=packet_norm.temperatures.get("TEMP-02"),
            temp_03=packet_norm.temperatures.get("TEMP-03"),
            temp_04=packet_norm.temperatures.get("TEMP-04"),
            accel_x=packet_norm.accelerometer.x,
            accel_y=packet_norm.accelerometer.y,
            accel_z=packet_norm.accelerometer.z,
            gyro_x=packet_norm.gyroscope.x,
            gyro_y=packet_norm.gyroscope.y,
            gyro_z=packet_norm.gyroscope.z,
            vib_rms_g=vib_rms,
            vib_peak_g=vib_peak,
            cell_voltages_json=json.dumps(groups) if groups is not None else None,
            bms_json=json.dumps(bms_dump) if bms_dump is not None else None,
            sensor_status_json=json.dumps(packet_norm.sensor_status),
            validity_json=json.dumps(packet_norm.validity),
        )
        db.add(record)

        # Rules (the shared rule set, with hysteresis): store an event only when a rule starts
        # firing or changes level.
        has_bms_frame = packet_norm.bms is not None and packet_norm.bms.has_frame()
        bms_age = 0.0 if has_bms_frame else self.bms_age_seconds()
        rule_results, new_alerts, rule_state = self.rules.preview(
            packet_norm.device_id, rule_inputs_for(packet_norm, 0.0, bms_age, self.health_inputs), self.rule_clock())
        triggered = [r for r in rule_results if r.state in (WARNING, CRITICAL)]
        now_active: Dict[Tuple[str, str], str] = {(packet_norm.device_id, r.id): r.state for r in triggered}
        for tr in new_alerts:
            db.add(
                DiagnosticEventORM(
                    event_id=f"EVT-{packet_norm.device_id}-{tr.id}-{uuid.uuid4().hex}",
                    rule_id=tr.id,
                    severity=tr.state,
                    source_component=tr.target_id,
                    timestamp=effective_iso,
                    observed_value=tr.observed_label,
                    configured_threshold=tr.threshold_label,
                    explanation=tr.explanation,
                    data_source=packet_norm.source.value,
                    event_state="ACTIVE",
                )
            )

        try:
            db.commit()
            db.refresh(record)
        except Exception as exc:  # noqa: BLE001 - any storage failure rejects the packet
            db.rollback()
            self.rejected_count += 1
            emit_log("DATABASE", f"Packet {packet_norm.device_id}#{packet_norm.sequence} not stored: {exc}", level="ERROR")
            raise IngestionError("Telemetry packet could not be stored") from exc

        # Committed: only now advance SoC and the runtime state.
        self.soc_service.apply(soc_step)
        self.sequence_gap_count += gap
        self.last_sequence_by_device[packet_norm.device_id] = packet_norm.sequence
        if packet_norm.uptime_ms is not None:
            self.last_uptime_by_device[packet_norm.device_id] = packet_norm.uptime_ms
        self.rules.commit(packet_norm.device_id, rule_results, rule_state)
        if has_bms_frame:
            self.last_bms_frame_monotonic = time.monotonic()
        for key in [k for k in self.active_rules if k[0] == packet_norm.device_id]:
            del self.active_rules[key]
        self.active_rules.update(now_active)
        self.active_source = packet_norm.source
        self.last_packet = packet_norm
        self.last_received_monotonic = time.monotonic()
        self.last_received_iso = received_iso
        self.accepted_count += 1

        snapshot: Dict[str, Any] = {
            "id": record.id,
            "schema_version": packet_norm.schema_version,
            "device_id": packet_norm.device_id,
            "sequence": packet_norm.sequence,
            "timestamp": effective_iso,
            "received_at": received_iso,
            "device_timestamp": device_ts,
            "uptime_ms": packet_norm.uptime_ms,
            "source": packet_norm.source.value,
            "ingest_channel": channel,
            "freshness": "LIVE",
            "pack_voltage": packet_norm.pack_voltage,
            "pack_current": packet_norm.pack_current,
            "power": derived_power,
            "raw_pack_current": norm.raw_pack_current,
            "raw_power": norm.raw_power,
            "raw_bms_current": norm.raw_bms_current,
            "input_current_convention": norm.input_convention,
            "current_sign_inverted": norm.inverted,
            "current_convention": CANONICAL_CURRENT_CONVENTION,
            "polarity_basis": norm.basis,
            "current_state_conflict": norm.state_conflict,
            "state_of_charge": soc_step.result.soc_pct,
            "soc_status": soc_step.result.status,
            "soc_anchor": soc_step.result.anchor,
            "soc_calibrated": soc_step.result.calibrated,
            "soc_unmonitored_s": soc_step.result.unmonitored_s,
            "temperatures": {
                "TEMP-01": record.temp_01,
                "TEMP-02": record.temp_02,
                "TEMP-03": record.temp_03,
                "TEMP-04": record.temp_04,
            },
            "accelerometer": {"x": record.accel_x, "y": record.accel_y, "z": record.accel_z},
            "gyroscope": {"x": record.gyro_x, "y": record.gyro_y, "z": record.gyro_z},
            "vibration": {"rms_g": record.vib_rms_g, "peak_g": record.vib_peak_g},
            "adc_channels": dict(packet_norm.adc_channels),
            "cell_voltages": groups,
            "group_voltages": groups,
            "imbalance_mv": imbalance,
            "current_acs758": packet_norm.current_acs758,
            "load_on": packet_norm.load_on,
            "bms": bms_dump,
            "sensor_status": packet_norm.sensor_status,
            "validity": packet_norm.validity,
            "error_flags": packet_norm.error_flags,
            "validation_warnings": warnings,
            "rules": [r.to_dict() for r in rule_results],
        }
        self.last_snapshot = snapshot

        return IngestionResult(
            accepted=True,
            duplicate=False,
            sequence_gap=gap,
            validation_warnings=warnings,
            record_id=record.id,
            snapshot=snapshot,
            triggered_rules=triggered,
            new_alerts=new_alerts,
            effective_ts_ms=effective_ms,
        )
