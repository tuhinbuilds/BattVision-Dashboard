"""Per-pack calibration (app/ml/calibration.py) and the pack-data export (app/services/pack_export.py)."""
import csv
import io
import json
from datetime import datetime, timedelta, timezone
from pathlib import Path

import pytest
from sqlalchemy.orm import Session

from app.config import settings
from app.database.models import CapacityLabelORM, PackCycleObservationORM
from app.ml import calibration
from app.ml.inference_engine import EdgeMLInferenceEngine
from app.ml.pack_history import cycle_history
from app.services import pack_export
from app.services.state_store import state_store
from tests.test_ml_inference import MODELS, require_ml

PACK = settings.battery.pack_id
REF = settings.battery.pack_nominal_capacity_ah
START = datetime(2026, 12, 1, 8, 0, tzinfo=timezone.utc)


def ms(dt):
    return int(dt.timestamp() * 1000)


def pairs(model, measured):
    return [{"model": m, "measured": y} for m, y in zip(model, measured)]


# ------------------------------------------------------------------ the fit and the switch-on rule
def test_offset_is_shrunk_toward_zero_and_switches_on_when_leave_one_out_beats_the_model():
    fitted = calibration.fit(pairs([90, 92], [93, 95]))
    # r = +3, +3: a = 6 / (2 + 2 pseudo-labels) = 1.5
    assert fitted["kind"] == "offset" and fitted["offset_pp"] == pytest.approx(1.5) and fitted["scale"] == 1.0
    # leave one out: a = 3 / (1 + 2) = 1 -> each held-out label misses by 2 pp; uncorrected misses by 3 pp
    assert fitted["mae_uncorrected_pp"] == pytest.approx(3.0)
    assert fitted["mae_loo_pp"] == pytest.approx(2.0)
    assert fitted["enabled"] is True and fitted["decision"].startswith("ON")
    assert calibration.apply(fitted, 90.0) == pytest.approx(91.5)


def test_a_correction_that_does_not_beat_the_model_stays_off():
    fitted = calibration.fit(pairs([90, 92], [93, 89]))
    # r = +3, -3: leave one out corrects by -1 / +1 -> 4 pp misses against 3 pp uncorrected
    assert fitted["mae_uncorrected_pp"] == pytest.approx(3.0)
    assert fitted["mae_loo_pp"] == pytest.approx(4.0)
    assert fitted["enabled"] is False and fitted["decision"].startswith("OFF")
    with pytest.raises(ValueError):
        calibration.fit(pairs([90], [93]))


def test_scale_only_from_five_labels_and_only_when_it_wins_leave_one_out():
    four = calibration.fit(pairs([80, 85, 90, 95], [75, 82, 89, 96]))
    assert four["kind"] == "offset" and set(four["mae_loo_by_kind_pp"]) == {"offset"}
    model = [78, 82, 86, 90, 94, 98]
    measured = [1.5 * m - 45 for m in model]  # 72 ... 102: a scale error, no constant offset
    five = calibration.fit(pairs(model, measured))
    tried = five["mae_loo_by_kind_pp"]
    assert set(tried) == {"offset", "offset_scale"}
    assert five["kind"] == "offset_scale" and tried["offset_scale"] < tried["offset"]
    assert five["scale"] > 1.0 and five["enabled"] is True
    assert five["mae_loo_pp"] == pytest.approx(tried["offset_scale"])


# ------------------------------------------------------------------ versions, refit, nightly, rollback
class FakeEngine:
    """Model SoH = 95 - cycle (no ML runtime needed for the bookkeeping)."""

    def __init__(self, cal_dir, version="2.0.0"):
        self.calibration_dir = Path(cal_dir)
        self.version = version

    def deployed_version(self):
        return self.version

    def model_soh_by_cycle(self, rows):
        return {r["cycle"]: 95.0 - r["cycle"] for r in rows}


def add_observations(engine, n):
    with Session(engine) as db:
        for i in range(n):
            db.add(PackCycleObservationORM(pack_id=PACK, window=i + 1, cycle=float(i + 1), efc=float(i + 1),
                                           ended_ms=ms(START + timedelta(days=i)), ir_ohm=.02 + i * 1e-4, ir_steps=3,
                                           tavg=25., tmax=27.))
        db.commit()


