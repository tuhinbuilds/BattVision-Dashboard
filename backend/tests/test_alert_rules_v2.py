"""The reworked alert rules: their stored inputs (resting imbalance per cycle, SoH / internal
resistance, the vibration baseline after a restart) and the BMS protection settings.
The rule levels themselves are in shared/alert_rule_cases.json (test_backend.py)."""
from __future__ import annotations

import json
import math
import sqlite3
import time
from datetime import datetime, timezone

import pytest
from sqlalchemy import text
from sqlalchemy.orm import Session

from app.config import HARDWARE_DOCUMENT, settings
from app.database.connection import DB_SCHEMA_VERSION, build_engine, init_database
from app.database.models import CapacityLabelORM, TelemetryRecordORM
from app.diagnostics.alert_rules import AlertRuleEngine, AlertRuleTracker, HealthInputs, RuleState
from app.services import pack_usage, rule_health

from test_backend import case_inputs
from test_pack_usage import Feed


def test_bms_protection_block_is_the_shared_file_and_marked_unverified():
    bms = HARDWARE_DOCUMENT["bms_protection"]
    assert bms["source"] == "As configured in the DALY app, verify" and bms["verified"] is False
    p = settings.thresholds.bms_protection
    assert p.values == {
        "cell_over_voltage_v": 3.65, "cell_under_voltage_v": 2.5, "pack_over_voltage_v": 14.6, "pack_under_voltage_v": 10.0,
        "charge_over_current_a": 10.0, "discharge_over_current_a": 20.0, "charge_under_temperature_c": 0.0,
        "charge_over_temperature_c": 50.0, "discharge_over_temperature_c": 60.0, "cell_imbalance_mv": 300.0,
    }
    # every warning sits before the BMS trip it names, except the charging over-voltage limits:
    # reaching the trip is the normal end of charge, so their warning / critical sit above it on
    # purpose (the BMS slow to cut off, or not cutting off) and only their info sits below
    t = settings.thresholds
    for lim in t.limits.values():
        trip = t.bms_trip(lim)
        if trip is None:
            continue
        for level in lim.levels():
            v = lim.value(level)
            if lim.key.endswith("_charging_v") and level != "INFO":
                assert v > trip, f"{lim.key} {level} {v} must sit above the trip {trip}"
                continue
            assert (v <= trip) if lim.direction == "above" else (v >= trip), f"{lim.key} {level} {v} vs trip {trip}"


def _cc_cv_charge():
    """A normal 14.6 V CC-CV charge on the bench, one reading a second: (t, inputs).

    CC at 5 A until the pack reaches the charger's 14.6 V, CV while the current tapers, the DALY
    ending the charge with its cell over-voltage flag at 3.65 V, then 40 min of the cells relaxing
    at rest. Cell voltages spread at the top of charge (S1 runs ahead) and settle back together.
    """
    out = []
    t = 0
    for i in range(600):  # CC: cells 3.30 -> 3.58 V, S1 runs 30 mV ahead at the end
        f = i / 599
        lead = 0.030 * f
        cells = [3.30 + 0.28 * f + lead, 3.30 + 0.28 * f, 3.30 + 0.28 * f, 3.30 + 0.28 * f]
        out.append((t, {"pack_current": 5.0, "pack_voltage": round(sum(cells), 3), "groups": cells, "bms_cells": None,
                        "bms": {"state": "CHARGE", "soc": 60 + 35 * f}}))
        t += 1
    for i in range(900):  # CV at 14.6 V: the current tapers 5 -> 0.25 A, S1 reaches the 3.65 V trip
        f = i / 899
        current = 5.0 - 4.75 * f
        s1 = 3.61 + 0.04 * f
        rest = (14.6 - s1) / 3
        out.append((t, {"pack_current": round(current, 2), "pack_voltage": 14.6, "groups": [s1, rest, rest, rest], "bms_cells": None,
                        "bms": {"state": "CHARGE", "soc": 95 + 5 * f}}))
        t += 1
    for i in range(30):  # the DALY ends the charge: cell over-voltage flag, charge MOSFET off
        out.append((t, {"pack_current": 0.0, "pack_voltage": 14.58, "groups": [3.65, 3.643, 3.643, 3.643], "bms_cells": None,
                        "bms": {"state": "IDLE", "soc": 100, "protection_flags": ["CELL_OV_L1"], "chg_mos": False}}))
        t += 1
    for i in range(2400):  # 40 min at rest: the cells relax from ~3.6 V to ~3.4 V, the spread closes
        f = min(1.0, i / 1200)
        cells = [3.65 - 0.24 * f, 3.643 - 0.243 * f, 3.643 - 0.243 * f, 3.643 - 0.243 * f]
        out.append((t, {"pack_current": 0.0, "pack_voltage": round(sum(cells), 3), "groups": cells, "bms_cells": None,
                        "bms": {"state": "IDLE", "soc": 100}}))
        t += 1
    return out


