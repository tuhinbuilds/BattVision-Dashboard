"""Automated test suite for BattVision Offline Edge Backend."""
from __future__ import annotations

import json
import sys
from datetime import datetime, timedelta, timezone
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

# Ensure backend/ is importable
BACKEND_DIR = Path(__file__).resolve().parents[1]
if str(BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(BACKEND_DIR))

from app.config import HARDWARE_CONFIG_PATH, settings
from app.diagnostics.alert_rules import AlertRuleEngine, HealthInputs, RuleInputs, RuleState
from app.hardware.bms_adapter import DalySmartBMSAdapter
from app.hardware.serial_transport import LineFramedTelemetryTransport, PacketParseError
from app.ml.health_services import RemainingUsefulLifeService, StateOfHealthService
from app.ml.inference_engine import EdgeMLInferenceEngine
from app.schemas.telemetry import DataSourceType, TelemetryPacketV1
from app.telemetry.soc_service import CoulombCountingSoCService
from tools.simulated_esp32_sender import build_simulated_packet


def test_health_and_initial_honest_offline_state(client: TestClient):
    res = client.get("/api/v1/health")
    assert res.status_code == 200
    body = res.json()
    assert body["status"] == "OK"
    assert body["database_connected"] is True
    assert body["ml_status"] == "MODEL_NOT_DEPLOYED"
    assert body["bms_status"] == "NOT_CONFIGURED"
    assert body["freshness"] == "OFFLINE"

    latest = client.get("/api/v1/telemetry/latest").json()
    assert latest["available"] is False
    assert latest["data"] is None


def test_ingest_valid_packet_and_derived_power_and_sqlite_history(client: TestClient):
    pkt = build_simulated_packet(seq=1, soc_pct=80.0, drop_temp3=True)
    res = client.post("/api/v1/telemetry/ingest", json=pkt)
    assert res.status_code == 200
    body = res.json()
    assert body["accepted"] is True
    assert body["source"] == "SIMULATION"

    latest = client.get("/api/v1/telemetry/latest").json()
    assert latest["available"] is True
    data = latest["data"]
    assert data["pack_voltage"] == pkt["pack_voltage"]
    assert data["power"] == round(pkt["pack_voltage"] * pkt["pack_current"], 2)
    # Missing TEMP-03 MUST remain null (None), never coerced to 0
    assert data["temperatures"]["TEMP-03"] is None

    hist = client.get("/api/v1/telemetry/history?limit=10").json()
    assert hist["record_count"] == 1
    assert hist["records"][0]["temperatures"]["TEMP-03"] is None


def test_invalid_packets_rejected():
    transport = LineFramedTelemetryTransport()
    with pytest.raises(PacketParseError):
        transport.parse_frame("{not valid json")

    with pytest.raises(PacketParseError):
        transport.parse_frame('{"schema_version":"9.9","device_id":"X","sequence":1,"timestamp":"2026-01-01T00:00:00Z","source":"SIMULATION"}')

    with pytest.raises(PacketParseError):
        transport.parse_frame('{"schema_version":"1.0","device_id":"X","sequence":1,"timestamp":"not-a-date","source":"SIMULATION"}')


def test_duplicate_and_sequence_gap_detection(client: TestClient):
    p1 = build_simulated_packet(seq=10, soc_pct=75.0)
    r1 = client.post("/api/v1/telemetry/ingest", json=p1).json()
    assert r1["accepted"] is True

    # Duplicate sequence 10
    r_dup = client.post("/api/v1/telemetry/ingest", json=p1).json()
    assert r_dup["accepted"] is False
    assert r_dup["duplicate"] is True

    # Sequence gap 10 -> 14 (gap of 3)
    p3 = build_simulated_packet(seq=14, soc_pct=74.8)
    r_gap = client.post("/api/v1/telemetry/ingest", json=p3).json()
    assert r_gap["accepted"] is True
    assert r_gap["sequence_gap"] == 3


