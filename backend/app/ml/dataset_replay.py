"""Read-only held-out dataset replay for the demonstration endpoint."""
import json
from functools import cached_property, lru_cache
from os import getenv
from pathlib import Path
from time import monotonic

from app.config import settings
from app.ml.inference_engine import _load, target_errors
from app.ml.runtime import features_module, predict_module


class DatasetReplay:
    def __init__(self, models_dir, trace, models, clock=monotonic):
        import pandas as pd

        card = json.loads((models_dir / "model_card.json").read_text())
        if trace["cell_id"] not in card["test_cells"] or trace["model_version"] != models[-1]:
            raise ValueError("Replay trace must match a held-out cell and the deployed model version")
        self.history = pd.DataFrame(trace["rows"])
        if len(self.history) < 1:
            raise ValueError("Replay trace has no observations")
        self.history.attrs["nominal_ah"] = trace["nominal_ah"]
        self.source = f"Severson dataset replay, cell {trace['cell_id']}"
        self.life = trace["cycle_life"]
        self.model_card = card
        self.models = models
        self.clock = clock
        self.started = clock()

    @cached_property
    def card(self):
        card = self.model_card
        return {
            **{key: card.get(key) for key in ("name", "version", "algorithm", "trained_on")},
            "targets": {
                key: {
                    "cells": card[key]["cells"]["test"],
                    "unit": card[key]["units"],
                    **{metric: card[key]["single_split"][metric] for metric in ("mae", "rmse", "r2")},
                }
                for key in ("soh", "rul")
            },
            "errors": target_errors(card),
        }

    @cached_property
    def timeline(self):
        features = features_module().features
        predict_features = predict_module().predict_features

        observed = features(self.history, self.history.attrs["nominal_ah"])
        predictions = predict_features(observed, models=self.models)
        return [
            {
                "cycle": int(row.cycle),
                "prediction": prediction,
                "actual": {"soh_pct": float(row.soh), "rul_cycles": self.life - int(row.cycle)},
            }
            for row, prediction in zip(observed.itertuples(), predictions.to_dict("records"))
        ]

    def frame(self):
        features = features_module().features
        predict = predict_module().predict

        # one cycle every 2 s from the first observation (model 2.0.0 predicts from row 1)
        offset = int((self.clock() - self.started) // 2) % len(self.history)
        history = self.history.iloc[:1 + offset]
        prediction = predict(history, models=self.models)
        if prediction is None:
            raise ValueError("Replay cycle has insufficient valid features")
        observed = features(history, history.attrs["nominal_ah"]).iloc[-1]
        cycle = int(observed.cycle)
        return {
            **self.info, "cycle": cycle, "prediction": prediction,
            "actual": {"soh_pct": float(observed.soh), "rul_cycles": self.life - cycle},
        }

    @property
    def info(self):
        return {"enabled": True, "provenance": "SIMULATED", "source": self.source}


@lru_cache(maxsize=1)
def _replay(models_dir, model_signature, _trace_signature):
    trace = json.loads((models_dir / "dataset_replay.json").read_text())
    return DatasetReplay(models_dir, trace, _load(models_dir, model_signature))


def dataset_replay_status(*, timeline=False):
    if getenv("BV_DEMO_REPLAY") != "1":
        return {"enabled": False}
    root = Path(settings.models_dir)
    try:
        def signature(name):
            stat = (root / name).stat()
            return stat.st_mtime_ns, stat.st_size

        models = tuple(signature(name) for name in (
            "model_card.json", "battvision_soh.joblib", "battvision_rul.joblib"))
        replay = _replay(root, models, signature("dataset_replay.json"))
        if timeline:
            return {**replay.info, "frames": replay.timeline, "card": replay.card}
        return replay.frame()
    except Exception:
        return {"enabled": True, "provenance": "SIMULATED",
                "error": "Replay unavailable. Check the held-out trace and matching model files in BV_MODELS_DIR."}
