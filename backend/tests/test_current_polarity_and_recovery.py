"""
Regression tests for current convention 2 (+ = charge, - = discharge): contract-based
normalization, the 0.3 A dead band, +/-3 A for one hour, clock discontinuities, usage / SoC / IR /
alerts consistency, the version-aware migration and the database reconciliation.
"""
from __future__ import annotations

import json
import sqlite3
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Optional

import pytest
from sqlalchemy import text
from sqlalchemy.orm import Session

from app.config import settings
from app.database.connection import DB_SCHEMA_VERSION, LegacyCurrentConventionError, build_engine, init_database
from app.database.models import TelemetryRecordORM
from app.diagnostics.alert_rules import CHARGE, DISCHARGE, REST, SMALL_CURRENT, pack_state_of
from app.services import history, pack_usage
from app.services.capacity_tests import KIND_MANUAL
from app.services.state_store import state_store
from app.telemetry.polarity import (
    CANONICAL_CURRENT_CONVENTION,
    DALY_NATIVE_CURRENT_CONVENTION,
    LEGACY_POSITIVE_DISCHARGE_CONVENTION,
    is_charging,
    is_discharging,
    normalize_packet_currents,
    split_trapezoid,
    state_conflicts,
)
from app.schemas.telemetry import TelemetryPacketV1
from app.telemetry.soc_service import CoulombCountingSoCService
from tools.fake_serial_esp32 import FakeEsp32
from tools import migrate_current_convention as mig

T0 = datetime(2026, 12, 9, 14, 30, tzinfo=timezone.utc)
NOMINAL = settings.battery.pack_nominal_capacity_ah  # 18.0 Ah


def _daly_packet(
    seq: int,
    ts: datetime,
    *,
    v: float = 13.2,
    raw_i: Optional[float] = -1.5,
    bms_state: Optional[str] = "DISCHARGE",
    bms_soc: Optional[float] = 78.0,
    device_id: str = "bv-esp32s3-can-01",
    source: str = "SERIAL_HARDWARE",
    groups: Optional[list] = None,
    uptime_ms: Optional[int] = None,
    current_convention: Optional[str] = None,
) -> dict:
    pkt = {
        "schema_version": "1.1",
        "device_id": device_id,
        "sequence": seq,
        "timestamp": ts.isoformat(),
        "uptime_ms": uptime_ms if uptime_ms is not None else seq * 1000,
        "source": source,
        "pack_voltage": v,
        "pack_current": raw_i,
        "power": round(v * raw_i, 2) if (v is not None and raw_i is not None) else None,
        "temperatures": {"TEMP-01": 27.0, "TEMP-02": 27.5, "TEMP-03": 27.0, "TEMP-04": 26.8},
        "accelerometer": {"x": 0.0, "y": 0.0, "z": 1.0},
        "gyroscope": {"x": None, "y": None, "z": None},
        "cell_voltages": groups if groups is not None else [v / 4.0] * 4 if v is not None else None,
        "bms": {
            "cell_voltages": groups if groups is not None else [v / 4.0] * 4 if v is not None else None,
            "soc": bms_soc,
            "chg_mos": True,
            "dsg_mos": True,
            "protection_flags": [],
            "cycles": 1,
            "ntc": [27.0, 27.5, 27.0, 26.8],
            "pack_voltage": v,
            "current": raw_i,
            "remaining_capacity_ah": round((bms_soc / 100.0) * NOMINAL, 3) if bms_soc is not None else None,
            "state": bms_state,
        },
    }
    if current_convention is not None:
        pkt["current_convention"] = current_convention
    return pkt


def _ingest_packet(client, pkt: dict) -> dict:
    """Routes SERIAL_HARDWARE via SerialBridge transport+pipeline, and HTTP sources via /ingest."""
    if pkt.get("source") == "SERIAL_HARDWARE":
        parsed = state_store.serial_transport.parse_frame(json.dumps(pkt))
        outcome = state_store.pipeline.process(parsed, "SERIAL")
        return {
            "accepted": outcome.result.accepted,
            "snapshot": outcome.result.snapshot,
        }
    res = client.post("/api/v1/telemetry/ingest", json=pkt)
    assert res.status_code == 200, res.text
    return res.json()


def test_daly_native_packets_are_stored_canonical_without_inversion(client):
    """Firmware bv-can-imu-1.2 sends the DALY's native sign, which IS canonical: + = charge."""
    t = T0
    res1 = _ingest_packet(client, _daly_packet(1, t, v=13.2, raw_i=-2.0, bms_state="DISCHARGE", bms_soc=80.0))
    res2 = _ingest_packet(client, _daly_packet(2, t + timedelta(seconds=1), v=13.7, raw_i=3.5, bms_state="CHARGE", bms_soc=80.1))
    assert res1["accepted"] is True and res2["accepted"] is True
    by_seq = {r["sequence"]: r for r in client.get("/api/v1/telemetry/history?limit=10").json()["records"]}
    r1, r2 = by_seq[1], by_seq[2]
    # discharge: -2.0 A, power -26.4 W (V * I), stored exactly as sent
    assert r1["pack_current"] == pytest.approx(-2.0) and r1["power"] == pytest.approx(-26.4)
    assert r1["bms"]["current"] == pytest.approx(-2.0)
    assert r1["raw_pack_current"] == pytest.approx(-2.0) and r1["raw_bms_current"] == pytest.approx(-2.0)
    assert r1["input_current_convention"] == CANONICAL_CURRENT_CONVENTION == DALY_NATIVE_CURRENT_CONVENTION
    assert r1["current_sign_inverted"] is False
    # charge: +3.5 A, power +47.95 W
    assert r2["pack_current"] == pytest.approx(3.5) and r2["power"] == pytest.approx(47.95)
    assert r2["bms"]["current"] == pytest.approx(3.5) and r2["current_sign_inverted"] is False


def test_stored_rows_record_the_convention_and_basis(client, test_engine):
    _ingest_packet(client, _daly_packet(1, T0, raw_i=-2.0))
    with Session(test_engine) as db:
        row = db.query(TelemetryRecordORM).one()
        assert row.stored_current_convention == CANONICAL_CURRENT_CONVENTION
        assert row.polarity_basis == "DEVICE_CONTRACT" and row.current_state_conflict is False


def test_contracts_explicit_metadata_and_no_double_inversion(client):
    t = T0
    # SIMULATION: source contract canonical
    sim = _daly_packet(1, t, v=13.1, raw_i=-4.0, source="SIMULATION")
    # explicit canonical metadata (firmware 1.3) from the DALY device: unchanged
    fut = _daly_packet(2, t + timedelta(seconds=1), v=13.1, raw_i=-4.0, current_convention=CANONICAL_CURRENT_CONVENTION)
    # the design firmware BV-ESP32-01 sends + = discharge: inverted exactly once
    legacy = _daly_packet(3, t + timedelta(seconds=2), v=13.1, raw_i=4.0, device_id="BV-ESP32-01")
    # explicit legacy metadata overrides the DALY device contract
    declared = _daly_packet(4, t + timedelta(seconds=3), v=13.1, raw_i=4.0,
                            current_convention=LEGACY_POSITIVE_DISCHARGE_CONVENTION)
    zero = _daly_packet(5, t + timedelta(seconds=4), v=13.2, raw_i=0.0, bms_state="IDLE")
    for pkt in (sim, fut, legacy, declared, zero):
        assert _ingest_packet(client, pkt)["accepted"] is True
    by_seq = {r["sequence"]: r for r in client.get("/api/v1/telemetry/history?limit=10").json()["records"]}
    for seq in (1, 2, 3, 4):
        assert by_seq[seq]["pack_current"] == pytest.approx(-4.0), seq
        assert by_seq[seq]["power"] == pytest.approx(-52.4), seq
    assert by_seq[1]["current_sign_inverted"] is False and by_seq[2]["current_sign_inverted"] is False
    assert by_seq[3]["current_sign_inverted"] is True and by_seq[3]["raw_pack_current"] == pytest.approx(4.0)
    assert by_seq[4]["current_sign_inverted"] is True
    assert by_seq[5]["pack_current"] == 0.0 and str(by_seq[5]["pack_current"]) == "0.0"

    # Normalizing an already canonical value again never flips it
    pkt_obj = TelemetryPacketV1.model_validate(_daly_packet(10, t, raw_i=-2.5))
    first = normalize_packet_currents(pkt_obj)
    assert first.pack_current == -2.5 and first.inverted is False
    again = normalize_packet_currents(pkt_obj.model_copy(update={
        "pack_current": first.pack_current, "power": first.power, "current_convention": CANONICAL_CURRENT_CONVENTION}))
    assert again.pack_current == -2.5 and again.inverted is False
    legacy_obj = TelemetryPacketV1.model_validate(_daly_packet(11, t, raw_i=2.5, device_id="BV-ESP32-01"))
    once = normalize_packet_currents(legacy_obj)
    assert once.pack_current == -2.5 and once.inverted is True
    # the canonical result fed back with canonical metadata stays -2.5 (no double inversion)
    twice = normalize_packet_currents(legacy_obj.model_copy(update={
        "pack_current": once.pack_current, "current_convention": CANONICAL_CURRENT_CONVENTION}))
    assert twice.pack_current == -2.5 and twice.inverted is False


