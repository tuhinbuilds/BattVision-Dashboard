#!/usr/bin/env python3
"""Check that firmware/esp32/include/board_config.h mirrors shared/hardware.json, and print the
pinout table used in docs/integration/BENCH_BRINGUP.md.

    python3 firmware/esp32/tools/check_config.py            # check, exit 1 on any mismatch
    python3 firmware/esp32/tools/check_config.py --pinout   # also print the pinout (markdown)

No third-party packages; reads the header with a regular expression (constexpr scalars only).
"""
from __future__ import annotations

import argparse
import json
import re
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[3]
HEADER = ROOT / "firmware/esp32/include/board_config.h"
HARDWARE = ROOT / "shared/hardware.json"

CONSTEXPR = re.compile(r"constexpr\s+[\w:]+\s+(k\w+)\s*=\s*([^;]+);")


def header_values() -> dict:
    values = {}
    for name, expr in CONSTEXPR.findall(HEADER.read_text()):
        expr = expr.strip()
        if expr.startswith('"'):
            values[name] = expr.strip('"')
            continue
        expr = expr.replace("f", "") if re.fullmatch(r"[-+0-9.eE]+f", expr) else expr
        if expr in ("true", "false"):
            values[name] = expr == "true"
            continue
        try:  # simple arithmetic of earlier constants, e.g. kSeriesCount * kCellCutoffVoltageV
            values[name] = eval(re.sub(r"(\d)f\b", r"\1", expr), {"__builtins__": {}}, dict(values))  # noqa: S307
        except Exception:  # noqa: BLE001 - arrays and casts are not compared
            pass
    return values


