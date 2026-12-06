"""Offline inference, model 2.0.0. One valid observation is enough; supply the pack history
in cycle order (more rows give a better window, and a better confidence tier).

Each prediction carries its stage of history (from window_len: 1-4, 5-19 or 20+
observations), the confidence tier measured for that stage on held-out cells, and that
stage's held-out MAE as the error band. The tiers and bands come from model_card.json.
"""
import json
from pathlib import Path

import joblib
import numpy as np
import sklearn

if __package__:
    from .battvision_ml.features import FEATURE_VERSION, RUL, SOH, features, with_soh_estimate
else:
    from battvision_ml.features import FEATURE_VERSION, RUL, SOH, features, with_soh_estimate

# Stages of history. "cycles" is how train.py scores held-out cells (all start at cycle 1);
# "observations" is how inference assigns a stage (window_len counts rows up to 20).
STAGES = [
    {"id": "1-4", "cycles": [1, 4], "observations": [1, 4]},
    {"id": "5-19", "cycles": [5, 19], "observations": [5, 19]},
    {"id": "20+", "cycles": [20, None], "observations": [20, None]},
]

_default_models = None


def stage_of(observations):
    n = int(observations)
    for stage in STAGES:
        lo, hi = stage["observations"]
        if n >= lo and (hi is None or n <= hi):
            return stage
    raise ValueError("Expected at least one observation")


def load_models(models_dir, *, set_default=True):
    """Returns (soh_model, rul_model, confidence_by_stage, version)."""
    global _default_models
    root = Path(models_dir)
    card = json.loads((root / "model_card.json").read_text())
    if card["sklearn_version"] != sklearn.__version__:
        raise ValueError("Runtime scikit-learn must match the model card")
    if card.get("feature_version") != FEATURE_VERSION:
        raise ValueError("Model card was trained with another feature version")
    models = []
    for key, columns in [("soh", SOH), ("rul", RUL)]:
        bundle = joblib.load(root / f"battvision_{key}.joblib")
        if (bundle["version"] != card["version"] or bundle["features"] != columns
                or bundle.get("feature_version") != FEATURE_VERSION
                or list(bundle["model"].feature_names_in_) != columns):
            raise ValueError(f"Incompatible {key} model")
        models.append(bundle["model"])
    confidence = card["confidence_tiers"]["by_stage"]
    if {s["id"] for s in STAGES} != set(confidence):
        raise ValueError("Model card has no confidence tier for every stage")
    loaded = (*models, confidence, card["version"])
    if set_default:
        _default_models = loaded
    return loaded


def predict(history_df, *, models=None, soh_calibrated=None, soh_correction=None):
    """The prediction for the latest cycle of one pack history, or None when it has no valid row."""
    if len(history_df) < 1:
        return None
    reference = history_df.attrs.get("nominal_ah")
    if reference is None:
        hardware = Path(__file__).resolve().parents[1] / "shared/hardware.json"
        pack = json.loads(hardware.read_text())["pack"]
        reference = pack["parallel_count"] * pack["cell"]["capacity_ah"]
    d = features(history_df, reference)
    if d.empty or d.cycle.iloc[-1] != history_df.cycle.max():
        return None
    predictions = predict_features(d, models=models, soh_calibrated=soh_calibrated, soh_correction=soh_correction)
    return predictions.iloc[-1].to_dict()


def predict_features(feature_rows, *, models=None, soh_calibrated=None, soh_correction=None):
    """Score the causal feature rows of one pack history (cycle order, as features() returns them).

    RUL needs the trailing slope of the SoH estimate, so pass the whole history, not one row.
    soh_calibrated: optional SoH per row (e.g. from a calibrated capacity test) used for RUL
    in place of the model's estimate.
    soh_correction: optional function of the model's SoH array (a per-pack calibration). When
    given, every row's corrected SoH is returned as soh_pct_calibrated and is the RUL input
    (its trailing slope too); soh_pct stays the model's own estimate.
    """
    loaded = models if models is not None else _default_models
    if loaded is None:
        raise RuntimeError("Load both models before predicting")
    soh, rul, confidence, version = loaded
    soh_pct = np.clip(soh.predict(feature_rows[SOH]), 0, 110)
    corrected = None if soh_correction is None else np.clip(np.asarray(soh_correction(soh_pct), dtype=float), 0, 110)
    soh_input = (np.asarray(soh_calibrated, dtype=float) if soh_calibrated is not None
                 else corrected if corrected is not None else soh_pct)
    rows = with_soh_estimate(feature_rows, soh_input)
    stages = [stage_of(n)["id"] for n in rows.window_len]
    extra = {} if corrected is None else {"soh_pct_calibrated": corrected}
    return feature_rows[[]].assign(**extra).assign(
        soh_pct=soh_pct,
        rul_cycles=np.maximum(0, rul.predict(rows[RUL])),
        model_version=version,
        stage=stages,
        confidence=[confidence[s]["tier"] for s in stages],
        soh_mae_band_pct=[confidence[s]["soh_mae_pct"] for s in stages],
        rul_mae_band_cycles=[confidence[s]["rul_mae_cycles"] for s in stages],
    )
