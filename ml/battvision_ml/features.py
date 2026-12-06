"""Causal per-cycle features, version 2. Capacity is in Ah, resistance in ohms.

Every row uses only rows at or before it, and every row from the first valid observation
gets features:

- ir_rel: resistance / mean of the first min(n, 20) valid resistance readings seen so far
  (the first row gives 1.0);
- ir_slope, soh_slope: least-squares slope per cycle over the last min(n, 20) rows (0 for
  the first row);
- window_len: how many rows those windows hold (1..20), so the model knows how much
  history it has.

The SoH model needs no capacity. Measured capacity, when present, gives the `soh` column
(the training target and the replay's "actual" value) and nothing else.
"""
import numpy as np
import pandas as pd

FEATURE_VERSION = 2
WINDOW = 20
SMOOTHING = 9

SOH = ["cycle", "ir_rel", "ir_slope", "tavg", "tmax", "window_len"]
# soh_est: the SoH model's estimate (or a calibrated SoH), never measured capacity
RUL = ["soh_est", "soh_est_slope", "ir_rel", "ir_slope", "tmax", "cycle", "window_len"]


def trailing_slope(cycle, values, window=WINDOW):
    """Least-squares slope of values against cycle over the last min(n, window) rows; 0 for row 1."""
    x = pd.Series(np.asarray(cycle, dtype=float))
    y = pd.Series(np.asarray(values, dtype=float))
    roll = x.rolling(window, min_periods=2)
    slope = roll.cov(y) / roll.var()
    return slope.fillna(0.0).to_numpy()


def features(history, nominal_ah):
    if nominal_ah <= 0 or not np.isfinite(nominal_ah):
        raise ValueError("Expected a positive reference capacity")
    cols = ["cycle", "ir", "tavg", "tmax"]
    d = history[cols + (["capacity"] if "capacity" in history else [])].astype(float)
    if "capacity" not in d:
        d["capacity"] = np.nan
    d = d.sort_values("cycle").reset_index(drop=True)
    if d.cycle.duplicated().any() or not np.isfinite(d.cycle).all():
        raise ValueError("Expected distinct finite cycle numbers")
    d = d.replace([np.inf, -np.inf], np.nan)
    d = d[(d.ir > 0) & (d.tmax >= d.tavg) & d[cols].notna().all(axis=1)].copy()
    d.loc[~(d.capacity > 0), "capacity"] = np.nan
    signals = ["ir", "tavg", "tmax", "capacity"]
    d[signals] = d[signals].rolling(SMOOTHING, min_periods=1).median()
    d = d.reset_index(drop=True)
    n = np.arange(1, len(d) + 1)
    d["window_len"] = np.minimum(n, WINDOW).astype(float)
    baseline = d.ir.expanding().mean()
    if len(d) > WINDOW:
        baseline.iloc[WINDOW:] = baseline.iloc[WINDOW - 1]
    d["ir_rel"] = d.ir / baseline
    d["soh"] = 100 * d.capacity / nominal_ah
    d["ir_slope"] = trailing_slope(d.cycle, d.ir_rel)
    # measured-SoH slope: informational (no model input); unknown where capacity is missing
    d["soh_slope"] = np.where(d.soh.notna(), trailing_slope(d.cycle, d.soh), np.nan)
    return d


def with_soh_estimate(feature_rows, soh_est):
    """Adds the RUL inputs that come from an SoH estimate: the estimate and its trailing slope."""
    out = feature_rows.copy()
    out["soh_est"] = np.asarray(soh_est, dtype=float)
    out["soh_est_slope"] = trailing_slope(out.cycle, out.soh_est)
    return out
