"""The hardware as built: DALY BMS over CAN + MPU6050 (firmware bv-can-imu-1.2).

shared/hardware.json describes this build. The INA226, ADS1115, ACS758, DS18B20 probes and the
load switching are not fitted; their entries stay in the file with "fitted": false. These
tests check that the backend follows the file, and that a real packet from the firmware goes
through the serial parser and the ingest pipeline unchanged.
"""
from __future__ import annotations

import json
import os
import time
from pathlib import Path

import pytest

from app.config import HARDWARE_DOCUMENT, settings
from app.schemas.telemetry import TelemetryPacketV1
from app.services.capacity_tests import LOAD_BANK_NOT_FITTED
from app.services.state_store import state_store
from tools.fake_serial_esp32 import FakeEsp32

# One line exactly as firmware bv-can-imu-1.2 sent it over USB serial. The dashboard's tests
# read the same file (src/__tests__/builtHardware.test.ts).
REAL_PACKET_LINE = (
    Path(__file__).resolve().parents[2] / "shared" / "fixtures" / "firmware_bv_can_imu_1_2_packet.json"
).read_text().strip()
REAL_PACKET = json.loads(REAL_PACKET_LINE)


def _wait(predicate, timeout: float = 4.0) -> bool:
    end = time.monotonic() + timeout
    while time.monotonic() < end:
        if predicate():
            return True
        time.sleep(0.05)
    return False


# ---------------------------------------------------------------- shared/hardware.json
def test_config_describes_the_built_hardware():
    hw = settings.hardware
    assert settings.battery.topology == "4S3P" and settings.battery.pack_nominal_capacity_ah == 18.0
    assert hw.fitted_sensors == ("DALY", "MPU6050")
    for missing in ("INA226", "ADS1115", "ACS758-50B", "DS18B20"):
        assert not hw.sensor_fitted(missing)
    # every not-fitted part keeps its entry, so fitting it later is a JSON-only change
    assert {s["id"] for s in HARDWARE_DOCUMENT["sensors"]} == {"DALY", "MPU6050", "INA226", "ADS1115", "ACS758-50B", "DS18B20"}
    assert all(isinstance(s["fitted"], bool) for s in HARDWARE_DOCUMENT["sensors"])
    assert hw.load_bank_fitted is False and hw.load_bank_resistance_ohm == 2.5

    assert "CAN" in hw.bms_interface and "250" in hw.bms_interface
    assert (hw.can_tx_gpio, hw.can_rx_gpio, hw.i2c_sda_gpio, hw.i2c_scl_gpio) == (17, 18, 8, 9)
    # pins of parts that are not built carry no number
    assert (hw.onewire_gpio, hw.load_mosfet_gate_gpio, hw.daly_uart_tx_gpio, hw.daly_uart_rx_gpio) == (None, None, None, None)
    assert set(HARDWARE_DOCUMENT["controller"]["gpio_unused"]) >= {"onewire", "load_mosfet_gate", "buzzer", "ws2812b"}

    # every pack value is the DALY's, and its current direction is not confirmed yet
    assert (hw.pack_source, hw.group_voltage_source, hw.temperature_source) == ("DALY", "DALY", "DALY")
    assert hw.current_sign_verified is False
    sign = HARDWARE_DOCUMENT["bms"]["current_sign"]
    assert sign["verified"] is False and sign["convention"] == "POSITIVE_CHARGE_NEGATIVE_DISCHARGE"
    contracts = {c["device_id"]: c["input_convention"] for c in sign["device_contracts"]}
    assert contracts["bv-esp32s3-can-01"] == "POSITIVE_CHARGE_NEGATIVE_DISCHARGE"
    assert contracts["BV-ESP32-01"] == "POSITIVE_DISCHARGE_NEGATIVE_CHARGE"

    edge = HARDWARE_DOCUMENT["edge_computer"]
    assert (edge["hostname"], edge["dashboard_port"], edge["shared"]) == ("sirapay", 8090, True)
    assert HARDWARE_DOCUMENT["firmware"]["id"] == "bv-can-imu-1.2"
    assert HARDWARE_DOCUMENT["firmware"]["load_command"]["reply"]["reason"] == "NO_LOAD_HARDWARE"


