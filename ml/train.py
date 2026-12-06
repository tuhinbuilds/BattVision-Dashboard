"""Reproduce the BattVision cell-held-out experiments and export the models (version 2).

Version 2 predicts from the first observed cycle: features v2 (battvision_ml/features.py)
need one row, the SoH model needs no capacity, and the RUL model is trained on out-of-fold
SoH estimates so its input looks like inference. Accuracy is measured by stage of history
on the same 25 held-out cells as model 1.1.0, and the confidence tiers come from those
measured stage errors.
"""
import argparse
import copy
from datetime import datetime
import hashlib
import importlib.util
import json
from pathlib import Path
import pickle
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
from sklearn.base import clone
from sklearn.ensemble import GradientBoostingRegressor, RandomForestRegressor
from sklearn.inspection import permutation_importance
from sklearn.linear_model import LinearRegression
from sklearn.metrics import mean_absolute_error, root_mean_squared_error, r2_score
from sklearn.model_selection import GroupKFold, GroupShuffleSplit
from sklearn.pipeline import make_pipeline
from sklearn.preprocessing import StandardScaler
from sklearn.svm import SVR

from battvision_ml.features import FEATURE_VERSION, RUL, SOH, WINDOW, features, with_soh_estimate
from predict import STAGES, load_models, predict, stage_of

ROOT = Path(__file__).resolve().parent
DASHBOARD_REFERENCE = ROOT.parent / "src/data/reference_ageing.json"
NOMINAL = 1.1
SEED = 42
VERSION = "2.0.0"
BASELINE_VERSION = "1.1.0"
# The 25 held-out cells of model 1.1.0 (GroupShuffleSplit 80/20, seed 42), kept so the
# comparison is on the same unseen cells. run() checks the split still gives exactly these.
TEST_CELLS = [
    "2017-05-12_c00", "2017-05-12_c04", "2017-05-12_c14", "2017-05-12_c15", "2017-05-12_c23",
    "2017-05-12_c24", "2017-05-12_c31", "2017-05-12_c32", "2017-05-12_c36", "2017-05-12_c41",
    "2017-06-30_c01", "2017-06-30_c03", "2017-06-30_c06", "2017-06-30_c17", "2017-06-30_c20",
    "2017-06-30_c40", "2017-06-30_c41", "2017-06-30_c42", "2018-04-12_c07", "2018-04-12_c12",
    "2018-04-12_c17", "2018-04-12_c18", "2018-04-12_c31", "2018-04-12_c41", "2018-04-12_c44",
]
# Confidence tier of a stage: its MAE against the 20+ stage's MAE (the worse of SoH and RUL).
TIER_RULE = {"normal": 1.25, "medium": 2.0}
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
    """Loads the three batches with the authors' merges and exclusions (unchanged since 1.1.0)."""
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

    cells = {}
    for key, (d, life) in {**first, **second, **third}.items():
        if not np.isfinite(life) or life <= 100:
            dropped[key] = "missing official cycle life or at most 100 cycles"
            continue
        d = d[(d.capacity > .5 * NOMINAL) & (d.capacity < 1.3 * NOMINAL)].copy()
        crossings = d.loc[d.capacity < NOMINAL * 0.8, "cycle"]
        soh_end = crossings.iloc[0] if not crossings.empty else np.inf
        # Keep the previous SoH observation window. RUL uses the official label window.
        history = d[(d.cycle <= max(soh_end, life)) & d.ir.between(0, .1, inclusive="neither")]
        cells[key] = dict(raw=d, history=history, life=life, soh_end=soh_end)
    return cells, counts, merges, dropped


def build_rows(cells):
    """Every valid cycle row from the first one, with the targets. `obs` counts the rows so far."""
    rows = []
    for key, c in cells.items():
        feat = features(c["history"], NOMINAL)
        feat["obs"] = np.arange(1, len(feat) + 1)
        feat["rul"] = (c["life"] - feat.cycle).where(feat.cycle <= c["life"])
        feat["soh_target"] = feat.soh.where(feat.cycle <= c["soh_end"])
        if feat.empty:
            raise ValueError(f"{key}: no usable feature rows")
        rows.append(feat.assign(cell_id=key, cycle_life=c["life"]))
    return pd.concat(rows, ignore_index=True)


def split_rows(data, splitter):
    for a, b in splitter.split(data, groups=data.cell_id):
        train, test = data.iloc[a], data.iloc[b]
        assert set(train.cell_id).isdisjoint(test.cell_id)
        yield train, test


def candidates():
    return {
        "Linear Regression": make_pipeline(StandardScaler(), LinearRegression()),
        "Random Forest": RandomForestRegressor(n_estimators=100, max_depth=12, min_samples_leaf=5,
                                                random_state=SEED, n_jobs=-1),
        "Gradient Boosting": GradientBoostingRegressor(n_estimators=300, max_depth=3,
                                                       learning_rate=.05, random_state=SEED),
        "SVR": make_pipeline(StandardScaler(), SVR(C=10, epsilon=.1)),
    }


def bounds(target, values):
    return np.clip(values, 0, 110 if target == "soh" else np.inf)


def metrics(actual, pred):
    return dict(mae=float(mean_absolute_error(actual, pred)), rmse=float(root_mean_squared_error(actual, pred)),
                r2=float(r2_score(actual, pred)))


def train_model(name, rows, target, columns, weight=None):
    """weight: optional per-row sample weight (a Series on rows.index), e.g. for pack rows."""
    model = clone(candidates()[name])
    sample = rows.sample(6000, random_state=SEED) if name == "SVR" and len(rows) > 6000 else rows
    kwargs = {}
    if weight is not None:
        w = np.asarray(weight.loc[sample.index], dtype=float)
        step = model.steps[-1][0] if hasattr(model, "steps") else None
        kwargs = {f"{step}__sample_weight": w} if step else {"sample_weight": w}
    return model.fit(sample[columns], sample[target], **kwargs)


def fit(train, test, target, columns, name):
    model = train_model(name, train, target, columns)
    pred = bounds(target, model.predict(test[columns]))
    return model, metrics(test[target], pred)


def evaluate(train, test, target, columns):
    assert not {"cell_id", "cycle_life", "rul", "capacity", "soh", "soh_target", "obs"}.intersection(columns)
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


