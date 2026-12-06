import importlib.util
import json
import os
import re
from datetime import datetime, timedelta, timezone
from pathlib import Path

import pytest
from sqlalchemy.orm import Session

from app.config import settings
from app.database.models import CapacityTestRunORM, CycleMeasurementORM, PackCycleObservationORM
from app.ml.inference_engine import EdgeMLInferenceEngine
from app.services.state_store import state_store


REPO = Path(__file__).resolve().parents[2]
MODELS = REPO / "ml/models"
ML_PACKAGES = ("numpy", "pandas", "sklearn", "scipy", "joblib")
MODEL_FILES = ("model_card.json", "battvision_soh.joblib", "battvision_rul.joblib",
               "reference_ageing.json", "dataset_replay.json")


def require_ml():
    """The ML runtime and models are part of the backend: missing ones FAIL the test run.
    Set BV_SKIP_ML=1 to skip instead (only for a deliberately ML-free checkout)."""
    problems = [f"package {name}" for name in ML_PACKAGES if importlib.util.find_spec(name) is None]
    problems += [f"file ml/models/{name}" for name in MODEL_FILES if not (MODELS / name).is_file()]
    if problems:
        message = "ML runtime incomplete: " + ", ".join(problems) + " (pip install -r backend/requirements.txt)"
        if os.getenv("BV_SKIP_ML") == "1":
            pytest.skip(message)
        pytest.fail(message)


def test_backend_requirements_pin_the_model_runtime():
    card = json.loads((MODELS / "model_card.json").read_text())
    pins = dict(re.findall(r"^([A-Za-z0-9_.-]+)==([^\s#]+)", (REPO / "backend/requirements.txt").read_text(), re.M))
    assert pins.get("scikit-learn") == card["sklearn_version"]
    inference = dict(re.findall(r"^([A-Za-z0-9_.-]+)==([^\s#]+)", (REPO / "ml/requirements-inference.txt").read_text(), re.M))
    for name in ("numpy", "pandas", "scikit-learn", "scipy", "joblib"):
        assert pins.get(name) == inference[name], name


def test_reference_curve_copies_are_identical():
    """ml/train.py writes the dataset reference curve for the backend and for the dashboard."""
    assert (MODELS / "reference_ageing.json").read_bytes() == (REPO / "src/data/reference_ageing.json").read_bytes()


def test_missing_ml_code_gives_a_clear_error(monkeypatch, tmp_path):
    from app.ml import runtime

    monkeypatch.setattr(runtime, "settings", type("Settings", (), {"ml_dir": tmp_path}))
    with pytest.raises(runtime.MLRuntimeError, match="BV_ML_DIR"):
        runtime.predict_module()
    require_ml()
    from app.ml import inference_engine

    inference_engine._load.cache_clear()  # a model loaded by an earlier test would hide the error
    status = EdgeMLInferenceEngine(MODELS).get_status()
    inference_engine._load.cache_clear()
    assert status["status"] == "MODEL_ARTIFACT_MISSING" and "BV_ML_DIR" in status["note"]


def test_ml_status_with_and_without_pack_history(client, test_engine, monkeypatch, tmp_path):
    models = MODELS
    monkeypatch.setattr(state_store, "ml_engine", EdgeMLInferenceEngine(tmp_path))
    assert client.get("/api/v1/ml/status").json()["status"] == "MODEL_NOT_DEPLOYED"

    require_ml()
    monkeypatch.setattr(state_store, "ml_engine", EdgeMLInferenceEngine(models))
    status = client.get("/api/v1/ml/status").json()
    assert status["deployed"] is True
    raw = json.loads((models / "model_card.json").read_text())
    for target in ("soh", "rul"):  # errors are served exactly as the card states them
        served = status["card"]["errors"][target]
        assert served["held_out_mae"] == raw[target]["single_split"]["mae"]
        assert served["cv_mae"] == raw[target]["grouped_cv"]["mae"]["mean"]
        assert served["held_out_cells"] == raw[target]["cells"]["test"]
    assert status["soh_pct"] is None and status["rul_cycles"] is None
    assert status["note"].startswith("UNAVAILABLE")
    pack = settings.battery
    start = datetime(2026, 11, 1, tzinfo=timezone.utc)
    tiers = raw["confidence_tiers"]["by_stage"]

    def add_cycles(first, last):
        """Cycle observations from everyday use (one per equivalent full cycle), no capacity test."""
        with Session(test_engine) as db:
            for i in range(first, last):
                ended = start + timedelta(days=i)
                db.add(PackCycleObservationORM(
                    pack_id=pack.pack_id, window=i + 1, cycle=float(i + 1), efc=float(i + 1), bms_cycles=i + 1,
                    ended_ms=int(ended.timestamp() * 1000), ir_ohm=.025 + i * .0001, ir_steps=3,
                    tavg=25., tmax=27., avg_dod_pct=60.,
                ))
            db.commit()

    # An observation without an internal resistance is kept but is no model input.
    with Session(test_engine) as db:
        db.add(PackCycleObservationORM(pack_id=pack.pack_id, window=99, cycle=0.5, efc=0.5,
                                       ended_ms=int(start.timestamp() * 1000), ir_ohm=None, ir_steps=0,
                                       ir_note="no step", tavg=25., tmax=27.))
        db.commit()
    assert client.get("/api/v1/ml/status").json()["soh_pct"] is None

    # model 2.0.0 predicts from the first hardware observation, with its stage and tier
    for first, last, stage in [(0, 1, "1-4"), (1, 5, "5-19"), (5, 20, "20+")]:
        add_cycles(first, last)
        status = client.get("/api/v1/ml/status").json()
        assert status["soh_pct"] is not None and status["rul_cycles"] is not None
        assert status["observations_used"] == last
        assert status["note"].startswith("ESTIMATED")
        assert status["stage"] == stage
        assert status["confidence"] == tiers[stage]["tier"]
        assert status["soh_mae_band_pct"] == tiers[stage]["soh_mae_pct"]
        assert status["rul_mae_band_cycles"] == tiers[stage]["rul_mae_cycles"]
        result = client.get("/api/v1/status").json()
        assert result["rul"]["status"] == "ESTIMATED"
        assert result["rul"]["stage"] == stage and result["rul"]["confidence"] == tiers[stage]["tier"]
        assert result["soh"]["reference_capacity_ah"] == pack.pack_nominal_capacity_ah


