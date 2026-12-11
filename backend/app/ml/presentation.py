"""
Isolated reference-dataset presentation fallback for live HARDWARE demonstrations.

Enabled ONLY when BV_HARDWARE_PRESENTATION=1. When disabled (or absent), every
helper returns None/False so production prediction eligibility, calibration,
and capacity-test behavior remain strictly unchanged.

Even when enabled:
- Eligible physical-pack predictions ALWAYS take precedence when available.
- Live hardware electrical, thermal, vibration, BMS, SoC, and EFC telemetry
  remain 100% genuine from the connected pack.
- No reference observations, capacity labels, or calibration files are ever
  written to SQLite or disk.
"""
from __future__ import annotations

import json
import os
from functools import lru_cache
from pathlib import Path
from time import perf_counter
from typing import Any, Dict, List, Optional, Tuple

from app.config import settings
from app.ml import calibration
from app.ml.inference_engine import EdgeMLInferenceEngine, MODEL_CARD_FILE, _load
from app.ml.runtime import features_module, predict_module
from app.utils.clock import backend_clock

# Checkpoints on held-out Severson cell 2018-04-12_c41 used for in-memory calibration & demo view.
REFERENCE_CURRENT_CYCLE = 250
REFERENCE_CAL_CYCLES = (50, 150, 250)
REFERENCE_OBS_CYCLES = (1, 20, 50, 100, 150, 200, 250)


def hardware_presentation_enabled() -> bool:
    """True only while BV_HARDWARE_PRESENTATION=1 is explicitly set in the environment."""
    return os.getenv("BV_HARDWARE_PRESENTATION", "").strip() == "1"


def _find_trace_path(models_dir: Path) -> Optional[Path]:
    for candidate in (
        Path(models_dir) / "dataset_replay.json",
        Path(settings.ml_dir) / "models" / "dataset_replay.json",
    ):
        if candidate.is_file():
            return candidate
    return None


def _file_signature(path: Path) -> Tuple[int, int]:
    st = path.stat()
    return (st.st_mtime_ns, st.st_size)


