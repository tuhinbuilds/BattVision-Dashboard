"""Per-cycle model inputs from everyday use of the pack (see app/services/pack_usage.py).

One row per equivalent full cycle: cycle number, internal resistance, tavg, tmax. Model 2.0.0
needs no measured capacity, so capacity is not passed. Observations without an internal
resistance or a temperature are stored (and listed with the reason) but skipped here.
"""
from typing import Dict, List

from app.services import pack_usage


def cycle_history(db, *, refresh: bool = True, with_time: bool = False) -> List[Dict[str, float]]:
    """Model rows in cycle order, from the first valid observation (no minimum count).
    with_time adds ended_ms (when the observation's window closed), for calibration."""
    if refresh:
        pack_usage.update(db)
    rows: List[Dict[str, float]] = []
    for obs in pack_usage.observations(db):
        if not pack_usage.model_input(obs):
            continue
        if rows and obs.cycle <= rows[-1]["cycle"]:
            # The DALY counter can hold the cycle number still for a few windows; the model
            # needs distinct cycles, so the later observation replaces the earlier one.
            rows.pop()
        row = dict(cycle=float(obs.cycle), ir=float(obs.ir_ohm), tavg=float(obs.tavg), tmax=float(obs.tmax))
        if with_time:
            row["ended_ms"] = int(obs.ended_ms)
        rows.append(row)
    return rows
