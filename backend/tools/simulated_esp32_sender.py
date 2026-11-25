#!/usr/bin/env python3
"""
Simulated ESP32-S3 Telemetry Sender for BattVision (PRD v4.0, 4S3P LiFePO4 pack).
Streams versioned v1.0 telemetry packets (explicitly tagged source="SIMULATION")
into the local Python Edge Backend to test the complete offline pipeline:

  SIMULATED ESP32 -> PYTHON BACKEND -> SQLITE -> WEBSOCKET -> REACT DASHBOARD

The simulated pack discharges into the resistive load bank. Topology, load resistance and
idle current are read from shared/hardware.json, the same file the backend and dashboard use.

Usage:
  backend/.venv/bin/python backend/tools/simulated_esp32_sender.py --count 30 --interval 1.0
"""
from __future__ import annotations

import argparse
import json
import math
import time
from datetime import datetime, timezone
from pathlib import Path

import httpx

HARDWARE_CONFIG_PATH = Path(__file__).resolve().parents[2] / "shared" / "hardware.json"
with HARDWARE_CONFIG_PATH.open("r", encoding="utf-8") as _handle:
    _HARDWARE = json.load(_handle)

SERIES_GROUPS = int(_HARDWARE["pack"]["series_count"])
PARALLEL_CELLS = int(_HARDWARE["pack"]["parallel_count"])
LOAD_RESISTANCE_OHM = float(_HARDWARE["load_bank"]["resistance_ohm"])
IDLE_CURRENT_A = float(_HARDWARE["load_bank"]["electronics_idle_current_a"])

# Illustrative simulation constants (not measured values)
CELL_INTERNAL_RESISTANCE_OHM = 0.030  # per cell, so 0.030 / P per series group
GROUP_OFFSETS_V = (0.004, -0.003, 0.005, -0.002)  # small group-to-group spread
# Flat LiFePO4 open-circuit curve: (SoC %, volts per cell)
_OCV_CURVE = ((0.0, 3.05), (10.0, 3.20), (90.0, 3.33), (100.0, 3.40))


def _cell_ocv(soc_pct: float) -> float:
    soc = max(0.0, min(100.0, soc_pct))
    for (s0, v0), (s1, v1) in zip(_OCV_CURVE, _OCV_CURVE[1:]):
        if soc <= s1:
            return v0 + (v1 - v0) * (soc - s0) / (s1 - s0)
    return _OCV_CURVE[-1][1]


def build_simulated_packet(seq: int, soc_pct: float, drop_temp3: bool = False) -> dict:
    """One load-bank discharge packet. cell_voltages = the series-group voltages G1..Gn."""
    phase = seq * 0.3
    group_r = CELL_INTERNAL_RESISTANCE_OHM / PARALLEL_CELLS
    pack_r = group_r * SERIES_GROUPS
    pack_ocv = SERIES_GROUPS * _cell_ocv(soc_pct)

    # Resistive load: I = V / R_load + idle electronics current, with V = OCV - I * R_pack
    loaded_v = (pack_ocv - IDLE_CURRENT_A * pack_r) / (1.0 + pack_r / LOAD_RESISTANCE_OHM)
    current_a = round(loaded_v / LOAD_RESISTANCE_OHM + IDLE_CURRENT_A + math.sin(phase) * 0.02, 2)

    # Positive current = discharge. Group voltages sum exactly to the reported pack voltage.
    group_base = loaded_v / SERIES_GROUPS
    cell_voltages = [
        round(group_base + GROUP_OFFSETS_V[idx % len(GROUP_OFFSETS_V)] + math.sin(phase + idx) * 0.001, 3)
        for idx in range(SERIES_GROUPS)
    ]
    pack_v = round(sum(cell_voltages), 3)
    power_w = round(pack_v * current_a, 2)

    slow = math.sin(phase * 0.2)
    return {
        "schema_version": "1.0",
        "device_id": "BV-ESP32-SIM-01",
        "sequence": seq,
        "timestamp": datetime.now(timezone.utc).isoformat(),
        "source": "SIMULATION",
        "pack_voltage": pack_v,
        "pack_current": current_a,
        "power": power_w,
        "state_of_charge": round(soc_pct, 2),
        "temperatures": {
            # T1 / T2 on the cells, T3 on the load-bank heatsink, T4 ambient
            "TEMP-01": round(28.6 + slow * 0.8, 1),
            "TEMP-02": round(30.4 + slow * 0.9, 1),
            "TEMP-03": None if drop_temp3 else round(55.0 + slow * 3.0, 1),
            "TEMP-04": round(26.0 + math.sin(phase * 0.05) * 0.3, 1),
        },
        "accelerometer": {
            "x": round(math.sin(phase * 2.5) * 0.02, 3),
            "y": round(math.cos(phase * 2.1) * 0.015, 3),
            "z": round(1.0 + math.sin(phase * 3.1) * 0.01, 3),
        },
        "gyroscope": {
            "x": round(math.sin(phase * 1.7) * 0.4, 2),
            "y": round(math.cos(phase * 1.5) * 0.3, 2),
            "z": round(math.sin(phase * 1.1) * 0.2, 2),
        },
        "cell_voltages": cell_voltages,
        "sensor_status": {
            "INA226": "SIMULATED",
            "ACS758-50B": "SIMULATED",
            "ADS1115": "SIMULATED",
            "TEMP-01": "SIMULATED",
            "TEMP-02": "SIMULATED",
            "TEMP-03": "UNAVAILABLE" if drop_temp3 else "SIMULATED",
            "TEMP-04": "SIMULATED",
            "MPU6050": "SIMULATED",
        },
        "validity": {
            "pack_voltage": True,
            "pack_current": True,
            "TEMP-03": not drop_temp3,
        },
        "error_flags": ["TEMP-03_MISSING_SIM"] if drop_temp3 else [],
    }


def main() -> None:
    parser = argparse.ArgumentParser(description="BattVision Simulated ESP32-S3 Telemetry Sender")
    parser.add_argument("--url", default="http://127.0.0.1:8000/api/v1/telemetry/ingest")
    parser.add_argument("--interval", type=float, default=1.0)
    parser.add_argument("--count", type=int, default=0, help="0 = run continuously")
    parser.add_argument("--start-seq", type=int, default=1)
    parser.add_argument("--drop-temp3", action="store_true", help="Simulate missing TEMP-03 (null)")
    args = parser.parse_args()

    seq = args.start_seq
    soc = 77.5
    sent = 0
    print(f"[BV-ESP32-SIM] Streaming SIMULATION packets to {args.url} every {args.interval}s")

    with httpx.Client(timeout=5.0) as client:
        while args.count == 0 or sent < args.count:
            pkt = build_simulated_packet(seq, soc, drop_temp3=args.drop_temp3)
            try:
                resp = client.post(args.url, json=pkt)
                resp.raise_for_status()
                body = resp.json()
                print(
                    f"[seq={seq}] V={pkt['pack_voltage']}V I={pkt['pack_current']}A "
                    f"P={pkt['power']}W -> accepted={body.get('accepted')} id={body.get('record_id')}"
                )
            except Exception as exc:
                print(f"[seq={seq}] POST failed: {exc}")

            seq += 1
            sent += 1
            soc = max(15.0, soc - 0.03)
            if args.count == 0 or sent < args.count:
                time.sleep(args.interval)


if __name__ == "__main__":
    main()