@lru_cache(maxsize=2)
def _compute_reference_bundle(
    models_dir_str: str,
    model_sig: Tuple[Tuple[int, int], ...],
    trace_path_str: str,
    trace_sig: Tuple[int, int],
) -> Dict[str, Any]:
    """Runs the deployed SoH/RUL models and in-memory calibration on the held-out trace."""
    import pandas as pd

    models_dir = Path(models_dir_str)
    trace = json.loads(Path(trace_path_str).read_text(encoding="utf-8"))
    models = _load(models_dir, model_sig)
    features_fn = features_module().features
    predict_fn = predict_module().predict
    predict_features_fn = predict_module().predict_features
    with_soh_estimate_fn = features_module().with_soh_estimate

    df = pd.DataFrame(trace["rows"])
    nominal_ah = float(trace["nominal_ah"])
    cycle_life = int(trace["cycle_life"])
    cell_id = str(trace["cell_id"])

    start = perf_counter()
    feat_df = features_fn(df, nominal_ah)
    raw_preds = predict_features_fn(feat_df, models=models)

    # Fit in-memory calibration on 3 genuine reference checkpoints without touching disk.
    by_cycle_idx = {int(c): idx for idx, c in enumerate(feat_df["cycle"])}
    pairs = []
    cal_points = []
    for cyc in REFERENCE_CAL_CYCLES:
        idx = by_cycle_idx.get(cyc)
        if idx is None:
            continue
        model_soh = float(raw_preds.iloc[idx]["soh_pct"])
        measured_soh = float(feat_df.iloc[idx]["soh"])
        cap_ah = float(feat_df.iloc[idx]["capacity"])
        pairs.append({"model": model_soh, "measured": measured_soh})
        cal_points.append((cyc, cap_ah, measured_soh, model_soh))

    fit_result = calibration.fit(pairs) if len(pairs) >= calibration.MIN_LABELS else None
    corr = calibration.correction_fn(fit_result) if fit_result and fit_result.get("enabled") else None

    cal_preds = predict_features_fn(feat_df, models=models, soh_correction=corr)
    eval_len = min(REFERENCE_CURRENT_CYCLE, len(df))
    sub_df = df.iloc[:eval_len].copy()
    sub_df.attrs["nominal_ah"] = nominal_ah
    current_pred = predict_fn(sub_df, models=models, soh_correction=corr)
    latency_ms = round((perf_counter() - start) * 1000.0, 2)

    if current_pred is None:
        raise ValueError("Reference trace produced no valid prediction at checkpoint")

    eval_idx = eval_len - 1
    eval_feat_row = feat_df.iloc[eval_idx]
    calibrated = corr is not None and current_pred.get("soh_pct_calibrated") is not None
    soh_cal_val = float(current_pred["soh_pct_calibrated"]) if calibrated else float(current_pred["soh_pct"])
    soh_model_val = float(current_pred["soh_pct"])
    rul_val = float(current_pred["rul_cycles"])
    eval_cycle = int(eval_feat_row["cycle"])
    rul_feat_df = with_soh_estimate_fn(
        feat_df.iloc[:eval_len],
        cal_preds.iloc[:eval_len]["soh_pct_calibrated" if calibrated else "soh_pct"].to_numpy(),
    )
    eval_rul_feat = rul_feat_df.iloc[-1]

    cal_labels = []
    for cyc, cap_ah, measured_soh, model_soh in cal_points:
        c_idx = by_cycle_idx[cyc]
        cal_soh = (
            float(cal_preds.iloc[c_idx]["soh_pct_calibrated"])
            if calibrated and "soh_pct_calibrated" in cal_preds
            else model_soh
        )
        cal_labels.append(
            {
                "cycle": cyc,
                "capacity_ah": round(cap_ah, 4),
                "measured_soh_pct": round(measured_soh, 2),
                "model_soh_pct": round(model_soh, 2),
                "calibrated_soh_pct": round(cal_soh, 2),
            }
        )

    observations = []
    for cyc in REFERENCE_OBS_CYCLES:
        idx = by_cycle_idx.get(cyc)
        if idx is None:
            continue
        f_row = feat_df.iloc[idx]
        p_row = cal_preds.iloc[idx]
        p_soh_model = float(p_row["soh_pct"])
        p_soh_cal = (
            float(p_row["soh_pct_calibrated"])
            if calibrated and "soh_pct_calibrated" in p_row
            else p_soh_model
        )
        observations.append(
            {
                "cycle": cyc,
                "ir_ohm": round(float(f_row["ir"]), 6),
                "ir_mohm": round(float(f_row["ir"]) * 1000.0, 2),
                "tavg_c": round(float(f_row["tavg"]), 2),
                "tmax_c": round(float(f_row["tmax"]), 2),
                "measured_soh_pct": round(float(f_row["soh"]), 2),
                "predicted_soh_pct": round(p_soh_model, 2),
                "calibrated_soh_pct": round(p_soh_cal, 2),
                "predicted_rul_cycles": round(float(p_row["rul_cycles"]), 1),
                "actual_rul_cycles": max(0, cycle_life - cyc),
                "calibration_label": cyc in REFERENCE_CAL_CYCLES,
            }
        )

    # Compact lifecycle curve (~65 evenly spaced points, retaining key checkpoints).
    total = len(feat_df)
    keep_indices = set(range(0, total, max(1, total // 60)))
    keep_indices.add(0)
    keep_indices.add(total - 1)
    for cyc in (*REFERENCE_CAL_CYCLES, *REFERENCE_OBS_CYCLES):
        if cyc in by_cycle_idx:
            keep_indices.add(by_cycle_idx[cyc])
    timeline = []
    for idx in sorted(keep_indices):
        f_row = feat_df.iloc[idx]
        p_row = cal_preds.iloc[idx]
        cyc = int(f_row["cycle"])
        m_soh = float(p_row["soh_pct"])
        c_soh = (
            float(p_row["soh_pct_calibrated"])
            if calibrated and "soh_pct_calibrated" in p_row
            else m_soh
        )
        timeline.append(
            {
                "cycle": cyc,
                "capacity_ah": round(float(f_row["capacity"]), 4),
                "ir_mohm": round(float(f_row["ir"]) * 1000.0, 3),
                "tavg_c": round(float(f_row["tavg"]), 2),
                "tmax_c": round(float(f_row["tmax"]), 2),
                "actual_soh_pct": round(float(f_row["soh"]), 2),
                "predicted_soh_pct": round(m_soh, 2),
                "calibrated_soh_pct": round(c_soh, 2),
                "predicted_rul_cycles": round(float(p_row["rul_cycles"]), 1),
                "actual_rul_cycles": max(0, cycle_life - cyc),
            }
        )

    first_row = feat_df.iloc[0]
    eval_soh_actual = float(eval_feat_row["soh"])
    wear = {
        # all from the dataset's own per-cycle measurements of the reference cell
        "capacity_initial_ah": round(float(first_row["capacity"]), 4),
        "capacity_now_ah": round(float(eval_feat_row["capacity"]), 4),
        "capacity_below_nominal_pct": round(100.0 - eval_soh_actual, 2),
        "capacity_change_since_first_pct": round(
            (float(eval_feat_row["capacity"]) / float(first_row["capacity"]) - 1.0) * 100.0, 2),
        "ir_initial_mohm": round(float(first_row["ir"]) * 1000.0, 3),
        "ir_now_mohm": round(float(eval_feat_row["ir"]) * 1000.0, 3),
        "ir_rise_pct": round((float(eval_feat_row["ir_rel"]) - 1.0) * 100.0, 2),
        "ir_slope_per_cycle": round(float(eval_feat_row["ir_slope"]), 8),
        "tmax_initial_c": round(float(first_row["tmax"]), 2),
        "tmax_now_c": round(float(eval_feat_row["tmax"]), 2),
        "soh_est_slope_pp_per_cycle": round(float(eval_rul_feat["soh_est_slope"]), 5),
    }
    validation = {
        "checkpoints": [c[0] for c in cal_points],
        "n_labels": fit_result["n_labels"] if fit_result else len(cal_points),
        "kind": fit_result["kind"] if fit_result else None,
        "enabled": bool(fit_result and fit_result.get("enabled")),
        "decision": fit_result.get("decision") if fit_result else "not enough reference checkpoints",
        "mae_uncorrected_pp": fit_result.get("mae_uncorrected_pp") if fit_result else None,
        "mae_loo_pp": fit_result.get("mae_loo_pp") if fit_result else None,
        "mae_in_sample_pp": fit_result.get("mae_in_sample_pp") if fit_result else None,
        "soh_error_at_cycle_pp": round(soh_cal_val - eval_soh_actual, 2),
        "rul_error_at_cycle_cycles": round(rul_val - max(0, cycle_life - eval_cycle), 1),
    }
    unavailable = {
        "voltage_sag": ("Not in the reference trace: dataset_replay.json carries per-cycle capacity, internal "
                        "resistance and temperatures only, no voltage curves, so no sag can be shown without inventing it."),
        "group_imbalance": "The reference is a single 18650 cell: there are no series groups to compare.",
        "load_step_resistance": ("The reference internal resistance is the dataset's own per-cycle measurement, "
                                 "not BattVision load steps."),
    }

    cal_summary = None
    if fit_result:
        cal_status = "ON" if fit_result.get("enabled") else "OFF"
        cal_summary = {
            "pack_id": settings.battery.pack_id,
            "status": cal_status,
            "is_reference_fallback": True,
            "prediction_source": "REFERENCE_DATASET",
            "hardware_presentation_mode": True,
            "physical_pack_status": "NOT_CALIBRATED",
            "note": (
                f"Reference demo calibration on held-out Severson cell {cell_id} "
                f"({fit_result['n_labels']} labels · MAE {fit_result['mae_uncorrected_pp']:.2f} → "
                f"{fit_result['mae_loo_pp']:.2f} pp). Physical pack calibration stays NOT_CALIBRATED."
            ),
            "needs_labels": calibration.MIN_LABELS,
            "labels_available": fit_result["n_labels"],
            "active_version": 1,
            "deployed_model_version": str(current_pred["model_version"]),
            "versions_count": 1,
            "last_check": None,
            "nightly_date": None,
            "fit": {
                "version": 1,
                "fitted_at": "2026-12-07T00:00:00+00:00",
                "reason": "reference-presentation",
                "model_version": str(current_pred["model_version"]),
                "kind": fit_result["kind"],
                "offset_pp": fit_result["offset_pp"],
                "scale": fit_result["scale"],
                "x_ref_pct": fit_result["x_ref_pct"],
                "n_labels": fit_result["n_labels"],
                "mae_uncorrected_pp": fit_result["mae_uncorrected_pp"],
                "mae_loo_pp": fit_result["mae_loo_pp"],
                "mae_in_sample_pp": fit_result["mae_in_sample_pp"],
                "enabled": fit_result["enabled"],
                "decision": fit_result["decision"],
            },
            "rollback_versions": [],
        }

    return {
        "cell_id": cell_id,
        "dataset": "Severson et al. 2019 (held-out test cell)",
        "nominal_ah": nominal_ah,
        "cycle_life": cycle_life,
        "current_cycle": eval_cycle,
        "observations_count": eval_len,
        "latency_ms": latency_ms,
        "soh_pct": round(soh_cal_val, 4),
        "soh_pct_model": round(soh_model_val, 4),
        "calibrated": calibrated,
        "rul_cycles": round(rul_val, 2),
        "stage": current_pred.get("stage"),
        "confidence": current_pred.get("confidence"),
        "soh_mae_band_pct": float(current_pred["soh_mae_band_pct"]),
        "rul_mae_band_cycles": float(current_pred["rul_mae_band_cycles"]),
        "calibration": cal_summary,
        "reference_demo": {
            "cell_id": cell_id,
            "dataset": "Severson et al. 2019 (held-out test cell)",
            "nominal_ah": nominal_ah,
            "cycle_life": cycle_life,
            "current_cycle": eval_cycle,
            "observations_count": eval_len,
            "actual": {
                "soh_pct": round(float(eval_feat_row["soh"]), 2),
                "rul_cycles": max(0, cycle_life - eval_cycle),
                "capacity_ah": round(float(eval_feat_row["capacity"]), 4),
            },
            "prediction": {
                "soh_pct": round(soh_cal_val, 2),
                "soh_pct_model": round(soh_model_val, 2),
                "rul_cycles": round(rul_val, 1),
                "model_version": str(current_pred["model_version"]),
                "stage": current_pred.get("stage"),
                "confidence": current_pred.get("confidence"),
                "soh_mae_band_pct": round(float(current_pred["soh_mae_band_pct"]), 2),
                "rul_mae_band_cycles": round(float(current_pred["rul_mae_band_cycles"]), 1),
            },
            "features": {
                "cycle": eval_cycle,
                "ir_ohm": round(float(eval_feat_row["ir"]), 6),
                "ir_mohm": round(float(eval_feat_row["ir"]) * 1000.0, 2),
                "ir_rel": round(float(eval_feat_row["ir_rel"]), 4),
                "ir_slope": round(float(eval_feat_row["ir_slope"]), 6),
                "tavg_c": round(float(eval_feat_row["tavg"]), 2),
                "tmax_c": round(float(eval_feat_row["tmax"]), 2),
                "window_len": int(eval_feat_row["window_len"]),
                "soh_est": round(float(eval_rul_feat["soh_est"]), 2),
                "soh_est_slope": round(float(eval_rul_feat["soh_est_slope"]), 5),
            },
            "calibration_labels": cal_labels,
            "observations": observations,
            "timeline": timeline,
            "cycle_unit": (f"Severson full charge/discharge cycles of one {nominal_ah:g} Ah A123 18650 LFP cell "
                           "(not the pack's equivalent full cycles)"),
            "capacity_measurements_note": (f"Capacities measured in the Severson dataset on reference cell {cell_id}; "
                                           "used here as the paired reference capacity checks for the in-memory "
                                           "calibration. They are not BattVision capacity tests and are never stored."),
            "wear": wear,
            "validation": validation,
            "unavailable": unavailable,
            "note": (
                f"Reference prediction from deployed BattVision {current_pred['model_version']} models on "
                f"held-out Severson cell {cell_id} (cycle {eval_cycle}/{cycle_life}). Not experimentally "
                "validated for the connected physical pack; SQLite pack usage and live telemetry remain genuine."
            ),
        },
    }


def _load_reference_bundle(engine: EdgeMLInferenceEngine) -> Optional[Dict[str, Any]]:
    models = engine.loaded_models()
    if models is None:
        return None
    trace_path = _find_trace_path(engine.models_dir)
    if trace_path is None:
        return None
    try:
        model_paths = [
            engine.models_dir / name
            for name in (MODEL_CARD_FILE, "battvision_soh.joblib", "battvision_rul.joblib")
        ]
        model_sig = tuple(_file_signature(p) for p in model_paths)
        trace_sig = _file_signature(trace_path)
        return _compute_reference_bundle(
            str(engine.models_dir.resolve()),
            model_sig,
            str(trace_path.resolve()),
            trace_sig,
        )
    except Exception:  # noqa: BLE001 - fail cleanly without inventing predictions
        return None


def apply_presentation_ml_fallback(
    real_status: Dict[str, Any], engine: EdgeMLInferenceEngine
) -> Dict[str, Any]:
    """
    When BV_HARDWARE_PRESENTATION=1 and the connected pack has no eligible prediction yet,
    populate SoH/RUL/calibration/lifecycle graphs by running the deployed models on the
    held-out Severson reference cell. Physical pack predictions always win if present.
    """
    if not hardware_presentation_enabled() or real_status.get("soh_pct") is not None:
        return real_status
    bundle = _load_reference_bundle(engine)
    if bundle is None:
        return {
            **real_status,
            "hardware_presentation_mode": True,
            "is_reference_fallback": False,
            "prediction_source": None,
        }
    return {
        **real_status,
        "deployed": True,
        "status": "DEPLOYED",
        "soh_pct": bundle["soh_pct"],
        "soh_pct_model": bundle["soh_pct_model"],
        "calibrated": bundle["calibrated"],
        "rul_cycles": bundle["rul_cycles"],
        "stage": bundle["stage"],
        "confidence": bundle["confidence"],
        "soh_mae_band_pct": bundle["soh_mae_band_pct"],
        "rul_mae_band_cycles": bundle["rul_mae_band_cycles"],
        "observations_used": bundle["observations_count"],
        "last_inference_timestamp": backend_clock.now().isoformat(),
        "inference_latency_ms": bundle["latency_ms"],
        "calibration": bundle["calibration"] or real_status.get("calibration"),
        "prediction_source": "REFERENCE_DATASET",
        "is_reference_fallback": True,
        "hardware_presentation_mode": True,
        "reference_cell_id": bundle["cell_id"],
        "reference_dataset": bundle["dataset"],
        "reference_cycle": bundle["current_cycle"],
        "reference_demo": bundle["reference_demo"],
        "note": (
            f"REFERENCE DEMO ({bundle['cell_id']}, cycle {bundle['current_cycle']}): "
            f"deployed models evaluated on held-out Severson reference features while physical pack "
            "telemetry runs live. Not yet validated on the connected pack."
        ),
    }


def presentation_calibration_summary(
    real_summary: Dict[str, Any], engine: EdgeMLInferenceEngine
) -> Dict[str, Any]:
    """Returns the in-memory reference calibration summary for /api/v1/ml/calibration when
    BV_HARDWARE_PRESENTATION=1 and physical pack calibration has not yet been fitted."""
    if not hardware_presentation_enabled() or real_summary.get("status") != "NOT_CALIBRATED":
        return real_summary
    bundle = _load_reference_bundle(engine)
    if bundle is None or not bundle.get("calibration"):
        return real_summary
    cal = dict(bundle["calibration"])
    cal["versions"] = [dict(cal["fit"])] if cal.get("fit") else []
    cal["events"] = [
        {
            "at": "2026-12-07T00:00:00+00:00",
            "action": "reference_demo",
            "version": 1,
            "note": f"In-memory demonstration fit on held-out cell {bundle['cell_id']}",
        }
    ]
    cal["unpaired"] = []
    cal["file"] = "in-memory-reference-demo"
    return cal