def test_config_endpoint_returns_shared_hardware_json_unchanged(client: TestClient):
    with HARDWARE_CONFIG_PATH.open("r", encoding="utf-8") as handle:
        on_disk = json.load(handle)
    assert HARDWARE_CONFIG_PATH.name == "hardware.json"
    assert HARDWARE_CONFIG_PATH.parent.name == "shared"

    res = client.get("/api/v1/config")
    assert res.status_code == 200
    assert res.json() == on_disk
    assert list(res.json().keys()) == list(on_disk.keys())


def test_derived_pack_values_are_4s3p():
    b = settings.battery
    assert b.pack_id == "BV-PACK-4S3P"
    assert b.topology == "4S3P"
    assert b.cell_count == 12
    assert b.series_groups == 4 and b.parallel_cells_per_group == 3
    assert b.pack_nominal_voltage_v == 12.8
    assert b.pack_full_charge_voltage_v == 14.6
    assert b.pack_cutoff_voltage_v == 10.0
    assert b.pack_nominal_capacity_ah == 18.0
    assert b.pack_nominal_energy_wh == 230.4
    # Thresholds, timeouts and bounds come from the same document
    doc = json.loads(HARDWARE_CONFIG_PATH.read_text(encoding="utf-8"))
    assert settings.thresholds.cell_over_voltage_v.warning == doc["thresholds"]["cell_over_voltage_v"]["warning"]
    assert settings.thresholds.heatsink_over_temperature_c.critical == doc["thresholds"]["heatsink_over_temperature_c"]["critical"]
    assert settings.thresholds.freshness_stale_seconds == doc["timeouts"]["stream_stale_seconds"]
    assert settings.sensor_validation_bounds["pack_voltage_v"] == tuple(doc["validation_bounds"]["pack_voltage_v"])


def test_status_reports_shared_pack_spec_and_daly_placeholder(client: TestClient):
    body = client.get("/api/v1/status").json()
    assert body["battery_spec"]["topology"] == "4S3P"
    assert body["battery_spec"]["pack_nominal_capacity_ah"] == 18.0
    assert body["hardware_config"]["edge_computer_model"] == "Raspberry Pi 4 Model B"
    assert body["soh"]["reference_capacity_ah"] == 18.0
    assert body["bms"]["status"] == "NOT_CONFIGURED"
    assert body["bms"]["connected"] is False
    assert "DALY" in body["bms"]["model"]
    assert DalySmartBMSAdapter().read_group_voltages() is None


RULE_CASES = json.loads((BACKEND_DIR.parent / "shared" / "alert_rule_cases.json").read_text(encoding="utf-8"))
PROBE_KEYS = {pid: key for key, pid in settings.thresholds.probe_ids.items()}


def case_inputs(step_input: dict) -> RuleInputs:
    """Builds the rules' inputs from a shared case (the dashboard builds a snapshot from the same case)."""
    base = RULE_CASES["base"]
    x = {**base, **step_input}
    bms = None if x.get("bms") is None else {**base["bms"], **(step_input.get("bms") or {})}
    health = {**base["health"], **(step_input.get("health") or {})}
    stale_after = settings.thresholds.pi_link_lost_seconds
    return RuleInputs(
        source=x["source"],
        pack_voltage=x["pack_voltage"],
        pack_current=x["pack_current"],
        group_voltages=list(x["groups"] or []),
        bms_cell_voltages=list(x["bms_cells"] or []),
        temperatures={PROBE_KEYS[pid]: v for pid, v in x["temps"].items()},
        accel=tuple(x["accel"]) if x["accel"] else (None, None, None),
        stream_age_s=x["stream_age_s"],
        stream_up=x["stream_age_s"] is not None and x["stream_age_s"] <= stale_after,
        bms_age_s=x["bms_age_s"],
        bms_present=bms is not None,
        bms_soc=bms["soc"] if bms else None,
        bms_state=bms["state"] if bms else None,
        chg_mos=bms["chg_mos"] if bms else None,
        dsg_mos=bms["dsg_mos"] if bms else None,
        protection_flags=bms["protection_flags"] if bms else None,
        fault_code=bms["fault_code"] if bms else None,
        vib_rms_g=x["vib_rms_g"],
        health=HealthInputs(**health),
    )


