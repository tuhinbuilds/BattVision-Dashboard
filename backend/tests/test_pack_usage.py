"""Pack usage from everyday use: equivalent full cycles with partial cycles, the current
dead-band, cycle observations, both capacity-label types and inference from one observation."""
from __future__ import annotations

import json
from datetime import datetime, timedelta, timezone
from typing import List, Optional

import pytest
from sqlalchemy.orm import Session

from app.config import settings
from app.database.connection import init_database
from app.database.models import CapacityLabelORM, PackCycleObservationORM, TelemetryRecordORM
from app.ml.inference_engine import EdgeMLInferenceEngine
from app.services import pack_usage
from app.services.state_store import state_store
from app.telemetry.soc_service import CoulombCountingSoCService

from test_ml_inference import MODELS, require_ml

T0 = datetime(2026, 12, 1, 8, 0, tzinfo=timezone.utc)
NOMINAL = settings.battery.pack_nominal_capacity_ah  # 18 Ah


class Feed:
    """Writes hardware telemetry rows straight into the database, as the bridge would."""

    def __init__(self, engine, source: str = "SERIAL_HARDWARE") -> None:
        init_database(engine)  # idempotent; the API client fixture does the same
        self.engine = engine
        self.source = source
        self.t_ms = int(T0.timestamp() * 1000)
        self.seq = 0

    def add(self, current: Optional[float], *, groups: Optional[List[float]] = None, pack_v: float = 13.1,
            temp: float = 30.0, dt_s: float = 10.0, bms: Optional[dict] = None, count: int = 1) -> None:
        groups = groups if groups is not None else [3.28] * 4
        with Session(self.engine) as db:
            for _ in range(count):
                self.t_ms += int(dt_s * 1000)
                self.seq += 1
                ts = datetime.fromtimestamp(self.t_ms / 1000, tz=timezone.utc).isoformat()
                db.add(TelemetryRecordORM(
                    schema_version="1.1", device_id="bv-test", sequence=self.seq, timestamp=ts, ts_ms=self.t_ms,
                    received_at=ts, source=self.source, pack_voltage=pack_v, pack_current=current,
                    temp_01=temp, temp_02=temp + 1, temp_03=temp, temp_04=temp - 1,
                    cell_voltages_json=json.dumps(groups), bms_json=json.dumps(bms or {}),
                ))
            db.commit()

    def segment(self, current: float, samples: int, **kw) -> None:
        """`samples` samples at `current` between two idle samples: exactly samples * I * 10 s."""
        self.add(0.0, **{k: v for k, v in kw.items() if k == "bms"})
        self.add(current, count=samples, **kw)
        self.add(0.0, **{k: v for k, v in kw.items() if k == "bms"})


def usage(engine) -> dict:
    with Session(engine) as db:
        return pack_usage.usage_status(db)


def test_partial_cycles_add_up_to_equivalent_full_cycles(test_engine):
    feed = Feed(test_engine)
    # 100 -> 15 % (15.3 Ah), charge to 60 % (8.1 Ah), 60 -> 20 % (7.2 Ah), at -18 A / +9 A (canonical:
    # + = charge), 10 s steps.
    feed.segment(-18.0, 306)
    feed.add(-0.2, count=500)  # an idle afternoon: DALY noise inside the dead-band is not charge
    feed.segment(9.0, 324)
    feed.segment(-18.0, 144)
    state = usage(test_engine)
    assert state["efc"] == pytest.approx(1.25, abs=1e-9)  # (85 % + 40 %) of 18 Ah; charging adds nothing
    assert state["discharge_ah"] == pytest.approx(22.5, abs=1e-9)
    assert state["charge_ah"] == pytest.approx(8.1, abs=1e-9)  # the -0.2 A idle counted as 0
    assert state["cycle_number"] == pytest.approx(1.25)
    assert state["cycles_while_unmonitored"] is False
    # One whole EFC passed: one observation, closed during the second discharge.
    obs = state["observations"]["items"]
    assert len(obs) == 1 and obs[0]["window"] == 1 and obs[0]["cycle"] == 1
    assert obs[0]["avg_dod_pct"] == pytest.approx(85.0)  # the excursion that ended (at the charge) in it
    # Every current step here is 10 s apart, so no load step: stored, not a model input, with the reason.
    assert obs[0]["ir_ohm"] is None and obs[0]["model_input"] is False
    assert "load step" in obs[0]["skip_reason"]
    assert state["window"]["progress_efc"] == pytest.approx(0.25)