def test_a_normal_cc_cv_charge_to_the_charger_cv_raises_no_warning_or_critical():
    engine = AlertRuleEngine(settings.thresholds, settings.battery)
    state = RuleState()
    seen = {}
    for t, step in _cc_cv_charge():
        results, state = engine.evaluate(case_inputs(step), state, float(t))
        for r in results:
            seen.setdefault(r.id, set()).add(r.state)
            assert r.state not in ("WARNING", "CRITICAL"), f"t={t} {r.id} {r.state}: {r.observed_label} ({r.explanation})"
    # the charge end is noted, not hidden
    assert "INFO" in seen["CELL_OVER_VOLTAGE"] and "INFO" in seen["PACK_OVER_VOLTAGE"]
    assert "INFO" in seen["BMS_PROTECTION"] and "INFO" in seen["BMS_MOSFET"]
    assert "NOT_EVALUATED" in seen["CELL_IMBALANCE"]  # skipped while the cells settle
    # 40 min after the charge the rest limits and the resting imbalance are back
    by_id = {r.id: r for r in results}
    assert by_id["CELL_OVER_VOLTAGE"].limit_key == "cell_over_voltage_v" and by_id["CELL_OVER_VOLTAGE"].state == "PASS"
    assert by_id["CELL_IMBALANCE"].state == "PASS" and by_id["CELL_IMBALANCE"].limit_key == "cell_imbalance_mv"


def test_a_charger_above_its_setting_is_critical():
    engine = AlertRuleEngine(settings.thresholds, settings.battery)
    step = {"pack_current": 2.0, "pack_voltage": 14.8}
    results, state = engine.evaluate(case_inputs(step), RuleState(), 0.0)
    results, state = engine.evaluate(case_inputs(step), state, 6.0)
    pack = {r.id: r for r in results}["PACK_OVER_VOLTAGE"]
    assert pack.state == "CRITICAL" and pack.limit_key == "pack_over_voltage_charging_v"
    assert pack.explanation == "The charger has gone above its 14.6 V setting."


def test_the_charge_end_by_the_bms_is_named():
    engine = AlertRuleEngine(settings.thresholds, settings.battery)
    step = {"pack_current": 0.0, "groups": [3.65, 3.62, 3.62, 3.62], "bms_cells": None,
            "bms": {"protection_flags": ["CELL_OV_L1"], "chg_mos": False}}
    results, state = engine.evaluate(case_inputs(step), RuleState(), 0.0)
    results, state = engine.evaluate(case_inputs(step), state, 6.0)
    by_id = {r.id: r for r in results}
    assert by_id["BMS_PROTECTION"].state == "INFO"
    assert by_id["BMS_PROTECTION"].explanation == "Charge ended by BMS (cell reached 3.65 V)"
    assert by_id["BMS_MOSFET"].state == "INFO"