def case_steps(case: dict):
    """(time, input, expect) per evaluation: a plain case is judged again after hold_s."""
    if "steps" in case:
        return [(st["at_s"], st["input"], st["expect"]) for st in case["steps"]]
    return [(0.0, case["input"], {}), (float(RULE_CASES["hold_s"]), case["input"], case["expect"])]


def case_state(case: dict) -> RuleState:
    vib = case.get("vib_baseline")
    minutes = tuple((m - vib["minutes"], vib["rms_g"]) for m in range(vib["minutes"])) if vib else ()
    return RuleState(levels=dict(case.get("prev") or {}), vib_minutes=minutes)


def check_expect(by_id: dict, expect: dict, where: str) -> None:
    for rule_id, state in expect.items():
        if state == "ABSENT":
            assert rule_id not in by_id, f"{where}: {rule_id} must not exist"
            continue
        assert by_id[rule_id].state == state, f"{where} {rule_id}: {by_id[rule_id].observed_label} · {by_id[rule_id].explanation}"
        if state == "NOT_EVALUATED":
            assert by_id[rule_id].observed is None and by_id[rule_id].provenance == "UNAVAILABLE"


@pytest.mark.parametrize("case", RULE_CASES["cases"], ids=[c["name"] for c in RULE_CASES["cases"]])
def test_shared_rule_cases(case):
    engine = AlertRuleEngine(settings.thresholds, settings.battery)
    state = case_state(case)
    by_id = {}
    for at_s, step_input, expect in case_steps(case):
        results, state = engine.evaluate(case_inputs(step_input), state, float(at_s))
        by_id = {r.id: r for r in results}
        assert len(by_id) == len(results), "each rule is reported once per evaluation"
        check_expect(by_id, expect, f"t={at_s}")
    for rule_id, target in case.get("target", {}).items():
        assert by_id[rule_id].target_id == target


RULE_IDS = [
    "CELL_OVER_VOLTAGE", "CELL_UNDER_VOLTAGE", "PACK_OVER_VOLTAGE", "PACK_UNDER_VOLTAGE", "CELL_IMBALANCE",
    "TEMP_PACK", "TEMP_SPREAD", "TEMP_RISE", "DISCHARGE_OVER_CURRENT", "CHARGE_OVER_CURRENT", "SMALL_CURRENT",
    "BMS_SOC", "SOH_LEVEL", "IR_RISE", "BMS_PROTECTION", "BMS_MOSFET", "PI_LINK", "BMS_LINK", "VIBRATION", "SENSOR_FAULT",
]


def test_rule_set_matches_the_dashboard_ids():
    results, _ = AlertRuleEngine(settings.thresholds, settings.battery).evaluate(case_inputs({}))
    assert [r.id for r in results] == RULE_IDS


def test_each_rule_shows_its_limits_and_the_bms_trip_setting():
    engine = AlertRuleEngine(settings.thresholds, settings.battery)
    results, _ = engine.evaluate(case_inputs({"pack_current": 2.0, "groups": [3.61, 3.55, 3.55, 3.55], "bms_cells": None}), RuleState(), 0.0)
    results, _ = engine.evaluate(case_inputs({"pack_current": 2.0, "groups": [3.61, 3.55, 3.55, 3.55], "bms_cells": None}), _, 30.0)
    by_id = {r.id: r for r in results}
    cell = by_id["CELL_OVER_VOLTAGE"]
    assert cell.state == "INFO" and cell.pack_state == "CHARGE" and cell.limit_key == "cell_over_voltage_charging_v"
    assert cell.threshold_label == "charging: info ≥ 3.60 V · warning ≥ 3.67 V · critical ≥ 3.70 V"
    assert cell.bms_trip_label == "3.65 V" and "Top of charge / balancing" in cell.explanation
    assert by_id["PACK_UNDER_VOLTAGE"].bms_trip_label == "10.00 V"
    assert by_id["CHARGE_OVER_CURRENT"].bms_trip_label == "10.0 A" and by_id["DISCHARGE_OVER_CURRENT"].bms_trip_label == "20.0 A"
    assert by_id["CELL_IMBALANCE"].bms_trip_label == "300 mV"
    assert by_id["TEMP_PACK"].bms_trip_label == "50 °C"  # charging: the DALY's charge over-temperature
    assert by_id["SOH_LEVEL"].bms_trip_label == ""  # the BMS has no SoH limit
    assert by_id["BMS_SOC"].threshold_label == "warning < 20 % · critical < 10 % · info ≥ 100 %"


