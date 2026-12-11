"""Tests for BV_HARDWARE_PRESENTATION=1 temporary hardware presentation mode."""
from __future__ import annotations

from datetime import datetime, timezone
from pathlib import Path

import pytest
from sqlalchemy.orm import Session

from app.config import settings
from app.database.models import CapacityLabelORM, PackCycleObservationORM
from app.ml.inference_engine import EdgeMLInferenceEngine
from app.schemas.telemetry import TelemetryPacketV1
from app.services.state_store import state_store
from tests.test_ml_inference import MODELS, require_ml


def test_hardware_presentation_disabled_by_default(client, tmp_path, monkeypatch):
    require_ml()
    monkeypatch.delenv("BV_HARDWARE_PRESENTATION", raising=False)
    monkeypatch.setattr(state_store, "ml_engine", EdgeMLInferenceEngine(MODELS, calibration_dir=tmp_path / "cal"))

    ml_status = client.get("/api/v1/ml/status").json()
    assert ml_status["hardware_presentation_mode"] is False
    assert ml_status["is_reference_fallback"] is False
    assert ml_status["prediction_source"] is None
    assert ml_status["soh_pct"] is None
    assert ml_status["rul_cycles"] is None
    assert "reference_demo" not in ml_status

    status = client.get("/api/v1/status").json()
    assert status["hardware_presentation_mode"] is False
    assert status["is_reference_fallback"] is False
    assert status["ml"]["soh_pct"] is None
    assert status["rul"]["available"] is False

    cal = client.get("/api/v1/ml/calibration").json()
    assert cal["status"] == "NOT_CALIBRATED"