def test_usage_survives_a_restart_and_simulated_rows_add_nothing(test_engine):
    feed = Feed(test_engine)
    feed.segment(-18.0, 100)
    first = usage(test_engine)["discharge_ah"]
    Feed(test_engine, source="SIMULATION").segment(-18.0, 1000)
    feed.t_ms += 20_000_000  # continue after the simulated rows
    feed.segment(-18.0, 100)
    state = usage(test_engine)  # a fresh session, as after a restart: the state is in the database
    assert first == pytest.approx(5.0) and state["discharge_ah"] == pytest.approx(10.0)
    with Session(test_engine) as db:
        assert pack_usage.update(db)["rows"] == 0  # nothing processed twice


def test_dead_band_keeps_the_soc_estimate_still_while_idle():
    soc = CoulombCountingSoCService(initial_soc_pct=50.0)
    for k in range(3600):  # an idle hour of the DALY's -0.2 A
        soc.update(T0 + timedelta(seconds=k), -0.2, 13.2)
    assert soc.snapshot().soc_pct == pytest.approx(50.0)
    for k in range(3600, 3600 + 361):  # a 0.4 A discharge (-0.4 A) is outside the dead-band and counts
        soc.update(T0 + timedelta(seconds=k), -0.4, 13.2)
    # 0.4 A for 361 s = 0.0401 Ah; the snapshot is rounded to 0.01 %
    assert soc.snapshot().soc_pct == pytest.approx(50.0 - 0.4 * 361 / 3600 / NOMINAL * 100, abs=0.005)
    assert settings.usage.current_dead_band_a == 0.3


def test_observation_internal_resistance_from_group_voltage_steps(test_engine):
    feed = Feed(test_engine)
    rest, loaded = [3.30] * 4, [3.25] * 4  # sum 13.20 V -> 13.00 V: 0.2 V for an 18 A step
    for _ in range(3):
        feed.add(0.0, groups=rest)
        feed.add(-18.0, groups=loaded, dt_s=1.0)  # load on: dI = 18 A within 1 s
        feed.add(-18.0, groups=loaded, count=20)
        feed.add(0.0, groups=rest, dt_s=1.0)  # load off
    feed.add(-0.5, groups=[3.29] * 4, dt_s=1.0)  # a 0.5 A change is below the 1 A minimum
    feed.add(0.0, groups=rest, temp=45.0, count=50)  # idle and hot: not counted in tavg / tmax
    feed.add(-18.0, groups=loaded, temp=30.0, count=400)  # enough discharge to pass 1 EFC
    obs = usage(test_engine)["observations"]["items"][0]
    assert obs["ir_steps"] == 6
    assert obs["ir_ohm"] == pytest.approx(0.2 / 18, rel=1e-4)  # pack_voltage (13.1 V, coarse) is not used
    assert obs["tavg_c"] == pytest.approx(30.0) and obs["tmax_c"] == pytest.approx(31.0)
    assert obs["model_input"] is True and obs["skip_reason"] is None


def test_bms_counter_ahead_of_our_efc_is_flagged_and_wins(test_engine):
    feed = Feed(test_engine)
    feed.segment(-18.0, 400, bms={"cycles": 12})  # 1.11 EFC seen; the DALY has counted 12
    state = usage(test_engine)
    assert state["bms_cycles"] == 12 and state["cycle_number"] == 12
    assert state["cycles_while_unmonitored"] is True
    assert state["unmonitored_cycles"] == pytest.approx(12 - 400 * 0.05 / NOMINAL, abs=1e-3)
    assert state["observations"]["items"][0]["cycle"] == 12


