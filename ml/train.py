"""Reproduce the BattVision cell-held-out experiments and export the models."""
import argparse
from datetime import datetime
import json
from pathlib import Path
from time import perf_counter
from zoneinfo import ZoneInfo

import h5py
import joblib
import matplotlib
matplotlib.use("Agg")
import matplotlib.pyplot as plt
import numpy as np
import pandas as pd
import sklearn
from sklearn.ensemble import GradientBoostingRegressor, RandomForestRegressor
from sklearn.inspection import permutation_importance
from sklearn.linear_model import LinearRegression
from sklearn.metrics import mean_absolute_error, root_mean_squared_error, r2_score
from sklearn.model_selection import GroupKFold, GroupShuffleSplit
from sklearn.pipeline import make_pipeline
from sklearn.preprocessing import StandardScaler
from sklearn.svm import SVR

from battvision_ml.features import SOH, RUL, features
from predict import load_models, predict

ROOT = Path(__file__).resolve().parent
DASHBOARD_REFERENCE = ROOT.parent / "src/data/reference_ageing.json"
NOMINAL = 1.1
SEED = 42
VERSION = "1.1.0"
DATASET = "Severson et al. 2019, Nature Energy, A123 APR18650M1A LFP"
CITATION = "https://doi.org/10.1038/s41560-019-0356-8"
LOADER = "https://github.com/rdbraatz/data-driven-prediction-of-battery-cycle-life-before-capacity-degradation/blob/master/LoadData.m"
BATCHES = ["2017-05-12", "2017-06-30", "2018-04-12"]


def load_batch(path):
    tag = path.name[:10]
    with h5py.File(path, "r") as f:
        batch = f["batch"]
        refs = batch["summary"][:].ravel()
        lives = [float(f[ref][()].ravel()[0]) for ref in batch["cycle_life"][:].ravel()]
        summary = f[refs[0]]
        print(tag, "batch keys", list(batch), "summary keys/shapes",
              {key: summary[key].shape for key in summary}, "cells", len(refs), "cycle_life", lives)
        assert len(refs) == len(lives)
        columns = dict(cycle="cycle", capacity="QDischarge", ir="IR", tavg="Tavg", tmax="Tmax")
        return {
            f"{tag}_c{i:02d}": (pd.DataFrame({key: f[ref][field][()].ravel()
                                            for key, field in columns.items()}), life)
            for i, (ref, life) in enumerate(zip(refs, lives))
        }


def prepare(raw_dir):
    batches = [load_batch(next(raw_dir.glob(f"{tag}_*.mat"))) for tag in BATCHES]
    counts = dict(zip(BATCHES, map(len, batches)))
    first, second, third = batches
    merges = {}
    for i, j in enumerate([7, 8, 9, 15, 16]):
        a, b = f"{BATCHES[0]}_c{i:02d}", f"{BATCHES[1]}_c{j:02d}"
        early, _ = first[a]
        late, late_life = second.pop(b)
        offset = early.cycle.iloc[-1]
        first[a] = (pd.concat([early, late.assign(cycle=late.cycle + offset)]), offset + late_life)
        merges[b] = a
    dropped = {}
    def drop(batch, key, reason):
        del batch[key]
        dropped[key] = reason

    drop(third, f"{BATCHES[2]}_c37", "authors' channel 46 collection problem")
    for key, (d, _) in list(third.items()):
        if d.capacity.iloc[-1] > 0.885:
            drop(third, key, "authors' final capacity above 0.885 Ah")
    third_keys = list(third)
    for i in [2, 39, 40]:
        drop(third, third_keys[i], "authors' noisy channel")
    for i in [8, 10, 12, 13, 22]:
        drop(first, f"{BATCHES[0]}_c{i:02d}", "authors' unfinished batch-1 exclusion")

    histories, rows = {}, []
    for key, (d, life) in {**first, **second, **third}.items():
        if not np.isfinite(life) or life <= 100:
            dropped[key] = "missing official cycle life or at most 100 cycles"
            continue
        d = d[(d.capacity > .5 * NOMINAL) & (d.capacity < 1.3 * NOMINAL)].copy()
        crossings = d.loc[d.capacity < NOMINAL * 0.8, "cycle"]
        soh_end = crossings.iloc[0] if not crossings.empty else np.inf

        # Keep the previous SoH observation window. RUL uses the official label window.
        history = d[(d.cycle <= max(soh_end, life)) & d.ir.between(0, .1, inclusive="neither")]
        feat = features(history, NOMINAL)
        feat = feat[feat.cycle % 5 == 0].copy()
        feat["rul"] = (life - feat.cycle).where(feat.cycle <= life)
        feat["soh_target"] = feat.soh.where(feat.cycle <= soh_end)
        if feat.empty:
            dropped[key] = "insufficient usable feature history"
            continue
        histories[key] = (d, history[history.cycle <= life], life)
        rows.append(feat.assign(cell_id=key, cycle_life=life))
    return pd.concat(rows, ignore_index=True), histories, counts, merges, dropped