def test_temperature_probes_are_the_daly_ntc_probes_with_no_location():
    t = settings.thresholds
    assert list(t.probe_ids.values()) == ["T1", "T2", "T3", "T4"]
    assert set(t.probe_roles.values()) == {"BMS_NTC"}
    assert set(t.probe_thresholds.values()) == {"cell_over_temperature_c"}
    assert t.probe_labels["TEMP-03"] == "BMS probe T3 (location not mapped)"
    assert all(p["nearest_groups"] == [] for p in HARDWARE_DOCUMENT["temperature_probes"])
    assert t.pack_probe_keys == ("TEMP-01", "TEMP-02", "TEMP-03", "TEMP-04")
    # the heatsink limits stay in the file for a heatsink probe fitted later; no probe uses them now
    assert t.heatsink_over_temperature_c.critical == 85.0


def test_pack_layout_is_the_u_shaped_series_path():
    layout = HARDWARE_DOCUMENT["pack_layout"]
    assert (layout["rows"], layout["cells_per_row"]) == (2, 6)
    assert [r["id"] for r in layout["row_order"]] == ["back", "front"]
    groups = {g["id"]: g for g in layout["groups"]}
    assert (groups["S1"]["row"], groups["S1"]["side"], groups["S1"]["terminal"]) == ("back", "right", "B-")
    assert (groups["S2"]["row"], groups["S2"]["side"]) == ("back", "left")
    assert (groups["S3"]["row"], groups["S3"]["side"]) == ("front", "left")
    assert (groups["S4"]["row"], groups["S4"]["side"], groups["S4"]["terminal"]) == ("front", "right", "B+")
    # each group is 3 cells wide (parallel count), and the cells fill both rows exactly once
    assert all(len(g["columns"]) == settings.battery.parallel_cells_per_group for g in layout["groups"])
    cells = sorted((g["row"], c) for g in layout["groups"] for c in g["columns"])
    assert cells == sorted((row, c) for row in ("back", "front") for c in range(1, 7))
    assert [(k["from"], k["to"], k["plate"], k["balance_lead"]) for k in layout["links"]] == [
        ("S1", "S2", "bottom", "B1"), ("S2", "S3", "top", "B2"), ("S3", "S4", "bottom", "B3"),
    ]
    assert [(t["id"], t["group"], t["plate"], t["position"], t["end"]) for t in layout["terminals"]] == [
        ("B-", "S1", "top", "right end", "right"), ("B+", "S4", "top", "right end", "right"),
    ]
    assert layout["bms_side"] == "front"
    cell = HARDWARE_DOCUMENT["pack"]["cell"]
    assert (cell["diameter_mm"], cell["height_mm"]) == (32.0, 70.0)
    assert layout["series_path"] == ["B-", "S1", "S2", "S3", "S4", "B+"] and layout["path_shape"] == "U"


# ---------------------------------------------------------------- the real packet
def test_real_packet_parses_through_the_serial_transport():
    packet = state_store.serial_transport.parse_frame(REAL_PACKET_LINE)
    assert packet.device_id == "bv-esp32s3-can-01" and packet.schema_version == "1.1"
    assert packet.source.value == "SERIAL_HARDWARE" and packet.timestamp is None
    assert packet.state_of_charge is None and packet.bms.soc == 73.5
    assert packet.gyroscope.model_dump() == {"x": None, "y": None, "z": None}
    # vibration over the last 1 s window, as the firmware computed it
    assert packet.adc_channels == {"VIB_RMS_G": 0.004, "VIB_PEAK_G": 0.012}
    assert packet.sensor_status["BMS_CAN"] == "OK" and packet.sensor_status["INA226"] == "NOT_FITTED"


