"""
Edge ML model registry and inference interface.

A model is "reported" only when the Pi's models folder (BV_MODELS_DIR) holds a
`model_card.json` written when the model was trained and evaluated on the laptop:

    {
      "name": "BV-SoH-RUL", "version": "1.0.0", "algorithm": "GBR",
      "artifact": "bv_soh_rul_v1.joblib",
      "training_datasets": ["Severson 2019 (LFP/graphite, A123 APR18650M1A)", "..."],
      "target": "SoH (%) and RUL (cycles to SoH 80 %)",
      "held_out": {"cells": 12, "mae": 1.9, "rmse": 2.6, "r2": 0.94, "unit": "% SoH"},
      "deployed_at": "2026-12-01T10:00:00Z"
    }

The card is metadata only. Until an inference runtime loads the artifact, SoH, RUL and the
ageing projection stay null: nothing is ever invented here.
"""
from __future__ import annotations

import json
import math
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Dict, List, Optional

from app.config import settings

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
    datasets: List[str] = [d.strip() for d in raw.get("training_datasets", []) if isinstance(d, str) and d.strip()]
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
    }
    return {"card": card, "problem": None}


class EdgeMLInferenceEngine:
    def __init__(self, models_dir: Optional[Path] = None) -> None:
        self._models_dir = Path(models_dir) if models_dir is not None else Path(settings.models_dir)
        self._runtime_framework: str = "Not selected yet"
        self._last_inference_ts: Optional[str] = None
        self._last_latency_ms: Optional[float] = None

    def get_status(self) -> Dict[str, object]:
        # Read on every call (small file): dropping a card in the folder needs no restart.
        loaded = read_model_card(self._models_dir)
        card = loaded["card"]
        artifact_ok = bool(card and card["artifact"] and (self._models_dir / card["artifact"]).is_file())
        if card is None:
            status, note = "MODEL_NOT_DEPLOYED", loaded["problem"] or "No model card in the models folder. SoH and RUL withheld."
        elif not artifact_ok:
            status, note = "MODEL_ARTIFACT_MISSING", "The model card names an artifact that is not in the models folder."
        else:
            status, note = "DEPLOYED", "Model registered. The inference runtime is not implemented yet, so SoH, RUL and the projection stay withheld."
        held = card["held_out"] if card else {}
        metrics = [held.get("mae"), held.get("rmse"), held.get("r2")] if card else [None, None, None]
        return {
            "deployed": status == "DEPLOYED",
            "status": status,
            "model_name": card["name"] if card else None,
            "model_version": card["version"] if card else None,
            "model_type": card["algorithm"] if card else None,
            "card": card,
            "runtime_framework": self._runtime_framework,
            "models_dir": str(self._models_dir),
            "validation_metrics_available": all(m is not None for m in metrics),
            "mae": metrics[0],
            "rmse": metrics[1],
            "r2": metrics[2],
            # Inference outputs: null until a runtime produces them (never invented).
            "soh_pct": None,
            "rul_cycles": None,
            "projection": None,
            "last_inference_timestamp": self._last_inference_ts,
            "inference_latency_ms": self._last_latency_ms,
            "note": note,
        }

    def run_inference(self, _features: Dict[str, Optional[float]]) -> InferenceOutput:
        # Honest no-model behaviour: never invent SoH or RUL numbers
        return InferenceOutput(
            deployed=False,
            status="MODEL_NOT_DEPLOYED",
            soh_pct=None,
            rul_cycles=None,
            inference_timestamp=None,
            latency_ms=None,
            note="SoH / RUL inference is not implemented. Train and approve a model offline before edge deployment.",
        )
