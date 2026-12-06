"""train.py --pack-data: reading the Pi export, building pack rows, and the write-only-if-no-worse rule.

The lab data here is synthetic and small (the real run needs the Severson .mat files); the models
are fitted with small forests so the test runs in seconds. Nothing here is a model metric.
"""
import json
from pathlib import Path
import shutil
import sys

import joblib
import numpy as np
import pandas as pd
import pytest
from sklearn.ensemble import GradientBoostingRegressor, RandomForestRegressor

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))

import train  # noqa: E402
from battvision_ml.features import FEATURE_VERSION, RUL, SOH, features  # noqa: E402
from predict import load_models  # noqa: E402

FIXTURES = Path(__file__).parent / "fixtures"
EXAMPLE_JSON = FIXTURES / "pack_data_example.json"
EXAMPLE_CSV = FIXTURES / "pack_data_example.csv"


def test_json_and_csv_exports_read_the_same():
    packs_json, meta_json = train.load_pack_data(EXAMPLE_JSON)
    packs_csv, meta_csv = train.load_pack_data(EXAMPLE_CSV)
    assert list(packs_json) == list(packs_csv) == ["BV-PACK-4S3P"]
    assert meta_json["model_version"] == meta_csv["model_version"] == "2.0.0"
    a, b = packs_json["BV-PACK-4S3P"], packs_csv["BV-PACK-4S3P"]
    assert a["nominal_ah"] == b["nominal_ah"] == 18.0
    pd.testing.assert_frame_equal(a["observations"], b["observations"])
    pd.testing.assert_frame_equal(a["labels"].drop(columns="kind"), b["labels"].drop(columns="kind"))
    assert a["labels"].kind.tolist() == b["labels"].kind.tolist()
    assert len(a["observations"]) == 12 and np.isnan(a["observations"].ir.iloc[7])
    with pytest.raises(ValueError):
        bad = FIXTURES.parent / "not_an_export.json"
        try:
            bad.write_text(json.dumps({"format": "something else"}))
            train.load_pack_data(bad)
        finally:
            bad.unlink()


def test_each_label_becomes_one_soh_row_from_the_history_before_it():
    packs, _ = train.load_pack_data(EXAMPLE_JSON)
    rows, summary = train.pack_training_rows(packs)
    [s] = summary
    # 12 observations, one without a resistance -> 11 model rows; the first label predates them all
    assert (s["observations"], s["model_inputs"], s["labels"], s["label_rows"]) == (12, 11, 4, 3)
    assert s["skipped"] == [{"label_id": 1, "reason": "no cycle observation with an internal resistance before it"}]
    assert rows.cell_id.unique().tolist() == ["pack:BV-PACK-4S3P"]
    assert rows.soh_target.tolist() == [97.0, 95.5, 93.0]
    assert rows.rul.isna().all()  # packs give no RUL target
    # each row is the causal feature row of the last observation stored before its label
    hist = train.pack_history(packs["BV-PACK-4S3P"]["observations"])
    full = features(hist[["cycle", "ir", "tavg", "tmax"]], 18.0)
    assert rows.cycle.tolist() == [4.0, 7.0, 11.0]  # observation 8 (no resistance) is skipped
    for _, row in rows.iterrows():
        expected = full[full.cycle == row.cycle].iloc[0]
        for col in SOH:
            assert row[col] == pytest.approx(expected[col])


def test_the_gate_needs_every_check_no_worse():
    assert train.gate([{"no_worse": True}, {"no_worse": True}, {"no_worse": True}])
    assert not train.gate([{"no_worse": True}, {"no_worse": False}, {"no_worse": True}])
    assert train.bump_minor("2.0.0") == "2.1.0" and train.bump_minor("2.1.0") == "2.2.0"


# ------------------------------------------------------------------ end to end on synthetic lab cells
def synthetic_cells():
    rng = np.random.default_rng(0)
    names = list(train.TEST_CELLS) + [f"synthetic_c{i:02d}" for i in range(20)]
    cells = {}
    for k, key in enumerate(names):
        life = 60 + 3 * k
        cycle = np.arange(1, life + 15, dtype=float)
        x = cycle / life
        cap = train.NOMINAL * (1 - 0.2 * x ** 2) + rng.normal(0, .002, len(cycle))
        d = pd.DataFrame(dict(cycle=cycle, capacity=cap, ir=.016 * (1 + .35 * x) + rng.normal(0, 2e-4, len(cycle)),
                              tavg=30 + rng.normal(0, .2, len(cycle)), tmax=33 + rng.normal(0, .2, len(cycle))))
        crossings = d.loc[d.capacity < train.NOMINAL * .8, "cycle"]
        soh_end = crossings.iloc[0] if not crossings.empty else np.inf
        cells[key] = dict(raw=d, history=d[d.cycle <= max(soh_end, life)], life=float(life), soh_end=soh_end)
    return cells


def small_candidates():
    return {
        "Gradient Boosting": GradientBoostingRegressor(n_estimators=25, max_depth=3, learning_rate=.1, random_state=train.SEED),
        "Random Forest": RandomForestRegressor(n_estimators=10, max_depth=6, min_samples_leaf=5, random_state=train.SEED, n_jobs=1),
    }