def test_daly_state_is_a_consistency_flag_never_a_flip(client):
    # DALY says CHARGE while the current says discharge: stored as sent, flagged, warning
    res = _ingest_packet(client, _daly_packet(1, T0, raw_i=-2.0, bms_state="CHARGE"))
    snap = res["snapshot"]
    assert snap["pack_current"] == pytest.approx(-2.0) and snap["current_state_conflict"] is True
    assert not TelemetryPacketV1.model_validate(_daly_packet(2, T0, raw_i=-2.0, bms_state="DISCHARGE")) is None
    assert state_conflicts(-2.0, "DISCHARGE", 0.3) is False and state_conflicts(-2.0, "CHARGE", 0.3) is True
    assert state_conflicts(-0.2, "CHARGE", 0.3) is False  # inside the dead band nothing is compared


def test_exact_dead_band_boundary_around_0_3_a():
    # Strict: |I| < 0.3 A counts as 0; exactly +/-0.3 A integrates.
    assert settings.usage.dead_banded(0.0) == 0.0
    assert settings.usage.dead_banded(0.29) == 0.0 and settings.usage.dead_banded(-0.29) == 0.0
    assert settings.usage.dead_banded(0.3) == pytest.approx(0.3) and settings.usage.dead_banded(-0.3) == pytest.approx(-0.3)
    assert settings.usage.dead_banded(-0.31) == pytest.approx(-0.31)
    # canonical: + = charge
    assert pack_state_of(0.29, "IDLE", 0.3) == REST and pack_state_of(-0.29, "IDLE", 0.3) == REST
    assert pack_state_of(0.3, "IDLE", 0.3) == CHARGE
    assert pack_state_of(-0.3, "IDLE", 0.3) == DISCHARGE
    assert is_charging(0.3, 0.3) and not is_charging(0.29, 0.3)
    assert is_discharging(-0.3, 0.3) and not is_discharging(-0.29, 0.3)

    soc = CoulombCountingSoCService(initial_soc_pct=50.0)
    for k in range(61):
        soc.update(T0 + timedelta(seconds=k), -0.29, 13.2)
    assert soc.snapshot().soc_pct == pytest.approx(50.0)
    soc2 = CoulombCountingSoCService(initial_soc_pct=50.0)
    for k in range(3601):
        soc2.update(T0 + timedelta(seconds=k), -0.3, 13.2)
    # exactly 0.3 A for 1 h = 0.3 Ah = 1.6667 % of 18 Ah, downwards (discharge)
    assert soc2.snapshot().soc_pct == pytest.approx(50.0 - 0.3 / NOMINAL * 100, abs=0.01)
    soc3 = CoulombCountingSoCService(initial_soc_pct=50.0)
    for k in range(3601):
        soc3.update(T0 + timedelta(seconds=k), 0.3, 13.2)
    assert soc3.snapshot().soc_pct == pytest.approx(50.0 + 0.3 / NOMINAL * 100, abs=0.01)


def _hour_feed(engine, current: float, step_s: float = 1.0, device: str = "bv-esp32s3-can-01") -> None:
    """One hour at `current` A (canonical) as stored hardware rows with uptime, plus an idle edge
    sample whose current equals the segment's (so the hour integrates exactly)."""
    init_database(engine)
    t_ms = int(T0.timestamp() * 1000)
    n = int(3600 / step_s)
    with Session(engine) as db:
        for k in range(n + 1):
            ts = t_ms + int(k * step_s * 1000)
            iso = datetime.fromtimestamp(ts / 1000, tz=timezone.utc).isoformat()
            db.add(TelemetryRecordORM(
                schema_version="1.1", device_id=device, sequence=k + 1, timestamp=iso, ts_ms=ts, received_at=iso,
                uptime_ms=int(10_000 + k * step_s * 1000), source="SERIAL_HARDWARE", pack_voltage=13.2,
                pack_current=current, power=round(13.2 * current, 2), cell_voltages_json="[3.3,3.3,3.3,3.3]",
                bms_json=json.dumps({"state": "CHARGE" if current > 0 else "DISCHARGE", "cycles": 1}),
            ))
        db.commit()


