"""Offline model registry and inference for BattVision."""
from __future__ import annotations

import json
import math
from dataclasses import dataclass
from functools import lru_cache
from pathlib import Path
from time import perf_counter
from typing import Any, Dict, List, Optional

from app.config import settings
from app.ml.runtime import predict_module
from app.utils.clock import backend_clock

MODEL_CARD_FILE = "model_card.json"


@dataclass
class InferenceOutput:
    deployed: bool
    status: str
    soh_pct: Optional[float]
    rul_cycles: Optional[float]
    inference_timestamp: Optional[str]
    latency_ms: Optional[float]
    note: str
    # Model 2.0.0: stage of history (1-4 / 5-19 / 20+ observations), its measured confidence
    # tier and held-out MAE band (from model_card.json). None when there is no prediction.
    stage: Optional[str] = None
    confidence: Optional[str] = None
    soh_mae_band_pct: Optional[float] = None
    rul_mae_band_cycles: Optional[float] = None
    # Per-pack calibration (app/ml/calibration.py): soh_pct is the calibrated value when a
    # correction is ON; soh_pct_model is always the model's own estimate.
    soh_pct_model: Optional[float] = None
    calibrated: bool = False


def _num(value: Any) -> Optional[float]:
    return float(value) if isinstance(value, (int, float)) and not isinstance(value, bool) and math.isfinite(value) else None


def _str(value: Any) -> Optional[str]:
    return value.strip() if isinstance(value, str) and value.strip() else None


def target_errors(raw: Dict[str, Any]) -> Dict[str, Optional[Dict[str, Any]]]:
    """Per-target error figures exactly as model_card.json states them (nothing derived):
    held-out MAE on the test cells and the grouped cross-validated MAE (mean, std)."""
    out: Dict[str, Optional[Dict[str, Any]]] = {}
    for key in ("soh", "rul"):
        t = raw.get(key) if isinstance(raw.get(key), dict) else {}
        split = t.get("single_split") if isinstance(t.get("single_split"), dict) else {}
        cv = t.get("grouped_cv") if isinstance(t.get("grouped_cv"), dict) else {}
        cv_mae = cv.get("mae") if isinstance(cv.get("mae"), dict) else {}
        cells = t.get("cells") if isinstance(t.get("cells"), dict) else {}
        test_cells = cells.get("test")
        entry = {
            "unit": _str(t.get("units")),
            "held_out_cells": test_cells if isinstance(test_cells, int) and not isinstance(test_cells, bool) else None,
            "held_out_mae": _num(split.get("mae")),
            "cv_mae": _num(cv_mae.get("mean")),
            "cv_mae_std": _num(cv_mae.get("std")),
        }
        out[key] = entry if entry["held_out_mae"] is not None else None
    return out


def read_model_card(models_dir: Path) -> Dict[str, Any]:
    """Parses model_card.json. Returns {"card": None, "problem": "..."} when absent or invalid."""
    path = Path(models_dir) / MODEL_CARD_FILE
    if not path.is_file():
        return {"card": None, "problem": None}
    try:
        raw = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError) as exc:
        return {"card": None, "problem": f"{MODEL_CARD_FILE} could not be read: {exc}"}
    if not isinstance(raw, dict) or not _str(raw.get("name")) or not _str(raw.get("version")):
        return {"card": None, "problem": f"{MODEL_CARD_FILE} needs at least a name and a version."}
    held = raw.get("held_out") if isinstance(raw.get("held_out"), dict) else {}
    cells = held.get("cells")
    datasets: List[str] = [d.strip() for d in (raw.get("training_datasets") if isinstance(raw.get("training_datasets"), list) else []) if isinstance(d, str) and d.strip()]
    card = {
        "name": _str(raw.get("name")),
        "version": _str(raw.get("version")),
        "algorithm": _str(raw.get("algorithm")),
        "artifact": _str(raw.get("artifact")),
        "training_datasets": datasets,
        "target": _str(raw.get("target")),
        "held_out": {
            "cells": int(cells) if isinstance(cells, int) and not isinstance(cells, bool) and cells >= 0 else None,
            "mae": _num(held.get("mae")),
            "rmse": _num(held.get("rmse")),
            "r2": _num(held.get("r2")),
            "unit": _str(held.get("unit")),
        },
        "deployed_at": _str(raw.get("deployed_at")),
        "errors": target_errors(raw),
    }
    return {"card": card, "problem": None}


@lru_cache(maxsize=4)
def _load(models_dir, _signature):
    return predict_module().load_models(models_dir, set_default=False)


