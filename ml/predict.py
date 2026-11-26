"""Offline inference. Supply the full pack history including its early-life baseline."""
import json
from pathlib import Path

import joblib
import numpy as np
import sklearn

if __package__:
    from .battvision_ml.features import SOH, RUL, features
else:
    from battvision_ml.features import SOH, RUL, features

_default_models = None


def load_models(models_dir, *, set_default=True):
    global _default_models
    root = Path(models_dir)
    card = json.loads((root / "model_card.json").read_text())
    if card["sklearn_version"] != sklearn.__version__:
        raise ValueError("Runtime scikit-learn must match the model card")
    models = []
    for key, columns in [("soh", SOH), ("rul", RUL)]:
        bundle = joblib.load(root / f"battvision_{key}.joblib")
        if (bundle["version"] != card["version"] or bundle["features"] != columns
                or list(bundle["model"].feature_names_in_) != columns):
            raise ValueError(f"Incompatible {key} model")
        models.append(bundle["model"])
    loaded = (*models, card["version"])
    if set_default:
        _default_models = loaded
    return loaded


def predict(history_df, *, models=None):
    if len(history_df) < 20:
        return None
    reference = history_df.attrs.get("nominal_ah")
    if reference is None:
        hardware = Path(__file__).resolve().parents[1] / "shared/hardware.json"
        pack = json.loads(hardware.read_text())["pack"]
        reference = pack["parallel_count"] * pack["cell"]["capacity_ah"]
    d = features(history_df, reference)
    if d.empty or d.cycle.iloc[-1] != history_df.cycle.max():
        return None
    predictions = predict_features(d.tail(1), models=models)
    return predictions.iloc[0].to_dict()


def predict_features(feature_rows, *, models=None):
    """Score already prepared causal feature rows with the live model pair."""
    loaded = models if models is not None else _default_models
    if loaded is None:
        raise RuntimeError("Load both models before predicting")
    soh, rul, version = loaded
    return feature_rows[[]].assign(
        soh_pct=np.clip(soh.predict(feature_rows[SOH]), 0, 110),
        rul_cycles=np.maximum(0, rul.predict(feature_rows[RUL])),
        model_version=version,
    )
