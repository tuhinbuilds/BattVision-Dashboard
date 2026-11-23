"""
ESP32 -> Pi link health.

States (``esp32_link``):
  CONNECTED     a telemetry frame arrived within ``pi_link_lost_seconds`` (10 s)
  NO_DATA       the transport is up (or HTTP ingest is in use) but no recent frame
  DISCONNECTED  a serial port is configured but it is not open (cable pulled, wrong port)
"Pi link lost" means no frame for longer than ``pi_link_lost_seconds``.
"""
from __future__ import annotations

import threading
import time
from collections import deque
from typing import Callable, Deque, Dict, Optional

from app.config import settings

FRAME_RATE_WINDOW_S = 10.0


class LinkMonitor:
    def __init__(self, monotonic: Callable[[], float] = time.monotonic) -> None:
        self._monotonic = monotonic
        self._lock = threading.Lock()
        self.serial_port: Optional[str] = None  # set when the serial bridge is configured
        self.port_open: bool = False
        self._frame_times: Deque[float] = deque(maxlen=512)
        self._last_frame: Optional[float] = None
        self._last_channel: Optional[str] = None
        self.frames_total = 0
        self.bad_frames = 0

    def note_frame(self, channel: str) -> None:
        now = self._monotonic()
        with self._lock:
            self._frame_times.append(now)
            self._last_frame = now
            self._last_channel = channel
            self.frames_total += 1

    def note_bad_frame(self) -> None:
        with self._lock:
            self.bad_frames += 1

    def set_port_open(self, is_open: bool) -> None:
        with self._lock:
            self.port_open = is_open

    def last_frame_age_s(self) -> Optional[float]:
        with self._lock:
            if self._last_frame is None:
                return None
            return round(self._monotonic() - self._last_frame, 2)

    def frames_per_s(self) -> float:
        now = self._monotonic()
        with self._lock:
            recent = [t for t in self._frame_times if now - t <= FRAME_RATE_WINDOW_S]
        return round(len(recent) / FRAME_RATE_WINDOW_S, 2)

    def state(self) -> str:
        age = self.last_frame_age_s()
        lost_after = settings.thresholds.pi_link_lost_seconds
        if age is not None and age <= lost_after:
            return "CONNECTED"  # a recent frame on any channel (serial bridge or HTTP)
        if self.serial_port and not self.port_open:
            return "DISCONNECTED"
        return "NO_DATA"

    def pi_link_lost(self) -> bool:
        return self.state() != "CONNECTED"

    def status(self) -> Dict[str, object]:
        state = self.state()
        return {
            "esp32_link": state,
            "transport": "SERIAL" if self.serial_port else "HTTP",
            "serial_port": self.serial_port,
            "port_open": self.port_open if self.serial_port else None,
            "last_frame_age_s": self.last_frame_age_s(),
            "last_channel": self._last_channel,
            "frames_per_s": self.frames_per_s(),
            "frames_total": self.frames_total,
            "bad_frames": self.bad_frames,
            "pi_link_lost": state != "CONNECTED",
            "pi_link_lost_after_s": settings.thresholds.pi_link_lost_seconds,
        }