def test_real_packet_is_stored_as_sent_through_parser_and_pipeline(client):
    packet = state_store.serial_transport.parse_frame(REAL_PACKET_LINE)
    outcome = state_store.pipeline.process(packet, "SERIAL")
    assert outcome.result.accepted is True and outcome.result.validation_warnings == []
    assert [m["event"] for m in outcome.messages] == ["telemetry"]  # no alert fires on a healthy pack

    row = client.get("/api/v1/telemetry/history").json()["records"][0]
    assert row["device_id"] == "bv-esp32s3-can-01" and row["sequence"] == 1
    assert row["source"] == "SERIAL_HARDWARE"
    assert row["received_at"] and row["timestamp"] == row["received_at"]  # the ESP32 has no clock
    # Real firmware bv-can-imu-1.2 emits the DALY's native sign (+ = charge, - = discharge),
    # which IS the canonical convention: stored as sent, never inverted, raw kept alongside.
    assert row["pack_voltage"] == 13.30 and row["pack_current"] == -0.20 and row["power"] == -2.66
    assert row["raw_pack_current"] == -0.20 and row["raw_power"] == -2.66
    assert row["raw_bms_current"] == -0.20
    assert row["input_current_convention"] == "POSITIVE_CHARGE_NEGATIVE_DISCHARGE"
    assert row["current_sign_inverted"] is False
    assert row["temperatures"] == {"TEMP-01": 25.0, "TEMP-02": 25.0, "TEMP-03": 25.0, "TEMP-04": 26.0}
    assert row["accelerometer"] == {"x": -0.08, "y": -0.01, "z": 1.05}
    assert row["gyroscope"] == {"x": None, "y": None, "z": None}  # not read: null, never 0
    assert row["group_voltages"] == [3.335, 3.336, 3.336, 3.333] == row["cell_voltages"]
    assert row["imbalance_mv"] == pytest.approx(3.0)
    assert row["current_acs758"] is None and row["load_on"] is False
    assert row["bms"] == REAL_PACKET["bms"]  # canonical already: the BMS current is stored as sent (-0.20 A)
    # top-level SoC is null in the packet: the backend starts its estimate from the DALY SoC
    assert row["state_of_charge"] == 73.5

    rules = {r["id"]: r for r in outcome.result.snapshot["rules"]}
    # one packet of a healthy pack: everything judged passes; what needs history waits for it
    waiting = {k for k, r in rules.items() if r["state"] == "NOT_EVALUATED"}
    assert waiting == {"TEMP_RISE", "SOH_LEVEL", "IR_RISE", "VIBRATION"}
    assert {r["state"] for k, r in rules.items() if k not in waiting} == {"PASS"}
    assert rules["TEMP_RISE"]["explanation"] == "Needs 2 min of probe readings."
    assert rules["VIBRATION"]["explanation"] == "Learning baseline: 0 of 60 min of resting data."
    assert rules["SENSOR_FAULT"]["observed_label"] == "all sensors reporting"  # a null gyroscope is not a fault
    # one rule on the hottest / coldest BMS probe (their place in the pack is not mapped)
    assert rules["TEMP_PACK"]["name"] == "Pack temperature (BMS probes)"
    assert rules["TEMP_PACK"]["observed"] == 26.0 and rules["TEMP_PACK"]["target_id"] == "T4"
    assert rules["TEMP_PACK"]["observed_label"] == "hottest 26.0 °C on T4 · coldest 25.0 °C on T1"
    # -0.2 A (a small discharge) is inside the 0.3 A dead-band: the pack is at rest, so the rest limits apply
    assert rules["CELL_OVER_VOLTAGE"]["pack_state"] == "REST" and rules["CELL_OVER_VOLTAGE"]["bms_trip_label"] == "3.65 V"
    assert not any(rule_id.startswith("TEMP_T") for rule_id in rules)
    assert rules["CELL_OVER_VOLTAGE"]["observed_label"] == "3.336 V on S2 (DALY)"
    assert rules["DISCHARGE_OVER_CURRENT"]["observed"] == pytest.approx(0.2)

    sensors = {s["sensor_id"]: s for s in client.get("/api/v1/sensors").json()["sensors"]}
    assert sensors["DALY"]["status"] == "CONNECTED" and sensors["DALY"]["interface"].startswith("CAN")
    assert sensors["DALY"]["pack_voltage_v"] == 13.30 and sensors["DALY"]["pack_current_a"] == -0.20
    assert sensors["MPU6050"]["status"] == "OK" and sensors["MPU6050"]["last_value"]["z"] == 1.05
    for missing in ("INA226", "ADS1115", "ACS758-50B"):
        assert sensors[missing]["status"] == "NOT_FITTED" and sensors[missing]["last_value"] is None
    assert [sensors[f"TEMP-0{k}"]["last_value"] for k in (1, 2, 3, 4)] == [25.0, 25.0, 25.0, 26.0]

    bms = client.get("/api/v1/status").json()["bms"]
    assert bms["status"] == "CONNECTED" and "CAN" in bms["interface"]
    assert bms["latest"]["remaining_capacity_ah"] == 13.23 and bms["latest"]["state"] == "IDLE"