def expectations(hw: dict) -> list:
    gpio = hw["controller"]["gpio"]
    fw = hw["firmware"]
    cell = hw["pack"]["cell"]
    addr = {s["id"]: s["address"] for s in hw["sensors"]}
    thresholds = hw["thresholds"]
    rows = [
        ("kSeriesCount", hw["pack"]["series_count"]),
        ("kParallelCount", hw["pack"]["parallel_count"]),
        ("kCellCutoffVoltageV", cell["cutoff_voltage_v"]),
        ("kI2cSdaPin", gpio["i2c_sda"]),
        ("kI2cSclPin", gpio["i2c_scl"]),
        ("kOneWirePin", gpio["onewire"]),
        ("kLoadMosfetPin", gpio["load_mosfet_gate"]),
        ("kBuzzerPin", gpio["buzzer"]),
        ("kWs2812Pin", gpio["ws2812b"]),
        ("kDalyUartTxPin", gpio["daly_uart_tx"]),
        ("kDalyUartRxPin", gpio["daly_uart_rx"]),
        ("kPiUartTxPin", gpio["pi_uart_tx"]),
        ("kPiUartRxPin", gpio["pi_uart_rx"]),
        ("kIna226Address", int(addr["INA226"], 16)),
        ("kAds1115Address", int(addr["ADS1115"], 16)),
        ("kMpu6050Address", int(addr["MPU6050"], 16)),
        ("kPiSerialBaud", hw["esp32_pi_link"]["baud"]),
        ("kDalyBaud", fw["daly_uart"]["baud"]),
        ("kDalyHostAddress", int(fw["daly_uart"]["host_address"], 16)),
        ("kDalyReplyAddress", int(fw["daly_uart"]["reply_address"], 16)),
        ("kDalyRequestGapMs", fw["daly_uart"]["request_gap_ms"]),
        ("kDalyReplyTimeoutMs", fw["daly_uart"]["reply_timeout_ms"]),
        ("kDalyInterByteTimeoutMs", fw["daly_uart"]["inter_byte_timeout_ms"]),
        ("kBmsStaleMs", hw["timeouts"]["bms_link_lost_seconds"] * 1000),
        ("kPiHeartbeatTimeoutMs", fw["load_failsafe"]["pi_link_lost_s"] * 1000),
        ("kIna226ShuntOhms", fw["ina226"]["shunt_ohm"]),
        ("kIna226MinRequiredRangeA", fw["ina226"]["min_required_range_a"]),
        ("kIna226CurrentSign", fw["ina226"]["current_sign"]),
        ("kAcs758SupplyV", fw["acs758"]["supply_v"]),
        ("kAcs758ZeroOffsetV", fw["acs758"]["nominal_zero_v"]),
        ("kAcs758SensitivityVPerA", fw["acs758"]["sensitivity_v_per_a"]),
        ("kAcs758CurrentSign", fw["acs758"]["current_sign"]),
        ("kAcs758ZeroCalSamples", fw["acs758"]["zero_cal_samples"]),
        ("kAcs758ZeroCalMaxInaCurrentA", fw["acs758"]["zero_cal_max_ina_current_a"]),
        ("kAcs758ZeroToleranceV", fw["acs758"]["zero_cal_tolerance_v"]),
        ("kAcs758ZeroMaxSpreadV", fw["acs758"]["zero_cal_max_spread_v"]),
        ("kTempAllowDiscoveryOrder", fw["ds18b20_roms"]["allow_discovery_order"]),
        ("kLoadCutPackVoltageV", fw["load_failsafe"]["pack_cutoff_v"]),
        ("kLoadCutGroupVoltageV", fw["load_failsafe"]["group_cutoff_v"]),
        ("kLoadCutHeatsinkC", fw["load_failsafe"]["heatsink_cut_c"]),
        ("kLoadCutHeatsinkMissingMs", fw["load_failsafe"]["heatsink_probe_missing_cut_s"] * 1000),
        ("kStatusIntervalMs", fw["status_interval_s"] * 1000),
        ("kCellOverVoltageWarnV", thresholds["cell_over_voltage_v"]["warning"]),
        ("kCellOverVoltageCritV", thresholds["cell_over_voltage_v"]["critical"]),
        ("kCellUnderVoltageWarnV", thresholds["cell_under_voltage_v"]["warning"]),
        ("kCellUnderVoltageCritV", thresholds["cell_under_voltage_v"]["critical"]),
        ("kCellImbalanceWarnMv", thresholds["cell_imbalance_mv"]["warning"]),
        ("kCellImbalanceCritMv", thresholds["cell_imbalance_mv"]["critical"]),
        ("kDischargeOverCurrentWarnA", thresholds["discharge_over_current_a"]["warning"]),
        ("kDischargeOverCurrentCritA", thresholds["discharge_over_current_a"]["critical"]),
        ("kChargeOverCurrentWarnA", thresholds["charge_over_current_a"]["warning"]),
        ("kChargeOverCurrentCritA", thresholds["charge_over_current_a"]["critical"]),
        ("kCellOverTempWarnC", thresholds["cell_over_temperature_c"]["warning"]),
        ("kCellOverTempCritC", thresholds["cell_over_temperature_c"]["critical"]),
        ("kHeatsinkOverTempWarnC", thresholds["heatsink_over_temperature_c"]["warning"]),
        ("kHeatsinkOverTempCritC", thresholds["heatsink_over_temperature_c"]["critical"]),
    ]
    # Derived consistency inside hardware.json itself.
    rows.append(("(json) load_failsafe.pack_cutoff_v = series x cell cut-off",
                 hw["pack"]["series_count"] * cell["cutoff_voltage_v"]))
    rows.append(("(json) load_failsafe.heatsink_cut_c = heatsink critical",
                 thresholds["heatsink_over_temperature_c"]["critical"]))
    return rows