def test_a_pending_raise_says_when_it_will_show():
    engine = AlertRuleEngine(settings.thresholds, settings.battery)
    results, state = engine.evaluate(case_inputs({"pack_current": -16.0}), RuleState(), 0.0)
    results, state = engine.evaluate(case_inputs({"pack_current": -16.0}), state, 6.0)
    dsg = next(r for r in results if r.id == "DISCHARGE_OVER_CURRENT")
    assert dsg.state == "PASS" and dsg.pending_label == "warning in 4 s"


def test_re_judging_the_last_packet_does_not_add_it_to_the_histories_again():
    engine = AlertRuleEngine(settings.thresholds, settings.battery)
    _, state = engine.evaluate(case_inputs({}), RuleState(), 0.0)
    _, again = engine.evaluate(case_inputs({}), state, 2.0, new_sample=False)
    assert again.temps == state.temps


def test_no_packet_at_all_is_not_evaluated_except_the_pi_link():
    from app.telemetry.ingestion import rule_inputs_for

    results, _ = AlertRuleEngine(settings.thresholds, settings.battery).evaluate(rule_inputs_for(None, None, None))
    by_id = {r.id: r.state for r in results}
    assert by_id.pop("PI_LINK") == "WARNING"
    assert set(by_id.values()) == {"NOT_EVALUATED"}


def test_firing_rule_is_stored_once_and_broadcast_with_the_shared_ids(client: TestClient, rule_clock):
    # 16 A discharge (-16 A canonical; warning > 15 A) must hold 10 s (the current debounce) before it raises
    first = build_simulated_packet(seq=6, soc_pct=60.0)
    first["pack_current"] = -16.0
    pkt = build_simulated_packet(seq=7, soc_pct=60.0)
    pkt["pack_current"] = -16.2
    with client.websocket_connect("/ws/telemetry") as ws:
        handshake = ws.receive_json()
        assert set(handshake["data"]) >= {"system_id", "active_source", "freshness", "ml_status", "bms_status", "link", "time_sync"}
        res = client.post("/api/v1/telemetry/ingest", json=first).json()
        pending = {r["id"]: r for r in ws.receive_json()["data"]["rules"]}["DISCHARGE_OVER_CURRENT"]
        assert pending["state"] == "PASS" and pending["pending_label"] == "warning in 10 s"  # not yet
        for _ in range(res["new_alerts"]):
            assert ws.receive_json()["data"]["rule_id"] != "DISCHARGE_OVER_CURRENT"
        rule_clock.advance(10.0)
        res = client.post("/api/v1/telemetry/ingest", json=pkt).json()
        assert res["accepted"] is True
        telemetry = ws.receive_json()
        assert telemetry["event"] == "telemetry"
        rules = {r["id"]: r for r in telemetry["data"]["rules"]}
        assert rules["DISCHARGE_OVER_CURRENT"]["state"] == "WARNING"
        assert rules["DISCHARGE_OVER_CURRENT"]["bms_trip_label"] == "20.0 A"
        hottest_key = max(pkt["temperatures"], key=lambda k: pkt["temperatures"][k])
        assert rules["TEMP_PACK"]["target_kind"] == "PROBE"
        assert rules["TEMP_PACK"]["target_id"] == settings.thresholds.probe_ids[hottest_key]  # the hottest probe
        alerts = []
        for _ in range(res["new_alerts"]):
            msg = ws.receive_json()
            assert msg["event"] == "diagnostic_alert"
            alerts.append(msg["data"])
    dsg = next(a for a in alerts if a["rule_id"] == "DISCHARGE_OVER_CURRENT")
    assert dsg["severity"] == "WARNING" and dsg["state"] == "WARNING" and dsg["data_source"] == "SIMULATION"

    # the same level on the next packet is not a new event (stored on transitions only)
    rule_clock.advance(1.0)
    pkt2 = build_simulated_packet(seq=8, soc_pct=60.0)
    pkt2["pack_current"] = -15.4
    client.post("/api/v1/telemetry/ingest", json=pkt2)
    events = client.get("/api/v1/diagnostics/events").json()
    assert [e["rule_id"] for e in events["stored_events"]].count("DISCHARGE_OVER_CURRENT") == 1
    assert {r["id"] for r in events["current_evaluation"]} >= {"CELL_OVER_VOLTAGE", "TEMP_PACK", "PI_LINK"}
    assert {r["id"] for r in client.get("/api/v1/alerts/rules").json()["rules"]} == set(rules)

    sensors = {s["sensor_id"]: s for s in client.get("/api/v1/sensors").json()["sensors"]}
    # As built: no INA226, so the pack voltage and current are the DALY's own readings, and
    # the four probes are the DALY NTC probes (location not mapped).
    assert sensors["INA226"]["status"] == "NOT_FITTED" and sensors["INA226"]["pack_current_a"] is None
    assert sensors["DALY"]["pack_current_a"] == -15.4 and sensors["DALY"]["current_sign_verified"] is False
    assert sensors["TEMP-03"]["role"] == "BMS_NTC" and sensors["TEMP-03"]["interface"] == "DALY NTC (CAN)"
    assert sensors["TEMP-03"]["label"] == "BMS probe T3 (location not mapped)"