def test_real_packet_over_the_serial_bridge(make_client, pty_pair):
    master, path = pty_pair
    client = make_client(serial_port=path)
    assert _wait(lambda: state_store.bridge is not None and state_store.bridge.is_open)
    os.write(master, (REAL_PACKET_LINE + "\n").encode())
    assert _wait(lambda: client.get("/api/v1/telemetry/history").json()["record_count"] == 1)
    row = client.get("/api/v1/telemetry/history").json()["records"][0]
    assert row["pack_voltage"] == 13.30 and row["bms"]["soc"] == 73.5
    status = client.get("/api/v1/status").json()
    assert status["link"]["esp32_link"] == "CONNECTED" and status["link"]["bad_frames"] == 0


# ---------------------------------------------------------------- no load switching
def test_capacity_test_is_refused_because_the_load_bank_is_not_fitted(client):
    state_store.pipeline.process(state_store.serial_transport.parse_frame(REAL_PACKET_LINE), "SERIAL")
    res = client.post("/api/v1/capacity-tests/start", json={})
    assert res.status_code == 409
    assert res.json()["detail"] == LOAD_BANK_NOT_FITTED
    assert res.json()["detail"] == "Load bank not fitted in this build - capacity tests need a controlled discharge"
    tests = client.get("/api/v1/capacity-tests").json()
    assert tests["count"] == 0 and tests["running"] is None


def _read_serial(master: int, timeout: float) -> str:
    """Everything the backend wrote to the serial port within `timeout` seconds."""
    import select

    out = b""
    end = time.monotonic() + timeout
    while time.monotonic() < end:
        readable, _, _ = select.select([master], [], [], 0.1)
        if readable:
            out += os.read(master, 4096)
    return out.decode()


def test_no_load_command_reaches_the_esp32_when_the_start_is_refused(make_client, pty_pair):
    master, path = pty_pair
    client = make_client(serial_port=path)
    assert _wait(lambda: state_store.bridge is not None and state_store.bridge.is_open)
    os.write(master, (REAL_PACKET_LINE + "\n").encode())
    assert _wait(lambda: client.get("/api/v1/telemetry/history").json()["record_count"] == 1)
    assert client.post("/api/v1/capacity-tests/start", json={}).status_code == 409
    written = _read_serial(master, timeout=2.5)
    assert "HB" in written  # the bridge is writing (heartbeats), so a LOAD command would show here
    assert "LOAD" not in written