def test_the_settle_window_is_labelled_and_ends_after_30_minutes():
    engine = AlertRuleEngine(settings.thresholds, settings.battery)
    assert settings.thresholds.alerts.post_charge_settle_s == 1800
    _, state = engine.evaluate(case_inputs({"pack_current": 2.0}), RuleState(), 0.0)
    assert state.last_charge_s == 0.0
    results, state = engine.evaluate(case_inputs({"pack_current": 0.0}), state, 60.0)
    by_id = {r.id: r for r in results}
    assert by_id["CELL_OVER_VOLTAGE"].threshold_label.startswith("after charge (30 min): info ≥ 3.60 V")
    assert by_id["CELL_OVER_VOLTAGE"].pack_state == "REST"
    assert by_id["CELL_IMBALANCE"].state == "NOT_EVALUATED" and "Settling after a charge" in by_id["CELL_IMBALANCE"].explanation
    results, _ = engine.evaluate(case_inputs({"pack_current": 0.0}), state, 1801.0)
    by_id = {r.id: r for r in results}
    assert by_id["CELL_OVER_VOLTAGE"].threshold_label.startswith("rest or discharge:")
    assert by_id["CELL_IMBALANCE"].state == "PASS"


def test_resting_imbalance_is_stored_per_cycle_observation(test_engine):
    feed = Feed(test_engine)
    feed.add(0.1, groups=[3.300, 3.300, 3.270, 3.300], count=30)  # at rest: 30 mV
    feed.add(-0.4, groups=[3.300, 3.300, 3.250, 3.300], count=10)  # 0.4 A < 0.5 A is still rest: 50 mV
    feed.add(-18.0, groups=[3.250, 3.250, 3.150, 3.250], count=400)  # under load: not counted
    with Session(test_engine) as db:
        state = pack_usage.usage_status(db)
    obs = state["observations"]["items"][0]
    assert obs["rest_imbalance_samples"] == 40
    assert obs["rest_imbalance_mv"] == pytest.approx((30 * 30 + 10 * 50) / 40, abs=0.1)
    assert state["window"]["rest_imbalance_mv"] is None  # the next window has no resting sample yet


def test_older_observations_get_a_null_resting_imbalance(tmp_path):
    path = tmp_path / "v7.db"
    con = sqlite3.connect(path)
    con.execute("CREATE TABLE pack_cycle_observations (id INTEGER PRIMARY KEY, pack_id VARCHAR(64), window INTEGER, "
                "cycle FLOAT, efc FLOAT, cycles_while_unmonitored BOOLEAN, ended_ms INTEGER, ir_steps INTEGER, dod_excursions INTEGER)")
    con.execute("INSERT INTO pack_cycle_observations (pack_id, window, cycle, efc, cycles_while_unmonitored, ended_ms, ir_steps, "
                "dod_excursions) VALUES ('BV-PACK-4S3P', 1, 1, 1, 0, 1, 0, 0)")
    con.commit()
    con.close()
    engine = build_engine(path)
    try:
        init_database(engine)
        with engine.connect() as conn:
            assert conn.execute(text("SELECT rest_imbalance_mv, rest_imbalance_n FROM pack_cycle_observations")).fetchall() == [(None, 0)]
            assert conn.execute(text("SELECT MAX(version) FROM schema_migrations")).scalar() == DB_SCHEMA_VERSION == 10
    finally:
        engine.dispose()


def test_ir_rel_is_the_model_feature_definition():
    assert rule_health.ir_rel_of([]) is None
    assert rule_health.ir_rel_of([0.010]) == pytest.approx(1.0)
    irs = [0.010] * 20 + [0.0125]
    assert rule_health.ir_rel_of(irs) == pytest.approx(1.25)
    # the baseline is the first 20 valid readings only
    assert rule_health.ir_rel_of([0.010] * 20 + [0.020] * 5) == pytest.approx(2.0)


def test_health_inputs_prefer_a_measured_capacity(test_engine):
    init_database(test_engine)
    with Session(test_engine) as db:
        assert rule_health.health_inputs(db, None) == HealthInputs()
        pack_usage.add_label(db, pack_usage.LABEL_MANUAL, 1_800_000_000_000, 15.3)
        db.commit()
        h = rule_health.health_inputs(db, None)
    assert h.soh_basis == "MEASURED" and h.soh_pct == pytest.approx(85.0) and h.soh_confidence is None