def split_rows(data, splitter):
    for a, b in splitter.split(data, groups=data.cell_id):
        train, test = data.iloc[a], data.iloc[b]
        assert set(train.cell_id).isdisjoint(test.cell_id)
        yield train, test


def candidates():
    return {
        "Linear Regression": make_pipeline(StandardScaler(), LinearRegression()),
        "Random Forest": RandomForestRegressor(n_estimators=100, max_depth=12, min_samples_leaf=5,
                                                random_state=SEED, n_jobs=1),
        "Gradient Boosting": GradientBoostingRegressor(n_estimators=300, max_depth=3,
                                                       learning_rate=.05, random_state=SEED),
        "SVR": make_pipeline(StandardScaler(), SVR(C=10, epsilon=.1)),
    }


def bounds(target, values):
    return np.clip(values, 0, 110 if target == "soh" else np.inf)


def fit(train, test, target, columns, name):
    model = candidates()[name]
    sample = train.sample(6000, random_state=SEED) if name == "SVR" and len(train) > 6000 else train
    model.fit(sample[columns], sample[target])
    actual = test[target]
    pred = bounds(target, model.predict(test[columns]))
    return model, dict(mae=mean_absolute_error(actual, pred), rmse=root_mean_squared_error(actual, pred),
                       r2=r2_score(actual, pred))


def evaluate(train, test, target, columns):
    assert not {"cell_id", "cycle_life", "rul", "capacity", "soh_target"}.intersection(columns)
    folds = list(split_rows(train, GroupKFold(5)))
    results, fitted = {}, {}
    for name in candidates():
        cv = [fit(a, b, target, columns, name)[1] for a, b in folds]
        fitted[name], held = fit(train, test, target, columns, name)
        results[name] = {"single_split": held, "grouped_cv": {
            k: {"mean": float(np.mean([fold[k] for fold in cv])),
                "std": float(np.std([fold[k] for fold in cv]))} for k in held
        }}
        print(target, name, results[name], flush=True)
    winner = min(results, key=lambda k: results[k]["grouped_cv"]["mae"]["mean"])
    return winner, fitted[winner], results


def make_figures(out, data, targets_test, selected):
    out.mkdir(parents=True, exist_ok=True)

    def save(name, x, y):
        plt.xlabel(x)
        plt.ylabel(y)
        plt.tight_layout()
        plt.savefig(out / f"{name}.png", dpi=150)
        plt.close()

    for name, column, label in [("capacity_fade", "soh", "Capacity (% of rated)"),
                                 ("ir_growth", "ir_rel", "Resistance / early-life resistance")]:
        for _, cell in data.groupby("cell_id"):
            plt.plot(cell.cycle, cell[column], alpha=.26, linewidth=.8)
        save(name, "Full cycles", label)
    rul_test = targets_test["rul"]
    unseen = rul_test[rul_test.cell_id == rul_test.cell_id.iloc[0]]
    fig, axes = plt.subplots(1, 2, figsize=(11, 4))
    for ax, (target, (model, cols)) in zip(axes, selected.items()):
        test = targets_test[target]
        p = bounds(target, model.predict(test[cols]))
        plt.figure()
        plt.scatter(test[target], p, s=5, alpha=.2)
        lo, hi = min(test[target].min(), p.min()), max(test[target].max(), p.max())
        plt.plot([lo, hi], [lo, hi], "--", color="black")
        unit = "percentage points" if target == "soh" else "cycles"
        save(f"{target}_predicted_vs_actual", f"Actual ({unit})", f"Predicted ({unit})")
        sample = test.sample(min(2000, len(test)), random_state=SEED)
        importance = permutation_importance(model, sample[cols], sample[target], n_repeats=5,
                                            scoring="neg_mean_absolute_error", random_state=SEED)
        ax.barh(cols, importance.importances_mean, xerr=importance.importances_std)
        ax.set_title(target.upper())
        ax.set_xlabel(f"MAE increase ({unit})")
    fig.tight_layout()
    fig.savefig(out / "feature_importance.png", dpi=150)
    plt.close(fig)
    model, cols = selected["rul"]
    plt.plot(unseen.cycle, unseen.rul, label="Observed")
    plt.plot(unseen.cycle, bounds("rul", model.predict(unseen[cols])), label="Predicted")
    plt.title(unseen.cell_id.iloc[0])
    plt.legend()
    save("unseen_rul", "Full cycles", "Remaining cycles")