@pytest.mark.usefixtures("as_designed_hardware")
def test_firmware_12_load_on_refusal_aborts_a_test_if_one_is_started_anyway(client):
    """If the file is ever changed to fitted = true while the firmware still has no load
    hardware, the firmware's own answer ends the test."""
    state_store.pipeline.process(
        TelemetryPacketV1.model_validate({**REAL_PACKET, "source": "SIMULATION", "device_id": "BV-TEST"}), "HTTP"
    )
    test_id = client.post("/api/v1/capacity-tests/start", json={}).json()["test_id"]
    state_store.on_device_message({"type": "ack", "cmd": "LOAD_ON", "ok": False, "reason": "NO_LOAD_HARDWARE", "id": test_id})
    run = client.get(f"/api/v1/capacity-tests/{test_id}").json()
    assert run["status"] == "ABORTED" and "NO_LOAD_HARDWARE" in run["stop_reason"]


# ---------------------------------------------------------------- the fake follows the build
def test_fake_esp32_mimics_firmware_12_when_built_as_configured():
    dev = FakeEsp32(soc_pct=73.5, daly_native=True)  # --daly-native: exactly firmware 1.2's packet
    pkt = dev.packet(1.0)
    TelemetryPacketV1.model_validate(pkt)
    assert set(pkt) == set(REAL_PACKET) and set(pkt["bms"]) == set(REAL_PACKET["bms"])
    assert pkt["sensor_status"] == REAL_PACKET["sensor_status"]
    assert pkt["gyroscope"] == {"x": None, "y": None, "z": None} and pkt["current_acs758"] is None
    assert set(pkt["adc_channels"]) == {"VIB_RMS_G", "VIB_PEAK_G"}
    assert pkt["group_voltages"] == pkt["bms"]["cell_voltages"]  # the DALY cells, not separate taps
    assert pkt["bms"]["ntc"] == list(pkt["temperatures"].values())
    assert pkt["pack_voltage"] == round(pkt["pack_voltage"], 1)  # DALY resolution: 0.1 V

    dev.handle_command("LOAD ON CAP-9")
    assert json.loads(dev.outbox[-1]) == {"type": "ack", "cmd": "LOAD_ON", "ok": False, "reason": "NO_LOAD_HARDWARE", "id": "CAP-9"}
    assert dev.load_on is False and dev.packet(1.0)["load_on"] is False
    status = json.loads(dev.status_line("REQUEST"))
    assert status["load_hardware"] is False and status["daly"]["bus"] == "CAN" and status["fake"] is True


# ---------------------------------------------------------------- fitting a part again
@pytest.mark.usefixtures("as_designed_hardware")
def test_marking_the_sensors_fitted_brings_their_readings_and_labels_back(client):
    """The earlier design is one change of "fitted" flags away: nothing else needs editing."""
    designed = {**REAL_PACKET, "source": "SIMULATION", "device_id": "BV-TEST", "current_acs758": 0.25,
                "group_voltages": [3.335, 3.371, 3.336, 3.333], "cell_voltages": [3.335, 3.371, 3.336, 3.333]}
    outcome = state_store.pipeline.process(TelemetryPacketV1.model_validate(designed), "HTTP")
    rules = {r["id"]: r for r in outcome.result.snapshot["rules"]}
    assert rules["CELL_OVER_VOLTAGE"]["observed_label"] == "3.371 V on S2 (ADS1115 tap)"
    sensors = {s["sensor_id"]: s for s in client.get("/api/v1/sensors").json()["sensors"]}
    assert sensors["ACS758-50B"]["fitted"] is True and sensors["ACS758-50B"]["last_value"] == 0.25
    assert sensors["INA226"]["last_value"] == 13.30 and sensors["INA226"]["pack_current_a"] == -0.20
    assert "pack_current_a" not in sensors["DALY"]  # the INA226 is the pack source again
    assert sensors["TEMP-01"]["interface"] == "1-Wire (DS18B20)"


