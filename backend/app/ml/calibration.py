"""
Per-pack calibration of the model's SoH against this pack's measured capacity labels.

The laboratory model can be off by a constant for one pack (wiring in the resistance proxy,
cell make, temperature). Each capacity label (capacity_labels: manual test, load-bank test or
full charge -> 3.0 V discharge) gives a measured SoH; the model's SoH at that moment is the
estimate from the cycle observations stored up to the label's time (features are causal, so
this is what the model said then). From those pairs:

  offset (>= 2 labels)          corrected = model + a,          a = sum(r) / (n + PRIOR_LABELS)
  offset + scale (>= 5 labels)  corrected = model + a + c (model - mean model),
                                c = sum(r (x - mean x)) / (sum (x - mean x)^2 + SCALE_PRIOR_PP2)

with r = measured - model. Both shrink toward "no correction": PRIOR_LABELS pseudo-labels with
zero error, and for the scale term a pseudo-spread of PRIOR_LABELS labels 5 pp apart with no
scale error. With 5+ labels the form with the lower leave-one-label-out error is chosen.

Switch-on rule: a correction is used only if its leave-one-label-out MAE (each label predicted
by a correction fitted on the other labels) is LOWER than the uncorrected model's MAE on the
same labels. Otherwise the fit is stored with enabled = false and the model runs uncorrected.

Every fit is a new version in <calibration dir>/<pack_id>.json (fit time, labels, both errors,
the pairs). Earlier versions are kept; an operator can roll back to any version fitted for the
deployed model. A refit runs when a label is added or the model version changes (checked by the
maintenance job, every BV_MAINTENANCE_INTERVAL_S) and once a night; a refit that changes
nothing adds no version. RUL then uses the calibrated SoH (and its slope).
"""
from __future__ import annotations

import json
import os
import re
import threading
from datetime import datetime
from pathlib import Path
from statistics import mean
from typing import Any, Callable, Dict, List, Optional, Sequence

from sqlalchemy.orm import Session

from app.config import settings
from app.database.models import CapacityLabelORM
from app.ml.pack_history import cycle_history
from app.utils.clock import backend_clock, iso_from_ms

FORMAT_VERSION = 1
MIN_LABELS = 2
MIN_LABELS_SCALE = 5
PRIOR_LABELS = 2.0
SCALE_PRIOR_PP2 = PRIOR_LABELS * 5.0 ** 2
NIGHTLY_HOUR = 2  # local time; the nightly refit runs at the first check from this hour on
KEEP_EVENTS = 200

_lock = threading.RLock()


class CalibrationError(Exception):
    def __init__(self, message: str, status_code: int = 400) -> None:
        super().__init__(message)
        self.status_code = status_code


# ------------------------------------------------------------------ fitting (pure functions)
def fit_offset(pairs: Sequence[Dict[str, float]]) -> Dict[str, float]:
    r = [p["measured"] - p["model"] for p in pairs]
    a = sum(r) / (len(r) + PRIOR_LABELS)
    return {"kind": "offset", "offset_pp": a, "scale": 1.0, "x_ref_pct": None}


def fit_offset_scale(pairs: Sequence[Dict[str, float]]) -> Dict[str, float]:
    x = [p["model"] for p in pairs]
    r = [p["measured"] - p["model"] for p in pairs]
    xbar = mean(x)
    a = sum(r) / (len(r) + PRIOR_LABELS)
    c = sum(ri * (xi - xbar) for ri, xi in zip(r, x)) / (sum((xi - xbar) ** 2 for xi in x) + SCALE_PRIOR_PP2)
    # model + a + c (model - xbar)  ==  (1 + c) model + (a - c xbar)
    return {"kind": "offset_scale", "offset_pp": a - c * xbar, "scale": 1.0 + c, "x_ref_pct": xbar}


def apply(params: Dict[str, Any], soh: float) -> float:
    return min(110.0, max(0.0, params["scale"] * soh + params["offset_pp"]))


def correction_fn(params: Dict[str, Any]) -> Callable:
    """For ml/predict.py: a function of the model's SoH array."""
    scale, offset = float(params["scale"]), float(params["offset_pp"])
    return lambda soh: soh * scale + offset