def add_label(engine, day, soh_pct, kind="MANUAL_TEST"):
    with Session(engine) as db:
        db.add(CapacityLabelORM(pack_id=PACK, kind=kind, at_ms=ms(START + timedelta(days=day, hours=12)),
                                capacity_ah=soh_pct / 100 * REF, reference_capacity_ah=REF, cycle=float(day + 1)))
        db.commit()


def test_versions_are_stored_refit_on_new_labels_and_nightly_and_can_be_rolled_back(test_engine, tmp_path):
    from app.database.connection import init_database
    init_database(test_engine)
    eng = FakeEngine(tmp_path / "calibration")
    add_observations(test_engine, 6)
    noon = datetime(2026, 12, 7, 12, 0).astimezone()
    with Session(test_engine) as db:
        assert calibration.refresh(db, eng, now=noon)["changed"] is False
        add_label(test_engine, 0, 97.0)  # model at cycle 1 says 94 -> r = +3
        assert calibration.refresh(db, eng, now=noon)["changed"] is False  # one label: not enough
        summary = calibration.summary(eng, labels_available=1)
        assert summary["status"] == "NOT_CALIBRATED" and "needs 2 capacity labels" in summary["note"]

        add_label(test_engine, 2, 95.0)  # model at cycle 3 says 92 -> r = +3
        result = calibration.refresh(db, eng, now=noon)
        assert result == {"changed": True, "result": "version 1 fitted (ON)", "version": 1}
        doc = json.loads((tmp_path / "calibration" / f"{PACK}.json").read_text())
        v1 = doc["versions"][0]
        assert doc["active_version"] == 1 and v1["n_labels"] == 2 and v1["model_version"] == "2.0.0"
        assert v1["reason"] == "new capacity label" and v1["fitted_at"].startswith("2026-12-07")
        assert v1["mae_uncorrected_pp"] == pytest.approx(3.0) and v1["mae_loo_pp"] == pytest.approx(2.0)
        assert [p["model"] for p in v1["pairs"]] == [94.0, 92.0]
        summary = calibration.summary(eng, labels_available=2)
        assert summary["status"] == "ON"
        assert summary["note"] == "Calibrated on 2 labels (2026-12-07) · error 3.00 → 2.00 pp (leave-one-label-out)."
        assert calibration.active(eng)["version"] == 1

        # nothing new: no new version, at the next check or at night
        assert calibration.refresh(db, eng, now=noon)["changed"] is False
        night = datetime(2026, 12, 8, 2, 30).astimezone()
        assert calibration.refresh(db, eng, now=night) == {"changed": False, "result": "no change"}
        doc = json.loads((tmp_path / "calibration" / f"{PACK}.json").read_text())
        assert len(doc["versions"]) == 1 and doc["nightly_date"] == "2026-12-08"
        assert doc["last_check"]["reason"] == "nightly"

        # a label that contradicts the others: version 2, and the leave-one-out rule switches it off
        add_label(test_engine, 4, 85.0)  # model at cycle 5 says 90 -> r = -5
        assert calibration.refresh(db, eng, now=night)["version"] == 2
        assert calibration.summary(eng)["status"] == "OFF" and calibration.active(eng) is None

        # rollback to version 1 (kept), unknown versions refused
        assert calibration.rollback(eng, 1)["active_version"] == 1
        assert calibration.active(eng)["version"] == 1
        with pytest.raises(calibration.CalibrationError) as err:
            calibration.rollback(eng, 9)
        assert err.value.status_code == 404
        doc = json.loads((tmp_path / "calibration" / f"{PACK}.json").read_text())
        assert [e["action"] for e in doc["events"]] == ["fit", "fit", "rollback"]

        # a new model version: the old fit is stale, is not applied, and is refitted
        eng.version = "2.1.0"
        assert calibration.summary(eng)["status"] == "STALE" and calibration.active(eng) is None
        assert calibration.refresh(db, eng, now=night)["version"] == 3
        doc = json.loads((tmp_path / "calibration" / f"{PACK}.json").read_text())
        assert doc["versions"][-1]["reason"] == "model version changed"
        with pytest.raises(calibration.CalibrationError) as err:
            calibration.rollback(eng, 1)  # fitted for 2.0.0
        assert err.value.status_code == 409
        assert calibration.summary(eng)["rollback_versions"] == [3]


