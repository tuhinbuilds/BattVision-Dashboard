"""
Fake ESP32-S3 on a pseudo-terminal, for testing the serial bridge without hardware.

It opens a pty pair, prints the device path to use as BV_SERIAL_PORT, and writes one
newline-delimited JSON telemetry packet (schema 1.1, no timestamp, uptime_ms instead) per
interval. It also reads the bridge's commands like the firmware does:
  "LOAD ON <id>" -> load bank on (I = V / 2.5 ohm + 0.3 A), acked
  "LOAD OFF"     -> load bank off, acked
  "HB"           -> heartbeat; with no heartbeat for 10 s the load switches off

Packets are labelled source "SIMULATION" by default so the dashboard shows them as simulated.
Use --source SERIAL_HARDWARE only to mimic the real firmware byte for byte in a test.

    cd backend
    python -m tools.fake_serial_esp32 --accel 60
    # in another terminal:  BV_SERIAL_PORT=<printed path> python -m app
"""
from __future__ import annotations

import argparse
import json
import os
import select
import sys
import time
from dataclasses import dataclass, field
from pathlib import Path
from typing import List, Optional

BACKEND_DIR = Path(__file__).resolve().parents[1]
if str(BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(BACKEND_DIR))

from app.config import settings  # noqa: E402

HEARTBEAT_TIMEOUT_S = 10.0


def cell_ocv(soc_pct: float) -> float:
    table = [(0, 2.5), (5, 2.95), (10, 3.15), (20, 3.22), (50, 3.28), (90, 3.33), (99, 3.38), (100, 3.42)]
    s = max(0.0, min(100.0, soc_pct))
    for (s0, v0), (s1, v1) in zip(table, table[1:]):
        if s <= s1:
            return v0 + (s - s0) / (s1 - s0) * (v1 - v0)
    return table[-1][1]


@dataclass
class FakeEsp32:
    soc_pct: float = 95.0
    source: str = "SIMULATION"
    device_id: str = "BV-ESP32S3-FAKE"
    accel: float = 1.0
    sequence: int = 0
    load_on: bool = False
    load_id: Optional[str] = None
    last_heartbeat: float = field(default_factory=time.monotonic)
    started: float = field(default_factory=time.monotonic)
    with_bms: bool = True
    outbox: List[str] = field(default_factory=list)

    def handle_command(self, line: str) -> None:
        parts = line.strip().split()
        if not parts:
            return
        if parts[0] == "HB":
            self.last_heartbeat = time.monotonic()
        elif parts[:2] == ["LOAD", "ON"]:
            self.load_on = True
            self.load_id = parts[2] if len(parts) > 2 else None
            self.last_heartbeat = time.monotonic()
            self.outbox.append(json.dumps({"type": "ack", "cmd": "LOAD_ON", "id": self.load_id, "ok": True}))
        elif parts[:2] == ["LOAD", "OFF"]:
            self.load_on = False
            self.outbox.append(json.dumps({"type": "ack", "cmd": "LOAD_OFF", "id": self.load_id, "ok": True}))
            self.load_id = None

    def packet(self, dt_s: float) -> dict:
        if self.load_on and time.monotonic() - self.last_heartbeat > HEARTBEAT_TIMEOUT_S:
            self.load_on = False  # firmware behaviour: no Pi heartbeat -> load off
        series = settings.battery.series_groups
        r_group = 0.014
        idle = 0.3
        ocv = cell_ocv(self.soc_pct)
        offsets = [0.002, -0.001, 0.0, -0.001][:series] + [0.0] * max(0, series - 4)
        if self.load_on:
            emf = sum(ocv + o for o in offsets)
            v = (emf - idle * r_group * series) / (1 + r_group * series / settings.hardware.load_bank_resistance_ohm)
            current = v / settings.hardware.load_bank_resistance_ohm + idle
        else:
            current = idle
        groups = [round(ocv + o - current * r_group, 4) for o in offsets]
        pack_v = round(sum(groups), 3)
        self.soc_pct = max(0.0, self.soc_pct - current * dt_s * self.accel / 3600.0 / settings.battery.pack_nominal_capacity_ah * 100.0)
        self.sequence += 1
        heatsink = 26.0 + (35.0 if self.load_on else 0.0)
        pkt = {
            "schema_version": "1.1",
            "device_id": self.device_id,
            "sequence": self.sequence,
            "source": self.source,
            "uptime_ms": int((time.monotonic() - self.started) * 1000),
            "pack_voltage": pack_v,
            "pack_current": round(current, 3),
            "power": round(pack_v * current, 2),
            "state_of_charge": None,
            "temperatures": {"TEMP-01": 28.5, "TEMP-02": 28.9, "TEMP-03": heatsink, "TEMP-04": 25.8},
            "accelerometer": {"x": 0.002, "y": -0.001, "z": 1.0},
            "gyroscope": {"x": 0.05, "y": -0.03, "z": 0.02},
            "group_voltages": groups,
            "cell_voltages": groups,
            "current_acs758": round(current + 0.05, 2),
            "load_on": self.load_on,
            "bms": {
                "cell_voltages": [round(g - 0.001, 3) for g in groups] if self.with_bms else None,
                "soc": round(self.soc_pct, 1) if self.with_bms else None,
                "chg_mos": True if self.with_bms else None,
                "dsg_mos": True if self.with_bms else None,
                "protection_flags": [],
                "cycles": 12 if self.with_bms else None,
                "ntc": [27.0, 27.4] if self.with_bms else None,
            },
            "error_flags": [],
        }
        return pkt


