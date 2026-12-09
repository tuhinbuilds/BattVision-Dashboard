"""
Fake ESP32-S3 on a pseudo-terminal, for testing the serial bridge without hardware.

It opens a pty pair, prints the device path to use as BV_SERIAL_PORT, and writes one
newline-delimited JSON telemetry packet (schema 1.1, no timestamp, uptime_ms instead) per
interval. The fake follows shared/hardware.json. With the hardware as built (DALY over CAN + MPU6050,
no INA226 / ADS1115 / ACS758 / DS18B20, no load switching) its packets have the shape of
firmware bv-can-imu-1.2: every pack value is the DALY's (0.1 V / 0.1 A steps), the four
temperatures are the DALY NTC probes, the gyroscope and the ACS758 current are null,
vibration RMS / peak are in adc_channels, and sensor_status marks the missing sensors
NOT_FITTED. With those parts marked fitted it behaves like the earlier design (INA226 values,
load-bank heatsink on a LOAD_HEATSINK probe, load switching).

It also reads the bridge's commands like the firmware does:
  "LOAD ON <id>" -> no load switching fitted: refused with NO_LOAD_HARDWARE (as firmware 1.2).
                    Fitted: load bank on (I = V / 2.5 ohm + 0.3 A), acked; refused like the
                    firmware when a failsafe would cut it at once (NO_HEARTBEAT, PACK_CUTOFF, ...)
  "LOAD OFF"     -> load bank off, acked
  "HB"           -> heartbeat
  "STATUS"       -> status line ({"type":"status",...}), also sent once at start

Load failsafes as in the firmware (lib/bv_core/load_safety), checked after each packet and
announced with {"type":"event","event":"LOAD_FORCED_OFF","reason":...,"cutoff":...}:
HEARTBEAT_TIMEOUT (no HB for 10 s), GROUP_CUTOFF (a DALY group < 2.5 V), PACK_CUTOFF (pack < 10 V).
The bms block carries the same fields as firmware 1.2 (pack_voltage, current, state, ...).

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
FIRMWARE_VERSION = "fake-1.2.0"
# Same limits as firmware/esp32/include/board_config.h (firmware.load_failsafe).
PACK_CUTOFF_V = settings.battery.pack_cutoff_voltage_v
GROUP_CUTOFF_V = settings.battery.cell_cutoff_voltage_v
HEATSINK_CUT_C = 85.0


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
    daly_native: bool = False
    accel: float = 1.0
    sequence: int = 0
    load_on: bool = False
    load_id: Optional[str] = None
    last_heartbeat: float = field(default_factory=time.monotonic)
    started: float = field(default_factory=time.monotonic)
    with_bms: bool = True
    outbox: List[str] = field(default_factory=list)

    last_pack_v: Optional[float] = None
    last_groups: List[float] = field(default_factory=list)

    @staticmethod
    def as_built() -> bool:
        """True when the pack values come from the DALY (no INA226): the bv-can-imu-1.2 shape."""
        return settings.hardware.pack_source == "DALY"

    def status_line(self, event: str) -> str:
        """A status line with fake values. For the earlier design it has the shape of the in-repo
        firmware's line (packet.cpp serializeStatus). The status line of bv-can-imu-1.2 is not
        documented here, so the as-built one carries only what shared/hardware.json states."""
        if self.as_built():
            return json.dumps({
                "type": "status", "event": event, "device_id": self.device_id, "firmware": FIRMWARE_VERSION,
                "uptime_ms": int((time.monotonic() - self.started) * 1000),
                "i2c": {"found": ["0x68"], "count": 1, "MPU6050_0x68": True},
                "daly": {"bus": "CAN", "bitrate_kbps": 250, "valid_frames": self.sequence * 9},
                "load_hardware": settings.hardware.load_bank_fitted, "fake": True,
            })
        roms = ["28FA4E00000000F1", "28FA4E00000000F2", "28FA4E00000000F3", "28FA4E00000000F4"]
        return json.dumps({
            "type": "status", "event": event, "device_id": self.device_id, "firmware": FIRMWARE_VERSION,
            "uptime_ms": int((time.monotonic() - self.started) * 1000),
            "i2c": {"found": ["0x40", "0x48", "0x68"], "count": 3,
                    "INA226_0x40": True, "ADS1115_0x48": True, "MPU6050_0x68": True},
            "ds18b20": {"count": 4, "found": roms, "allow_discovery_order": True,
                        "roles": {f"T{k + 1}": {"key": f"TEMP-0{k + 1}", "rom": rom, "source": "DISCOVERY_ORDER",
                                                "present": True} for k, rom in enumerate(roms)}},
            "ina226": {"shunt_ohm": 0.002, "full_scale_a": 40.96, "range_a": 20.0, "current_lsb_a": 0.0006104,
                       "cal_register": 4194, "warning": None},
            "acs758_zero": {"status": "CALIBRATED", "zero_v": 2.5, "mean_v": 2.5, "spread_v": 0.004,
                            "samples": 32, "ina226_current_a": 0.0},
            "daly": {"baud": 9600, "valid_frames": self.sequence * 9, "checksum_errors": 0, "header_errors": 0,
                     "dropped_partials": 0, "timeouts": 0, "unexpected": 0, "scaling_verified": False},
            "gpio_provisional": True, "fake": True,
        })

    def heartbeat_lost(self) -> bool:
        return time.monotonic() - self.last_heartbeat >= HEARTBEAT_TIMEOUT_S

    def cut_reason(self) -> Optional[str]:
        """First failsafe that requires the load off (firmware order), or None."""
        if self.heartbeat_lost():
            return "HEARTBEAT_TIMEOUT"
        if self.with_bms and any(g - 0.001 < GROUP_CUTOFF_V for g in self.last_groups):
            return "GROUP_CUTOFF"
        if self.last_pack_v is not None and self.last_pack_v < PACK_CUTOFF_V:
            return "PACK_CUTOFF"
        return None

    def handle_command(self, line: str) -> None:
        parts = line.strip().split()
        if not parts:
            return
        if parts[0] == "HB":
            self.last_heartbeat = time.monotonic()
        elif parts[0] == "STATUS":
            self.outbox.append(self.status_line("REQUEST"))
        elif parts[:2] == ["LOAD", "ON"]:
            load_id = parts[2] if len(parts) > 2 else None
            if not settings.hardware.load_bank_fitted:
                # firmware bv-can-imu-1.2: there is nothing to switch
                self.outbox.append(json.dumps({"type": "ack", "cmd": "LOAD_ON", "ok": False,
                                               "reason": "NO_LOAD_HARDWARE", "id": load_id}))
                return
            refusal = "NO_HEARTBEAT" if self.heartbeat_lost() else self.cut_reason()
            if refusal is not None:
                self.outbox.append(json.dumps({"type": "ack", "cmd": "LOAD_ON", "id": load_id, "ok": False,
                                               "reason": refusal}))
                return
            self.load_on = True
            self.load_id = load_id
            self.outbox.append(json.dumps({"type": "ack", "cmd": "LOAD_ON", "id": self.load_id, "ok": True}))
        elif parts[:2] == ["LOAD", "OFF"]:
            self.load_on = False
            self.outbox.append(json.dumps({"type": "ack", "cmd": "LOAD_OFF", "id": self.load_id, "ok": True}))
            self.load_id = None

    def force_off(self, reason: str) -> None:
        self.load_on = False
        self.outbox.append(json.dumps({"type": "event", "event": "LOAD_FORCED_OFF", "id": self.load_id,
                                       "reason": reason, "cutoff": reason in ("GROUP_CUTOFF", "PACK_CUTOFF")}))
        self.load_id = None

    def packet(self, dt_s: float) -> dict:
        # The firmware checks its failsafes every loop: a lost heartbeat has cut the load before
        # the next packet. Reading-based cut-offs are checked after the packet (they need it).
        if self.load_on and self.heartbeat_lost():
            self.force_off("HEARTBEAT_TIMEOUT")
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
        self.last_pack_v, self.last_groups = pack_v, groups
        hw = settings.hardware
        as_built = self.as_built()
        # A probe on the load heatsink warms up with the load; every other probe sits in the pack.
        pack_temps = [28.5, 28.9, 28.7, 25.8]
        temperatures = {}
        for k, (key, role) in enumerate(settings.thresholds.probe_roles.items()):
            if role == "LOAD_HEATSINK":
                temperatures[key] = 26.0 + (35.0 if self.load_on else 0.0)
            else:
                temperatures[key] = pack_temps[k % len(pack_temps)]
        if as_built:
            # The DALY reports the pack in 0.1 V / 0.1 A steps and the cells in mV.
            groups = [round(g, 3) for g in groups]
            reported_v, reported_i = round(pack_v, 1), round(current, 1)
        else:
            reported_v, reported_i = pack_v, round(current, 3)
        # `current` is the discharge magnitude. On the wire it is canonical (+ = charge,
        # - = discharge), which is also the DALY's native sign (firmware bv-can-imu-1.2).
        wire_i = -reported_i
        wire_bms_i = -round(current, 1)
        status_keys = hw.sensor_status_keys
        sensor_status = {status_keys[s]: ("OK" if hw.sensor_fitted(s) else "NOT_FITTED") for s in status_keys}
        pkt = {
            "schema_version": "1.1",
            "device_id": self.device_id,
            "sequence": self.sequence,
            "source": self.source,
            # --daly-native mimics firmware 1.2 exactly (no metadata: the device contract applies);
            # otherwise the packet declares its convention, as firmware 1.3 does.
            **({} if self.daly_native else {"current_convention": "POSITIVE_CHARGE_NEGATIVE_DISCHARGE"}),
            "uptime_ms": int((time.monotonic() - self.started) * 1000),
            "pack_voltage": reported_v,
            "pack_current": wire_i,
            "power": round(reported_v * wire_i, 2),
            "state_of_charge": None,
            "temperatures": temperatures,
            "accelerometer": {"x": 0.002, "y": -0.001, "z": 1.0},
            # bv-can-imu-1.2 reads the accelerometer only
            "gyroscope": {"x": None, "y": None, "z": None} if as_built else {"x": 0.05, "y": -0.03, "z": 0.02},
            "group_voltages": groups,
            "cell_voltages": groups,
            "current_acs758": round(current + 0.05, 2) if hw.sensor_fitted("ACS758-50B") else None,
            "load_on": self.load_on,
            **({"adc_channels": {"VIB_RMS_G": 0.004, "VIB_PEAK_G": 0.012}} if as_built else {}),
            "bms": {
                # as built, the group voltages ARE the DALY cells; with ADS1115 taps they differ a little
                "cell_voltages": ([g if as_built else round(g - 0.001, 3) for g in groups]) if self.with_bms else None,
                "soc": round(self.soc_pct, 1) if self.with_bms else None,
                "chg_mos": True if self.with_bms else None,
                "dsg_mos": True if self.with_bms else None,
                "protection_flags": [],
                "cycles": 12 if self.with_bms else None,
                "ntc": (list(temperatures.values()) if as_built else [27.0, 27.4]) if self.with_bms else None,
                "pack_voltage": round(pack_v, 1) if self.with_bms else None,
                "current": wire_bms_i if self.with_bms else None,
                "remaining_capacity_ah": round(self.soc_pct / 100.0 * settings.battery.pack_nominal_capacity_ah, 3)
                if self.with_bms else None,
                "state": ("DISCHARGE" if self.load_on else "IDLE") if self.with_bms else None,
                "balancing": [False] * series if self.with_bms else [None] * series,
                "temp_max": (max(temperatures.values()) if as_built else 27.0) if self.with_bms else None,
                "temp_min": (min(temperatures.values()) if as_built else 27.0) if self.with_bms else None,
                "fault_code": 0 if self.with_bms else None,
            },
            "sensor_status": sensor_status,
            "error_flags": [],
        }
        # Firmware order: the packet goes out, then the failsafes run (event after the packet).
        reason = self.cut_reason() if self.load_on else None
        if reason is not None:
            self.force_off(reason)
        return pkt


def run(master_fd: int, device: FakeEsp32, interval: float, count: int = 0) -> None:
    device.outbox.append(device.status_line("BOOT"))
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
    parser.add_argument("--daly-native", action="store_true", help="act as firmware bv-can-imu-1.2: device bv-esp32s3-can-01, no current_convention field")
    parser.add_argument("--no-bms", action="store_true", help="send no DALY data (BMS link lost)")
    args = parser.parse_args()

    master_fd, slave_fd = os.openpty()
    path = os.ttyname(slave_fd)
    print(f"Fake ESP32 ready. Start the backend with:  BV_SERIAL_PORT={path} python -m app", flush=True)
    device = FakeEsp32(
        soc_pct=args.soc,
        source=args.source,
        device_id="bv-esp32s3-can-01" if args.daly_native else "BV-ESP32S3-FAKE",
        daly_native=args.daly_native,
        accel=args.accel,
        with_bms=not args.no_bms,
    )
    try:
        run(master_fd, device, args.interval, args.count)
    except KeyboardInterrupt:
        pass
    finally:
        os.close(master_fd)
        os.close(slave_fd)


if __name__ == "__main__":
    main()