def test_a_label_before_any_observation_is_not_paired(test_engine, tmp_path):
    from app.database.connection import init_database
    init_database(test_engine)
    eng = FakeEngine(tmp_path)
    with Session(test_engine) as db:
        db.add(CapacityLabelORM(pack_id=PACK, kind="MANUAL_TEST", at_ms=ms(START - timedelta(days=1)),
                                capacity_ah=17.0, reference_capacity_ah=REF))
        db.commit()
        add_observations(test_engine, 2)
        add_label(test_engine, 1, 93.0)
        assert calibration.refit(db, eng, reason="manual")["result"] == "1 usable label(s): needs 2"
        found = calibration.pairs_for(db, eng)
        assert len(found["pairs"]) == 1 and "no cycle observation" in found["unpaired"][0]["reason"]
        summary = calibration.summary(eng, labels_available=2)
        assert summary["status"] == "NOT_CALIBRATED" and "fewer than 2 have a cycle observation" in summary["note"]


# ------------------------------------------------------------------ with the deployed model
def test_api_calibration_applies_to_soh_and_rul_and_rolls_back(client, test_engine, tmp_path, monkeypatch):
    require_ml()
    engine = EdgeMLInferenceEngine(MODELS, calibration_dir=tmp_path / "calibration")
    monkeypatch.setattr(state_store, "ml_engine", engine)
    add_observations(test_engine, 8)
    status = client.get("/api/v1/ml/status").json()
    assert status["calibration"]["status"] == "NOT_CALIBRATED" and status["calibrated"] is False
    assert status["calibration"]["note"] == "Not calibrated yet (needs 2 capacity labels; this pack has 0)."
    plain_soh, plain_rul = status["soh_pct"], status["rul_cycles"]

    # labels 5 pp above what the model said at the time
    with Session(test_engine) as db:
        model_soh = engine.model_soh_by_cycle(cycle_history(db, refresh=False))
    add_label(test_engine, 2, model_soh[3.0] + 5)
    add_label(test_engine, 5, model_soh[6.0] + 5)
    # Preserve and verify real production calibration directory is completely untouched.
    real_cal_file = MODELS / "calibration" / f"{PACK}.json"
    real_snapshot = real_cal_file.read_bytes() if real_cal_file.is_file() else None

    body = client.post("/api/v1/ml/calibration/refit").json()
    assert body["result"]["version"] == 1 and body["status"] == "ON"
    fit = body["fit"]
    assert fit["offset_pp"] == pytest.approx(10 / 4, abs=1e-3)  # shrunk: 2 labels + 2 pseudo-labels
    assert fit["mae_uncorrected_pp"] == pytest.approx(5, abs=1e-3)
    assert fit["mae_loo_pp"] == pytest.approx(5 - 5 / 3, abs=1e-3)
    assert body["versions"][0]["pairs"][0]["model"] == pytest.approx(model_soh[3.0], abs=1e-3)
    assert (tmp_path / "calibration" / f"{PACK}.json").is_file()
    assert (real_cal_file.read_bytes() if real_cal_file.is_file() else None) == real_snapshot

    status = client.get("/api/v1/ml/status").json()
    assert status["calibrated"] is True and status["soh_pct_model"] == pytest.approx(plain_soh)
    assert status["soh_pct"] == pytest.approx(min(110, plain_soh + fit["offset_pp"]), abs=1e-3)
    # RUL runs on the calibrated SoH series (and its slope): the same as passing that series in
    from app.ml.runtime import features_module, predict_module
    import pandas as pd
    with Session(test_engine) as db:
        rows = pd.DataFrame(cycle_history(db, refresh=False))
    feats = features_module().features(rows, REF)
    models = engine.loaded_models()
    raw = predict_module().predict_features(feats, models=models).soh_pct.to_numpy()
    expected = predict_module().predict_features(feats, models=models, soh_calibrated=raw * fit["scale"] + fit["offset_pp"])
    assert status["rul_cycles"] == pytest.approx(float(expected.rul_cycles.iloc[-1]))
    shifted = engine.run_inference(rows.to_dict("records"), models=models, calibration={**fit, "offset_pp": -30.0})
    assert shifted.calibrated and shifted.rul_cycles != pytest.approx(plain_rul)
    assert "calibration (version 1, 2 capacity labels)" in status["note"]
    assert client.get("/api/v1/status").json()["ml"]["calibration"]["status"] == "ON"

    # a refit with nothing new adds no version; rollback checks the version
    assert client.post("/api/v1/ml/calibration/refit").json()["result"] == {"changed": False, "result": "no change"}
    assert client.post("/api/v1/ml/calibration/rollback", json={"version": 4}).status_code == 404
    assert client.post("/api/v1/ml/calibration/rollback", json={"version": 0}).status_code == 422
    full = client.post("/api/v1/ml/calibration/rollback", json={"version": 1}).json()
    assert full["active_version"] == 1 and full["events"][-1]["action"] == "rollback"
    assert client.get("/api/v1/ml/calibration").json()["versions_count"] == 1