def run(master_fd: int, device: FakeEsp32, interval: float, count: int = 0) -> None:
    buffer = b""
    sent = 0
    last = time.monotonic()
    next_at = last
    while count == 0 or sent < count:
        timeout = max(0.0, next_at - time.monotonic())
        readable, _, _ = select.select([master_fd], [], [], timeout)
        if readable:
            try:
                chunk = os.read(master_fd, 1024)
            except OSError:
                return
            buffer += chunk
            while b"\n" in buffer:
                line, buffer = buffer.split(b"\n", 1)
                device.handle_command(line.decode("ascii", errors="replace"))
        while device.outbox:
            os.write(master_fd, (device.outbox.pop(0) + "\n").encode())
        now = time.monotonic()
        if now >= next_at:
            pkt = device.packet(now - last)
            last = now
            os.write(master_fd, (json.dumps(pkt) + "\n").encode())
            sent += 1
            next_at = now + interval


def main() -> None:
    parser = argparse.ArgumentParser(description="Fake ESP32-S3 on a pty (packet schema 1.1)")
    parser.add_argument("--interval", type=float, default=1.0)
    parser.add_argument("--count", type=int, default=0, help="0 = run until stopped")
    parser.add_argument("--soc", type=float, default=95.0, help="starting state of charge")
    parser.add_argument("--accel", type=float, default=1.0, help="discharge time acceleration")
    parser.add_argument("--source", default="SIMULATION", choices=["SIMULATION", "SERIAL_HARDWARE"])
    parser.add_argument("--no-bms", action="store_true", help="send no DALY data (BMS link lost)")
    args = parser.parse_args()

    master_fd, slave_fd = os.openpty()
    path = os.ttyname(slave_fd)
    print(f"Fake ESP32 ready. Start the backend with:  BV_SERIAL_PORT={path} python -m app", flush=True)
    device = FakeEsp32(soc_pct=args.soc, source=args.source, accel=args.accel, with_bms=not args.no_bms)
    try:
        run(master_fd, device, args.interval, args.count)
    except KeyboardInterrupt:
        pass
    finally:
        os.close(master_fd)
        os.close(slave_fd)


if __name__ == "__main__":
    main()