def add_soh_estimates(rows, soh_est):
    """soh_est and its trailing slope, cell by cell in cycle order (as inference does)."""
    rows = rows.assign(_est=np.asarray(soh_est, dtype=float)).sort_values(["cell_id", "cycle"])
    parts = [with_soh_estimate(cell.drop(columns="_est"), cell["_est"]) for _, cell in rows.groupby("cell_id", sort=False)]
    return pd.concat(parts)


def out_of_fold_soh(name, train):
    """SoH estimates for every training row from a model that never saw that row's cell."""
    est = pd.Series(np.nan, index=train.index)
    for fit_idx, pred_idx in GroupKFold(5).split(train, groups=train.cell_id):
        part = train.iloc[fit_idx]
        model = train_model(name, part.dropna(subset=["soh_target"]), "soh_target", SOH)
        held = train.iloc[pred_idx]
        est.loc[held.index] = bounds("soh", model.predict(held[SOH]))
    assert est.notna().all()
    return est


def stage_mask(cycle, stage):
    lo, hi = stage["cycles"]
    return (cycle >= lo) & (cycle <= hi if hi is not None else True)


def stage_table(soh_test, soh_pred, rul_test, rul_pred):
    out = []
    for stage in STAGES:
        sm = stage_mask(soh_test.cycle, stage).to_numpy()
        rm = stage_mask(rul_test.cycle, stage).to_numpy()
        soh = metrics(soh_test.soh_target[sm], soh_pred[sm])
        rul = metrics(rul_test.rul[rm], rul_pred[rm])
        out.append(dict(
            id=stage["id"], cycles=stage["cycles"], observations=stage["observations"],
            soh={**soh, "rows": int(sm.sum()), "cells": int(soh_test.cell_id[sm].nunique())},
            rul={**rul, "rows": int(rm.sum()), "cells": int(rul_test.cell_id[rm].nunique())},
        ))
    return out


def tiers(stages):
    """Tier of each stage from its measured errors against the 20+ stage (TIER_RULE)."""
    ref = stages[-1]
    for st in stages:
        ratio = max(st["soh"]["mae"] / ref["soh"]["mae"], st["rul"]["mae"] / ref["rul"]["mae"])
        st["mae_ratio_to_20_plus"] = float(ratio)
        st["tier"] = next((t for t, limit in TIER_RULE.items() if ratio <= limit), "low")
    return stages


def percentage_errors(test, pred):
    """RUL error as a share of life, as reported for 1.1.0."""
    frame = test.assign(err=np.abs(test.rul - pred))
    per_cell = frame.groupby("cell_id").apply(lambda c: c.err.mean() / c.cycle_life.iloc[0], include_groups=False)
    eligible = frame[frame.rul >= 50]
    return {
        "cycle_life_normalized_mae_pct": float(per_cell.mean() * 100),
        "cycle_life_normalized_mae_aggregation": "For each held-out cell, divide its RUL MAE by its official cycle_life. Average equally across cells and multiply by 100.",
        "mape_pct": float((eligible.err / eligible.rul).mean() * 100),
        "mape_min_actual_rul_cycles": 50,
        "mape_aggregation": "Average absolute percentage error equally across eligible held-out rows.",
        "cells": int(frame.cell_id.nunique()), "rows": int(len(frame)), "mape_rows": int(len(eligible)),
    }


