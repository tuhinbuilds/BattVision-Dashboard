"""Causal per-cycle features. Capacity is in Ah, resistance in ohms."""
import numpy as np
import pandas as pd

SOH = ["cycle", "ir_rel", "ir_slope", "tavg", "tmax"]
RUL = ["soh", "soh_slope", "ir_rel", "ir_slope", "tmax", "cycle"]


def features(history, nominal_ah):
    cols = ["cycle", "ir", "tavg", "tmax", "capacity"]
    d = history[cols].astype(float).sort_values("cycle").reset_index(drop=True)
    if nominal_ah <= 0 or not np.isfinite(nominal_ah):
        raise ValueError("Expected a positive reference capacity")
    if d.cycle.duplicated().any() or not np.isfinite(d.cycle).all():
        raise ValueError("Expected distinct finite cycle numbers")
    d = d.replace([np.inf, -np.inf], np.nan)
    d = d.where((d.ir > 0) & (d.capacity > 0) & (d.tmax >= d.tavg)).dropna()
    signals = ["ir", "tavg", "tmax", "capacity"]
    d[signals] = d[signals].rolling(9, min_periods=1).median()
    d["soh"] = 100 * d.capacity / nominal_ah
    d["ir_rel"] = d.ir / d.ir.iloc[:20].mean()
    x = d.cycle.rolling(20)
    for col, target in [("soh", "soh_slope"), ("ir_rel", "ir_slope")]:
        d[target] = x.cov(d[col]) / x.var()
    return d.dropna()