def test_maintenance_refits_after_a_new_label(make_client, test_engine, tmp_path, monkeypatch):
    from app import main

    make_client()  # app and session factory on the test database
    monkeypatch.setattr(state_store, "ml_engine", FakeEngine(tmp_path))
    add_observations(test_engine, 4)
    add_label(test_engine, 0, 97.0)
    add_label(test_engine, 2, 95.0)
    result = main._maintenance_once()
    assert result["calibration"].get("version") == 1, result["calibration"]
    assert main._maintenance_once()["calibration"]["changed"] is False


# ------------------------------------------------------------------ export
def test_export_lists_observations_and_labels_per_pack_as_json_and_csv(client, test_engine, tmp_path, monkeypatch):
    monkeypatch.setattr(state_store, "ml_engine", FakeEngine(tmp_path))
    add_observations(test_engine, 3)
    with Session(test_engine) as db:
        db.add(PackCycleObservationORM(pack_id=PACK, window=4, cycle=4.0, efc=4.0, ended_ms=ms(START + timedelta(days=3)),
                                       ir_ohm=None, ir_steps=0, ir_note="no step", tavg=25., tmax=27.))
        db.commit()
    add_label(test_engine, 1, 96.5, kind="AUTO_FULL_TO_CUTOFF")

    res = client.get("/api/v1/ml/export")
    assert res.status_code == 200 and res.headers["content-type"].startswith("application/json")
    assert 'attachment; filename="battvision-pack-data-' in res.headers["content-disposition"]
    doc = res.json()
    assert doc["format"] == "battvision-pack-data" and doc["format_version"] == 1 and doc["model_version"] == "2.0.0"
    [pack] = doc["packs"]
    assert pack["pack_id"] == PACK and pack["nominal_capacity_ah"] == REF
    assert [o["window"] for o in pack["observations"]] == [1, 2, 3, 4]
    assert [o["model_input"] for o in pack["observations"]] == [True, True, True, False]
    assert pack["observations"][3]["skip_reason"] == "no step"
    [label] = pack["labels"]
    assert label["kind"] == "AUTO_FULL_TO_CUTOFF" and label["soh_pct"] == pytest.approx(96.5)

    res = client.get("/api/v1/ml/export?format=csv")
    assert res.headers["content-type"].startswith("text/csv")
    rows = list(csv.DictReader(io.StringIO(res.text)))
    assert list(rows[0]) == pack_export.CSV_COLUMNS
    assert [r["record"] for r in rows] == ["observation"] * 4 + ["label"]
    assert {r["pack_id"] for r in rows} == {PACK} and {r["model_version"] for r in rows} == {"2.0.0"}
    assert rows[0]["ir_ohm"] == "0.02" and rows[3]["ir_ohm"] == "" and rows[-1]["label_kind"] == "AUTO_FULL_TO_CUTOFF"
    assert client.get("/api/v1/ml/export?format=xml").status_code == 422

    # ml/train.py --pack-data is tested on ml/tests/fixtures/pack_data_example.*: same structure as this export
    fixtures = Path(__file__).resolve().parents[2] / "ml/tests/fixtures"
    example = json.loads((fixtures / "pack_data_example.json").read_text())
    assert set(example) == set(doc) and set(example["packs"][0]) == set(pack)
    assert set(example["packs"][0]["observations"][0]) == set(pack["observations"][0])
    assert set(example["packs"][0]["labels"][0]) == set(label)
    assert (fixtures / "pack_data_example.csv").read_text().splitlines()[0] == res.text.splitlines()[0]
