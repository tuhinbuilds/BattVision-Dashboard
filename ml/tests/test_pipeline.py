import json
from pathlib import Path
import sys

import numpy as np
import pandas as pd
from sklearn.model_selection import GroupKFold

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))

from battvision_ml.features import RUL, SOH, features
from predict import load_models, predict
from train import split_rows


def history():
    cycle = np.arange(1, 26)
    df = pd.DataFrame(dict(cycle=cycle, ir=.02 + cycle * .0001, tavg=25., tmax=27.,
                           capacity=18 - cycle * .01))
    df.attrs["nominal_ah"] = 18
    return df


def test_no_cell_overlap():
    card = json.loads((ROOT / "models/model_card.json").read_text())
    assert set(card["train_cells"]).isdisjoint(card["test_cells"])
    counts = {"train": len(card["train_cells"]), "test": len(card["test_cells"])}
    assert card["soh"]["cells"] == card["rul"]["cells"] == counts
    rows = pd.DataFrame({"cell_id": np.repeat(card["train_cells"], 2)})
    for train, test in split_rows(rows, GroupKFold(5)):
        assert set(train.cell_id).isdisjoint(test.cell_id)


def test_feature_contract_and_causality():
    a, b, _ = load_models(ROOT / "models")
    df = history()
    full = features(df, df.attrs["nominal_ah"])
    prefix = features(df.iloc[:20], df.attrs["nominal_ah"])
    pd.testing.assert_series_equal(full.loc[19], prefix.loc[19])
    for model, cols in [(a, SOH), (b, RUL)]:
        assert list(model.feature_names_in_) == cols
        assert not {"cycle_life", "rul", "capacity"}.intersection(cols)
        assert full[cols].notna().all().all()
    scaled = df.assign(ir=df.ir * 3)
    np.testing.assert_allclose(full.ir_rel, features(scaled, 18).ir_rel)


def test_predict_and_short_history():
    load_models(ROOT / "models")
    df = history()
    result = predict(df)
    assert set(result) == {"soh_pct", "rul_cycles", "model_version"}
    assert 0 <= result["soh_pct"] <= 110
    assert np.isfinite(result["rul_cycles"]) and result["rul_cycles"] >= 0
    assert predict(df.iloc[:19]) is None
    assert predict(df.assign(capacity=np.nan)) is None