def test_hysteresis_on_the_wire_a_value_hovering_at_the_limit_fires_once(client: TestClient, rule_clock):
    now = datetime.now(timezone.utc)
    amps = [-15.6, -15.6, -14.8, -15.2, -14.6, -15.3, -14.7, -15.1]  # flapping around the 15 A warning
    for k, a in enumerate(amps):
        pkt = build_simulated_packet(seq=20 + k, soc_pct=60.0)
        pkt["timestamp"] = (now - timedelta(seconds=20 - k)).isoformat()
        pkt["pack_current"] = a
        assert client.post("/api/v1/telemetry/ingest", json=pkt).status_code == 200
        rule_clock.advance(10.0 if k == 0 else 1.0)
    events = client.get("/api/v1/diagnostics/events").json()["stored_events"]
    # raised once after 10 s; it clears only below 14.5 A (0.5 A hysteresis), so it never flaps
    assert [e["rule_id"] for e in events].count("DISCHARGE_OVER_CURRENT") == 1


def test_a_short_spike_is_not_stored(client: TestClient, rule_clock):
    for k, a in enumerate([-16.5, -16.5, -5.0]):  # 16.5 A for 5 s only: under the 10 s debounce
        pkt = build_simulated_packet(seq=40 + k, soc_pct=60.0)
        pkt["pack_current"] = a
        client.post("/api/v1/telemetry/ingest", json=pkt)
        rule_clock.advance(5.0)
    events = client.get("/api/v1/diagnostics/events").json()["stored_events"]
    assert "DISCHARGE_OVER_CURRENT" not in [e["rule_id"] for e in events]