def test_automatic_label_from_full_charge_to_cut_off(test_engine):
    feed = Feed(test_engine)
    full = [3.62] * 4
    feed.add(5.0, groups=full, pack_v=14.5)
    feed.add(0.2, groups=full, pack_v=14.45, count=3)  # CV taper: below 0.25 A at >= 14.4 V
    feed.add(-9.0, groups=[3.2] * 4, pack_v=12.8, count=199)
    feed.add(-9.0, groups=[3.1, 2.98, 3.1, 3.1], pack_v=12.3)  # lowest group <= 3.0 V under load
    labels = usage(test_engine)["labels"]
    assert labels["count"] == 1
    label = labels["latest"]
    assert label["kind"] == "AUTO_FULL_TO_CUTOFF"
    # (0 + 9) / 2 for the first 10 s, then 199 x 9 A x 10 s
    assert label["capacity_ah"] == pytest.approx(0.0125 + 199 * 0.025, abs=1e-4)
    assert label["soh_pct"] == pytest.approx(label["capacity_ah"] / NOMINAL * 100, abs=0.01)
    assert label["end_min_cell_v"] == 2.98


def test_no_automatic_label_when_charged_between_full_and_cut_off(test_engine):
    feed = Feed(test_engine)
    feed.add(0.2, groups=[3.62] * 4, pack_v=14.45, count=3)
    feed.add(-9.0, groups=[3.2] * 4, count=100)
    feed.add(5.0, groups=[3.3] * 4, count=50)  # a top-up: "from full" no longer holds
    feed.add(-9.0, groups=[3.2] * 4, count=100)
    feed.add(-9.0, groups=[2.95] * 4)
    # The BMS SoC is never used to make a label, even when it says "empty".
    feed.add(-9.0, groups=[2.95] * 4, bms={"soc": 0.0})
    assert usage(test_engine)["labels"]["count"] == 0


def _hardware_packet(seq, ts, v, i, groups, **extra):
    return {
        "schema_version": "1.1", "device_id": "bv-net", "sequence": seq, "source": "NETWORK_HARDWARE",
        # bv-net has no device contract: it declares the canonical convention (+ = charge).
        "current_convention": "POSITIVE_CHARGE_NEGATIVE_DISCHARGE",
        "timestamp": ts.isoformat(), "pack_voltage": v, "pack_current": i, "cell_voltages": groups,
        "temperatures": {"TEMP-01": 30.0, "TEMP-02": 31.0, "TEMP-03": 29.0, "TEMP-04": 26.0},
        "accelerometer": {"x": 0.0, "y": 0.0, "z": 1.0}, "gyroscope": {"x": 0.0, "y": 0.0, "z": 0.0}, **extra,
    }