def write_report(path, card):
    lines = ["# BattVision model evaluation", "", f"[{DATASET}]({CITATION})",
             f"[Authors’ data preparation]({LOADER})", "",
             f"Raw records by batch {card['raw_cells']}. Used {card['cells']['used']} physical cells "
             f"and {card['rows']} cycle rows. The train and held-out counts are "
             f"{card['cells']['train']} and {card['cells']['test']}.",
             "", "## Merged records", ""]
    lines += [f"- {source} continued {dest}" for source, dest in card["merged"].items()]
    lines += ["", "## Exclusions", ""] + [f"- {cell}: {why}" for cell, why in card["dropped"].items()]
    lines += ["", "## Features and targets", "",
              "The DALY cycle counter identifies full cycles. INA226 voltage and current around a load "
              "step give a pack resistance proxy. Each resistance is divided by the mean of the pack’s "
              "first 20 smoothed valid readings. Its slope is measured per cycle over the last 20 valid rows. "
              "T1 and T2 provide average and peak cell temperature. Both models use these hardware signals "
              "as listed in the card. RUL also uses measured discharge capacity divided by rated capacity "
              "and the slope of that ratio. Capacity comes from integrating measured current over a full discharge.",
              "", "Features use a trailing nine-observation median. The first prediction requires 20 valid "
              "observations. The target is smoothed capacity as a percentage of the fixed 1.1 Ah rating for SoH "
              "and cycles until the dataset-labelled end of life for RUL. The RUL label now subtracts each cycle from the official MATLAB cycle_life descriptor, with continuation labels offset by the first segment length. Every fifth "
              "cycle enters model comparison. All splits group by physical cell. Five grouped folds on "
              "training cells select the lowest mean MAE. Held-out cells are reserved for evaluation.",
              "", "The forest is depth-limited from the outset. No post-training downsizing was required.",
              "", "## Results", ""]
    for target in ("soh", "rul"):
        unit = card[target]["units"]
        lines += [f"### {target.upper()} ({unit})", "", f"Selected {card[target]['algorithm']} by grouped CV MAE.",
                  f"Training and held-out cell counts {card[target]['cells']}.", "",
                  "| Model | Holdout MAE | Holdout RMSE | Holdout R² | CV MAE | CV RMSE | CV R² |",
                  "|---|---:|---:|---:|---:|---:|---:|"]
        for name, row in card["comparison"][target].items():
            single, cv = row["single_split"], row["grouped_cv"]
            values = [str(v) for v in single.values()] + [f"{v['mean']} ± {v['std']}" for v in cv.values()]
            lines.append("| " + " | ".join([name, *values]) + " |")
        lines.append("")
    lines += [f"Artifact bytes {card['artifact_bytes']}. One warm laptop prediction took "
              f"{card['inference_ms']} ms including feature construction.", "",
              "## Limitations", "",
              card["notes"],
              "The study used controlled lab protocols, including resistance measurement at defined conditions. "
              "Pack load-step resistance includes wiring and can shift with state of charge and temperature. "
              "Relative resistance removes a constant scale factor. It still needs consistent measurements "
              "and validation on the pack. RUL depends on observed duty cycle and measured capacity history. "
              "The held-out metrics describe unseen lab cells under the dataset protocols.",
              "", "## Raspberry Pi inputs", "",
              "The backend pairs completed full-start capacity tests with DALY cycle counts, a load-step "
              "resistance proxy and both cell temperature probes. It stores eligible measurements in an "
              "internal SQLite table so the baseline survives raw telemetry retention. The live reference "
              "capacity comes from shared/hardware.json. Results require 20 distinct valid hardware observations.",
              "Physical pack inference and inference latency on the Raspberry Pi still require bench validation.",
              "", "## Retrain", "", "```bash", "python3.11 -m venv ml/venv",
              "ml/venv/bin/python -m pip install -r ml/requirements-lock.txt",
              "ml/venv/bin/python ml/train.py", "```", ""]
    path.write_text("\n".join(lines))