def test_replay_is_off_by_default(client, monkeypatch):
    monkeypatch.delenv("BV_DEMO_REPLAY", raising=False)
    assert client.get("/api/v1/ml/replay").json() == {"enabled": False}
    assert client.get("/api/v1/ml/replay/timeline").json() == {"enabled": False}


def test_dataset_replay_is_simulated_and_keeps_live_health_unavailable(client, test_engine, monkeypatch):
    from app.ml import dataset_replay
    from app.database.models import InferenceRecordORM, TelemetryRecordORM

    models = MODELS
    require_ml()
    monkeypatch.setenv("BV_DEMO_REPLAY", "1")
    monkeypatch.setattr(dataset_replay, "settings", type("Settings", (), {"models_dir": models}))
    monkeypatch.setattr(state_store, "ml_engine", EdgeMLInferenceEngine(models))

    trace = json.loads((models / "dataset_replay.json").read_text())
    card = json.loads((models / "model_card.json").read_text())
    assert trace["cell_id"] in card["test_cells"]

    def signature(name):
        stat = (models / name).stat()
        return stat.st_mtime_ns, stat.st_size

    model_signature = tuple(signature(name) for name in (
        "model_card.json", "battvision_soh.joblib", "battvision_rul.joblib"))
    replay = dataset_replay._replay(models, model_signature, signature("dataset_replay.json"))
    monkeypatch.setattr(replay, "clock", lambda: replay.started)
    first = client.get("/api/v1/ml/replay").json()
    assert first["provenance"] == "SIMULATED"
    assert first["source"] == f"Severson dataset replay, cell {trace['cell_id']}"
    assert first["cycle"] == trace["rows"][0]["cycle"]  # from the first observation
    assert first["prediction"]["stage"] == "1-4"
    assert first["prediction"]["confidence"] == card["confidence_tiers"]["by_stage"]["1-4"]["tier"]
    assert first["actual"]["rul_cycles"] == trace["cycle_life"] - first["cycle"]
    assert first["prediction"]["model_version"] == card["version"]
    assert first["prediction"]["soh_pct"] is not None

    monkeypatch.setattr(replay, "clock", lambda: replay.started + 2)
    assert client.get("/api/v1/ml/replay").json()["cycle"] == trace["rows"][1]["cycle"]
    loop_after = 2 * len(trace["rows"])
    monkeypatch.setattr(replay, "clock", lambda: replay.started + loop_after + .001)
    assert client.get("/api/v1/ml/replay").json()["cycle"] == first["cycle"]

    timeline = client.get("/api/v1/ml/replay/timeline").json()
    assert timeline["source"] == first["source"]
    assert timeline["provenance"] == "SIMULATED"
    assert timeline["card"]["trained_on"] == card["trained_on"]
    assert timeline["card"]["version"] == card["version"]
    assert timeline["card"]["errors"]["rul"]["cv_mae"] == card["rul"]["grouped_cv"]["mae"]["mean"]
    for target, scores in timeline["card"]["targets"].items():
        assert scores["cells"] == card[target]["cells"]["test"]
        assert scores["mae"] == card[target]["single_split"]["mae"]
        assert scores["rmse"] == card[target]["single_split"]["rmse"]
        assert scores["r2"] == card[target]["single_split"]["r2"]

    frames = timeline["frames"]
    assert [frame["cycle"] for frame in frames] == [row["cycle"] for row in trace["rows"]]
    assert [frame["prediction"]["stage"] for frame in frames[:21:4]] == ["1-4", "5-19", "5-19", "5-19", "5-19", "20+"]
    for index in (0, len(frames) // 2, len(frames) - 1):
        expected = frames[index]
        monkeypatch.setattr(replay, "clock", lambda: replay.started + 2 * index + .001)
        single = client.get("/api/v1/ml/replay").json()
        assert single["actual"] == pytest.approx(expected["actual"])
        for metric in ("soh_pct", "rul_cycles"):
            assert single["prediction"][metric] == pytest.approx(expected["prediction"][metric])

    live = client.get("/api/v1/ml/status").json()
    assert live["soh_pct"] is None and live["rul_cycles"] is None
    assert live["note"].startswith("UNAVAILABLE")
    with Session(test_engine) as db:
        for model in (TelemetryRecordORM, CapacityTestRunORM, PackCycleObservationORM, InferenceRecordORM):
            assert db.query(model).count() == 0