def loo_mae(pairs: Sequence[Dict[str, float]], fitter: Callable) -> float:
    errors = []
    for i, held in enumerate(pairs):
        params = fitter([p for j, p in enumerate(pairs) if j != i])
        errors.append(abs(apply(params, held["model"]) - held["measured"]))
    return mean(errors)


def fit(pairs: Sequence[Dict[str, float]]) -> Dict[str, Any]:
    """The fit, its errors and the switch-on decision (needs >= MIN_LABELS pairs)."""
    n = len(pairs)
    if n < MIN_LABELS:
        raise ValueError(f"needs {MIN_LABELS} capacity labels")
    uncorrected = mean(abs(p["measured"] - p["model"]) for p in pairs)
    tried = {"offset": loo_mae(pairs, fit_offset)}
    if n >= MIN_LABELS_SCALE:
        tried["offset_scale"] = loo_mae(pairs, fit_offset_scale)
    kind = min(tried, key=lambda k: (tried[k], k != "offset"))  # ties: the simpler offset
    params = (fit_offset if kind == "offset" else fit_offset_scale)(pairs)
    in_sample = mean(abs(apply(params, p["model"]) - p["measured"]) for p in pairs)
    enabled = tried[kind] < uncorrected
    decision = (f"ON: leave-one-label-out MAE {tried[kind]:.2f} pp is below the uncorrected {uncorrected:.2f} pp."
                if enabled else
                f"OFF: leave-one-label-out MAE {tried[kind]:.2f} pp is not below the uncorrected "
                f"{uncorrected:.2f} pp, so the model runs uncorrected.")
    return {
        **{k: (round(v, 6) if isinstance(v, float) else v) for k, v in params.items()},
        "n_labels": n,
        "mae_uncorrected_pp": round(uncorrected, 4),
        "mae_loo_pp": round(tried[kind], 4),
        "mae_loo_by_kind_pp": {k: round(v, 4) for k, v in tried.items()},
        "mae_in_sample_pp": round(in_sample, 4),
        "enabled": enabled,
        "decision": decision,
        "prior": {"pseudo_labels": PRIOR_LABELS, "scale_pseudo_spread_pp2": SCALE_PRIOR_PP2,
                  "min_labels": MIN_LABELS, "min_labels_scale": MIN_LABELS_SCALE},
    }


# ------------------------------------------------------------------ storage
def _safe(pack_id: str) -> str:
    return re.sub(r"[^A-Za-z0-9._-]", "_", pack_id) or "pack"


def path_for(cal_dir: Path, pack_id: str) -> Path:
    return Path(cal_dir) / f"{_safe(pack_id)}.json"


def load(cal_dir: Path, pack_id: str) -> Dict[str, Any]:
    p = path_for(cal_dir, pack_id)
    if p.is_file():
        try:
            doc = json.loads(p.read_text(encoding="utf-8"))
            if isinstance(doc, dict) and isinstance(doc.get("versions"), list):
                return doc
        except (OSError, ValueError):
            pass
    return {"format_version": FORMAT_VERSION, "pack_id": pack_id, "active_version": None,
            "versions": [], "events": [], "nightly_date": None, "last_check": None}


def save(cal_dir: Path, doc: Dict[str, Any]) -> None:
    p = path_for(cal_dir, doc["pack_id"])
    p.parent.mkdir(parents=True, exist_ok=True)
    doc["events"] = doc.get("events", [])[-KEEP_EVENTS:]
    tmp = p.with_suffix(".json.tmp")
    tmp.write_text(json.dumps(doc, indent=1, allow_nan=False) + "\n", encoding="utf-8")
    os.replace(tmp, p)


def version_of(doc: Dict[str, Any], number: Optional[int]) -> Optional[Dict[str, Any]]:
    return next((v for v in doc["versions"] if v["version"] == number), None)


# ------------------------------------------------------------------ pack data
def label_rows(db: Session) -> List[CapacityLabelORM]:
    return list(db.query(CapacityLabelORM).filter(CapacityLabelORM.pack_id == settings.battery.pack_id)
                .order_by(CapacityLabelORM.at_ms, CapacityLabelORM.id).all())


