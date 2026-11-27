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
    def __init__(self, models_dir: Optional[Path] = None) -> None:
        self._models_dir = Path(models_dir) if models_dir is not None else Path(settings.models_dir)
        self._runtime_framework: str = "Not selected yet"

    def get_status(self, pack_rows=None) -> Dict[str, object]:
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
                    output = self.run_inference(pack_rows, models=models)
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
            "rul_cycles": output.rul_cycles if output else None,
            "projection": None,
            "last_inference_timestamp": output.inference_timestamp if output else None,
            "inference_latency_ms": output.latency_ms if output else None,
            "note": note,
        }

    @property
    def has_pack_models(self):
        return (self._models_dir / "battvision_soh.joblib").is_file() and (
            self._models_dir / "battvision_rul.joblib").is_file()

    def run_inference(self, pack_rows, *, models=None) -> InferenceOutput:
        if models is None or len(pack_rows) < 20:
            return InferenceOutput(models is not None, "UNAVAILABLE", None, None, None, None,
                                   "UNAVAILABLE: requires 20 distinct complete hardware cycle observations.")
        import pandas as pd
        predict = predict_module().predict

        data = pd.DataFrame(pack_rows)
        data.attrs["nominal_ah"] = settings.battery.pack_nominal_capacity_ah
        start = perf_counter()
        result = predict(data, models=models)
        if result is None:
            return InferenceOutput(True, "UNAVAILABLE", None, None, None, None,
                                   "UNAVAILABLE: insufficient valid per-cycle history.")
        return InferenceOutput(True, "ESTIMATED", result["soh_pct"], result["rul_cycles"],
                               backend_clock.now().isoformat(), (perf_counter() - start) * 1000,
                               "ESTIMATED from laboratory-trained models. Pack validation is pending.")