class EdgeMLInferenceEngine:
    def __init__(self, models_dir: Optional[Path] = None, calibration_dir: Optional[Path] = None) -> None:
        self._models_dir = Path(models_dir) if models_dir is not None else Path(settings.models_dir)
        # Per-pack calibration versions (<models dir>/calibration/<pack_id>.json by default).
        self.calibration_dir = Path(calibration_dir) if calibration_dir is not None else self._models_dir / "calibration"
        self._runtime_framework: str = "Not selected yet"

    @property
    def models_dir(self) -> Path:
        return self._models_dir

    def loaded_models(self):
        """The loaded (soh, rul, confidence, version), or None when no usable model is deployed."""
        card = read_model_card(self._models_dir)["card"]
        if not card or card["artifact"] != "battvision_soh.joblib" or not self.has_pack_models:
            return None
        try:
            paths = [self._models_dir / name for name in (MODEL_CARD_FILE, "battvision_soh.joblib", "battvision_rul.joblib")]
            signature = tuple((st.st_mtime_ns, st.st_size) for st in (p.stat() for p in paths))
            return _load(self._models_dir, signature)
        except Exception:  # noqa: BLE001 - reported by get_status
            return None

    def deployed_version(self) -> Optional[str]:
        models = self.loaded_models()
        return models[-1] if models else None

    def model_soh_by_cycle(self, pack_rows) -> Dict[float, float]:
        """The uncalibrated model SoH of every valid observation (causal: each from the rows up to it)."""
        models = self.loaded_models()
        if models is None or not pack_rows:
            return {}
        import pandas as pd
        from app.ml.runtime import features_module

        data = pd.DataFrame(pack_rows)[["cycle", "ir", "tavg", "tmax"]]
        feats = features_module().features(data, settings.battery.pack_nominal_capacity_ah)
        if feats.empty:
            return {}
        out = predict_module().predict_features(feats, models=models)
        return {float(c): float(v) for c, v in zip(feats.cycle, out.soh_pct)}

    def get_status(self, pack_rows=None, calibration: Optional[Dict[str, Any]] = None) -> Dict[str, object]:
        # Read on every call (small file): dropping a card in the folder needs no restart.
        loaded = read_model_card(self._models_dir)
        card = loaded["card"]
        artifact_ok = bool(card and card["artifact"] and (self._models_dir / card["artifact"]).is_file())
        if card is None:
            status, note = "MODEL_NOT_DEPLOYED", loaded["problem"] or "UNAVAILABLE: no model card in the models folder."
        elif not artifact_ok:
            status, note = "MODEL_ARTIFACT_MISSING", "UNAVAILABLE: the model artifact is missing."
        else:
            status, note = "DEPLOYED", "UNAVAILABLE: no eligible per-cycle hardware history."
        output = None
        runtime = self._runtime_framework
        if artifact_ok and card["artifact"] == "battvision_soh.joblib":
            try:
                paths = [self._models_dir / name for name in (
                    MODEL_CARD_FILE, "battvision_soh.joblib", "battvision_rul.joblib")]
                signature = tuple((st.st_mtime_ns, st.st_size) for st in (p.stat() for p in paths))
                models = _load(self._models_dir, signature)
                runtime = "scikit-learn"
                if pack_rows is not None:
                    output = self.run_inference(pack_rows, models=models, calibration=calibration)
                    note = output.note
            except Exception as exc:
                status, note = "MODEL_ARTIFACT_MISSING", f"UNAVAILABLE: {exc}"

        held = card["held_out"] if card else {}
        metrics = [held.get("mae"), held.get("rmse"), held.get("r2")] if card else [None, None, None]
        return {
            "deployed": status == "DEPLOYED",
            "status": status,
            "model_name": card["name"] if card else None,
            "model_version": card["version"] if card else None,
            "model_type": card["algorithm"] if card else None,
            "card": card,
            "runtime_framework": runtime,
            "models_dir": str(self._models_dir),
            "validation_metrics_available": all(m is not None for m in metrics),
            "mae": metrics[0],
            "rmse": metrics[1],
            "r2": metrics[2],
            # Inference outputs: null until a runtime produces them (never invented).
            "soh_pct": output.soh_pct if output else None,
            "soh_pct_model": output.soh_pct_model if output else None,
            "calibrated": bool(output.calibrated) if output else False,
            "rul_cycles": output.rul_cycles if output else None,
            "stage": output.stage if output else None,
            "confidence": output.confidence if output else None,
            "soh_mae_band_pct": output.soh_mae_band_pct if output else None,
            "rul_mae_band_cycles": output.rul_mae_band_cycles if output else None,
            "projection": None,
            "last_inference_timestamp": output.inference_timestamp if output else None,
            "inference_latency_ms": output.latency_ms if output else None,
            "note": note,
        }

    @property
    def has_pack_models(self):
        return (self._models_dir / "battvision_soh.joblib").is_file() and (
            self._models_dir / "battvision_rul.joblib").is_file()

    def run_inference(self, pack_rows, *, models=None, calibration: Optional[Dict[str, Any]] = None) -> InferenceOutput:
        if models is None or len(pack_rows) < 1:
            return InferenceOutput(models is not None, "UNAVAILABLE", None, None, None, None,
                                   "UNAVAILABLE: no cycle observation with an internal resistance yet. One is "
                                   "stored each time the equivalent full cycles pass a whole number.")
        import pandas as pd
        predict = predict_module().predict

        data = pd.DataFrame(pack_rows)[["cycle", "ir", "tavg", "tmax"]]
        data.attrs["nominal_ah"] = settings.battery.pack_nominal_capacity_ah
        correction = None
        if calibration:
            from app.ml.calibration import correction_fn
            correction = correction_fn(calibration)
        start = perf_counter()
        result = predict(data, models=models, soh_correction=correction)
        if result is None:
            return InferenceOutput(True, "UNAVAILABLE", None, None, None, None,
                                   "UNAVAILABLE: insufficient valid per-cycle history.")
        stage, confidence = result.get("stage"), result.get("confidence")
        n = len(pack_rows)
        calibrated = correction is not None and _num(result.get("soh_pct_calibrated")) is not None
        soh = result["soh_pct_calibrated"] if calibrated else result["soh_pct"]
        how = (f" SoH and RUL use this pack's calibration (version {calibration.get('version')}, "
               f"{calibration.get('n_labels')} capacity labels)." if calibrated else "")
        return InferenceOutput(True, "ESTIMATED", soh, result["rul_cycles"],
                               backend_clock.now().isoformat(), (perf_counter() - start) * 1000,
                               f"ESTIMATED from laboratory-trained models on {n} cycle observation{'s' if n != 1 else ''} "
                               f"(stage {stage}, {confidence} confidence). Pack validation is pending.{how}",
                               stage, confidence, _num(result.get("soh_mae_band_pct")), _num(result.get("rul_mae_band_cycles")),
                               _num(result.get("soh_pct")), calibrated)