def pairs_for(db: Session, engine) -> Dict[str, Any]:
    """Each label with the model's SoH from the observations stored up to the label's time."""
    rows = cycle_history(db, refresh=False, with_time=True)
    by_cycle = engine.model_soh_by_cycle(rows) if rows else {}
    pairs, unpaired = [], []
    for label in label_rows(db):
        measured = label.capacity_ah / label.reference_capacity_ah * 100.0 if label.reference_capacity_ah else None
        before = [r for r in rows if r["ended_ms"] <= label.at_ms and r["cycle"] in by_cycle]
        if measured is None:
            unpaired.append({"label_id": label.id, "reason": "no reference capacity"})
        elif not before:
            unpaired.append({"label_id": label.id, "reason": "no cycle observation with an internal resistance before this label"})
        else:
            last = before[-1]
            pairs.append({"label_id": label.id, "kind": label.kind, "at": iso_from_ms(label.at_ms),
                          "cycle": last["cycle"], "measured": round(measured, 4),
                          "model": round(float(by_cycle[last["cycle"]]), 4)})
    return {"pairs": pairs, "unpaired": unpaired}


def _quick_signature(db: Session, model_version: Optional[str]) -> List[Any]:
    return [model_version, [lb.id for lb in label_rows(db)]]


# ------------------------------------------------------------------ refit / rollback
def _now():
    return backend_clock.now()


def refit(db: Session, engine, *, reason: str, now: Optional[datetime] = None) -> Dict[str, Any]:
    """Fits from the current labels. Adds a version only when the result differs from the latest."""
    now = now or _now()
    pack_id = settings.battery.pack_id
    model_version = engine.deployed_version()
    with _lock:
        doc = load(engine.calibration_dir, pack_id)
        doc["last_check"] = {"at": now.isoformat(), "reason": reason}
        if model_version is None:
            doc["last_check"]["result"] = "no deployed model"
            save(engine.calibration_dir, doc)
            return {"changed": False, "result": "no deployed model"}
        found = pairs_for(db, engine)
        pairs = found["pairs"]
        signature = [model_version, [[p["label_id"], p["measured"], p["model"]] for p in pairs]]
        latest = doc["versions"][-1] if doc["versions"] else None
        if latest is not None and latest.get("signature") == signature:
            doc["last_check"]["result"] = "no change"
            doc["quick_signature"] = _quick_signature(db, model_version)
            save(engine.calibration_dir, doc)
            return {"changed": False, "result": "no change"}
        if len(pairs) < MIN_LABELS:
            doc["last_check"]["result"] = f"{len(pairs)} usable label(s): needs {MIN_LABELS}"
            doc["quick_signature"] = _quick_signature(db, model_version)
            doc["unpaired"] = found["unpaired"]
            save(engine.calibration_dir, doc)
            return {"changed": False, "result": doc["last_check"]["result"]}
        number = (max(v["version"] for v in doc["versions"]) + 1) if doc["versions"] else 1
        entry = {"version": number, "fitted_at": now.isoformat(), "reason": reason, "model_version": model_version,
                 **fit(pairs), "pairs": pairs, "unpaired": found["unpaired"], "signature": signature}
        doc["versions"].append(entry)
        doc["active_version"] = number
        doc["unpaired"] = found["unpaired"]
        doc["quick_signature"] = _quick_signature(db, model_version)
        doc["events"].append({"at": now.isoformat(), "action": "fit", "version": number, "reason": reason,
                              "enabled": entry["enabled"]})
        doc["last_check"]["result"] = f"version {number} fitted ({'ON' if entry['enabled'] else 'OFF'})"
        save(engine.calibration_dir, doc)
        return {"changed": True, "result": doc["last_check"]["result"], "version": number}


def refresh(db: Session, engine, *, now: Optional[datetime] = None) -> Dict[str, Any]:
    """Maintenance hook: refit on a new label or model version, and once a night."""
    now = now or _now()
    model_version = engine.deployed_version()
    if model_version is None:
        return {"changed": False, "result": "no deployed model"}
    with _lock:
        doc = load(engine.calibration_dir, settings.battery.pack_id)
        local = now.astimezone()
        today = local.date().isoformat()
        if doc.get("quick_signature") != _quick_signature(db, model_version):
            versions = doc["versions"]
            reason = ("model version changed" if versions and versions[-1]["model_version"] != model_version
                      else "new capacity label")
            return refit(db, engine, reason=reason, now=now)
        if local.hour >= NIGHTLY_HOUR and doc.get("nightly_date") != today:
            result = refit(db, engine, reason="nightly", now=now)
            doc = load(engine.calibration_dir, settings.battery.pack_id)
            doc["nightly_date"] = today
            save(engine.calibration_dir, doc)
            return result
    return {"changed": False, "result": "up to date"}