def test_hardware_presentation_populates_reference_predictions_and_preserves_live_hardware(
    client, test_engine, tmp_path, monkeypatch
):
    require_ml()
    cal_dir = tmp_path / "cal"
    cal_file = Path(MODELS) / "calibration" / f"{settings.battery.pack_id}.json"
    cal_before = cal_file.read_bytes() if cal_file.is_file() else None

    monkeypatch.setenv("BV_HARDWARE_PRESENTATION", "1")
    monkeypatch.delenv("BV_DEMO_REPLAY", raising=False)
    monkeypatch.setattr(state_store, "ml_engine", EdgeMLInferenceEngine(MODELS, calibration_dir=cal_dir))

    # Ingest a real DALY SERIAL_HARDWARE packet via the bridge pipeline (0 cycle observations yet).
    t0 = datetime(2026, 12, 10, 5, 0, 0, tzinfo=timezone.utc)
    hw_pkt = TelemetryPacketV1.model_validate({
        "schema_version": "1.1",
        "device_id": "bv-esp32s3-can-01",
        "sequence": 1,
        "timestamp": t0.isoformat(),
        "source": "SERIAL_HARDWARE",
        "pack_voltage": 13.12,
        "pack_current": -2.5,
        "group_voltages": [3.28, 3.28, 3.28, 3.28],
        "temperatures": {"TEMP-01": 28.4, "TEMP-02": 28.5, "TEMP-03": 28.3, "TEMP-04": 28.4},
        "accelerometer": {"x": 0.0, "y": 0.0, "z": 1.0},
        "gyroscope": {"x": 0.0, "y": 0.0, "z": 0.0},
        "sensor_status": {"BMS_CAN": "OK", "MPU6050": "OK", "DALY_TEMP": "OK"},
        "bms": {
            "state": "DISCHARGE",
            "soc": 74.2,
            "current": -2.5,
            "cycles": 1,
            "remaining_capacity_ah": 13.35,
            "cell_voltages": [3.28, 3.28, 3.28, 3.28],
        },
    })
    state_store.pipeline.process(hw_pkt, "BRIDGE")

    # Lab Replay endpoint remains strictly untouched (disabled unless BV_DEMO_REPLAY=1).
    assert client.get("/api/v1/ml/replay").json() == {"enabled": False}

    health = client.get("/api/v1/health").json()
    assert health["hardware_presentation_mode"] is True

    ml_status = client.get("/api/v1/ml/status").json()
    assert ml_status["deployed"] is True
    assert ml_status["status"] == "DEPLOYED"
    assert ml_status["hardware_presentation_mode"] is True
    assert ml_status["is_reference_fallback"] is True
    assert ml_status["prediction_source"] == "REFERENCE_DATASET"
    assert 80.0 < ml_status["soh_pct"] < 105.0
    assert ml_status["soh_pct_model"] is not None
    assert ml_status["calibrated"] is True
    assert ml_status["rul_cycles"] > 0
    assert ml_status["stage"] == "20+"
    assert ml_status["calibration"]["status"] == "ON"
    assert ml_status["calibration"]["is_reference_fallback"] is True

    ref = ml_status["reference_demo"]
    assert ref["cell_id"] == "2018-04-12_c41"
    assert ref["current_cycle"] == 250
    assert len(ref["timeline"]) >= 50
    assert len(ref["observations"]) >= 5
    assert len(ref["calibration_labels"]) == 3
    assert ref["features"]["ir_mohm"] > 0
    assert ref["features"]["window_len"] == 20

    # Main /api/v1/status preserves genuine live BMS/hardware SoC & null measured pack label.
    status = client.get("/api/v1/status").json()
    assert status["hardware_presentation_mode"] is True
    assert status["is_reference_fallback"] is True
    assert status["prediction_source"] == "REFERENCE_DATASET"
    assert status["active_source"] == "SERIAL_HARDWARE"
    assert status["bms"]["latest"]["soc"] == 74.2
    assert status["soc"]["soc_pct"] == 74.2
    latest = client.get("/api/v1/telemetry/latest").json()["data"]
    assert latest["pack_voltage"] == 13.12
    assert latest["pack_current"] == -2.5  # DALY -2.5 A discharge is already canonical: stored as sent
    assert latest["bms"]["soc"] == 74.2
    assert status["soh"]["label"] is None
    assert status["soh"]["soh_pct"] is None
    assert status["ml"]["soh_pct"] == ml_status["soh_pct"]
    assert status["rul"]["available"] is True
    assert status["rul"]["is_reference_fallback"] is True

    # Real SQLite usage stays genuine: zero fake cycle observations or capacity labels inserted.
    usage = client.get("/api/v1/pack/usage").json()
    assert usage["observations"]["count"] == 0
    assert usage["labels"]["count"] == 0

    cal_full = client.get("/api/v1/ml/calibration").json()
    assert cal_full["status"] == "ON"
    assert cal_full["is_reference_fallback"] is True
    assert cal_full["physical_pack_status"] == "NOT_CALIBRATED"
    assert cal_full["file"] == "in-memory-reference-demo"

    # Mutating actions are cleanly paused while presentation mode is active.
    assert client.post("/api/v1/capacity-tests/start", json={"notes": "demo", "manual": True}).status_code == 409
    assert client.post("/api/v1/ml/calibration/refit").status_code == 409

    # Real database and disk calibration directory remain completely clean.
    with Session(test_engine) as db:
        assert db.query(PackCycleObservationORM).count() == 0
        assert db.query(CapacityLabelORM).count() == 0
    assert not (cal_dir / f"{settings.battery.pack_id}.json").exists()
    if cal_before is not None:
        assert cal_file.read_bytes() == cal_before

    # Disabling the flag immediately restores normal hardware behavior with zero cleanup.
    monkeypatch.setenv("BV_HARDWARE_PRESENTATION", "0")
    restored = client.get("/api/v1/ml/status").json()
    assert restored["hardware_presentation_mode"] is False
    assert restored["is_reference_fallback"] is False
    assert restored["soh_pct"] is None
    assert restored["rul_cycles"] is None
    assert client.get("/api/v1/ml/calibration").json()["status"] == "NOT_CALIBRATED"


