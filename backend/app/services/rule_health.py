"""
Slow inputs of the alert rules, read from the stored history rather than from each packet:

- SoH for the SOH_LEVEL rule: the latest MEASURED capacity (a capacity label), else the
  model's estimate on this pack's cycle observations with its confidence tier (the rule itself
  decides whether that tier is good enough: alerts.soh_min_confidence).
- ir_rel for the IR_RISE rule: the latest valid internal resistance / the mean of the first
  min(n, 20) valid ones, the same definition as the model feature (ml/battvision_ml/features.py).
- The resting-vibration minutes of the last 24 h, so the vibration baseline survives a restart.

Refreshed by the maintenance job (every minute by default) and once at start-up.
"""
from __future__ import annotations

import math
import time
from statistics import median
from typing import Dict, List, Optional, Tuple

from sqlalchemy import text
from sqlalchemy.orm import Session

from app.config import settings
from app.diagnostics.alert_rules import HealthInputs
from app.ml import calibration
from app.ml.pack_history import cycle_history
from app.services import pack_usage

IR_BASELINE_ROWS = 20


def ir_rel_of(irs: List[float]) -> Optional[float]:
    """Latest resistance / mean of the first min(n, 20) (None without a valid resistance)."""
    valid = [r for r in irs if r is not None and math.isfinite(r) and r > 0]
    if not valid:
        return None
    base = sum(valid[:IR_BASELINE_ROWS]) / len(valid[:IR_BASELINE_ROWS])
    return round(valid[-1] / base, 6)


def health_inputs(db: Session, engine) -> HealthInputs:
    soh: Optional[float] = None
    basis: Optional[str] = None
    confidence: Optional[str] = None
    label = pack_usage.latest_label(db)
    if label is not None and label.reference_capacity_ah:
        soh, basis = round(label.capacity_ah / label.reference_capacity_ah * 100.0, 2), "MEASURED"
    elif engine is not None and engine.has_pack_models:
        rows = cycle_history(db, refresh=False)
        if rows:
            status = engine.get_status(rows, calibration=calibration.active(engine))
            if status.get("soh_pct") is not None:
                soh, basis, confidence = float(status["soh_pct"]), "ESTIMATE", status.get("confidence")
    irs = [o.ir_ohm for o in pack_usage.observations(db) if o.ir_ohm is not None]
    return HealthInputs(soh_pct=soh, soh_basis=basis, soh_confidence=confidence, ir_rel=ir_rel_of(irs))


def resting_vibration_minutes(db: Session, now_ms: int) -> List[Tuple[int, float]]:
    """Per-minute medians of VIB_RMS_G at rest (|I| below the state dead-band) over the baseline
    window, keyed by minutes of time.monotonic() so they line up with the live rule engine."""
    a = settings.thresholds.alerts
    since = now_ms - int(a.vibration_baseline_window_h * 3600 * 1000)
    sources = ("SERIAL_HARDWARE", "NETWORK_HARDWARE")
    rows = db.execute(
        text("SELECT ts_ms, vib_rms_g, pack_current FROM telemetry_records WHERE ts_ms >= :since "
             "AND vib_rms_g IS NOT NULL AND pack_current IS NOT NULL AND source IN (:s0, :s1) ORDER BY ts_ms"),
        {"since": since, "s0": sources[0], "s1": sources[1]},
    ).all()
    offset_s = time.time() - time.monotonic()  # wall clock -> monotonic
    by_minute: Dict[int, List[float]] = {}
    for ts_ms, rms, current in rows:
        if abs(float(current)) >= a.state_dead_band_a:
            continue
        minute = int(math.floor((ts_ms / 1000.0 - offset_s) / 60.0))
        by_minute.setdefault(minute, []).append(float(rms))
    now_minute = int(math.floor(time.monotonic() / 60.0))
    # the current minute is still being filled live
    return [(m, float(median(v))) for m, v in sorted(by_minute.items()) if m < now_minute]