def run(raw_dir, out, figure_dir, report):
    data, histories, counts, merges, dropped = prepare(raw_dir)
    train, test = next(split_rows(data, GroupShuffleSplit(n_splits=1, test_size=.2, random_state=SEED)))
    out.mkdir(parents=True, exist_ok=True)
    card = dict(name="BattVision SoH/RUL", version=VERSION,
                trained_on=datetime.now(ZoneInfo("Asia/Kolkata")).date().isoformat(),
                datasets=[DATASET], training_datasets=[DATASET],
                cells={"used": len(histories), "train": train.cell_id.nunique(), "test": test.cell_id.nunique()},
                train_cells=sorted(train.cell_id.unique().tolist()), test_cells=sorted(test.cell_id.unique().tolist()),
                raw_cells=counts, merged=merges, dropped=dropped, rows=len(data),
                rul_label="Official MATLAB cycle_life minus full cycle number; continuation descriptors offset by the first segment length.",
                split="GroupShuffleSplit 80/20, seed 42; GroupKFold(5) on train cells only",
                sklearn_version=sklearn.__version__, end_of_life_soh_pct=80, comparison={}, artifact_bytes={},
                notes="Trained on 18650 LFP lab cells. Validate against measured ageing of the BattVision 32700 pack.")
    selected, targets_test = {}, {}
    for target, columns, unit in [("soh", SOH, "percentage points"), ("rul", RUL, "cycles")]:
        eligibility = "soh_target" if target == "soh" else "rul"
        target_train = train.dropna(subset=[eligibility])
        target_test = test.dropna(subset=[eligibility])
        assert set(target_train.cell_id) == set(train.cell_id)
        assert set(target_test.cell_id) == set(test.cell_id)
        assert set(target_train.cell_id).isdisjoint(target_test.cell_id)
        winner, model, comparison = evaluate(target_train, target_test, target, columns)
        targets_test[target] = target_test
        selected[target] = (model, columns)
        card["comparison"][target] = comparison
        card[target] = {"algorithm": winner, "features": columns, "units": unit,
                        "cells": {"train": target_train.cell_id.nunique(), "test": target_test.cell_id.nunique()},
                        **comparison[winner]}
        path = out / f"battvision_{target}.joblib"
        joblib.dump(dict(model=model, features=columns, version=VERSION), path, compress=3)
        card["artifact_bytes"][path.name] = path.stat().st_size
        assert path.stat().st_size < 50_000_000
    card.update(artifact="battvision_soh.joblib", algorithm=f"SoH: {card['soh']['algorithm']} / RUL: {card['rul']['algorithm']}",
                target="SoH (%) and RUL (cycles to dataset-labelled EOL)",
                held_out={"cells": card["cells"]["test"], "unit": "percentage points", **card["soh"]["single_split"]})
    card_path = out / "model_card.json"
    card_path.write_text(json.dumps(card, indent=2, allow_nan=False) + "\n")
    load_models(out)
    sample = histories[test.cell_id.iloc[0]][1].copy()
    sample.attrs["nominal_ah"] = NOMINAL
    before = perf_counter()
    prediction = predict(sample)
    card["inference_ms"] = (perf_counter() - before) * 1000
    assert prediction is not None
    card_path.write_text(json.dumps(card, indent=2, allow_nan=False) + "\n")
    life = pd.Series({key: eol for key, (_, _, eol) in histories.items()})
    observed = pd.Series({key: int(crossings.iloc[0]) for key, (raw, _, _) in histories.items()
                          if not (crossings := raw.loc[raw.capacity < NOMINAL * .8, "cycle"]).empty})
    cell = (observed - observed.median()).abs().idxmin()
    curve = histories[cell][0]
    curve = curve.iloc[np.linspace(0, len(curve) - 1, min(200, len(curve)), dtype=int)]
    ref = dict(status="DATASET", label="Severson LFP ageing curve",
               note="One cell near the median observed EOL. Capacity is relative to its first valid reading.",
               todo=None, dataset=DATASET, cell=cell, citation=CITATION, x="full cycles",
               y="capacity / initial capacity (%)",
               points=[[int(c), float(q / curve.capacity.iloc[0] * 100)] for c, q in zip(curve.cycle, curve.capacity)])
    ref_path = out / "reference_ageing.json"
    ref_path.write_text(json.dumps(ref, indent=1) + "\n")
    assert ref_path.stat().st_size < 50_000
    # The dashboard bundles the same curve (Health chart). One write, two identical copies;
    # backend/tests/test_ml_inference.py checks they stay byte-identical.
    DASHBOARD_REFERENCE.write_bytes(ref_path.read_bytes())
    held_life = life.loc[card["test_cells"]]
    replay_cell = (held_life - held_life.median()).abs().idxmin()
    replay_history = histories[replay_cell][1]
    replay_history = replay_history.loc[replay_history.notna().all(axis=1)
                                        & (replay_history.tmax >= replay_history.tavg)]
    replay = dict(model_version=VERSION, cell_id=replay_cell, nominal_ah=NOMINAL,
                  cycle_life=int(held_life[replay_cell]), rows=replay_history.to_dict("records"))
    (out / "dataset_replay.json").write_text(json.dumps(replay, separators=(",", ":"), allow_nan=False) + "\n")
    make_figures(figure_dir, data, targets_test, selected)
    write_report(report, card)
    return card


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--raw-dir", type=Path, default=ROOT / "data/raw")
    parser.add_argument("--models-dir", type=Path, default=ROOT / "models")
    parser.add_argument("--figures-dir", type=Path, default=ROOT / "figures")
    parser.add_argument("--report", type=Path, default=ROOT / "REPORT.md")
    args = parser.parse_args()
    run(args.raw_dir, args.models_dir, args.figures_dir, args.report)