@pytest.fixture()
def deployed(tmp_path, monkeypatch):
    """A models folder with the real card and small current models fitted on the synthetic cells."""
    cells = synthetic_cells()
    monkeypatch.setattr(train, "load_cells", lambda raw_dir, cache=None: (cells, {}, {}, {}))
    monkeypatch.setattr(train, "candidates", small_candidates)
    models = tmp_path / "models"
    models.mkdir()
    card = json.loads((ROOT / "models/model_card.json").read_text())
    (models / "model_card.json").write_text(json.dumps(card))
    shutil.copy(ROOT / "models/dataset_replay.json", models / "dataset_replay.json")
    data = train.build_rows(cells)
    lab = data[~data.cell_id.isin(train.TEST_CELLS)]
    soh = train.train_model("Gradient Boosting", lab.dropna(subset=["soh_target"]), "soh_target", SOH)
    est = train.add_soh_estimates(lab, train.out_of_fold_soh("Gradient Boosting", lab)).dropna(subset=["rul"])
    rul = train.train_model("Random Forest", est, "rul", RUL)
    for key, model, cols in (("soh", soh, SOH), ("rul", rul, RUL)):
        joblib.dump(dict(model=model, features=cols, version=card["version"], feature_version=FEATURE_VERSION),
                    models / f"battvision_{key}.joblib")
    return dict(models=models, tmp=tmp_path, card=card)


def run_update(deployed, **kw):
    t = deployed["tmp"]
    return train.pack_update(EXAMPLE_JSON, deployed["models"], t / "raw", t / "figures", t / "REPORT.md",
                             decision_file=t / "decision.json", today="2026-12-07", **kw)


def test_rejected_update_leaves_the_deployed_model_untouched(deployed, monkeypatch):
    before = {p.name: p.read_bytes() for p in deployed["models"].iterdir()}
    monkeypatch.setattr(train, "gate", lambda checks: False)
    record = run_update(deployed)
    assert record["decision"]["accepted"] is False
    assert {p.name: p.read_bytes() for p in deployed["models"].iterdir()} == before
    assert not (deployed["tmp"] / "REPORT.md").exists()
    saved = json.loads((deployed["tmp"] / "decision.json").read_text())
    assert saved["decision"]["accepted"] is False and saved["previous_version"] == "2.0.0"
    names = [c["name"] for c in saved["decision"]["checks"]]
    assert names == ["Held-out lab cells, SoH MAE (pp)", "Held-out lab cells, RUL MAE (cycles)",
                     "Pack labels, leave-one-label-out, SoH MAE (pp)"]
    # the current model is scored on the same held-out rows as the candidate
    checks = saved["decision"]["checks"]
    assert checks[0]["rows"] > 0 and checks[2]["rows"] == 3
    ho = saved["holdout"]
    assert ho["current"]["soh"]["mae"] == pytest.approx(checks[0]["current"])
    assert ho["candidate"]["rul"]["mae"] == pytest.approx(checks[1]["candidate"])
    assert saved["pack_loo"]["grouping"] == "label" and saved["pack_loo"]["groups"] == 3
    for c in checks:
        assert c["no_worse"] == (c["candidate"] <= c["current"] + 1e-12)


def test_accepted_update_bumps_the_version_and_records_everything(deployed, monkeypatch):
    monkeypatch.setattr(train, "gate", lambda checks: True)
    record = run_update(deployed, pack_weight=5.0)
    assert record["decision"]["accepted"] is True
    soh, rul, confidence, version = load_models(deployed["models"], set_default=False)
    assert version == "2.1.0"
    card = json.loads((deployed["models"] / "model_card.json").read_text())
    assert card["pack_data"]["candidate_version"] == "2.1.0" and card["pack_data"]["pack_weight"] == 5.0
    assert card["pack_data"]["rows_added"] == 3 and card["pack_data"]["packs"][0]["label_rows"] == 3
    assert card["algorithm_selected_in"] == "2.0.0" and card["comparison_with_1_1_0"]["model_version"] == "2.0.0"
    assert card["held_out"]["mae"] == card["soh"]["single_split"]["mae"] == record["holdout"]["candidate"]["soh"]["mae"]
    data = train.build_rows(train.load_cells(None)[0])
    lab_soh_rows = int(data[~data.cell_id.isin(train.TEST_CELLS)].soh_target.notna().sum())
    assert card["soh"]["rows"]["train"] == lab_soh_rows + 3  # lab rows plus the 3 pack label rows
    assert card["soh"]["cells"]["train"] == 21  # 20 lab cells + 1 pack
    assert card["pack_updates"][-1]["sha256"] == card["pack_data"]["sha256"]
    assert {s["id"] for s in card["stages"]} == {"1-4", "5-19", "20+"}
    assert json.loads((deployed["models"] / "dataset_replay.json").read_text())["model_version"] == "2.1.0"
    report = (deployed["tmp"] / "REPORT.md").read_text()
    assert "## Pack data" in report and "Model 2.1.0 is model 2.0.0 refitted" in report
    assert "(measured for model 2.0.0)" in report
    assert (deployed["tmp"] / "figures" / "soh_predicted_vs_actual.png").is_file()


def test_pack_rows_stay_in_one_cv_fold(deployed):
    packs, _ = train.load_pack_data(EXAMPLE_JSON)
    rows, _ = train.pack_training_rows(packs)
    lab = train.build_rows(train.load_cells(None)[0])
    merged = pd.concat([lab, rows[[c for c in rows.columns if c in lab.columns]]], ignore_index=True)
    from sklearn.model_selection import GroupKFold
    for fit_idx, pred_idx in GroupKFold(5).split(merged, groups=merged.cell_id):
        fitted, held = merged.iloc[fit_idx].cell_id, merged.iloc[pred_idx].cell_id
        assert ("pack:BV-PACK-4S3P" in set(fitted)) != ("pack:BV-PACK-4S3P" in set(held))
