"""
Backend clock with an optional offset.

The Raspberry Pi has no real-time clock and, on its own hotspot, no internet time: after a
reboot its clock can be far off. The dashboard sends the browser's time on connect
(POST /api/v1/time/sync). When the difference is larger than the configured threshold the
offset is stored here and applied to every ``received_at`` stamp. The system clock itself is
never changed. The hardware fix is a DS3231 RTC module.

The offset lives in memory only: after a reboot the old offset would be wrong again, so the
dashboard re-syncs on every connect.
"""
from __future__ import annotations

import threading
import time
from dataclasses import dataclass
from datetime import datetime, timezone
from typing import Callable, Optional

# Device or browser times before this are treated as "no clock" (e.g. an ESP32 at 1970).
MIN_PLAUSIBLE_TIME = datetime(2020, 1, 1, tzinfo=timezone.utc)


@dataclass
class TimeSyncState:
    offset_ms: int
    applied: bool
    synced_at: Optional[str]
    last_difference_ms: Optional[int]


class BackendClock:
    def __init__(self, wall_clock: Callable[[], float] = time.time) -> None:
        self._wall_clock = wall_clock
        self._lock = threading.Lock()
        self._offset_ms = 0
        self._applied = False
        self._synced_at: Optional[str] = None
        self._last_difference_ms: Optional[int] = None

    def raw_now_ms(self) -> int:
        return int(self._wall_clock() * 1000)

    def now_ms(self) -> int:
        with self._lock:
            return self.raw_now_ms() + self._offset_ms

    def now(self) -> datetime:
        return datetime.fromtimestamp(self.now_ms() / 1000.0, tz=timezone.utc)

    def sync(self, client_epoch_ms: int, threshold_seconds: float) -> TimeSyncState:
        """Compares the browser's time with the Pi's raw clock and stores an offset if needed."""
        raw = self.raw_now_ms()
        difference = int(client_epoch_ms) - raw
        with self._lock:
            self._last_difference_ms = difference
            if abs(difference) > threshold_seconds * 1000:
                self._offset_ms = difference
                self._applied = True
            else:
                self._offset_ms = 0
                self._applied = False
            self._synced_at = datetime.fromtimestamp(
                (raw + self._offset_ms) / 1000.0, tz=timezone.utc
            ).isoformat()
            return self.state_unlocked()

    def state(self) -> TimeSyncState:
        with self._lock:
            return self.state_unlocked()

    def state_unlocked(self) -> TimeSyncState:
        return TimeSyncState(
            offset_ms=self._offset_ms,
            applied=self._applied,
            synced_at=self._synced_at,
            last_difference_ms=self._last_difference_ms,
        )

    def reset(self) -> None:
        with self._lock:
            self._offset_ms = 0
            self._applied = False
            self._synced_at = None
            self._last_difference_ms = None


def to_utc(value: datetime) -> datetime:
    """Naive datetimes are taken to be UTC; aware ones are converted to UTC."""
    if value.tzinfo is None:
        return value.replace(tzinfo=timezone.utc)
    return value.astimezone(timezone.utc)


def parse_iso_utc(value: str) -> datetime:
    """Parses ISO-8601 (with or without 'Z' / offset) into an aware UTC datetime."""
    return to_utc(datetime.fromisoformat(value.strip().replace("Z", "+00:00")))


def epoch_ms(value: datetime) -> int:
    return int(to_utc(value).timestamp() * 1000)


def iso_from_ms(value_ms: int) -> str:
    return datetime.fromtimestamp(value_ms / 1000.0, tz=timezone.utc).isoformat()


def parse_time_param(value: Optional[str]) -> Optional[int]:
    """Query parameter: epoch milliseconds or an ISO-8601 string. Returns epoch ms."""
    if value is None or value.strip() == "":
        return None
    raw = value.strip()
    try:
        number = float(raw)
    except ValueError:
        return epoch_ms(parse_iso_utc(raw))
    # Accept epoch seconds as well as milliseconds.
    return int(number * 1000) if number < 1e11 else int(number)


backend_clock = BackendClock()