@pytest.mark.parametrize("current, chg_ah, dsg_ah, efc", [(3.0, 3.0, 0.0, 0.0), (-3.0, 0.0, 3.0, 3.0 / 18.0)])
def test_three_amps_for_one_hour(test_engine, current, chg_ah, dsg_ah, efc):
    """+3 A for 1 h: 3 Ah charged, EFC unchanged. -3 A for 1 h: 3 Ah discharged, EFC 0.1666667."""
    _hour_feed(test_engine, current)
    with Session(test_engine) as db:
        pack_usage.update(db)
        st = pack_usage.usage_status(db)
        assert st["charge_ah"] == pytest.approx(chg_ah, abs=1e-6)
        assert st["discharge_ah"] == pytest.approx(dsg_ah, abs=1e-6)
        assert st["discharge_ah"] / NOMINAL == pytest.approx(efc, abs=1e-7)
        assert st["efc"] == pytest.approx(efc, abs=1e-4)  # reported rounded to 4 decimals
        assert efc == pytest.approx(0.0 if current > 0 else 0.1666667, abs=1e-7)
        history.aggregate_minutes(db, (int(T0.timestamp() * 1000) // 60_000) * 60_000,
                                  (int(T0.timestamp() * 1000) // 60_000 + 62) * 60_000)
        db.commit()
        ah = db.execute(text("SELECT SUM(ah_discharge), SUM(ah_charge), SUM(wh_discharge), SUM(wh_charge) "
                             "FROM telemetry_minute")).first()
        assert ah[0] == pytest.approx(dsg_ah, abs=1e-6) and ah[1] == pytest.approx(chg_ah, abs=1e-6)
        assert ah[2] == pytest.approx(dsg_ah * 13.2, abs=1e-4) and ah[3] == pytest.approx(chg_ah * 13.2, abs=1e-4)
        t0, t1 = int(T0.timestamp() * 1000), int(T0.timestamp() * 1000) + 3_600_001
        sessions = history.detect_cycles(db, t0, t1)["sessions"]
        assert [s["type"] for s in sessions] == ["CHARGE" if current > 0 else "DISCHARGE"]
        assert sessions[0]["ah"] == pytest.approx(3.0, rel=1e-3)
    soc = CoulombCountingSoCService(initial_soc_pct=50.0)
    for k in range(3601):
        soc.update(T0 + timedelta(seconds=k), current, 13.2)
    assert soc.snapshot().soc_pct == pytest.approx(50.0 + (1 if current > 0 else -1) * 3.0 / NOMINAL * 100, abs=0.01)


def test_split_trapezoid_at_a_zero_crossing():
    chg, dsg = split_trapezoid(2.0, -2.0, 3600.0)  # crosses zero half way: 0.5 Ah each way
    assert chg == pytest.approx(0.5) and dsg == pytest.approx(0.5)
    assert split_trapezoid(-3.0, -3.0, 3600.0) == (0.0, pytest.approx(3.0))
    assert split_trapezoid(3.0, 3.0, 3600.0) == (pytest.approx(3.0), 0.0)


def test_rows_of_two_boots_interleaved_in_wall_time_are_never_integrated_together():
    # boot A uptime 500 s and boot B uptime 20 s share the same wall seconds after a clock step
    rows = [(1000, -5.0, "d", 500_000), (2000, -5.0, "d", 20_000), (3000, -5.0, "d", 501_000), (4000, -5.0, "d", 21_000)]
    assert history._throughput_per_minute(rows) == {}
    assert history.same_boot_step("d", 500_000, "d", 501_000, 10) is True
    assert history.same_boot_step("d", 500_000, "d", 20_000, 10) is False
    assert history.same_boot_step("d", 20_000, "d", 501_000, 10) is False


def test_soc_direction_efc_ir_alerts_sessions_and_capacity_with_daly_native_packets(client):
    # Start a real DALY-native sequence: full charge -> discharge step -> charge step -> high charge/discharge alerts
    seq = 0
    t = T0 - timedelta(seconds=600)

    def send(dt_s: float, v: float, raw_i: float, bms_state: str, bms_soc: float, groups=None, uptime_ms=None):
        nonlocal seq, t
        seq += 1
        t += timedelta(seconds=dt_s)
        pkt = _daly_packet(seq, t, v=v, raw_i=raw_i, bms_state=bms_state, bms_soc=bms_soc, groups=groups, uptime_ms=uptime_ms)
        return _ingest_packet(client, pkt)

    # Charging at DALY +5.0 A (canonical +5.0 A) -> SoC increases
    r0 = send(1, 13.5, 5.0, "CHARGE", 90.0, groups=[3.375] * 4)
    r1 = send(60, 13.7, 5.0, "CHARGE", 90.5, groups=[3.425] * 4)
    assert r1["snapshot"]["state_of_charge"] > r0["snapshot"]["state_of_charge"]
    # Taper to full charge at 14.6 V with +0.2 A -> anchored 100%
    r_full = send(60, 14.6, 0.2, "CHARGE", 100.0, groups=[3.65] * 4)
    assert r_full["snapshot"]["state_of_charge"] == 100.0

    # Discharge: DALY -9.0 A (canonical -9.0 A) -> SoC decreases
    # Also triggers valid 9 A load step for IR
    r_dsg0 = send(1, 13.1, -9.0, "DISCHARGE", 99.9, groups=[3.275] * 4)
    assert r_dsg0["snapshot"]["state_of_charge"] < 100.0
    for k in range(65):
        send(1, 13.1, -9.0, "DISCHARGE", 99.0 - k * 0.01, groups=[3.275] * 4)

    # Return to idle -> discharge load-off step
    send(1, 13.3, 0.0, "IDLE", 98.0, groups=[3.325] * 4)

    # Verify history load steps (positive IR > 0) and sessions
    steps = client.get("/api/v1/health/load-steps").json()
    assert steps["count"] >= 2
    assert all(0.005 <= s["r_ohm"] <= 1.0 for s in steps["steps"])

    cycles = client.get("/api/v1/cycles").json()
    assert cycles["detection"]["sign_convention"] == CANONICAL_CURRENT_CONVENTION
    assert cycles["discharge_sessions"] >= 1
    assert cycles["charge_sessions"] >= 1
    assert cycles["lifetime"]["equivalent_full_cycles"] > 0

    # Check direction-specific alerts using FakeEsp32 --daly-native framing too
    dev = FakeEsp32(soc_pct=85.0, source="SERIAL_HARDWARE", device_id="bv-esp32s3-can-01", daly_native=True)
    dev.load_on = True
    wire_pkt = TelemetryPacketV1.model_validate(dev.packet(1.0))
    assert wire_pkt.pack_current < 0 and wire_pkt.bms.current < 0
    norm = normalize_packet_currents(wire_pkt)
    assert norm.pack_current < 0 and norm.bms_current < 0 and norm.power < 0 and norm.inverted is False

    # Manual capacity test on DALY-native discharge integrates positive Ah (not negative!)
    started = client.post("/api/v1/capacity-tests/start", json={"manual": True}).json()
    for _ in range(10):
        send(1, 12.8, -6.0, "DISCHARGE", 60.0, groups=[3.2] * 4)
    send(1, 11.5, -6.0, "DISCHARGE", 5.0, groups=[2.88, 3.2, 3.2, 3.2])
    done = client.get(f"/api/v1/capacity-tests/{started['test_id']}").json()
    assert done["status"] == "COMPLETED"
    assert done["ah_integrated"] == pytest.approx(6.0 * 10 / 3600, rel=0.05)  # a positive discharge magnitude


def test_charge_overcurrent_and_discharge_overcurrent_alerts_after_normalization(client, rule_clock):
    t = T0
    # Charge over-current: DALY +9.0 A (canonical +9.0 A, above the charge limit) for 11 s
    for seq in range(1, 13):
        res = _ingest_packet(
            client,
            _daly_packet(seq, t + timedelta(seconds=seq), v=14.0, raw_i=9.0, bms_state="CHARGE", bms_soc=50.0),
        )
        rule_clock.advance(1.0)
    rules = {r["id"]: r["state"] for r in res["snapshot"]["rules"]}
    assert rules["CHARGE_OVER_CURRENT"] == "CRITICAL"
    assert rules["DISCHARGE_OVER_CURRENT"] == "PASS"

    # Discharge over-current: DALY -18.5 A (canonical -18.5 A, above the discharge limit) for 11 s
    for seq in range(13, 25):
        res2 = _ingest_packet(
            client,
            _daly_packet(seq, t + timedelta(seconds=seq), v=12.6, raw_i=-18.5, bms_state="DISCHARGE", bms_soc=48.0),
        )
        rule_clock.advance(1.0)
    rules2 = {r["id"]: r["state"] for r in res2["snapshot"]["rules"]}
    assert rules2["DISCHARGE_OVER_CURRENT"] == "CRITICAL"
    assert rules2["CHARGE_OVER_CURRENT"] == "PASS"


def test_pack_usage_recovers_after_ntp_backward_clock_jump(test_engine):
    init_database(test_engine)
    t_ms = int(T0.timestamp() * 1000)
    with Session(test_engine) as db:
        rows = []
        # 5 samples before NTP backward jump (10 s apart? Keep 1 s apart with uptime_ms)
        for s in range(1, 6):
            rows.append(
                TelemetryRecordORM(
                    schema_version="1.1", device_id="bv-esp32s3-can-01", sequence=s,
                    timestamp=datetime.fromtimestamp((t_ms + s * 1000) / 1000, tz=timezone.utc).isoformat(),
                    ts_ms=t_ms + s * 1000,
                    received_at=datetime.fromtimestamp((t_ms + s * 1000) / 1000, tz=timezone.utc).isoformat(),
                    uptime_ms=s * 1000, source="SERIAL_HARDWARE",
                    pack_voltage=13.2, pack_current=-18.0, power=-237.6,
                    cell_voltages_json="[3.3,3.3,3.3,3.3]", bms_json='{"state":"DISCHARGE","cycles":1}',
                )
            )
        # Sample 6: NTP steps wall clock backward 20 minutes while sequence & uptime_ms advance by +1/+1000 ms!
        # Followed by 60 more samples 1 s apart at the new clock.
        for k in range(61):
            s = 6 + k
            jump_ms = t_ms - 1_200_000 + s * 1000
            rows.append(
                TelemetryRecordORM(
                    schema_version="1.1", device_id="bv-esp32s3-can-01", sequence=s,
                    timestamp=datetime.fromtimestamp(jump_ms / 1000, tz=timezone.utc).isoformat(),
                    ts_ms=jump_ms,
                    received_at=datetime.fromtimestamp(jump_ms / 1000, tz=timezone.utc).isoformat(),
                    uptime_ms=s * 1000, source="SERIAL_HARDWARE",
                    pack_voltage=13.2, pack_current=-18.0, power=-237.6,
                    cell_voltages_json="[3.3,3.3,3.3,3.3]", bms_json='{"state":"DISCHARGE","cycles":1}',
                )
            )
        db.add_all(rows)
        db.commit()

        pack_usage.update(db)
        st = pack_usage.usage_status(db)
        # Total active span = 65 s at 18 A = 0.325 Ah (not frozen at 4 s = 0.02 Ah!)
        assert st["discharge_ah"] == pytest.approx(18.0 * 65 / 3600.0, abs=1e-4)


def _legacy_db(path: Path, *, version: int, rows: list) -> None:
    """A database as schema `version` code left it: rows are (device, seq, uptime_ms, stored_i, raw_i_or_None)."""
    eng = build_engine(path)
    try:
        init_database(eng)
        t_ms = int(T0.timestamp() * 1000)
        with Session(eng) as db:
            for k, (dev, seq, up, stored, raw) in enumerate(rows):
                ts = t_ms + k * 1000
                iso = datetime.fromtimestamp(ts / 1000, tz=timezone.utc).isoformat()
                rec = TelemetryRecordORM(
                    schema_version="1.1", device_id=dev, sequence=seq, timestamp=iso, ts_ms=ts, received_at=iso,
                    uptime_ms=up, source="SERIAL_HARDWARE", pack_voltage=13.0,
                    pack_current=stored, power=None if stored is None else round(13.0 * stored, 2),
                    cell_voltages_json="[3.25,3.25,3.25,3.25]",
                    bms_json=json.dumps({"state": "DISCHARGE", "current": stored, "soc": 80.0, "cycles": 1}),
                )
                if raw is not None:  # v9 provenance: stored = -raw (old canonical + = discharge)
                    rec.raw_pack_current, rec.raw_power, rec.raw_bms_current = raw, round(13.0 * raw, 2), raw
                    rec.input_current_convention = DALY_NATIVE_CURRENT_CONVENTION
                    rec.current_sign_inverted = True
                db.add(rec)
            db.commit()
        with eng.begin() as conn:
            conn.execute(text("DELETE FROM schema_migrations WHERE version > :v"), {"v": version})
            conn.execute(text("DELETE FROM data_migrations"))
    finally:
        eng.dispose()


def _currents(path: Path) -> list:
    con = sqlite3.connect(path)
    try:
        return con.execute("SELECT pack_current, raw_pack_current, current_sign_inverted, stored_current_convention, "
                           "json_extract(bms_json, '$.current') FROM telemetry_records ORDER BY id").fetchall()
    finally:
        con.close()


def test_a_legacy_database_is_refused_until_migrated(tmp_path):
    path = tmp_path / "v8.db"
    _legacy_db(path, version=8, rows=[("bv-esp32s3-can-01", 1, 1000, -2.0, None)])
    eng = build_engine(path)
    try:
        with pytest.raises(LegacyCurrentConventionError):
            init_database(eng)
    finally:
        eng.dispose()


def test_v8_migration_keeps_daly_native_values_and_is_idempotent(tmp_path):
    src = tmp_path / "v8.db"
    rows = [("bv-esp32s3-can-01", s, 10_000 + s * 1000, -6.0, None) for s in range(1, 301)]
    rows += [("bv-esp32s3-can-01", s, 400_000 + s * 1000, 4.0, None) for s in range(301, 401)]
    _legacy_db(src, version=8, rows=rows)
    before = mig.file_fingerprint(src)
    dry = mig.run(src)
    assert dry["mode"] == "DRY_RUN" and dry["status"] == "LEGACY_CONVENTION"
    assert dry["source_unchanged"] is True and mig.file_fingerprint(src) == before
    conv = dry["conversion"]["rows"]
    assert conv["by_origin"] == {"V8_STORED_AS_SENT": 400} and conv["inverted"] == 0 and conv["sign_changed"] == 0
    # 299 s at -6 A discharged, 99 s at +4 A charged (the step between boots is not integrated)
    assert dry["after"]["pack_usage_discharge_ah"] == pytest.approx(6.0 * 299 / 3600, abs=1e-6)
    assert dry["after"]["pack_usage_charge_ah"] == pytest.approx(4.0 * 99 / 3600, abs=1e-6)
    assert dry["after"]["efc"] == pytest.approx(6.0 * 299 / 3600 / NOMINAL, abs=1e-6)

    out = tmp_path / "candidate.db"
    cand = mig.run(src, out=out)
    assert cand["result_integrity"] == "ok" and mig.file_fingerprint(src) == before
    vals = _currents(out)
    assert vals[0] == (-6.0, -6.0, 0, CANONICAL_CURRENT_CONVENTION, -6.0) and vals[-1][0] == 4.0
    again = mig.run(out)
    assert again["status"] == "ALREADY_MIGRATED" and "conversion" not in again
    assert _currents(out) == vals
    eng = build_engine(out)
    try:
        init_database(eng)  # migrated: accepted
        with eng.connect() as conn:
            assert conn.execute(text("SELECT MAX(version) FROM schema_migrations")).scalar() == DB_SCHEMA_VERSION == 10
    finally:
        eng.dispose()
    with pytest.raises(SystemExit):
        mig.run(src, out=out)  # never overwrites


def test_v9_migration_restores_the_device_values_without_double_inversion(tmp_path):
    src = tmp_path / "v9.db"
    # v9 stored DALY -3 A discharge as +3 (raw -3) and DALY +2 A charge as -2 (raw +2); one v8-era row
    # inside the v9 file has no provenance and holds the device value as sent.
    rows = [("bv-esp32s3-can-01", 1, 1000, 3.0, -3.0), ("bv-esp32s3-can-01", 2, 2000, -2.0, 2.0),
            ("bv-esp32s3-can-01", 3, 3000, -1.0, None)]
    _legacy_db(src, version=9, rows=rows)
    out = tmp_path / "v9_migrated.db"
    rep = mig.run(src, out=out)
    assert rep["conversion"]["rows"]["by_origin"] == {"V9_RAW_COLUMNS": 2, "V8_STORED_AS_SENT": 1}
    vals = _currents(out)
    assert [v[0] for v in vals] == [-3.0, 2.0, -1.0]
    assert [v[4] for v in vals] == [-3.0, 2.0, -1.0]  # bms_json.current back to the device value
    assert all(v[2] == 0 for v in vals)


def test_apply_needs_a_backup_and_swaps_atomically(tmp_path):
    src = tmp_path / "live.db"
    _legacy_db(src, version=8, rows=[("bv-esp32s3-can-01", 1, 1000, -2.0, None), ("bv-esp32s3-can-01", 2, 2000, -2.0, None)])
    with pytest.raises(SystemExit):
        mig.run(src, apply=True)
    backup = tmp_path / "live.pre-v10.db"
    rep = mig.run(src, apply=True, backup=backup)
    assert rep["backup_integrity"] == "ok" and integrity_ok(src)
    assert inspect_schema(backup) == 8 and inspect_schema(src) == 10
    assert not Path(str(src) + "-wal").exists()


def integrity_ok(path: Path) -> bool:
    return mig.integrity(path) == "ok"


def inspect_schema(path: Path) -> int:
    return mig.inspect(path)["recorded_schema_version"]


def test_unknown_hardware_device_is_ambiguous_and_never_integrated(tmp_path):
    src = tmp_path / "unknown.db"
    _legacy_db(src, version=8, rows=[("mystery-01", s, s * 1000, -5.0, None) for s in range(1, 30)])
    rep = mig.run(src, out=tmp_path / "u.db")
    assert rep["conversion"]["rows"]["ambiguous"] == 29
    vals = _currents(tmp_path / "u.db")
    assert vals[0][0] is None and vals[0][1] == -5.0
    assert rep["after"]["pack_usage_discharge_ah"] in (None, 0.0)


def test_reconciliation_drops_a_boot_recorded_twice_but_not_repeated_sequence_numbers(tmp_path):
    from tools.reconcile_databases import reconcile

    a, b = tmp_path / "a.db", tmp_path / "b.db"
    boot1 = [("bv-esp32s3-can-01", s, 1000 + s * 1000, -2.0, None) for s in range(0, 40)]
    boot2 = [("bv-esp32s3-can-01", s, 1000 + s * 1000, -1.0, None) for s in range(0, 40)]  # same seq/uptime, new boot
    _legacy_db(a, version=8, rows=boot1 + boot2)
    _legacy_db(b, version=8, rows=boot2)  # B recorded boot 2 as well
    rep = reconcile([("a", a), ("b", b)], tmp_path / "cand.db")
    assert rep["merge"]["merged_rows"] == 80 and rep["merge"]["duplicates_dropped"] == 40
    assert rep["merge"]["conflicts_quarantined"] == 0
    assert rep["candidate_integrity"] == "ok" and all(i["unchanged"] for i in rep["inputs"])


def test_full_charge_anchor_ignores_dead_band_coercion_at_0_28a():
    # Regression (Task 3): |I| = 0.28 A is inside dead_band (0.30 A) -> integrated as 0 A,
    # yet MUST NOT trigger the full-charge anchor because 0.28 A is not below taper_stop_current_a (0.25 A).
    soc = CoulombCountingSoCService(initial_soc_pct=96.0)
    soc.update(T0, pack_current_a=1.0, pack_voltage_v=14.55)
    still_tapering = soc.update(T0 + timedelta(seconds=10), pack_current_a=0.28, pack_voltage_v=14.55)
    assert still_tapering.soc_pct == pytest.approx(96.0, abs=0.01)  # 0.28 A is dead-banded to 0 A
    assert still_tapering.calibrated is False

    # Once the raw (non-dead-banded) charge current is below 0.25 A at >= 14.4 V, the anchor triggers.
    finished = soc.update(T0 + timedelta(seconds=20), pack_current_a=0.2, pack_voltage_v=14.55)
    assert finished.soc_pct == 100.0
    assert finished.calibrated is True


def test_capacity_test_and_soc_survive_ntp_backward_clock_jump_without_integrating_gaps(client):
    # Regression (Task 4): start a manual test, ingest 10 s at DALY -9 A (+9 A), jump wall clock
    # backward 30 min on an NTP sync while ESP32 sequence & uptime_ms step +1 / +1000 ms,
    # then ingest 10 more s -> Ah & duration must keep advancing cleanly, never freezing or
    # integrating across an actual > 10 s gap or reboot!
    seq = 1
    up = 1000
    t = T0
    _ingest_packet(client, _daly_packet(seq, t, v=13.3, raw_i=-9.0, bms_state="DISCHARGE", bms_soc=99.0, uptime_ms=up))
    started = client.post("/api/v1/capacity-tests/start", json={"manual": True}).json()

    for _ in range(9):
        seq += 1
        up += 1000
        t += timedelta(seconds=1)
        _ingest_packet(client, _daly_packet(seq, t, v=13.2, raw_i=-9.0, bms_state="DISCHARGE", bms_soc=98.8, uptime_ms=up))

    # NTP clock steps backward 30 minutes mid-stream while ESP32 ticks +1 seq / +1000 ms uptime
    t_ntp = t - timedelta(minutes=30)
    for k in range(10):
        seq += 1
        up += 1000
        t_cur = t_ntp + timedelta(seconds=k)
        res = _ingest_packet(
            client,
            _daly_packet(seq, t_cur, v=13.1, raw_i=-9.0, bms_state="DISCHARGE", bms_soc=98.5, uptime_ms=up),
        )

    cur = client.get(f"/api/v1/capacity-tests/{started['test_id']}").json()
    # 19 samples after start = 18 intervals x 1 s x 9 A / 3600 = 0.0450 Ah (without clock-jump fix would stall at 0.020 Ah!)
    assert cur["ah_integrated"] == pytest.approx(9.0 * 18 / 3600.0, abs=1e-4)
    assert cur["duration_s"] >= 18.0
    # SoC also kept decreasing across the NTP jump instead of jumping up or stalling
    assert res["snapshot"]["state_of_charge"] < 99.0

    # A genuine 20 s gap + reboot must NOT be integrated across the gap
    seq = 1
    up = 500
    t_gap = t_ntp + timedelta(seconds=30)
    _ingest_packet(client, _daly_packet(seq, t_gap, v=13.1, raw_i=-9.0, bms_state="DISCHARGE", bms_soc=98.4, uptime_ms=up))
    after_gap = client.get(f"/api/v1/capacity-tests/{started['test_id']}").json()
    assert after_gap["ah_integrated"] == pytest.approx(9.0 * 18 / 3600.0, abs=1e-4)

    # Stop cleanly
    client.post(f"/api/v1/capacity-tests/{started['test_id']}/stop")


def test_unknown_device_without_metadata_is_ambiguous_not_guessed(client):
    res = _ingest_packet(
        client,
        _daly_packet(1, T0, v=13.2, raw_i=-0.3, bms_state="IDLE", bms_soc=75.0, device_id="bv-esp32-unknown-02"),
    )
    snap = res["snapshot"]
    assert snap["pack_current"] is None and snap["power"] is None
    assert snap["raw_pack_current"] == pytest.approx(-0.3)
    assert snap["input_current_convention"] == "AMBIGUOUS"
    # with explicit metadata the same device is accepted
    res2 = _ingest_packet(client, _daly_packet(2, T0 + timedelta(seconds=1), raw_i=-0.3, bms_state="IDLE",
                                               device_id="bv-esp32-unknown-02",
                                               current_convention=CANONICAL_CURRENT_CONVENTION))
    assert res2["snapshot"]["pack_current"] == pytest.approx(-0.3)


def test_abnormal_bms_shutdown_and_overtemp_abort_manual_capacity_test_without_label(client):
    t = T0
    # Arm full charge first
    _ingest_packet(client, _daly_packet(1, t, v=14.45, raw_i=0.2, bms_state="CHARGE", bms_soc=100.0, groups=[3.61] * 4, uptime_ms=1000))
    started = client.post("/api/v1/capacity-tests/start", json={"manual": True}).json()
    _ingest_packet(client, _daly_packet(2, t + timedelta(seconds=1), v=13.0, raw_i=-10.0, bms_state="DISCHARGE", bms_soc=99.0, uptime_ms=2000))

    # Instantaneous abnormal BMS trip (overcurrent flag + dsg_mos=False at high voltage, before 5s rule debounce)
    trip = _daly_packet(3, t + timedelta(seconds=2), v=13.1, raw_i=0.0, bms_state="IDLE", bms_soc=98.9, uptime_ms=3000)
    trip["bms"]["dsg_mos"] = False
    trip["bms"]["protection_flags"] = ["DISCHARGE_OC_L1"]
    _ingest_packet(client, trip)

    done = client.get(f"/api/v1/capacity-tests/{started['test_id']}").json()
    assert done["status"] == "ABORTED"
    assert "Abnormal BMS protection shutdown" in done["stop_reason"]
    assert done["measured_capacity_ah"] is None and done["soh_pct"] is None
    assert client.get("/api/v1/pack/usage").json()["labels"]["count"] == 0

    # Overtemperature at cutoff (>= 55 °C) also aborts immediately without creating a capacity label
    started2 = client.post("/api/v1/capacity-tests/start", json={"manual": True}).json()
    hot = _daly_packet(4, t + timedelta(seconds=3), v=11.6, raw_i=-5.0, bms_state="DISCHARGE", bms_soc=10.0, groups=[2.88, 3.0, 3.0, 3.0], uptime_ms=4000)
    hot["temperatures"]["TEMP-02"] = 56.0
    _ingest_packet(client, hot)
    done2 = client.get(f"/api/v1/capacity-tests/{started2['test_id']}").json()
    assert done2["status"] == "ABORTED" and "Overtemperature" in done2["stop_reason"]
    assert client.get("/api/v1/pack/usage").json()["labels"]["count"] == 0


def test_missing_current_during_capacity_test_prevents_underestimated_label(client):
    t = T0
    # Full charge armed
    _ingest_packet(client, _daly_packet(1, t, v=14.45, raw_i=0.2, bms_state="CHARGE", bms_soc=100.0, groups=[3.61] * 4, uptime_ms=1000))
    started = client.post("/api/v1/capacity-tests/start", json={"manual": True}).json()

    _ingest_packet(client, _daly_packet(2, t + timedelta(seconds=1), v=13.2, raw_i=-10.0, bms_state="DISCHARGE", bms_soc=99.0, uptime_ms=2000))
    # Simulate 25 s where ESP32 stays alive on USB (no pi_link_lost) but DALY CAN drops current -> null!
    for k in range(3, 28):
        p = _daly_packet(k, t + timedelta(seconds=k), v=None, raw_i=None, bms_state=None, bms_soc=None, groups=None, uptime_ms=k * 1000)
        p["pack_voltage"] = 12.8  # link alive, voltage present, current missing
        _ingest_packet(client, p)
    # Resume & reach cutoff -> must NOT record an underestimated capacity label!
    _ingest_packet(client, _daly_packet(28, t + timedelta(seconds=28), v=11.6, raw_i=-10.0, bms_state="DISCHARGE", bms_soc=2.0, groups=[2.88, 3.0, 3.0, 3.0], uptime_ms=28000))

    done = client.get(f"/api/v1/capacity-tests/{started['test_id']}").json()
    assert done["status"] == "COMPLETED"
    assert "incomplete telemetry" in done["stop_reason"]
    assert done["measured_capacity_ah"] is None and done["soh_pct"] is None
    assert client.get("/api/v1/pack/usage").json()["labels"]["count"] == 0


def test_full_charge_invalidated_across_unmonitored_gap_before_auto_label(test_engine):
    init_database(test_engine)
    t_ms = int(T0.timestamp() * 1000)
    with Session(test_engine) as db:
        # Full charge, start discharging, then 120 s gap (exceeding 10 s), then resume down to <= 3.0 V
        def add_row(seq, dt_ms, v, i, groups):
            ts_i = t_ms + dt_ms
            db.add(TelemetryRecordORM(
                schema_version="1.1", device_id="bv-esp32s3-can-01", sequence=seq,
                timestamp=datetime.fromtimestamp(ts_i / 1000, tz=timezone.utc).isoformat(),
                ts_ms=ts_i, received_at=datetime.fromtimestamp(ts_i / 1000, tz=timezone.utc).isoformat(),
                uptime_ms=1000 + dt_ms, source="SERIAL_HARDWARE",
                pack_voltage=v, pack_current=i, cell_voltages_json=json.dumps(groups),
                bms_json=json.dumps({"state": "IDLE" if abs(i) < 0.3 else "DISCHARGE", "cycles": 1}),
            ))

        add_row(1, 0, 14.5, 0.2, [3.625] * 4)  # full
        add_row(2, 1000, 13.3, 10.0, [3.325] * 4)
        add_row(3, 2000, 13.2, 10.0, [3.3] * 4)
        # 120 s unmonitored gap!
        add_row(4, 122_000, 12.1, 10.0, [2.95, 3.05, 3.05, 3.05])
        db.commit()
        pack_usage.update(db)
        st = pack_usage.usage_status(db)
        assert st["full_charge"] is None
        assert st["labels"]["count"] == 0


def test_first_manual_test_crossing_one_efc_closes_observation_and_creates_pairable_label(client, test_engine):
    t = T0
    seq = 0
    up = 0

    def send(dt_s: float, v: float, raw_i: float, st_name: str, bsoc: float, groups):
        nonlocal t, seq, up
        seq += 1
        up += int(dt_s * 1000)
        t += timedelta(seconds=dt_s)
        return _ingest_packet(client, _daly_packet(seq, t, v=v, raw_i=raw_i, bms_state=st_name, bms_soc=bsoc, groups=groups, uptime_ms=up))

    # Pre-seed 0.5 EFC (9.0 Ah at 18 A * 1800 s, simulated in larger 10 s steps? Need <= 10 s per step; 100 steps? Use 3600 steps? Even faster: 45 A * 720 s? Bounds cap at 55 A!)
    # 50 A (within [-55, 55]) for 216 x 10 s = 0.600 EFC? Wait: keep uptime step <= 10 s (`send(10.0, ...)`). 120 x 10 s at -54 A = 18.0 Ah!
    # So seed 100 x 10 s at -36 A (= 10.0 Ah = 0.556 EFC), full charge, then run Test 1 >= 10.0 Ah -> crosses 1.0 EFC inside Test 1!
    send(1.0, 13.3, 0.0, "IDLE", 80.0, [3.325] * 4)
    send(1.0, 13.0, -36.0, "DISCHARGE", 79.9, [3.25] * 4)  # 36 A load step for IR!
    for _ in range(99):
        send(10.0, 13.0, -36.0, "DISCHARGE", 70.0, [3.25] * 4)  # ~10.0 Ah = 0.556 EFC prior use
    # Full charge (sets ah_before_start = 0)
    send(1.0, 14.5, 0.2, "CHARGE", 100.0, [3.625] * 4)
    started = client.post("/api/v1/capacity-tests/start", json={"manual": True}).json()
    # Discharge 10.0 Ah inside Test 1 -> lifetime crosses 1.0 EFC (~18.0 Ah) BEFORE cutoff!
    send(1.0, 13.0, -36.0, "DISCHARGE", 99.0, [3.25] * 4)
    for _ in range(99):
        send(10.0, 12.9, -36.0, "DISCHARGE", 50.0, [3.225] * 4)
    send(1.0, 11.8, -36.0, "DISCHARGE", 5.0, [2.88, 3.0, 3.0, 3.0])

    done = client.get(f"/api/v1/capacity-tests/{started['test_id']}").json()
    assert done["status"] == "COMPLETED" and done["measured_capacity_ah"] is not None

    usage = client.get("/api/v1/pack/usage").json()
    assert usage["observations"]["count"] >= 1 and usage["observations"]["model_inputs"] >= 1
    assert usage["labels"]["count"] == 1
    obs_end = datetime.fromisoformat(usage["observations"]["items"][0]["ended_at"])
    lbl_at = datetime.fromisoformat(usage["labels"]["latest"]["at"])
    # Critical check #3: Window 1 closed inside Test 1 strictly BEFORE/AT the label timestamp!
    assert obs_end <= lbl_at


def test_hardware_soc_skips_90s_gap_but_integrates_75s_ntp_forward_jump(client):
    # Packet 1 at T0: SoC initialized to 80.0
    p1 = _ingest_packet(client, _daly_packet(1, T0, v=13.2, raw_i=-18.0, bms_state="DISCHARGE", bms_soc=80.0, uptime_ms=1000))
    assert p1["snapshot"]["state_of_charge"] == 80.0

    # NTP forward wall-clock jump of 75 s (under 300 s, over 10 s!) while sequence & uptime show 1 s step
    p2 = _ingest_packet(client, _daly_packet(2, T0 + timedelta(seconds=75), v=13.2, raw_i=-18.0, bms_state="DISCHARGE", bms_soc=80.0, uptime_ms=2000))
    # Should integrate 1 s (0.005 Ah = 0.0278%), NOT 75 s (2.08%)!
    assert p2["snapshot"]["state_of_charge"] == pytest.approx(79.97, abs=0.02)

    # Genuine 90 s communication gap (uptime jumped +90,000 ms) -> SoC must HOLD at 79.97%, NOT integrate!
    p3 = _ingest_packet(client, _daly_packet(12, T0 + timedelta(seconds=165), v=13.2, raw_i=-18.0, bms_state="DISCHARGE", bms_soc=79.5, uptime_ms=92000))
    assert p3["snapshot"]["state_of_charge"] == pytest.approx(p2["snapshot"]["state_of_charge"], abs=1e-6)




@pytest.mark.parametrize("presentation", ["0", "1"])
def test_physical_results_are_identical_with_presentation_mode_on_or_off(client, monkeypatch, presentation):
    """Presentation mode adds reference ML output only: SoC, Ah, EFC and stored currents are the same."""
    monkeypatch.setenv("BV_HARDWARE_PRESENTATION", presentation)
    monkeypatch.delenv("BV_DEMO_REPLAY", raising=False)
    for k in range(301):
        pkt = _daly_packet(k + 1, T0 + timedelta(seconds=k), v=13.0, raw_i=-3.0, bms_state="DISCHARGE",
                           bms_soc=60.0, uptime_ms=50_000 + k * 1000)
        assert _ingest_packet(client, pkt)["accepted"] is True
    usage = client.get("/api/v1/pack/usage").json()
    assert usage["discharge_ah"] == pytest.approx(3.0 * 300 / 3600, abs=1e-6)
    assert usage["charge_ah"] == pytest.approx(0.0, abs=1e-9)
    status = client.get("/api/v1/status").json()
    assert status["soc"]["soc_pct"] == pytest.approx(60.0 - 3.0 * 300 / 3600 / NOMINAL * 100, abs=0.01)
    latest = client.get("/api/v1/telemetry/latest").json()["data"]
    assert latest["pack_current"] == pytest.approx(-3.0) and latest["power"] == pytest.approx(-39.0)
    health = client.get("/api/v1/health").json()
    assert health["hardware_presentation_mode"] is (presentation == "1")
    assert health["canonical_current_convention"] == CANONICAL_CURRENT_CONVENTION


def test_health_identifies_the_deployment(client, monkeypatch):
    monkeypatch.setenv("BV_RELEASE_ID", "battvision-test-release")
    _ingest_packet(client, _daly_packet(1, T0, raw_i=-1.0))
    dep = client.get("/api/v1/health").json()["deployment"]
    assert dep["release_id"] == "battvision-test-release"
    assert dep["code_schema_version"] == 10 and dep["database"]["recorded_schema_version"] == 10
    assert dep["database"]["current_convention_version"] == 2
    assert dep["canonical_current_convention"] == CANONICAL_CURRENT_CONVENTION
    assert dep["canonical_current_convention_version"] == 2
    assert dep["device_id"] == "bv-esp32s3-can-01"
    assert dep["device_contract_convention"] == CANONICAL_CURRENT_CONVENTION
    assert dep["last_packet_polarity"]["basis"] == "DEVICE_CONTRACT"
    assert dep["active_source"] == "SERIAL_HARDWARE"


def test_charge_during_a_manual_capacity_test_invalidates_it(client):
    # full charge first, then a test that sees charging current part way
    seq = 0
    t = T0

    def send(v, i, groups, state):
        nonlocal seq, t
        seq += 1
        t += timedelta(seconds=1)
        _ingest_packet(client, _daly_packet(seq, t, v=v, raw_i=i, bms_state=state, groups=groups, uptime_ms=seq * 1000))

    send(14.5, 0.2, [3.62] * 4, "IDLE")
    started = client.post("/api/v1/capacity-tests/start", json={"manual": True}).json()
    for _ in range(30):
        send(13.0, -6.0, [3.25] * 4, "DISCHARGE")
    for _ in range(30):
        send(13.4, 5.0, [3.35] * 4, "CHARGE")  # 0.04 Ah of charge > 0.01 Ah tolerance
    for _ in range(5):
        send(12.0, -6.0, [3.0] * 4, "DISCHARGE")
    send(11.5, -6.0, [2.88, 3.0, 3.0, 3.0], "DISCHARGE")
    done = client.get(f"/api/v1/capacity-tests/{started['test_id']}").json()
    assert done["status"] == "COMPLETED"
    assert done["measured_capacity_ah"] is None and done["soh_pct"] is None
    assert "charged during the test" in done["stop_reason"]
    assert client.get("/api/v1/pack/usage").json()["labels"]["count"] == 0


# ------------------------------------------------------------------ SoC anchoring policy (release audit)
def _soc_feed(soc, t, up, n, i, v=13.2, hint=None, device="bv-esp32s3-can-01"):
    out = None
    for k in range(n):
        out = soc.update(t + timedelta(seconds=k), pack_current_a=i, pack_voltage_v=v,
                         incoming_soc_hint=hint, device_id=device, uptime_ms=up + k * 1000)
    return out


def test_soc_never_integrates_across_a_missing_current_stretch():
    """Rows with no DALY frame (current null) are skipped; the next sample measures the gap from the
    last sample WITH current, so a seq+1 / uptime+1 s packet after 28 min of nulls is not 1 s."""
    soc = CoulombCountingSoCService()
    first = _soc_feed(soc, T0, 1000, 5, -5.0, hint=42.1)
    assert first.anchor == "BMS_SEED"
    level = first.soc_pct
    for k in range(5, 5 + 120):  # 2 minutes of packets without current
        held = soc.update(T0 + timedelta(seconds=k), pack_current_a=None, device_id="bv-esp32s3-can-01",
                          uptime_ms=1000 + k * 1000)
        assert held.status == "MISSING_CURRENT_HELD" and held.soc_pct == level
    back = soc.update(T0 + timedelta(seconds=125), pack_current_a=-5.0, pack_voltage_v=13.2,
                      device_id="bv-esp32s3-can-01", uptime_ms=1000 + 125 * 1000)
    assert back.soc_pct == level            # 121 s gap: held, not integrated
    assert back.unmonitored_s == pytest.approx(121.0)


def test_soc_is_reseeded_or_unavailable_after_a_substantial_gap():
    soc = CoulombCountingSoCService()
    _soc_feed(soc, T0, 1000, 3, -5.0, hint=42.1)
    # 30 min without current (same boot, measured by uptime), then the DALY reports 32.6 %
    t = T0 + timedelta(minutes=30)
    res = soc.update(t, pack_current_a=-2.9, pack_voltage_v=13.4, incoming_soc_hint=32.6,
                     device_id="bv-esp32s3-can-01", uptime_ms=1000 + 1800 * 1000)
    assert res.soc_pct == 32.6 and res.anchor == "BMS_SEED" and res.calibrated is False
    assert res.reseeded_after_gap_s == pytest.approx(1798.0)
    assert "Re-seeded from the DALY SoC" in res.note
    # without a DALY SoC the old value is not carried: it becomes unavailable
    soc2 = CoulombCountingSoCService()
    _soc_feed(soc2, T0, 1000, 3, -5.0, hint=42.1)
    gone = soc2.update(T0 + timedelta(minutes=30), pack_current_a=-2.9, pack_voltage_v=13.4,
                       device_id="bv-esp32s3-can-01", uptime_ms=1000 + 1800 * 1000)
    assert gone.soc_pct is None and gone.status == "INVALIDATED_AFTER_GAP"


def test_soc_reboot_with_backward_wall_clock_is_an_unknown_gap():
    soc = CoulombCountingSoCService()
    _soc_feed(soc, T0, 500_000, 3, -5.0, hint=60.0)
    res = soc.update(T0 - timedelta(hours=4), pack_current_a=-5.0, pack_voltage_v=13.2, incoming_soc_hint=58.0,
                     device_id="bv-esp32s3-can-01", uptime_ms=1000)
    assert res.soc_pct == 58.0 and res.anchor == "BMS_SEED"


def test_soc_continuous_seeded_estimate_is_never_pulled_to_the_daly():
    soc = CoulombCountingSoCService()
    res = _soc_feed(soc, T0, 1000, 3601, -3.0, hint=80.0)  # the DALY keeps saying 80 %
    assert res.soc_pct == pytest.approx(80.0 - 3.0 / 18 * 100, abs=0.01)
    assert res.anchor == "BMS_SEED" and res.unmonitored_s == 0.0


def test_soc_without_uptime_integrates_only_steps_up_to_10_s():
    soc = CoulombCountingSoCService(initial_soc_pct=50.0)
    soc.update(T0, pack_current_a=-18.0, pack_voltage_v=13.0)
    ten = soc.update(T0 + timedelta(seconds=10), pack_current_a=-18.0, pack_voltage_v=13.0)
    assert ten.soc_pct == pytest.approx(50.0 - 18.0 * 10 / 3600 / 18 * 100, abs=0.006)
    eleven = soc.update(T0 + timedelta(seconds=21), pack_current_a=-18.0, pack_voltage_v=13.0)
    assert eleven.soc_pct == ten.soc_pct and eleven.unmonitored_s == 11.0


def test_full_charge_anchor_and_capacity_labels_share_one_rule():
    from app.telemetry.full_charge import full_charge_reached
    assert full_charge_reached(14.4, 0.2) and full_charge_reached(14.6, -0.1)
    assert not full_charge_reached(14.39, 0.0)      # below label_full_pack_v
    assert not full_charge_reached(14.6, 0.3)       # still charging (exactly 0.3 A is active)
    assert not full_charge_reached(None, 0.0) and not full_charge_reached(14.6, None)
    soc = CoulombCountingSoCService(initial_soc_pct=97.0)
    soc.update(T0, pack_current_a=0.5, pack_voltage_v=14.6, device_id="d", uptime_ms=1000)
    full = soc.update(T0 + timedelta(seconds=1), pack_current_a=0.2, pack_voltage_v=14.4, device_id="d", uptime_ms=2000)
    assert full.soc_pct == 100.0 and full.anchor == "FULL_CHARGE" and full.calibrated is True
    # a calibrated anchor that later misses more than 60 s of current is reported uncalibrated
    late = soc.update(T0 + timedelta(seconds=100), pack_current_a=-1.0, pack_voltage_v=13.4, device_id="d", uptime_ms=101_000)
    assert late.calibrated is False and late.anchor == "FULL_CHARGE" and late.unmonitored_s == 99.0


# ------------------------------------------------------------------ reconciliation (release audit)
def _add_diagnostic(path: Path, rule: str) -> None:
    con = sqlite3.connect(path)
    try:
        con.execute("INSERT INTO diagnostic_events (event_id, rule_id, severity, source_component, timestamp, "
                    "observed_value, configured_threshold, explanation, data_source, event_state) "
                    "VALUES (?, ?, 'WARNING', 'PACK', '2026-12-04T06:00:00+00:00', '16 A', '15 A', 'old sign', "
                    "'MEASURED', 'ACTIVE')", (f"EVT-{rule}", rule))
        con.commit()
    finally:
        con.close()


def _count(path: Path, sql: str):
    con = sqlite3.connect(path)
    try:
        return con.execute(sql).fetchone()[0]
    finally:
        con.close()


def test_reconciliation_keeps_rows_recorded_after_the_backup_and_counts_none_twice(tmp_path):
    """Old backup (boot 1 + the first 5 rows of boot 2) and a fresh snapshot of the same database
    (boot 2 continued after the backup, then boot 3): nothing lost, the overlap counted once."""
    from tools.reconcile_databases import reconcile

    dev = "bv-esp32s3-can-01"
    boot1 = [(dev, s, 1000 + s * 1000, -2.0, None) for s in range(40)]
    boot2 = [(dev, s, 1000 + s * 1000, -3.0, None) for s in range(40)]
    boot3 = [(dev, s, 1000 + s * 1000, 4.0, None) for s in range(10)]
    backup, fresh = tmp_path / "backup.db", tmp_path / "fresh.db"
    _legacy_db(backup, version=8, rows=boot1 + boot2[:5])
    _legacy_db(fresh, version=8, rows=boot1 + boot2 + boot3)
    rep = reconcile([("backup", backup), ("fresh", fresh)], tmp_path / "cand.db")
    m = rep["merge"]
    assert m["merged_rows"] == 90 and m["duplicates_dropped"] == 45
    assert m["conflicts_quarantined"] == 0 and m["exact_matches_quarantined"] == 0
    assert m["per_input"]["fresh"]["partial_duplicate_sessions"] == 1
    assert _count(tmp_path / "cand.db", "SELECT COUNT(*) FROM telemetry_records") == 90
    # discharge only from boots 1 and 2 (39 s each, uptime steps), the 10 charging rows add no EFC
    dsg = _count(tmp_path / "cand.db", "SELECT discharge_ah FROM pack_usage")
    assert dsg == pytest.approx((2.0 * 39 + 3.0 * 39) / 3600, abs=1e-6)


def test_reconciliation_is_idempotent_and_archives_legacy_history(tmp_path):
    from tools.reconcile_databases import reconcile

    dev = "bv-esp32s3-can-01"
    a = tmp_path / "a.db"
    _legacy_db(a, version=8, rows=[(dev, s, 1000 + s * 1000, -2.0, None) for s in range(30)])
    _add_diagnostic(a, "DISCHARGE_OVER_CURRENT")
    cand = tmp_path / "cand.db"
    rep = reconcile([("a", a)], cand)
    assert rep["merge"]["legacy_archive"] == {"a": {"diagnostic_events": 1}}
    assert _count(cand, "SELECT COUNT(*) FROM diagnostic_events") == 0  # never a live diagnostic
    assert _count(cand, "SELECT evaluated_under FROM legacy_archive WHERE source_table='diagnostic_events'") \
        == "LEGACY_CONVENTION_SCHEMA_8"
    assert json.loads(_count(cand, "SELECT row_json FROM legacy_archive"))["rule_id"] == "DISCHARGE_OVER_CURRENT"
    # running it again on its own output plus the same input adds nothing
    again = reconcile([("cand", cand), ("a", a)], tmp_path / "cand2.db")
    assert again["merge"]["merged_rows"] == 30 and again["merge"]["duplicates_dropped"] == 30
    assert again["candidate_metrics"]["pack_usage_discharge_ah"] == rep["candidate_metrics"]["pack_usage_discharge_ah"]
    assert all(i["unchanged"] for i in again["inputs"])


def test_reconciliation_quarantines_identical_rows_outside_a_twin_session(tmp_path):
    from tools.reconcile_databases import reconcile

    dev = "bv-esp32s3-can-01"
    a, b = tmp_path / "a.db", tmp_path / "b.db"
    _legacy_db(a, version=8, rows=[(dev, s, 1000 + s * 1000, -2.0 if s < 3 else -3.0, None) for s in range(6)])
    _legacy_db(b, version=8, rows=[(dev, s, 1000 + s * 1000, -2.0 if s < 3 else -4.0, None) for s in range(6)])
    rep = reconcile([("a", a), ("b", b)], tmp_path / "cand.db")
    m = rep["merge"]
    assert m["exact_matches_quarantined"] == 3 and m["merged_rows"] == 9
    assert _count(tmp_path / "cand.db", "SELECT COUNT(*) FROM reconciliation_quarantine") == 3


def _append_rows(path: Path, rows: list, *, start_s: int, canonical: bool) -> None:
    """Rows a service recorded AFTER a snapshot: (device, seq, uptime_ms, current). canonical=True is the
    schema-10 service (+ = charge, device contract recorded); False is the old v8 code after a rollback."""
    con = sqlite3.connect(path)
    try:
        t_ms = int(T0.timestamp() * 1000) + start_s * 1000
        for k, (dev, seq, up, cur) in enumerate(rows):
            ts = t_ms + k * 1000
            iso = datetime.fromtimestamp(ts / 1000, tz=timezone.utc).isoformat()
            cols = {"schema_version": "1.1", "device_id": dev, "sequence": seq, "timestamp": iso, "ts_ms": ts,
                    "received_at": iso, "uptime_ms": up, "source": "SERIAL_HARDWARE", "pack_voltage": 13.0,
                    "pack_current": cur, "power": round(13.0 * cur, 2), "cell_voltages_json": "[3.25,3.25,3.25,3.25]",
                    "bms_json": json.dumps({"state": "DISCHARGE" if cur < 0 else "CHARGE", "current": cur, "soc": 80.0, "cycles": 1})}
            if canonical:
                cols.update({"raw_pack_current": cur, "raw_power": round(13.0 * cur, 2), "raw_bms_current": cur,
                             "input_current_convention": "POSITIVE_CHARGE_NEGATIVE_DISCHARGE", "current_sign_inverted": 0,
                             "stored_current_convention": "POSITIVE_CHARGE_NEGATIVE_DISCHARGE",
                             "polarity_basis": "DEVICE_CONTRACT", "current_state_conflict": 0})
            con.execute(f"INSERT INTO telemetry_records ({', '.join(cols)}) VALUES ({', '.join('?' * len(cols))})",
                        tuple(cols.values()))
        con.commit()
    finally:
        con.close()


def test_rollback_never_loses_telemetry_recorded_after_the_migration(tmp_path):
    """Deploy -> new code records -> rollback to the old code and the pre-migration backup -> old code
    records -> re-reconcile both files: every row from every period is present exactly once, signed + = charge."""
    from tools.reconcile_databases import reconcile

    dev = "bv-esp32s3-can-01"
    before = [(dev, s, 1000 + s * 1000, -2.0, None) for s in range(40)]  # boot 1, before the deployment
    legacy = tmp_path / "battvision.db"
    _legacy_db(legacy, version=8, rows=before)
    backup = tmp_path / "pre_migration_backup.db"
    mig.snapshot_copy(legacy, backup)
    live = tmp_path / "candidate_installed.db"
    reconcile([("production", backup)], live)
    # the schema-10 service runs: boot 2, 30 s discharging at 3 A, 20 s charging at 2 A
    _append_rows(live, [(dev, s, 1000 + s * 1000, -3.0 if s < 30 else 2.0) for s in range(50)], start_s=100, canonical=True)
    # rollback: the schema-10 file is kept aside, the backup is restored under the old code, which records boot 3
    kept_aside = tmp_path / "schema10_after_rollback.db"
    mig.snapshot_copy(live, kept_aside)
    restored = tmp_path / "restored_legacy.db"
    mig.snapshot_copy(backup, restored)
    _append_rows(restored, [(dev, s, 1000 + s * 1000, -1.0) for s in range(20)], start_s=300, canonical=False)
    # the installer pre-flight tells the two files apart: the new code refuses the restored legacy file
    # until it is reconciled; the kept-aside file is schema 10 and is never given to the old code
    assert _preflight(restored) == "legacy:v8" and _preflight(kept_aside) == "ok"
    assert inspect_schema(kept_aside) == DB_SCHEMA_VERSION
    rep = reconcile([("schema10", kept_aside), ("rolled_back", restored)], tmp_path / "recovered.db")
    m = rep["merge"]
    assert m["merged_rows"] == 40 + 50 + 20 and m["duplicates_dropped"] == 40
    assert m["conflicts_quarantined"] == 0 and m["exact_matches_quarantined"] == 0
    out = tmp_path / "recovered.db"
    assert _count(out, "SELECT COUNT(*) FROM telemetry_records") == 110
    dsg = _count(out, "SELECT discharge_ah FROM pack_usage")
    chg = _count(out, "SELECT charge_ah FROM pack_usage")
    # boot 2 crosses zero between -3 A and +2 A: split trapezoid, 0.9 A·s discharge + 0.4 A·s charge
    assert dsg == pytest.approx((2.0 * 39 + 3.0 * 29 + 0.9 + 1.0 * 19) / 3600, abs=1e-6)  # charge adds no EFC
    assert chg == pytest.approx((0.4 + 2.0 * 19) / 3600, abs=1e-6)
    assert all(i["unchanged"] for i in rep["inputs"])


def _preflight(db: Path) -> str:
    """Run the database pre-flight embedded in deploy/setup_pi.sh exactly as the installer does."""
    import subprocess
    import sys as _sys
    script = (Path(__file__).resolve().parents[2] / "deploy" / "setup_pi.sh").read_text()
    body = script.split("<<'PY'\n", 1)[1].split("\nPY\n", 1)[0]
    return subprocess.run([_sys.executable, "-c", body, str(db)], capture_output=True, text=True, check=True).stdout.strip()


def test_installer_preflight_refuses_a_legacy_database_and_accepts_a_migrated_one(tmp_path):
    from tools.reconcile_databases import reconcile

    dev = "bv-esp32s3-can-01"
    v9 = tmp_path / "v9.db"
    _legacy_db(v9, version=9, rows=[(dev, s, 1000 + s * 1000, 2.0, -2.0) for s in range(12)])
    assert _preflight(v9) == "legacy:v9"
    cand = tmp_path / "cand.db"
    reconcile([("v9", v9)], cand)
    assert _preflight(cand) == "ok"
    empty = tmp_path / "empty.db"
    init_database(build_engine(empty))
    assert _preflight(empty) == "ok"
    assert inspect_schema(cand) == DB_SCHEMA_VERSION


def test_deployment_defaults_are_normal_hardware_mode():
    root = Path(__file__).resolve().parents[2]
    unit = (root / "deploy" / "battvision-backend.service").read_text()
    setup = (root / "deploy" / "setup_pi.sh").read_text()
    # presentation and dataset replay are only ever switched by drop-ins, never by the unit itself
    assert "BV_HARDWARE_PRESENTATION" not in unit and "Environment=BV_DEMO_REPLAY" not in unit
    assert "hardware-presentation" not in setup  # the installer never writes or removes the presentation drop-in
    assert 'rm -f "$REPLAY_DROPIN"' in setup and "--no-demo-replay" in setup
    # the installer keeps .env (port 8090, serial by-id) and data/
    assert 'if [ -f "$INSTALL_DIR/.env" ]; then' in setup
    assert "data/telemetry" in setup and 'rm -rf "$INSTALL_DIR/data' not in setup


def test_candidate_verifier_passes_a_complete_candidate_and_catches_a_lost_row(tmp_path):
    from tools.reconcile_databases import reconcile
    from tools.verify_candidate import verify

    dev = "bv-esp32s3-can-01"
    a, b = tmp_path / "prod.db", tmp_path / "viva.db"
    _legacy_db(a, version=8, rows=[(dev, s, 1000 + s * 1000, -2.0, None) for s in range(30)])
    _legacy_db(b, version=9, rows=[(dev, s, 900_000 + s * 1000, 2.0, -2.0) for s in range(20)])
    cand, rep_path = tmp_path / "cand.db", tmp_path / "rep.json"
    rep = reconcile([("prod", a), ("viva", b)], cand)
    rep_path.write_text(json.dumps(rep, default=str))
    ok = verify(cand, rep_path, [("prod", a), ("viva", b)])
    assert ok["status"] == "PASS", ok["failures"]
    assert ok["inputs"]["viva"]["last_row_present"] and ok["non_canonical_rows"] == 0
    # one row lost after the report was written: SHA, count and the per-row check all fail
    con = sqlite3.connect(cand)
    con.execute("DELETE FROM telemetry_records WHERE id = (SELECT MAX(id) FROM telemetry_records)")
    con.commit()
    con.close()
    bad = verify(cand, rep_path, [("prod", a), ("viva", b)])
    assert bad["status"] == "FAIL"
    assert any("SHA-256" in f for f in bad["failures"]) and any("neither" in f for f in bad["failures"])


@pytest.mark.parametrize("order", [("mac", "prod", "old"), ("mac", "old", "prod"), ("old", "prod", "mac")])
def test_one_boot_recorded_by_three_inputs_cut_at_different_moments_is_merged_once(tmp_path, order):
    """Regression: the Mac copy ends at row 20, an old production copy at row 30, the fresh production
    snapshot has all 40. Rows past the first twin's end must not be merged a second time."""
    from tools.reconcile_databases import reconcile

    dev = "bv-esp32s3-can-01"
    boot = [(dev, s, 1000 + s * 1000, -2.0 if s < 25 else 1.5, None) for s in range(40)]
    cuts = {"mac": 20, "old": 30, "prod": 40}
    paths = {}
    for name, n in cuts.items():
        paths[name] = tmp_path / f"{name}.db"
        _legacy_db(paths[name], version=8, rows=boot[:n])
    out = tmp_path / "cand.db"
    rep = reconcile([(n, paths[n]) for n in order], out)
    m = rep["merge"]
    assert m["merged_rows"] == 40 and m["duplicates_dropped"] == 20 + 30 + 40 - 40
    assert m["conflicts_quarantined"] == 0 and m["exact_matches_quarantined"] == 0
    assert _count(out, "SELECT COUNT(*) FROM (SELECT 1 FROM telemetry_records GROUP BY device_id, sequence, uptime_ms "
                       "HAVING COUNT(*) > 1)") == 0
    assert _count(out, "SELECT discharge_ah FROM pack_usage") == pytest.approx(2.0 * 24 / 3600 + 2.0 * (2 / 3.5) / 2 / 3600, abs=1e-6)


def test_daily_backup_snapshots_a_live_wal_database_and_keeps_only_its_own_files(tmp_path):
    import subprocess
    import sys as _sys

    dev = "bv-esp32s3-can-01"
    live = tmp_path / "telemetry" / "battvision.db"
    live.parent.mkdir()
    _legacy_db(live, version=8, rows=[(dev, s, 1000 + s * 1000, -2.0, None) for s in range(15)])
    writer = sqlite3.connect(live)  # a running service: WAL mode, uncheckpointed rows
    writer.execute("PRAGMA journal_mode=WAL")
    writer.execute("INSERT INTO telemetry_records (schema_version, device_id, sequence, timestamp, ts_ms, received_at, "
                   "source) SELECT schema_version, device_id, sequence + 100, timestamp, ts_ms, received_at, source "
                   "FROM telemetry_records WHERE id = 1")
    writer.commit()
    out = tmp_path / "backups" / "daily"
    out.mkdir(parents=True)
    keep_me = out.parent / "pre_cc2_final.db"
    keep_me.write_bytes(b"verified backup")
    for k in range(3):
        (out / f"daily_2026010{k}-000000.db").write_bytes(b"old")
    script = Path(__file__).resolve().parents[2] / "deploy" / "battvision-backup.py"
    before = mig.file_fingerprint(live)
    env = {"BV_BACKUP_SRC": str(live), "BV_BACKUP_DIR": str(out), "BV_BACKUP_KEEP": "2", "PATH": "/usr/bin:/bin"}
    res = subprocess.run([_sys.executable, str(script)], env=env, capture_output=True, text=True)
    after = mig.file_fingerprint(live)  # before the test's own writer closes (its close checkpoints the WAL)
    writer.close()
    assert res.returncode == 0, res.stderr
    assert "rows=16" in res.stdout  # the committed WAL row is in the snapshot
    snaps = sorted(out.glob("daily_*.db"))
    assert len(snaps) == 2 and snaps[-1].read_bytes() != b"old"
    assert keep_me.read_bytes() == b"verified backup"  # never touches anything but daily_*.db
    assert after["db"] == before["db"] and after["-wal"] == before["-wal"]
    digest, name = (out / f"{snaps[-1].name}.sha256").read_text().split()
    assert name == snaps[-1].name and mig.sha256_of(snaps[-1]) == digest


def test_runbook_commands_are_complete_and_its_checks_parse_the_real_api(client):
    import re
    import subprocess
    import sys as _sys

    root = Path(__file__).resolve().parents[2]
    text_ = (root / "docs" / "deployment" / "POLARITY_V2_RUNBOOK.md").read_text()
    blocks = re.findall(r"```bash\n(.*?)```", text_, flags=re.S)
    cmds = "\n".join(blocks)
    assert len(blocks) > 40
    assert not re.search(r"<[a-z_]+>|<stamp>|<pi>|TODO", cmds)  # no unresolved placeholders
    assert "127.0.0.1:8090" in cmds and not re.search(r"curl[^\n]*:8000", cmds)  # the Pi serves on 8090
    assert "battvision@10.20.20.3" in cmds and "usb-Espressif_USB_JTAG_serial_debug_unit_AC:A7:04:33:A2:38-if00" in cmds
    assert "/run/systemd/system/$U.d/hardware-presentation.conf" in cmds  # runtime drop-in: normal mode after reboot
    assert subprocess.run(["bash", "-n"], input=cmds, text=True).returncode == 0
    # the health() parser of the Variables block, fed with the real endpoint
    code = re.search(r"python3 -c \"(import json,sys; d=json.load\(sys.stdin\)\['deployment'\].*?)\"; \}", cmds).group(1)
    body = json.dumps(client.get("/api/v1/health").json())
    out = subprocess.run([_sys.executable, "-c", code], input=body, text=True, capture_output=True)
    assert out.returncode == 0, out.stderr
    assert "code schema 10" in out.stdout and "db schema 10" in out.stdout and "POSITIVE_CHARGE_NEGATIVE_DISCHARGE" in out.stdout
    assert "presentation False" in out.stdout
