"""One definition of "the pack is full", shared by the SoC anchor and the automatic capacity labels.

Full charge = pack voltage >= usage_tracking.label_full_pack_v (14.4 V) while the charger's current
has tapered below charger.taper_stop_current_a (0.25 A). The current is the raw canonical reading,
not dead-banded, so a 0.3 A taper current is still charging. Nothing here touches a protection
limit: these are recognition thresholds read from shared/hardware.json.
"""
from __future__ import annotations

from typing import Optional

from app.config import settings


def full_charge_reached(pack_voltage_v: Optional[float], current_a: Optional[float]) -> bool:
    if pack_voltage_v is None or current_a is None:
        return False
    return (pack_voltage_v >= settings.usage.label_full_pack_v
            and abs(current_a) < settings.charger.taper_stop_current_a)