def test_manual_capacity_test_measures_from_the_last_full_charge(client):
    # The full charge and the first use happen in the 38 s before the test starts.
    now = datetime.now(timezone.utc) - timedelta(seconds=38)
    seq = 0

    def send(dt_s, v, i, groups, **extra):
        nonlocal seq, now
        seq += 1
        now += timedelta(seconds=dt_s)
        assert client.post("/api/v1/telemetry/ingest", json=_hardware_packet(seq, now, v, i, groups, **extra)).status_code == 200

    assert not settings.hardware.load_bank_fitted  # the build as made: no load switching
    send(1, 14.45, 0.2, [3.61] * 4)  # full: >= 14.4 V with the current tapered off
    for _ in range(36):
        send(1, 13.2, -10.0, [3.30] * 4)  # someone uses the pack a little first (0.1 Ah)
    started = client.post("/api/v1/capacity-tests/start", json={"manual": True}).json()
    assert started["kind"] == "MANUAL" and started["load_commanded"] is False
    assert started["ah_before_start"] == pytest.approx((5 + 35 * 10) / 3600, abs=1e-4)
    for _ in range(360):
        send(1, 12.8, -10.0, [3.2] * 4)
    send(1, 11.5, -10.0, [2.95, 2.88, 2.95, 2.95])  # lowest group <= 2.9 V: the manual cut-off
    done = client.get(f"/api/v1/capacity-tests/{started['test_id']}").json()
    assert done["status"] == "COMPLETED"
    assert done["measured_capacity_ah"] == pytest.approx(done["ah_before_start"] + done["ah_integrated"], abs=1e-3)
    assert done["soh_pct"] == pytest.approx(done["measured_capacity_ah"] / NOMINAL * 100, abs=0.01)
    labels = client.get("/api/v1/pack/usage").json()["labels"]
    assert labels["latest"]["kind"] == "MANUAL_TEST" and labels["latest"]["test_id"] == started["test_id"]
    status = client.get("/api/v1/status").json()
    assert status["soh"]["measured_capacity_ah"] == labels["latest"]["capacity_ah"]


def test_manual_test_ends_on_a_bms_discharge_cut_and_needs_a_full_charge(client):
    now = datetime.now(timezone.utc) - timedelta(minutes=5)
    for k in range(3):
        packet = _hardware_packet(k + 1, now + timedelta(seconds=k), 13.0, -5.0, [3.25] * 4)
        assert client.post("/api/v1/telemetry/ingest", json=packet).status_code == 200
    started = client.post("/api/v1/capacity-tests/start", json={"manual": True}).json()
    assert started["ah_before_start"] is None  # no full charge detected
    cut = _hardware_packet(4, now + timedelta(seconds=3), 12.9, 0.0, [3.2] * 4, bms={"dsg_mos": False})
    assert client.post("/api/v1/telemetry/ingest", json=cut).status_code == 200
    done = client.get(f"/api/v1/capacity-tests/{started['test_id']}").json()
    assert done["status"] == "COMPLETED" and "BMS switched discharge off" in done["stop_reason"]
    assert done["measured_capacity_ah"] is None and done["soh_pct"] is None
    assert "no full charge" in done["stop_reason"]
    assert client.get("/api/v1/pack/usage").json()["labels"]["count"] == 0


def test_load_bank_test_is_still_refused_without_load_switching(client):
    now = datetime.now(timezone.utc)
    client.post("/api/v1/telemetry/ingest", json=_hardware_packet(1, now, 13.0, 0.0, [3.25] * 4))
    res = client.post("/api/v1/capacity-tests/start", json={})
    assert res.status_code == 409 and "Load bank not fitted" in res.json()["detail"]


def test_inference_from_the_first_observation(client, test_engine, monkeypatch):
    require_ml()
    monkeypatch.setattr(state_store, "ml_engine", EdgeMLInferenceEngine(MODELS))
    card = json.loads((MODELS / "model_card.json").read_text())
    feed = Feed(test_engine)
    status = client.get("/api/v1/ml/status").json()
    assert status["soh_pct"] is None and "no cycle observation" in status["note"]
    feed.add(0.0, groups=[3.30] * 4)
    feed.add(-18.0, groups=[3.25] * 4, dt_s=1.0)
    feed.add(-18.0, groups=[3.25] * 4, count=400)
    status = client.get("/api/v1/ml/status").json()
    assert status["observations_used"] == 1
    assert status["soh_pct"] is not None and status["rul_cycles"] is not None
    assert status["stage"] == "1-4"
    tier = card["confidence_tiers"]["by_stage"]["1-4"]
    assert status["confidence"] == tier["tier"] and status["soh_mae_band_pct"] == tier["soh_mae_pct"]
    assert status["model_version"] == card["version"]
    assert "1 cycle observation " in status["note"]
    with Session(test_engine) as db:
        assert db.query(PackCycleObservationORM).count() == 1
        assert db.query(CapacityLabelORM).count() == 0