def test_coulomb_counting_soc_service():
    soc = CoulombCountingSoCService()
    assert soc.reference_capacity_ah == 18.0
    t0 = datetime(2026, 11, 18, 10, 0, 0, tzinfo=timezone.utc)
    soc.calibrate(80.0, t0.isoformat())
    # Discharge 6 A (-6 A canonical) for 180 one-second samples (0.05 h) => 0.3 Ah => 1.666…% of 18 Ah
    for k in range(1, 181):
        res = soc.update((t0 + timedelta(seconds=k)).isoformat(), pack_current_a=-6.0, pack_voltage_v=12.8)
    t1 = t0 + timedelta(seconds=180)
    assert res.soc_pct == pytest.approx(80 - 0.3 / 18 * 100, abs=0.05)
    assert res.calibrated is True

    # Missing current holds SoC without fabricating movement
    t2 = t1 + timedelta(seconds=60)
    held = soc.update(t2.isoformat(), pack_current_a=None)
    assert held.status == "MISSING_CURRENT_HELD"
    assert held.soc_pct == pytest.approx(80 - 0.3 / 18 * 100, abs=0.05)

    # One 180 s wall-clock step is a gap: held, never integrated (the old 300 s fallback is gone)
    gap = CoulombCountingSoCService(initial_soc_pct=50.0)
    gap.update(t0.isoformat(), pack_current_a=-6.0, pack_voltage_v=12.8)
    after = gap.update(t1.isoformat(), pack_current_a=-6.0, pack_voltage_v=12.8)
    assert after.soc_pct == 50.0 and after.unmonitored_s == 180.0

    # Full-charge anchor: label_full_pack_v (14.4 V) with the charge current tapered below the stop current
    fresh = CoulombCountingSoCService(initial_soc_pct=90.0)
    fresh.update(t0.isoformat(), pack_current_a=5.0, pack_voltage_v=14.2)
    bulk = fresh.update((t0 + timedelta(seconds=1)).isoformat(), pack_current_a=5.0, pack_voltage_v=14.6)
    assert bulk.calibrated is False  # still in constant-current phase
    full = fresh.update((t0 + timedelta(seconds=2)).isoformat(), pack_current_a=0.2, pack_voltage_v=14.6)
    assert full.soc_pct == 100.0 and full.calibrated is True and full.anchor == "FULL_CHARGE"


def test_soh_rul_ml_no_fabrication():
    ml = EdgeMLInferenceEngine()
    assert ml.get_status()["status"] == "MODEL_NOT_DEPLOYED"
    out = ml.run_inference({"pack_voltage": 12.8})
    assert out.soh_pct is None and out.rul_cycles is None

    soh = StateOfHealthService()
    no_cap = soh.evaluate_from_capacity_test(None, 18.0)
    assert no_cap["status"] == "SOH_MODEL_NOT_AVAILABLE"
    assert "18 Ah" in no_cap["note"]
    has_cap = soh.evaluate_from_capacity_test(17.1, 18.0, validated=False)
    assert has_cap["soh_pct"] == 95.0

    rul = RemainingUsefulLifeService()
    rul_res = rul.evaluate(validated_ageing_records=0, eol_threshold_pct=80.0, model_deployed=False)
    assert rul_res["status"] == "RUL_MODEL_NOT_AVAILABLE"
    assert rul_res["remaining_cycles"] is None


def test_experiments_capacity_tests_and_websocket(client: TestClient):
    exp = client.post(
        "/api/v1/experiments",
        json={"title": "Bench Test 01", "category": "Voltage monitoring", "data_source": "SIMULATION"},
    )
    assert exp.status_code == 200 and exp.json()["created"] is True
    assert client.get("/api/v1/experiments").json()["count"] == 1

    # Measured capacity can no longer be typed in: tests are started and integrated by the backend
    typed = client.post(
        "/api/v1/capacity-tests",
        json={"test_date": "2026-11-18", "measured_capacity_ah": 11.52, "data_source": "SIMULATION"},
    )
    assert typed.status_code == 405
    listing = client.get("/api/v1/capacity-tests").json()
    assert listing == {"count": 0, "running": None, "tests": []}

    # WebSocket live handshake + broadcast on ingest
    with client.websocket_connect("/ws/telemetry") as ws:
        handshake = ws.receive_json()
        assert handshake["event"] == "backend_status"
        assert handshake["data"]["ml_status"] == "MODEL_NOT_DEPLOYED"

        pkt = build_simulated_packet(seq=50, soc_pct=79.0)
        client.post("/api/v1/telemetry/ingest", json=pkt)
        live_msg = ws.receive_json()
        assert live_msg["event"] == "telemetry"
        assert live_msg["data"]["sequence"] == 50