def compare_with_baseline(baseline_dir, cells, soh_test, soh_pred, rul_test, rul_pred):
    """Model 1.1.0 and 2.0.0 on the same held-out (cell, cycle) rows of the 20+ stage.

    baseline_dir holds the 1.1.0 files: battvision_soh.joblib, battvision_rul.joblib,
    model_card.json and features_v1.py (ml/battvision_ml/features.py of that version).
    """
    spec = importlib.util.spec_from_file_location("features_v1", baseline_dir / "features_v1.py")
    v1 = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(v1)
    card = json.loads((baseline_dir / "model_card.json").read_text())
    assert card["version"] == BASELINE_VERSION and sorted(card["test_cells"]) == sorted(TEST_CELLS)
    bundles = {k: joblib.load(baseline_dir / f"battvision_{k}.joblib") for k in ("soh", "rul")}
    assert all(b["version"] == BASELINE_VERSION for b in bundles.values())
    old = pd.concat([v1.features(cells[key]["history"], NOMINAL).assign(cell_id=key) for key in TEST_CELLS])
    old["soh_v1"] = bounds("soh", bundles["soh"]["model"].predict(old[bundles["soh"]["features"]]))
    old["rul_v1"] = bounds("rul", bundles["rul"]["model"].predict(old[bundles["rul"]["features"]]))
    old = old[["cell_id", "cycle", "soh_v1", "rul_v1"]]
    out = {"baseline_version": BASELINE_VERSION, "stage": "20+",
           "rows": "Held-out rows at cycle 20 or later where model 1.1.0 has features (it needs 20 valid rows); both models scored on exactly these rows.",
           "baseline_published": {k: card[k]["single_split"] for k in ("soh", "rul")},
           "baseline_published_note": "1.1.0 card: every fifth cycle from its first full 20-row window."}
    for target, test, pred, col in [("soh", soh_test, soh_pred, "soh_v1"), ("rul", rul_test, rul_pred, "rul_v1")]:
        new = test.assign(pred_v2=pred)
        new = new[stage_mask(new.cycle, STAGES[-1])]
        both = new.merge(old, on=["cell_id", "cycle"], how="inner")
        actual = both["soh_target" if target == "soh" else "rul"]
        out[target] = {"rows": int(len(both)), "cells": int(both.cell_id.nunique()),
                       BASELINE_VERSION: metrics(actual, both[col]), VERSION: metrics(actual, both.pred_v2)}
        print("compare", target, out[target], flush=True)
    return out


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
        label = "soh_target" if target == "soh" else "rul"
        p = bounds(target, model.predict(test[cols]))
        plt.figure()
        plt.scatter(test[label], p, s=5, alpha=.2)
        lo, hi = min(test[label].min(), p.min()), max(test[label].max(), p.max())
        plt.plot([lo, hi], [lo, hi], "--", color="black")
        unit = "percentage points" if target == "soh" else "cycles"
        save(f"{target}_predicted_vs_actual", f"Actual ({unit})", f"Predicted ({unit})")
        sample = test.sample(min(2000, len(test)), random_state=SEED)
        importance = permutation_importance(model, sample[cols], sample[label], n_repeats=5,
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


def fmt(v, nd=2):
    return f"{v:.{nd}f}"


def write_report(path, card):
    lines = ["# BattVision model evaluation", "", f"Model {card['version']} (features v{card['feature_version']}), "
             f"trained {card['trained_on']} with scikit-learn {card['sklearn_version']}.", "",
             f"[{DATASET}]({CITATION})",
             f"[Authors’ data preparation]({LOADER})", "",
             f"Raw records by batch {card['raw_cells']}. Used {card['cells']['used']} physical cells "
             f"and {card['rows']} cycle rows (every valid cycle from the first). The train and held-out counts are "
             f"{card['cells']['train']} and {card['cells']['test']}; the held-out cells are the same 25 as model {BASELINE_VERSION}.",
             "", "## Merged records", ""]
    lines += [f"- {source} continued {dest}" for source, dest in card["merged"].items()]
    lines += ["", "## Exclusions", ""] + [f"- {cell}: {why}" for cell, why in card["dropped"].items()]
    lines += ["", "## Features and targets", "",
              "The DALY cycle counter identifies full cycles. INA226 voltage and current around a load "
              "step give a pack resistance proxy. T1 and T2 provide average and peak cell temperature. "
              "Capacity comes from integrating measured current over a full discharge; version 2 uses it only "
              "as the training target, never as a model input.",
              "",
              "Features v2 are causal: each row uses only rows at or before it, and every row from the first valid "
              f"observation gets features. Signals use a trailing nine-observation median. `ir_rel` divides resistance by the "
              f"mean of the first min(n, {WINDOW}) valid readings seen so far (the first row gives 1.0). `ir_slope` is the "
              f"least-squares slope per cycle over the last min(n, {WINDOW}) rows (0 on the first row). `window_len` (1 to {WINDOW}) "
              "tells the models how much history they have.",
              "",
              f"- SoH inputs: {', '.join(card['soh']['features'])}. No capacity is needed.",
              f"- RUL inputs: {', '.join(card['rul']['features'])}. `soh_est` is the SoH model's estimate and "
              "`soh_est_slope` its trailing slope. On training cells the estimates are out-of-fold (GroupKFold(5) by cell), "
              "so the RUL model learns from estimates that look like inference; measured capacity is not required.",
              "",
              "The SoH target is smoothed capacity as a percentage of the fixed 1.1 Ah rating up to the first 80% crossing. "
              "The RUL target subtracts each cycle from the official MATLAB cycle_life descriptor, with continuation labels "
              "offset by the first segment length. Every cycle row enters training and evaluation (1.1.0 used every fifth "
              "cycle from cycle 20). All splits group by physical cell. Five grouped folds on training cells select the "
              "lowest mean MAE.",
              "", "## Early-life predictions", "",
              f"Accuracy on the {card['cells']['test']} held-out cells by stage of history. Stages are cycle numbers; "
              f"{card['stage_definition_check']}",
              "",
              "| Stage | SoH MAE (pp) | SoH RMSE (pp) | SoH R² | SoH rows | RUL MAE (cycles) | RUL rows | MAE ratio to 20+ | Confidence |",
              "|---|---:|---:|---:|---:|---:|---:|---:|---|"]
    for st in card["stages"]:
        lines.append(f"| {st['id']} | {fmt(st['soh']['mae'])} | {fmt(st['soh']['rmse'])} | {fmt(st['soh']['r2'], 3)} | "
                     f"{st['soh']['rows']} | {fmt(st['rul']['mae'], 1)} | {st['rul']['rows']} | {fmt(st['mae_ratio_to_20_plus'])} | {st['tier']} |")
    cmp = card["comparison_with_1_1_0"]
    cmp_version = cmp.get("model_version", VERSION)
    selected_in = card.get("algorithm_selected_in", card["version"])
    lines += ["",
              f"Confidence tiers follow from these rows: a stage whose worse MAE ratio (SoH or RUL, against the 20+ stage) "
              f"is at most {TIER_RULE['normal']} is `normal`, at most {TIER_RULE['medium']} is `medium`, otherwise `low`. "
              "predict.py returns the stage, the tier and that stage's measured MAE band; the stage comes from "
              "`window_len` (observations so far).",
              "",
              "Read the early stages with care. Every lab cell starts near 100 % SoH, so an early SoH error is small "
              "in absolute terms even though the model explains little of it (see the SoH R² column). The early "
              "bands therefore hold for a pack observed from new; a pack whose first observation comes after "
              "unmonitored use is outside the training data, and its early estimate can be wrong by more than "
              "the band.",
              "", f"### Stage 20+ against model {BASELINE_VERSION}"
              + (f" (measured for model {cmp_version})" if cmp_version != card["version"] else ""), "",
              cmp["rows"], "",
              f"| Target | Rows | Cells | {BASELINE_VERSION} MAE | {cmp_version} MAE | {BASELINE_VERSION} RMSE | {cmp_version} RMSE | {BASELINE_VERSION} R² | {cmp_version} R² |",
              "|---|---:|---:|---:|---:|---:|---:|---:|---:|"]
    for target in ("soh", "rul"):
        c = cmp[target]
        a, b = c[BASELINE_VERSION], c[cmp_version]
        lines.append(f"| {target.upper()} | {c['rows']} | {c['cells']} | {fmt(a['mae'])} | {fmt(b['mae'])} | "
                     f"{fmt(a['rmse'])} | {fmt(b['rmse'])} | {fmt(a['r2'], 3)} | {fmt(b['r2'], 3)} |")
    lines += ["", f"{BASELINE_VERSION} RUL used measured capacity; {cmp_version} RUL uses the estimated SoH only. "
              f"The {BASELINE_VERSION} card's own held-out figures (every fifth cycle) were SoH MAE "
              f"{fmt(cmp['baseline_published']['soh']['mae'])} pp and RUL MAE {fmt(cmp['baseline_published']['rul']['mae'], 1)} cycles.",
              "", "## Results over all held-out rows", ""]
    for target in ("soh", "rul"):
        unit = card[target]["units"]
        own = card[target]
        lines += [f"### {target.upper()} ({unit})", "",
                  f"Selected {own['algorithm']} by grouped CV MAE"
                  + (f" when model {selected_in} was trained; the candidate rows below are from that run. Model "
                     f"{card['version']} refits {own['algorithm']}: held-out MAE {fmt(own['single_split']['mae'], 3)}, "
                     f"CV MAE {fmt(own['grouped_cv']['mae']['mean'], 3)} ± {fmt(own['grouped_cv']['mae']['std'], 3)}."
                     if selected_in != card["version"] else "."),
                  f"Training and held-out cell counts {own['cells']}.", "",
                  "| Model | Holdout MAE | Holdout RMSE | Holdout R² | CV MAE | CV RMSE | CV R² |",
                  "|---|---:|---:|---:|---:|---:|---:|"]
        for name, row in card["comparison"][target].items():
            single, cv = row["single_split"], row["grouped_cv"]
            values = [fmt(v, 3) for v in single.values()] + [f"{fmt(v['mean'], 3)} ± {fmt(v['std'], 3)}" for v in cv.values()]
            lines.append("| " + " | ".join([name, *values]) + " |")
        lines.append("")
    pe = card["rul"]["holdout_percentage_errors"]
    lines += ["#### RUL percentage errors on the held-out split", "",
              "| Metric | Result | Evaluation rows |", "|---|---:|---:|",
              f"| Cycle-life-normalized MAE | {fmt(pe['cycle_life_normalized_mae_pct'])}% | {pe['rows']:,} across {pe['cells']} cells |",
              f"| RUL MAPE with actual RUL ≥ {pe['mape_min_actual_rul_cycles']} cycles | {fmt(pe['mape_pct'])}% | {pe['mape_rows']:,} |",
              "", "Cycle-life-normalized MAE divides each cell’s RUL MAE by its official cycle life and averages the percentages "
              "equally across cells. RUL MAPE divides each eligible row’s absolute error by its actual remaining cycles and "
              "averages the percentages equally across rows. Both now include every cycle from the first.",
              "", "Severson et al. reported 9.1% for predicting total cycle life from the first 100 cycles. BattVision "
              "evaluates remaining life at multiple ages using its own held-out split, so the paper’s figure serves as "
              f"context only. [Severson et al. (2019)]({CITATION})",
              "", f"Artifact bytes {card['artifact_bytes']}. One warm laptop prediction over a full held-out history took "
              f"{fmt(card['inference_ms'], 1)} ms including feature construction.", "",
              "## Limitations", "",
              card["notes"],
              "The study used controlled lab protocols, including resistance measurement at defined conditions. "
              "Pack load-step resistance includes wiring and can shift with state of charge and temperature. "
              "Relative resistance removes a constant scale factor. It still needs consistent measurements "
              "and validation on the pack. The held-out metrics describe unseen lab cells under the dataset protocols.",
              "Every training cell is first observed at cycle 1, so the early stages pair a short history with a low cycle "
              "count. A pack whose first observation comes after earlier use (a counter already past 1) is outside what "
              "these stage figures measured; its predictions, and the tier attached to them, are not validated.",
              "", "## Raspberry Pi inputs", "",
              "The backend stores one cycle observation per equivalent full cycle of everyday use (discharge Ah / "
              "18 Ah): the cycle number, the median load-step resistance of that window (pack voltage = sum of the "
              "four group voltages, steps of at least 1 A) and the BMS probe temperatures, in an SQLite table that "
              "survives raw telemetry retention. A result is returned from the first valid observation, with its "
              "stage and confidence tier. Measured capacities (manual capacity tests, or a full charge followed by a "
              "discharge to 3.0 V per group) calibrate the SoH per pack from two labels, and only when the "
              "correction beats the model in leave-one-label-out.",
              "Physical pack inference and inference latency on the Raspberry Pi still require bench validation.",
              "", "## Retrain", "", "```bash", "python3.11 -m venv ml/venv",
              "ml/venv/bin/python -m pip install -r ml/requirements-lock.txt",
              "# model 1.1.0 for the stage 20+ comparison: ml/models/* and ml/battvision_ml/features.py (as features_v1.py) at git 650ea51",
              "ml/venv/bin/python ml/train.py --baseline <dir with the 1.1.0 files>",
              "# with pack data exported from the Pi (System page, or GET /api/v1/ml/export):",
              "ml/venv/bin/python ml/train.py --pack-data battvision-pack-data-<stamp>.json", "```", ""]
    if card.get("pack_data"):
        lines += pack_report_lines(card)
    path.write_text("\n".join(lines))


def pack_report_lines(card):
    pd_ = card["pack_data"]
    ho, loo = pd_["holdout"], pd_["pack_loo"]
    prev = pd_["previous_version"]
    lines = ["## Pack data", "",
             f"Model {card['version']} is model {prev} refitted with BattVision pack data "
             f"(`{pd_['file']}`, sha256 `{pd_['sha256'][:12]}…`, exported {pd_['exported_at']} under model {pd_['export_model_version']}). "
             "Each capacity label becomes one SoH training row: the features of the last cycle observation stored before "
             "the label (what the model saw then) with the measured SoH as target. Packs add no RUL targets (no pack has "
             f"reached end of life). Pack rows carry sample weight {pd_['pack_weight']:g}; grouped CV keeps each pack in one fold.",
             "", "| Pack | Observations | Model inputs | Labels | Label rows used |", "|---|---:|---:|---:|---:|"]
    for p in pd_["packs"]:
        lines.append(f"| {p['pack_id']} | {p['observations']} | {p['model_inputs']} | {p['labels']} | {p['label_rows']} |")
    lines += ["", f"Write rule: {pd_['decision']['rule']}", "",
              f"| Check | Rows | Model {prev} MAE | Model {card['version']} MAE | No worse |", "|---|---:|---:|---:|---|"]
    for c in pd_["decision"]["checks"]:
        lines.append(f"| {c['name']} | {c['rows']} | {fmt(c['current'], 3)} | {fmt(c['candidate'], 3)} | {'yes' if c['no_worse'] else 'no'} |")
    lines += ["", f"Pack leave-one-out groups by {loo['grouping']} ({loo['groups']} groups): each group is predicted by a "
              f"model trained without it; model {prev} is scored on the same rows as it is.", ""]
    if loo.get("current_saw_pack_data"):
        lines += [f"Model {prev} was itself trained with pack data, so its pack figures are in-sample for the labels it saw.", ""]
    return lines


def load_cells(raw_dir, cache):
    if cache and cache.is_file():
        return pickle.loads(cache.read_bytes())
    prepared = prepare(raw_dir)
    if cache:
        cache.write_bytes(pickle.dumps(prepared))
    return prepared


def single_threaded(model):
    """The forest trains on all cores; the saved model predicts on one (same predictions)."""
    if isinstance(model, RandomForestRegressor):
        model.set_params(n_jobs=1)
    return model


def run(raw_dir, out, figure_dir, report, baseline, cache=None):
    cells, counts, merges, dropped = load_cells(raw_dir, cache)
    data = build_rows(cells)
    split = next(split_rows(data, GroupShuffleSplit(n_splits=1, test_size=.2, random_state=SEED)))[1]
    assert sorted(split.cell_id.unique()) == sorted(TEST_CELLS), "the seed-42 split no longer gives the 1.1.0 held-out cells"
    test = data[data.cell_id.isin(TEST_CELLS)]
    train = data[~data.cell_id.isin(TEST_CELLS)]
    out.mkdir(parents=True, exist_ok=True)
    card = dict(name="BattVision SoH/RUL", version=VERSION, feature_version=FEATURE_VERSION,
                trained_on=datetime.now(ZoneInfo("Asia/Kolkata")).date().isoformat(),
                datasets=[DATASET], training_datasets=[DATASET],
                cells={"used": len(cells), "train": train.cell_id.nunique(), "test": test.cell_id.nunique()},
                train_cells=sorted(train.cell_id.unique().tolist()), test_cells=sorted(test.cell_id.unique().tolist()),
                raw_cells=counts, merged=merges, dropped=dropped, rows=len(data),
                rul_label="Official MATLAB cycle_life minus full cycle number; continuation descriptors offset by the first segment length.",
                split=f"The 25 held-out cells of model {BASELINE_VERSION} (GroupShuffleSplit 80/20, seed 42); GroupKFold(5) on train cells only",
                sklearn_version=sklearn.__version__, end_of_life_soh_pct=80, comparison={}, artifact_bytes={},
                minimum_rows=1, window=WINDOW,
                notes="Trained on 18650 LFP lab cells. Validate against measured ageing of the BattVision 32700 pack.")

    # SoH: no capacity among the inputs
    soh_train = train.dropna(subset=["soh_target"])
    soh_test = test.dropna(subset=["soh_target"])
    soh_name, soh_model, soh_cmp = evaluate(soh_train, soh_test, "soh_target", SOH)

    # RUL: trained on out-of-fold SoH estimates, scored with the final SoH model's estimates
    train_est = add_soh_estimates(train, out_of_fold_soh(soh_name, train))
    test_est = add_soh_estimates(test, bounds("soh", soh_model.predict(test[SOH])))
    rul_train = train_est.dropna(subset=["rul"])
    rul_test = test_est.dropna(subset=["rul"])
    rul_name, rul_model, rul_cmp = evaluate(rul_train, rul_test, "rul", RUL)

    selected, targets_test = {}, {}
    for target, name, model, comparison, columns, unit, tr, te in [
        ("soh", soh_name, soh_model, soh_cmp, SOH, "percentage points", soh_train, soh_test),
        ("rul", rul_name, rul_model, rul_cmp, RUL, "cycles", rul_train, rul_test),
    ]:
        assert set(tr.cell_id) == set(train.cell_id) and set(te.cell_id) == set(test.cell_id)
        targets_test[target] = te
        selected[target] = (model, columns)
        card["comparison"][target] = comparison
        card[target] = {"algorithm": name, "features": columns, "units": unit,
                        "cells": {"train": tr.cell_id.nunique(), "test": te.cell_id.nunique()},
                        "rows": {"train": int(len(tr)), "test": int(len(te))},
                        **comparison[name]}
        path = out / f"battvision_{target}.joblib"
        joblib.dump(dict(model=single_threaded(model), features=columns, version=VERSION,
                         feature_version=FEATURE_VERSION), path, compress=3)
        card["artifact_bytes"][path.name] = path.stat().st_size
        assert path.stat().st_size < 50_000_000
    card["rul"]["inputs_note"] = ("Training rows use out-of-fold SoH estimates (GroupKFold(5) by cell); held-out rows "
                                  "use the final SoH model's estimates. Measured capacity is never an input.")

    soh_pred = bounds("soh", soh_model.predict(soh_test[SOH]))
    rul_pred = bounds("rul", rul_model.predict(rul_test[RUL]))
    card["rul"]["holdout_percentage_errors"] = percentage_errors(rul_test, rul_pred)
    card["stages"] = tiers(stage_table(soh_test, soh_pred, rul_test, rul_pred))
    by_cycle = test.cycle.apply(lambda c: next(s["id"] for s in STAGES if stage_mask(pd.Series([c]), s).iloc[0]))
    by_obs = test.window_len.apply(lambda n: stage_of(n)["id"])
    differ = int((by_cycle.to_numpy() != by_obs.to_numpy()).sum())
    first_cycles = test.groupby("cell_id").cycle.min()
    card["stage_definition_check"] = (
        f"at inference the stage comes from the number of observations. On the held-out cells the first valid row is "
        f"cycle {int(first_cycles.min())} to {int(first_cycles.max())}, and the two definitions differ on {differ} of "
        f"{len(test)} rows.")
    card["confidence_tiers"] = {
        "rule": f"Stage MAE / 20+ stage MAE, the worse of SoH and RUL: <= {TIER_RULE['normal']} normal, "
                f"<= {TIER_RULE['medium']} medium, otherwise low.",
        "by_stage": {st["id"]: {"tier": st["tier"], "soh_mae_pct": st["soh"]["mae"], "rul_mae_cycles": st["rul"]["mae"]}
                     for st in card["stages"]},
    }
    card["comparison_with_1_1_0"] = compare_with_baseline(baseline, cells, soh_test, soh_pred, rul_test, rul_pred)
    card.update(artifact="battvision_soh.joblib", algorithm=f"SoH: {card['soh']['algorithm']} / RUL: {card['rul']['algorithm']}",
                target="SoH (%) and RUL (cycles to dataset-labelled EOL)",
                held_out={"cells": card["cells"]["test"], "unit": "percentage points", **card["soh"]["single_split"]})
    card_path = out / "model_card.json"
    card_path.write_text(json.dumps(card, indent=2, allow_nan=False) + "\n")
    load_models(out)
    sample = cells[TEST_CELLS[0]]["history"]
    sample = sample[sample.cycle <= cells[TEST_CELLS[0]]["life"]].copy()
    sample.attrs["nominal_ah"] = NOMINAL
    predict(sample)  # warm
    before = perf_counter()
    prediction = predict(sample)
    card["inference_ms"] = (perf_counter() - before) * 1000
    assert prediction is not None and predict(sample.iloc[:1]) is not None
    card_path.write_text(json.dumps(card, indent=2, allow_nan=False) + "\n")

    life = pd.Series({key: c["life"] for key, c in cells.items()})
    observed = pd.Series({key: int(crossings.iloc[0]) for key, c in cells.items()
                          if not (crossings := c["raw"].loc[c["raw"].capacity < NOMINAL * .8, "cycle"]).empty})
    cell = (observed - observed.median()).abs().idxmin()
    curve = cells[cell]["raw"]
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
    replay_history = cells[replay_cell]["history"]
    replay_history = replay_history[replay_history.cycle <= cells[replay_cell]["life"]]
    replay_history = replay_history.loc[replay_history.notna().all(axis=1)
                                        & (replay_history.tmax >= replay_history.tavg)]
    replay = dict(model_version=VERSION, cell_id=replay_cell, nominal_ah=NOMINAL,
                  cycle_life=int(held_life[replay_cell]), rows=replay_history.to_dict("records"))
    (out / "dataset_replay.json").write_text(json.dumps(replay, separators=(",", ":"), allow_nan=False) + "\n")
    make_figures(figure_dir, data, targets_test, selected)
    write_report(report, card)
    return card


# ------------------------------------------------------------------ pack data (--pack-data)
PACK_FORMAT = "battvision-pack-data"


def _num_or_nan(v):
    try:
        x = float(v)
    except (TypeError, ValueError):
        return np.nan
    return x if np.isfinite(x) else np.nan


def load_pack_data(path):
    """The export of GET /api/v1/ml/export (JSON or CSV) as {pack_id: pack}, plus file metadata.

    pack = {"nominal_ah", "observations": DataFrame[window, cycle, ended_ms, ir, tavg, tmax],
            "labels": DataFrame[label_id, kind, at_ms, soh_pct]}.
    """
    path = Path(path)
    obs_cols = ["window", "cycle", "ended_ms", "ir", "tavg", "tmax"]
    lab_cols = ["label_id", "kind", "at_ms", "soh_pct"]
    packs = {}
    if path.suffix.lower() == ".csv":
        raw = pd.read_csv(path, dtype={"pack_id": str, "record": str, "label_kind": str, "model_version": str})
        if "record" not in raw or "pack_id" not in raw:
            raise ValueError(f"{path.name} is not a {PACK_FORMAT} CSV")
        versions = raw.model_version.dropna().unique().tolist()
        meta = {"format_version": None, "exported_at": None, "model_version": versions[0] if versions else None}
        for pack_id, g in raw.groupby("pack_id", sort=True):
            o, lb = g[g.record == "observation"], g[g.record == "label"]
            packs[pack_id] = dict(
                nominal_ah=float(g.nominal_capacity_ah.dropna().iloc[0]),
                observations=pd.DataFrame({"window": o.window, "cycle": o.cycle, "ended_ms": o.ended_ms,
                                           "ir": o.ir_ohm, "tavg": o.tavg_c, "tmax": o.tmax_c})[obs_cols],
                labels=pd.DataFrame({"label_id": lb.label_id, "kind": lb.label_kind, "at_ms": lb.at_ms,
                                     "soh_pct": lb.soh_pct})[lab_cols])
    else:
        doc = json.loads(path.read_text())
        if doc.get("format") != PACK_FORMAT:
            raise ValueError(f"{path.name} is not a {PACK_FORMAT} file")
        meta = {k: doc.get(k) for k in ("format_version", "exported_at", "model_version")}
        for pack in doc["packs"]:
            obs = [{"window": o["window"], "cycle": o["cycle"], "ended_ms": o["ended_ms"], "ir": _num_or_nan(o["ir_ohm"]),
                    "tavg": _num_or_nan(o["tavg_c"]), "tmax": _num_or_nan(o["tmax_c"])} for o in pack["observations"]]
            labs = [{"label_id": lb["label_id"], "kind": lb["kind"], "at_ms": lb["at_ms"], "soh_pct": _num_or_nan(lb["soh_pct"])}
                    for lb in pack["labels"]]
            packs[pack["pack_id"]] = dict(nominal_ah=float(pack["nominal_capacity_ah"]),
                                          observations=pd.DataFrame(obs, columns=obs_cols),
                                          labels=pd.DataFrame(labs, columns=lab_cols))
    for p in packs.values():
        p["observations"] = p["observations"].astype(float).sort_values("window").reset_index(drop=True)
        p["labels"] = (p["labels"].astype({"label_id": "int64", "kind": str, "at_ms": float, "soh_pct": float})
                       .sort_values("at_ms").reset_index(drop=True))
    return packs, meta


def pack_history(observations):
    """The pack's model rows, by the backend's rule (backend/app/ml/pack_history.py): observations with a
    resistance and both temperatures, in window order; a cycle that does not increase replaces the row before."""
    rows = []
    for o in observations.itertuples():
        if not (np.isfinite(o.ir) and np.isfinite(o.tavg) and np.isfinite(o.tmax)):
            continue
        if rows and o.cycle <= rows[-1]["cycle"]:
            rows.pop()
        rows.append(dict(cycle=float(o.cycle), ir=float(o.ir), tavg=float(o.tavg), tmax=float(o.tmax), ended_ms=float(o.ended_ms)))
    return pd.DataFrame(rows, columns=["cycle", "ir", "tavg", "tmax", "ended_ms"])


def pack_training_rows(packs):
    """One SoH training row per capacity label, plus a summary per pack.

    The row is the features of the last observation stored before the label (the history the model had
    at that moment) with the measured SoH as soh_target. cell_id is "pack:<pack_id>" so grouped CV keeps a
    pack in one fold. There is no RUL target: no pack has reached end of life.
    """
    rows, summary = [], []
    for pack_id, p in packs.items():
        hist = pack_history(p["observations"])
        feats = features(hist[["cycle", "ir", "tavg", "tmax"]], p["nominal_ah"]) if len(hist) else pd.DataFrame()
        if len(feats):
            feats["ended_ms"] = feats.cycle.map(dict(zip(hist.cycle, hist.ended_ms)))
            feats["obs"] = np.arange(1, len(feats) + 1)
        used, skipped = 0, []
        for lb in p["labels"].itertuples():
            before = feats[feats.ended_ms <= lb.at_ms] if len(feats) else feats
            if not np.isfinite(lb.soh_pct):
                skipped.append({"label_id": lb.label_id, "reason": "no SoH"})
            elif before.empty:
                skipped.append({"label_id": lb.label_id, "reason": "no cycle observation with an internal resistance before it"})
            else:
                rows.append({**before.iloc[-1].to_dict(), "soh_target": float(lb.soh_pct), "rul": np.nan,
                             "cycle_life": np.nan, "cell_id": f"pack:{pack_id}", "pack_id": pack_id,
                             "label_id": f"{pack_id}#{int(lb.label_id)}", "label_at_ms": float(lb.at_ms)})
                used += 1
        summary.append(dict(pack_id=pack_id, observations=int(len(p["observations"])), model_inputs=int(len(hist)),
                            labels=int(len(p["labels"])), label_rows=used, skipped=skipped))
    return pd.DataFrame(rows), summary


def bump_minor(version):
    major, minor, _ = (int(x) for x in version.split("."))
    return f"{major}.{minor + 1}.0"


def holdout_scores(soh_model, rul_model, test):
    """SoH and RUL on the held-out lab cells; RUL from this SoH model's own estimates."""
    soh_test = test.dropna(subset=["soh_target"])
    soh_pred = bounds("soh", soh_model.predict(soh_test[SOH]))
    est = add_soh_estimates(test, bounds("soh", soh_model.predict(test[SOH])))
    rul_test = est.dropna(subset=["rul"])
    rul_pred = bounds("rul", rul_model.predict(rul_test[RUL]))
    return dict(soh=metrics(soh_test.soh_target, soh_pred), rul=metrics(rul_test.rul, rul_pred),
                stages=tiers(stage_table(soh_test, soh_pred, rul_test, rul_pred)),
                soh_test=soh_test, soh_pred=soh_pred, rul_test=rul_test, rul_pred=rul_pred)


def gate(checks):
    """Accept only if the candidate is no worse than the current model on every check."""
    return all(c["no_worse"] for c in checks)


def _cv_summary(folds):
    return {k: {"mean": float(np.mean([f[k] for f in folds])), "std": float(np.std([f[k] for f in folds]))}
            for k in folds[0]}


def pack_update(pack_file, models_dir, raw_dir, figure_dir, report, *, cache=None, pack_weight=1.0,
                decision_file=None, today=None):
    """Retrain the deployed algorithms with pack data; write the new model ONLY if it is no worse on the
    same held-out Severson cells (SoH and RUL MAE) and on the packs' labels left out one at a time."""
    pack_file, models_dir = Path(pack_file), Path(models_dir)
    decision_file = Path(decision_file) if decision_file else ROOT / "reports/pack_update_last.json"
    card = json.loads((models_dir / "model_card.json").read_text())
    if sorted(card["test_cells"]) != sorted(TEST_CELLS):
        raise ValueError("the current model card does not use the 25 held-out cells")
    cur_soh, cur_rul, _, cur_version = load_models(models_dir, set_default=False)
    packs, meta = load_pack_data(pack_file)
    prow, summary = pack_training_rows(packs)
    if prow.empty:
        raise SystemExit("No capacity label has a cycle observation before it: the pack data adds no training row.")
    cells, counts, merges, dropped = load_cells(raw_dir, cache)
    data = build_rows(cells)
    test = data[data.cell_id.isin(TEST_CELLS)]
    train = data[~data.cell_id.isin(TEST_CELLS)]
    soh_name, rul_name = card["soh"]["algorithm"], card["rul"]["algorithm"]

    merged = pd.concat([train, prow[[c for c in prow.columns if c in train.columns or c in ("pack_id", "label_id")]]],
                       ignore_index=True)
    is_pack = merged.cell_id.str.startswith("pack:")
    weight = pd.Series(np.where(is_pack, pack_weight, 1.0), index=merged.index)

    # SoH: grouped CV (each lab cell and each pack is one group) gives the CV scores and the
    # out-of-fold estimates the RUL model trains on, as in run().
    oof = pd.Series(np.nan, index=merged.index)
    cv = []
    for fit_idx, pred_idx in GroupKFold(5).split(merged, groups=merged.cell_id):
        part = merged.iloc[fit_idx].dropna(subset=["soh_target"])
        model = train_model(soh_name, part, "soh_target", SOH, weight)
        held = merged.iloc[pred_idx]
        assert set(part.cell_id).isdisjoint(held.cell_id)
        oof.loc[held.index] = bounds("soh", model.predict(held[SOH]))
        scored = held.dropna(subset=["soh_target"])
        cv.append(metrics(scored.soh_target, oof.loc[scored.index]))
    soh_rows = merged.dropna(subset=["soh_target"])
    soh_model = train_model(soh_name, soh_rows, "soh_target", SOH, weight)

    lab = merged[~is_pack]
    rul_train = add_soh_estimates(lab, oof.loc[lab.index]).dropna(subset=["rul"])
    rul_cv = [fit(a, b, "rul", RUL, rul_name)[1] for a, b in split_rows(rul_train, GroupKFold(5))]
    rul_model = train_model(rul_name, rul_train, "rul", RUL)

    current, candidate = holdout_scores(cur_soh, cur_rul, test), holdout_scores(soh_model, rul_model, test)

    # Pack leave-one-out: by pack when there are several, otherwise by label.
    pack_rows = merged[is_pack]
    by = "pack" if pack_rows.pack_id.nunique() >= 2 else "label"
    groups = pack_rows.pack_id if by == "pack" else pack_rows.label_id
    lab_soh = merged[~is_pack].dropna(subset=["soh_target"])
    err_new, err_cur = [], []
    for g in groups.unique():
        held, rest = pack_rows[groups == g], pack_rows[groups != g]
        fit_rows = pd.concat([lab_soh, rest])
        model = train_model(soh_name, fit_rows, "soh_target", SOH, weight)
        err_new += list(np.abs(bounds("soh", model.predict(held[SOH])) - held.soh_target))
        err_cur += list(np.abs(bounds("soh", cur_soh.predict(held[SOH])) - held.soh_target))
    loo = dict(grouping=by, groups=int(groups.nunique()), rows=int(len(pack_rows)),
               current_mae=float(np.mean(err_cur)), candidate_mae=float(np.mean(err_new)),
               current_saw_pack_data=bool(card.get("pack_data")))

    eps = 1e-12
    checks = [
        dict(name="Held-out lab cells, SoH MAE (pp)", rows=int(len(current["soh_test"])),
             current=current["soh"]["mae"], candidate=candidate["soh"]["mae"]),
        dict(name="Held-out lab cells, RUL MAE (cycles)", rows=int(len(current["rul_test"])),
             current=current["rul"]["mae"], candidate=candidate["rul"]["mae"]),
        dict(name=f"Pack labels, leave-one-{by}-out, SoH MAE (pp)", rows=loo["rows"],
             current=loo["current_mae"], candidate=loo["candidate_mae"]),
    ]
    for c in checks:
        c["no_worse"] = bool(c["candidate"] <= c["current"] + eps)
    accepted = gate(checks)
    new_version = bump_minor(cur_version)
    today = today or datetime.now(ZoneInfo("Asia/Kolkata")).date().isoformat()
    record = dict(
        file=pack_file.name, sha256=hashlib.sha256(pack_file.read_bytes()).hexdigest(),
        format_version=meta.get("format_version"), exported_at=meta.get("exported_at"),
        export_model_version=meta.get("model_version"), packs=summary, pack_weight=float(pack_weight),
        rows_added=int(len(pack_rows)), cv_grouping="GroupKFold(5): each lab cell and each pack is one group",
        previous_version=cur_version, candidate_version=new_version, evaluated_on=today,
        holdout={name: dict(soh=r["soh"], rul=r["rul"], stages=r["stages"]) for name, r in (("current", current), ("candidate", candidate))},
        pack_loo=loo,
        decision=dict(accepted=accepted, checks=checks,
                      rule="written only if the candidate's MAE is no worse than the current model's on the same "
                           "held-out Severson cells (SoH and RUL) and on the packs' labels left out one at a time (SoH)."),
    )
    decision_file.parent.mkdir(parents=True, exist_ok=True)
    decision_file.write_text(json.dumps(record, indent=2, allow_nan=False) + "\n")
    print("pack update", "ACCEPTED" if accepted else "REJECTED", json.dumps(checks), flush=True)
    if not accepted:
        return record

    new = copy.deepcopy(card)
    new.update(version=new_version, trained_on=today, sklearn_version=sklearn.__version__, artifact_bytes={},
               algorithm_selected_in=card.get("algorithm_selected_in", cur_version))
    new["comparison_with_1_1_0"].setdefault("model_version", cur_version)
    for target, name, model, columns, unit, rows, test_rows, folds, scores in [
        ("soh", soh_name, soh_model, SOH, "percentage points", soh_rows, candidate["soh_test"], cv, candidate["soh"]),
        ("rul", rul_name, rul_model, RUL, "cycles", rul_train, candidate["rul_test"], rul_cv, candidate["rul"]),
    ]:
        new[target].update(algorithm=name, features=columns, units=unit,
                           cells={"train": int(rows.cell_id.nunique()), "test": int(test_rows.cell_id.nunique())},
                           rows={"train": int(len(rows)), "test": int(len(test_rows))},
                           single_split=scores, grouped_cv=_cv_summary(folds))
        path = models_dir / f"battvision_{target}.joblib"
        joblib.dump(dict(model=single_threaded(model), features=columns, version=new_version,
                         feature_version=FEATURE_VERSION), path, compress=3)
        new["artifact_bytes"][path.name] = path.stat().st_size
    new["rul"]["inputs_note"] = ("Training rows use out-of-fold SoH estimates (GroupKFold(5) by lab cell and by pack); held-out "
                                 "rows use the final SoH model's estimates. Measured capacity is never an input.")
    new["rul"]["holdout_percentage_errors"] = percentage_errors(candidate["rul_test"], candidate["rul_pred"])
    new["stages"] = candidate["stages"]
    new["confidence_tiers"]["by_stage"] = {st["id"]: {"tier": st["tier"], "soh_mae_pct": st["soh"]["mae"],
                                                      "rul_mae_cycles": st["rul"]["mae"]} for st in new["stages"]}
    new["held_out"] = {"cells": new["cells"]["test"], "unit": "percentage points", **new["soh"]["single_split"]}
    new["pack_data"] = record
    new["pack_updates"] = card.get("pack_updates", []) + [{k: record[k] for k in (
        "file", "sha256", "previous_version", "candidate_version", "evaluated_on", "rows_added", "pack_weight")}]
    card_path = models_dir / "model_card.json"
    card_path.write_text(json.dumps(new, indent=2, allow_nan=False) + "\n")
    replay_path = models_dir / "dataset_replay.json"
    if replay_path.is_file():
        replay = json.loads(replay_path.read_text())
        replay["model_version"] = new_version
        replay_path.write_text(json.dumps(replay, separators=(",", ":"), allow_nan=False) + "\n")
    load_models(models_dir)
    sample = cells[TEST_CELLS[0]]["history"]
    sample = sample[sample.cycle <= cells[TEST_CELLS[0]]["life"]].copy()
    sample.attrs["nominal_ah"] = NOMINAL
    predict(sample)  # warm
    before = perf_counter()
    assert predict(sample) is not None
    new["inference_ms"] = (perf_counter() - before) * 1000
    card_path.write_text(json.dumps(new, indent=2, allow_nan=False) + "\n")
    make_figures(figure_dir, data, {"soh": candidate["soh_test"], "rul": candidate["rul_test"]},
                 {"soh": (soh_model, SOH), "rul": (rul_model, RUL)})
    write_report(report, new)
    return record


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--raw-dir", type=Path, default=ROOT / "data/raw")
    parser.add_argument("--models-dir", type=Path, default=ROOT / "models")
    parser.add_argument("--figures-dir", type=Path, default=ROOT / "figures")
    parser.add_argument("--report", type=Path, default=ROOT / "REPORT.md")
    parser.add_argument("--baseline", type=Path, default=None,
                        help=f"folder with the model {BASELINE_VERSION} files and its features.py saved as features_v1.py "
                             "(full training; not used with --pack-data)")
    parser.add_argument("--cache", type=Path, default=None, help="pickle of the loaded batches (speeds up reruns)")
    parser.add_argument("--pack-data", type=Path, default=None,
                        help="pack export from the Pi (JSON or CSV, GET /api/v1/ml/export): refit the deployed model in "
                             "--models-dir with it and write a new version only if it is no worse")
    parser.add_argument("--pack-weight", type=float, default=1.0, help="sample weight of each pack label row (default 1)")
    parser.add_argument("--decision-file", type=Path, default=ROOT / "reports/pack_update_last.json",
                        help="where the comparison and decision of --pack-data are written (accepted or not)")
    args = parser.parse_args()
    if args.pack_data:
        result = pack_update(args.pack_data, args.models_dir, args.raw_dir, args.figures_dir, args.report,
                             cache=args.cache, pack_weight=args.pack_weight, decision_file=args.decision_file)
        raise SystemExit(0 if result["decision"]["accepted"] else 3)
    if args.baseline is None:
        parser.error("--baseline is required for full training")
    run(args.raw_dir, args.models_dir, args.figures_dir, args.report, args.baseline, args.cache)