def rollback(engine, version: int, *, now: Optional[datetime] = None) -> Dict[str, Any]:
    now = now or _now()
    with _lock:
        doc = load(engine.calibration_dir, settings.battery.pack_id)
        entry = version_of(doc, version)
        if entry is None:
            raise CalibrationError(f"No calibration version {version} for {doc['pack_id']}.", 404)
        if entry["model_version"] != engine.deployed_version():
            raise CalibrationError(f"Version {version} was fitted for model {entry['model_version']}, "
                                   f"not the deployed {engine.deployed_version()}.", 409)
        previous = doc.get("active_version")
        doc["active_version"] = version
        doc["events"].append({"at": now.isoformat(), "action": "rollback", "version": version, "from": previous})
        save(engine.calibration_dir, doc)
    return summary(engine)


# ------------------------------------------------------------------ for inference and the UI
def active(engine) -> Optional[Dict[str, Any]]:
    """The correction to apply now: the active version, if ON and fitted for the deployed model."""
    doc = load(engine.calibration_dir, settings.battery.pack_id)
    entry = version_of(doc, doc.get("active_version"))
    if entry and entry.get("enabled") and entry.get("model_version") == engine.deployed_version():
        return entry
    return None


def summary(engine, *, labels_available: Optional[int] = None, full: bool = False) -> Dict[str, Any]:
    pack_id = settings.battery.pack_id
    doc = load(engine.calibration_dir, pack_id)
    entry = version_of(doc, doc.get("active_version"))
    deployed = engine.deployed_version()
    if entry is None:
        status = "NOT_CALIBRATED"
        have = labels_available if labels_available is not None else 0
        note = (f"Not calibrated yet (needs {MIN_LABELS} capacity labels; this pack has {have})."
                if have < MIN_LABELS else
                f"Not calibrated yet: {have} capacity labels, but fewer than {MIN_LABELS} have a cycle observation "
                "before them.")
    elif entry["model_version"] != deployed:
        status, note = "STALE", (f"Fitted for model {entry['model_version']}; refits for model {deployed} at the next check.")
    elif entry["enabled"]:
        status = "ON"
        note = (f"Calibrated on {entry['n_labels']} labels ({entry['fitted_at'][:10]}) · error "
                f"{entry['mae_uncorrected_pp']:.2f} → {entry['mae_loo_pp']:.2f} pp (leave-one-label-out).")
    else:
        status = "OFF"
        note = (f"Calibration off: on {entry['n_labels']} labels the correction did not beat the model "
                f"(error {entry['mae_uncorrected_pp']:.2f} pp uncorrected, {entry['mae_loo_pp']:.2f} pp leave-one-label-out).")
    out: Dict[str, Any] = {
        "pack_id": pack_id,
        "status": status,
        "note": note,
        "needs_labels": MIN_LABELS,
        "labels_available": labels_available,
        "active_version": doc.get("active_version"),
        "deployed_model_version": deployed,
        "versions_count": len(doc["versions"]),
        "last_check": doc.get("last_check"),
        "nightly_date": doc.get("nightly_date"),
        "fit": None if entry is None else {k: entry.get(k) for k in (
            "version", "fitted_at", "reason", "model_version", "kind", "offset_pp", "scale", "x_ref_pct", "n_labels",
            "mae_uncorrected_pp", "mae_loo_pp", "mae_in_sample_pp", "enabled", "decision")},
        "rollback_versions": [v["version"] for v in doc["versions"] if v["model_version"] == deployed],
    }
    if full:
        out["versions"] = [{k: v for k, v in ver.items() if k != "signature"} for ver in doc["versions"]]
        out["events"] = doc.get("events", [])
        out["unpaired"] = doc.get("unpaired", [])
        out["file"] = path_for(engine.calibration_dir, pack_id).name
    return out


def label_count(db: Session) -> int:
    return len(label_rows(db))


__all__ = ["fit", "fit_offset", "fit_offset_scale", "loo_mae", "refit", "refresh", "rollback", "active",
           "summary", "correction_fn", "CalibrationError"]