# ---------------------------------------------------------------- vibration (adc_channels)
def test_vibration_from_adc_channels_is_stored_and_returned(client):
    packet = state_store.serial_transport.parse_frame(REAL_PACKET_LINE)
    outcome = state_store.pipeline.process(packet, "SERIAL")
    # the live snapshot (WebSocket "telemetry" event and /telemetry/latest)
    assert outcome.result.snapshot["vibration"] == {"rms_g": 0.004, "peak_g": 0.012}
    assert outcome.result.snapshot["adc_channels"] == {"VIB_RMS_G": 0.004, "VIB_PEAK_G": 0.012}
    latest = client.get("/api/v1/telemetry/latest").json()["data"]
    assert latest["vibration"] == {"rms_g": 0.004, "peak_g": 0.012}
    # the stored row (history)
    row = client.get("/api/v1/telemetry/history").json()["records"][0]
    assert row["vibration"] == {"rms_g": 0.004, "peak_g": 0.012}


def test_a_packet_without_vibration_stores_null_never_zero(client):
    no_vib = {**REAL_PACKET, "sequence": 2, "adc_channels": {}}
    state_store.pipeline.process(TelemetryPacketV1.model_validate(no_vib), "SERIAL")
    row = client.get("/api/v1/telemetry/history").json()["records"][0]
    assert row["vibration"] == {"rms_g": None, "peak_g": None}
    partial = {**REAL_PACKET, "sequence": 3, "adc_channels": {"VIB_RMS_G": 0.0051, "VIB_PEAK_G": None}}
    state_store.pipeline.process(TelemetryPacketV1.model_validate(partial), "SERIAL")
    latest = client.get("/api/v1/telemetry/latest").json()["data"]
    assert latest["vibration"] == {"rms_g": 0.0051, "peak_g": None}


def test_an_older_database_gets_the_vibration_columns(tmp_path):
    """A v5 database (no vibration columns) is migrated in place; its rows keep null."""
    import sqlite3

    from app.database.connection import DB_SCHEMA_VERSION, build_engine, init_database

    path = tmp_path / "v5.db"
    con = sqlite3.connect(path)
    con.execute("CREATE TABLE telemetry_records (id INTEGER PRIMARY KEY, schema_version VARCHAR(8), device_id VARCHAR(64), "
                "sequence INTEGER, timestamp VARCHAR(64), received_at VARCHAR(64), source VARCHAR(32))")
    con.execute("INSERT INTO telemetry_records (schema_version, device_id, sequence, timestamp, received_at, source) "
                "VALUES ('1.1', 'OLD', 1, '2026-11-01T00:00:00+00:00', '2026-11-01T00:00:00+00:00', 'SERIAL_HARDWARE')")
    con.commit()
    con.close()
    engine = build_engine(path)
    try:
        init_database(engine)
        with engine.connect() as conn:
            from sqlalchemy import text

            cols = {row[1] for row in conn.execute(text("PRAGMA table_info(telemetry_records)"))}
            assert {"vib_rms_g", "vib_peak_g"} <= cols
            assert conn.execute(text("SELECT vib_rms_g, vib_peak_g FROM telemetry_records")).fetchall() == [(None, None)]
            assert conn.execute(text("SELECT MAX(version) FROM schema_migrations")).scalar() == DB_SCHEMA_VERSION == 10
    finally:
        engine.dispose()


def test_system_endpoint_reports_the_firmware_status_line(client):
    assert client.get("/api/v1/system").json()["device_status"] is None  # nothing received yet: null, not a guess
    state_store.on_device_message({"type": "status", "event": "BOOT", "firmware": "bv-can-imu-1.2", "device_id": "bv-esp32s3-can-01"})
    status = client.get("/api/v1/system").json()["device_status"]
    assert status["firmware"] == "bv-can-imu-1.2" and status["event"] == "BOOT" and status["received_at"]