def check(hw: dict, header: dict) -> list:
    problems = []
    for name, want in expectations(hw):
        if name.startswith("(json) load_failsafe.pack_cutoff_v"):
            have = hw["firmware"]["load_failsafe"]["pack_cutoff_v"]
        elif name.startswith("(json) load_failsafe.heatsink_cut_c"):
            have = hw["firmware"]["load_failsafe"]["heatsink_cut_c"]
        else:
            if name not in header:
                problems.append(f"{name}: not found in board_config.h")
                continue
            have = header[name]
        if isinstance(want, bool) or isinstance(have, bool):
            ok = bool(want) == bool(have)
        else:
            ok = abs(float(have) - float(want)) <= 1e-6 * max(1.0, abs(float(want)))
        if not ok:
            problems.append(f"{name}: board_config.h has {have!r}, shared/hardware.json has {want!r}")
    # DS18B20 ROMs: all null in the JSON <-> all-zero rows in the header.
    roms = hw["firmware"]["ds18b20_roms"]
    pinned = [k for k in ("T1", "T2", "T3", "T4") if roms.get(k)]
    header_rows = re.findall(r"\{\s*((?:0x[0-9A-Fa-f]+|0)(?:\s*,\s*(?:0x[0-9A-Fa-f]+|0)){7})\s*\}", HEADER.read_text())
    header_pinned = [i for i, row in enumerate(header_rows[:4]) if any(int(x, 0) for x in row.split(","))]
    if len(pinned) != len(header_pinned):
        problems.append(f"DS18B20 ROMs: {len(pinned)} pinned in hardware.json, {len(header_pinned)} in board_config.h")
    return problems


def pinout(hw: dict) -> str:
    gpio = hw["controller"]["gpio"]
    fw = hw["firmware"]
    rows = [
        ("I²C SDA", gpio["i2c_sda"], "INA226 0x40, ADS1115 0x48, MPU6050 0x68 (3.3 V, pull-ups on the modules)"),
        ("I²C SCL", gpio["i2c_scl"], "same bus, 100 kHz"),
        ("1-Wire", gpio["onewire"], "4 × DS18B20 (T1, T2 cells · T3 load heatsink · T4 ambient), 4.7 kΩ pull-up to 3.3 V"),
        ("Load MOSFET gate", gpio["load_mosfet_gate"], "2 × IRLZ44N, HIGH = load ON; 10 kΩ gate pull-down to GND required"),
        ("Buzzer", gpio["buzzer"], "active (DC) buzzer assumed, HIGH = on"),
        ("WS2812B", gpio["ws2812b"], "status LED data"),
        ("DALY UART TX (ESP32 → DALY RX)", gpio["daly_uart_tx"], f"{fw['daly_uart']['baud']} baud {fw['daly_uart']['format']}; confirm 3.3 V logic"),
        ("DALY UART RX (ESP32 ← DALY TX)", gpio["daly_uart_rx"], "level-shift if the DALY port is not 3.3 V"),
        ("Pi UART TX (unused)", gpio["pi_uart_tx"], "alternative link only; the Pi link is USB-C (native USB CDC)"),
        ("Pi UART RX (unused)", gpio["pi_uart_rx"], "alternative link only"),
    ]
    lines = ["| Signal | GPIO | Notes |", "|---|---:|---|"]
    lines += [f"| {name} | {pin} | {note} |" for name, pin, note in rows]
    lines.append("")
    lines.append("| ADS1115 input | Signal | Divider (V_real = V_adc × ratio) |")
    lines.append("|---|---|---:|")
    for ch in hw["ads1115_channels"]:
        lines.append(f"| {ch['channel']} | {ch['signal']} | × {ch['divider_ratio']:g} |")
    provisional = "**PROVISIONAL**: not yet checked against the PCBCupid Glyph ESP32-S3." if hw["controller"].get("gpio_provisional") else "verified"
    lines.append("")
    lines.append(f"GPIO status: {provisional}")
    return "\n".join(lines)


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--pinout", action="store_true", help="print the pinout table (markdown)")
    args = parser.parse_args()
    hw = json.loads(HARDWARE.read_text())
    problems = check(hw, header_values())
    if args.pinout:
        print(pinout(hw))
        print()
    if problems:
        print("board_config.h and shared/hardware.json DISAGREE:", file=sys.stderr)
        for p in problems:
            print(f"  - {p}", file=sys.stderr)
        return 1
    print(f"OK: board_config.h mirrors shared/hardware.json ({len(expectations(hw))} values checked)", file=sys.stderr)
    return 0


if __name__ == "__main__":
    sys.exit(main())
