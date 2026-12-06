import json
from pathlib import Path
import sys

import numpy as np
import pandas as pd
import pytest
from sklearn.model_selection import GroupKFold

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))

from battvision_ml.features import RUL, SOH, WINDOW, features, trailing_slope
from predict import STAGES, load_models, predict, predict_features, stage_of
from train import TEST_CELLS, split_rows

CARD = json.loads((ROOT / "models/model_card.json").read_text())


def history(n=25):
    cycle = np.arange(1, n + 1)
    df = pd.DataFrame(dict(cycle=cycle, ir=.02 + cycle * .0001, tavg=25., tmax=27.,
                           capacity=18 - cycle * .01))
    df.attrs["nominal_ah"] = 18
    return df


def test_no_cell_overlap_and_the_same_held_out_cells_as_1_1_0():
    assert set(CARD["train_cells"]).isdisjoint(CARD["test_cells"])
    assert sorted(CARD["test_cells"]) == sorted(TEST_CELLS) and len(TEST_CELLS) == 25
    counts = {"train": len(CARD["train_cells"]), "test": len(CARD["test_cells"])}
    assert CARD["soh"]["cells"] == CARD["rul"]["cells"] == counts
    rows = pd.DataFrame({"cell_id": np.repeat(CARD["train_cells"], 2)})
    for train, test in split_rows(rows, GroupKFold(5)):
        assert set(train.cell_id).isdisjoint(test.cell_id)


def test_features_from_the_first_row():
    df = history()
    full = features(df, 18)
    first = full.iloc[0]
    assert (first.ir_rel, first.ir_slope, first.window_len) == (1.0, 0.0, 1.0)
    assert full.window_len.tolist() == [min(i, WINDOW) for i in range(1, 26)]
    assert full[SOH].notna().all().all()
    # ir_rel: the baseline is the mean of the first min(n, 20) smoothed readings, then fixed
    smoothed = df.ir.rolling(9, min_periods=1).median()
    for k in (1, 5, 20, 25):
        base = smoothed.iloc[:min(k, WINDOW)].mean()
        assert full.ir_rel.iloc[k - 1] == pytest.approx(smoothed.iloc[k - 1] / base)
    # slope: least squares over the last min(n, 20) rows
    k = 7
    expected = np.polyfit(full.cycle.iloc[:k], full.ir_rel.iloc[:k], 1)[0]
    assert full.ir_slope.iloc[k - 1] == pytest.approx(expected)
    expected = np.polyfit(full.cycle.iloc[25 - WINDOW:], full.ir_rel.iloc[25 - WINDOW:], 1)[0]
    assert full.ir_slope.iloc[-1] == pytest.approx(expected)
    assert trailing_slope([1], [5.0]).tolist() == [0.0]


def test_features_are_causal_scale_free_and_need_no_capacity():
    df = history()
    full = features(df, 18)
    for k in (1, 2, 4, 5, 19, 20, 21, 25):
        prefix = features(df.iloc[:k], 18)
        pd.testing.assert_series_equal(full.loc[k - 1], prefix.loc[k - 1])
    np.testing.assert_allclose(full.ir_rel, features(df.assign(ir=df.ir * 3), 18).ir_rel)
    no_capacity = features(df.drop(columns="capacity"), 18)
    pd.testing.assert_frame_equal(full[SOH], no_capacity[SOH])
    assert no_capacity.soh.isna().all()


def test_model_contract():
    soh, rul, confidence, version = load_models(ROOT / "models")
    assert version == CARD["version"] and CARD["version"].split(".")[0] == "2"  # 2.x: features v2 (a pack update bumps the minor)
    assert CARD["feature_version"] == 2 and CARD["sklearn_version"] == "1.9.1"
    for model, cols in [(soh, SOH), (rul, RUL)]:
        assert list(model.feature_names_in_) == cols
        assert not {"cycle_life", "rul", "capacity", "soh", "soh_target"}.intersection(cols)
    assert "window_len" in SOH and "soh_est" in RUL
    assert set(confidence) == {s["id"] for s in STAGES}


def test_card_stages_and_tiers_come_from_the_measured_errors():
    stages = {s["id"]: s for s in CARD["stages"]}
    assert list(stages) == ["1-4", "5-19", "20+"]
    ref = stages["20+"]
    for sid, st in stages.items():
        tier = CARD["confidence_tiers"]["by_stage"][sid]
        assert tier["tier"] == st["tier"] in {"low", "medium", "normal"}
        assert tier["soh_mae_pct"] == st["soh"]["mae"] and tier["rul_mae_cycles"] == st["rul"]["mae"]
        ratio = max(st["soh"]["mae"] / ref["soh"]["mae"], st["rul"]["mae"] / ref["rul"]["mae"])
        assert st["mae_ratio_to_20_plus"] == pytest.approx(ratio)
        assert st["tier"] == ("normal" if ratio <= 1.25 else "medium" if ratio <= 2 else "low")
        assert st["soh"]["cells"] == st["rul"]["cells"] == 25 and st["soh"]["rows"] > 0
    cmp = CARD["comparison_with_1_1_0"]
    for target in ("soh", "rul"):
        assert cmp[target]["rows"] > 0 and {"1.1.0", "2.0.0"} <= set(cmp[target])


def test_stage_of_counts_observations():
    assert [stage_of(n)["id"] for n in (1, 4, 5, 19, 20, 400)] == ["1-4", "1-4", "5-19", "5-19", "20+", "20+"]
    with pytest.raises(ValueError):
        stage_of(0)


def test_predict_from_the_first_observation():
    load_models(ROOT / "models")
    df = history()
    keys = {"soh_pct", "rul_cycles", "model_version", "stage", "confidence", "soh_mae_band_pct", "rul_mae_band_cycles"}
    for rows, stage in [(1, "1-4"), (4, "1-4"), (5, "5-19"), (19, "5-19"), (20, "20+"), (25, "20+")]:
        result = predict(df.iloc[:rows])
        assert set(result) == keys
        assert result["stage"] == stage
        tier = CARD["confidence_tiers"]["by_stage"][stage]
        assert result["confidence"] == tier["tier"]
        assert result["soh_mae_band_pct"] == tier["soh_mae_pct"]
        assert result["rul_mae_band_cycles"] == tier["rul_mae_cycles"]
        assert 0 <= result["soh_pct"] <= 110
        assert np.isfinite(result["rul_cycles"]) and result["rul_cycles"] >= 0
    assert predict(df.iloc[:0]) is None
    # the last row is invalid: no prediction for a cycle the features dropped
    assert predict(df.assign(ir=np.where(df.cycle == 25, -1, df.ir))) is None


def test_rul_uses_the_soh_estimate_not_measured_capacity():
    load_models(ROOT / "models")
    df = history()
    base = predict(df)
    assert predict(df.assign(capacity=np.nan)) == base
    assert predict(df.assign(capacity=df.capacity * .5)) == base
    # a calibrated SoH, when given, replaces the estimate as the RUL input
    feats = features(df, 18)
    plain = predict_features(feats)
    calibrated = predict_features(feats, soh_calibrated=np.full(len(feats), 85.0))
    np.testing.assert_allclose(plain.soh_pct, calibrated.soh_pct)
    assert not np.allclose(plain.rul_cycles, calibrated.rul_cycles)