def test_real_eligible_pack_predictions_take_precedence_over_presentation_fallback(
    client, test_engine, tmp_path, monkeypatch
):
    require_ml()
    monkeypatch.setenv("BV_HARDWARE_PRESENTATION", "1")
    monkeypatch.setattr(state_store, "ml_engine", EdgeMLInferenceEngine(MODELS, calibration_dir=tmp_path / "cal"))

    with Session(test_engine) as db:
        db.add(
            PackCycleObservationORM(
                pack_id=settings.battery.pack_id,
                window=1,
                cycle=1.0,
                efc=1.0,
                ended_ms=1_700_000_000_000,
                ir_ohm=0.055,
                ir_steps=2,
                tavg=27.0,
                tmax=29.0,
            )
        )
        db.commit()

    ml_status = client.get("/api/v1/ml/status").json()
    assert ml_status["hardware_presentation_mode"] is True
    assert ml_status["is_reference_fallback"] is False
    assert ml_status["prediction_source"] == "PACK_MODEL"
    assert ml_status["observations_used"] == 1
    assert ml_status["stage"] == "1-4"
    assert "reference_demo" not in ml_status


def test_presentation_mode_freezes_automatic_calibration_refit(client, monkeypatch):
    """The maintenance refit (new label / nightly) is skipped while presentation mode is on."""
    from app import main as app_main
    from app.ml import calibration as cal_mod

    calls = []
    monkeypatch.setattr(cal_mod, "refresh", lambda *a, **k: calls.append(1) or {"changed": False, "result": "up to date"})
    monkeypatch.setenv("BV_HARDWARE_PRESENTATION", "1")
    out = app_main._maintenance_once()
    assert out["calibration"] == {"changed": False, "result": "skipped: hardware presentation mode"}
    assert calls == []
    monkeypatch.setenv("BV_HARDWARE_PRESENTATION", "0")
    assert app_main._maintenance_once()["calibration"]["result"] == "up to date"
    assert calls == [1]


def test_presentation_reference_bundle_covers_the_post_calibration_scenario(client, test_engine, tmp_path, monkeypatch):
    """Every presentation component comes from the Severson trace and the deployed models; what the
    trace cannot support is an explicit unavailable reason; nothing reaches the pack database."""
    require_ml()
    monkeypatch.setenv("BV_HARDWARE_PRESENTATION", "1")
    monkeypatch.setattr(state_store, "ml_engine", EdgeMLInferenceEngine(MODELS, calibration_dir=tmp_path / "cal"))
    status = client.get("/api/v1/ml/status").json()
    assert status["is_reference_fallback"] is True and status["prediction_source"] == "REFERENCE_DATASET"
    demo = status["reference_demo"]
    # cycle history with units, capacity over life and IR trend from the dataset
    assert "not the pack's equivalent full cycles" in demo["cycle_unit"]
    assert len(demo["timeline"]) > 50
    assert all(p["capacity_ah"] > 0 and p["ir_mohm"] > 0 for p in demo["timeline"])
    # at least two paired reference capacity measurements, capacity-derived and model SoH
    labels = demo["calibration_labels"]
    assert len(labels) >= 2
    for lb in labels:
        assert lb["measured_soh_pct"] == pytest.approx(lb["capacity_ah"] / demo["nominal_ah"] * 100, abs=0.01)
    # calibration validation, wear, confidence and the honest gaps
    v = demo["validation"]
    assert v["n_labels"] == len(labels) and v["mae_loo_pp"] is not None and v["decision"]
    assert set(demo["wear"]) >= {"capacity_now_ah", "capacity_below_nominal_pct", "ir_rise_pct", "tmax_now_c"}
    assert "voltage_sag" in demo["unavailable"]
    assert demo["prediction"]["confidence"] and demo["prediction"]["soh_mae_band_pct"] > 0
    assert demo["actual"]["rul_cycles"] == demo["cycle_life"] - demo["current_cycle"]
    # isolation: no observations, labels or tests written; physical usage untouched
    with Session(test_engine) as db:
        assert db.query(PackCycleObservationORM).count() == 0
        assert db.query(CapacityLabelORM).count() == 0
    usage = client.get("/api/v1/pack/usage").json()
    assert usage["discharge_ah"] in (None, 0, 0.0) and usage["observations"]["count"] == 0
    assert not (tmp_path / "cal").exists()