def test_measured_soh_drives_the_rule_and_a_low_confidence_estimate_does_not():
    engine = AlertRuleEngine(settings.thresholds, settings.battery)

    def soh_state(health: HealthInputs) -> str:
        x = case_inputs({})
        x.health = health
        _, st = engine.evaluate(x, RuleState(), 0.0)
        results, _ = engine.evaluate(x, st, 30.0)
        return next(r for r in results if r.id == "SOH_LEVEL").state

    assert soh_state(HealthInputs(84.0, "MEASURED")) == "WARNING"
    assert soh_state(HealthInputs(84.0, "ESTIMATE", "low")) == "NOT_EVALUATED"
    assert soh_state(HealthInputs(84.0, "ESTIMATE", "medium")) == "WARNING"


def test_vibration_baseline_is_seeded_from_stored_resting_minutes(test_engine):
    init_database(test_engine)
    now_ms = int(time.time() * 1000)
    with Session(test_engine) as db:
        for k in range(90 * 60 // 10):  # 90 min, every 10 s
            ts = now_ms - (90 * 60 - k * 10) * 1000
            iso = datetime.fromtimestamp(ts / 1000, tz=timezone.utc).isoformat()
            moving = k % 2 == 1
            db.add(TelemetryRecordORM(schema_version="1.1", device_id="bv", sequence=k + 1, timestamp=iso, ts_ms=ts,
                                      received_at=iso, source="SERIAL_HARDWARE", pack_voltage=13.2,
                                      pack_current=-5.0 if moving else 0.1, vib_rms_g=0.050 if moving else 0.010))
        db.add(TelemetryRecordORM(schema_version="1.1", device_id="sim", sequence=1, timestamp="x", ts_ms=now_ms - 1000,
                                  received_at="x", source="SIMULATION", pack_voltage=13.2, pack_current=0.0, vib_rms_g=9.0))
        db.commit()
        minutes = rule_health.resting_vibration_minutes(db, now_ms)
    assert 88 <= len(minutes) <= 91
    assert {round(v, 3) for _, v in minutes} == {0.010}  # only the resting, hardware rows
    assert minutes[-1][0] < math.floor(time.monotonic() / 60)

    tracker = AlertRuleTracker(AlertRuleEngine(settings.thresholds, settings.battery))
    tracker.seed_vibration(minutes)
    x = case_inputs({"vib_rms_g": 0.012})
    results, _, _ = tracker.preview("bv", x, time.monotonic())
    vib = next(r for r in results if r.id == "VIBRATION")
    assert vib.state == "PASS" and "baseline 0.010 g" in vib.observed_label


def test_hardware_json_thresholds_are_read_from_the_file():
    doc = json.loads(json.dumps(HARDWARE_DOCUMENT))
    t = settings.thresholds
    assert t.cell_over_voltage_charging_v.info == doc["thresholds"]["cell_over_voltage_charging_v"]["info"]
    assert t.cell_imbalance_mv.op("CRITICAL") == ">" and t.cell_imbalance_mv.op("WARNING") == ">="
    assert t.alerts.debounce("current") == 10 and t.alerts.debounce("temperature") == 10 and t.alerts.debounce("default") == 5
    assert t.alerts.small_current_band_a == (0.3, 0.5) and t.alerts.small_current_hold_s == 600
    assert t.alerts.soh_min_confidence == ("normal", "medium")


def test_label_soh_uses_its_reference_capacity(test_engine):
    init_database(test_engine)
    with Session(test_engine) as db:
        db.add(CapacityLabelORM(pack_id=settings.battery.pack_id, kind="MANUAL_TEST", at_ms=1, capacity_ah=9.0,
                                reference_capacity_ah=18.0, efc=0.0, cycle=0.0, note=""))
        db.commit()
        assert rule_health.health_inputs(db, None).soh_pct == pytest.approx(50.0)
