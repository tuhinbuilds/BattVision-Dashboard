"""
DALY Smart BMS (LiFePO4 4S 12 V 60 A) adapter.

The ESP32-S3 reads the DALY (over CAN in the hardware as built; the bus is named in
``bms.interface`` of shared/hardware.json) and forwards what it reads in the optional ``bms``
block of telemetry packet v1.1. This adapter only reports what arrived:
it is NOT_CONFIGURED until the first frame with real cell voltages, CONNECTED while frames
keep arriving, and LOST once none has arrived for ``bms_link_lost_seconds``. It never
fabricates BMS values and never sends commands to the BMS: the DALY is the only protection
authority.
"""
from __future__ import annotations

import threading
import time
from typing import Callable, Dict, List, Optional

from app.config import HARDWARE_DOCUMENT, settings
from app.hardware.base import BMSAdapter



def _daly_bus() -> str:
    """Bus the ESP32 reads the DALY on ("CAN" as built), from the sensor list in shared/hardware.json."""
    for sensor in HARDWARE_DOCUMENT.get("sensors", []):
        if sensor.get("id") == "DALY":
            return str(sensor.get("bus", "UART"))
    return "UART"

class DalySmartBMSAdapter(BMSAdapter):
    def __init__(self, monotonic: Callable[[], float] = time.monotonic) -> None:
        self._monotonic = monotonic
        self._lock = threading.Lock()
        self._last_frame_mono: Optional[float] = None
        self._last_frame_iso: Optional[str] = None
        self._last_block: Optional[Dict[str, object]] = None
        self.frames_received = 0

    def update(self, block: Optional[Dict[str, object]], received_at_iso: str) -> None:
        """Called for every accepted packet; only blocks with real cell voltages count."""
        if not block:
            return
        cells = block.get("cell_voltages")
        if not isinstance(cells, list) or not any(v is not None for v in cells):
            return
        with self._lock:
            self._last_frame_mono = self._monotonic()
            self._last_frame_iso = received_at_iso
            self._last_block = dict(block)
            self.frames_received += 1

    def frame_age_s(self) -> Optional[float]:
        with self._lock:
            if self._last_frame_mono is None:
                return None
            return round(self._monotonic() - self._last_frame_mono, 2)

    def state(self) -> str:
        age = self.frame_age_s()
        if age is None:
            return "NOT_CONFIGURED"
        if age > settings.thresholds.bms_link_lost_seconds:
            return "LOST"
        return "CONNECTED"

    def get_status(self) -> Dict[str, object]:
        state = self.state()
        with self._lock:
            block = dict(self._last_block) if self._last_block and state == "CONNECTED" else None
        return {
            "model": settings.hardware.bms_model,
            "interface": settings.hardware.bms_interface,
            "protocol": f"DALY {_daly_bus()}, read by the ESP32-S3 and forwarded in packet v1.1 'bms'",
            "connected": state == "CONNECTED",
            "status": state,
            "last_frame_at": self._last_frame_iso,
            "last_frame_age_s": self.frame_age_s(),
            "frames_received": self.frames_received,
            "latest": block,
            "independent_protection": settings.hardware.bms_protection_authority,
            "note": "The DALY BMS is the only protection authority; the dashboard only monitors.",
        }

    def read_group_voltages(self) -> Optional[List[Optional[float]]]:
        if self.state() != "CONNECTED":
            return None
        with self._lock:
            cells = (self._last_block or {}).get("cell_voltages")
        return list(cells) if isinstance(cells, list) else None
