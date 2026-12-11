# BattVision bench bring-up: first power-on

A step-by-step checklist for bringing up the ESP32-S3 board, its sensors and the DALY BMS on the real BV-PACK-4S3P. Do the steps in order and do not skip the checks: each one assumes the previous one passed.

**Sources of truth:**
- Every value below comes from `shared/hardware.json` (block `firmware` for the hardware-dependent ones), mirrored in `firmware/esp32/include/board_config.h`.
- After changing either file, run the check below. It must print `OK`.

```bash
python3 firmware/esp32/tools/check_config.py
```

> **Safety.**
> - The DALY Smart BMS is the only protection authority. The firmware failsafes (load cut-off, heartbeat, heatsink) are extra layers, not battery protection.
> - Never leave a charging or discharging pack unattended during bring-up.
> - Keep the 15 A fuse fitted.
> - Have a way to disconnect the load bank by hand (the XT60) within reach.

---

## 0. What you need

- Digital multimeter with a 10 A range (or a DC clamp meter).
- The laptop with PlatformIO (`pio`), the repo, and a USB-C data cable.
- The Raspberry Pi with the backend installed (`docs/deployment/DEPLOYMENT_GUIDE.md`), for steps 9 and 10.
- The DALY app on a phone (to read its own values and trip settings).

## 1. Unpowered checks (pack NOT connected)

- [ ] **Shorts:** with no supply connected, measure the resistance from 3V3 to GND and from 5V to GND on the controller board. Neither may read near 0 Ω.
- [ ] **Load gate pull-down:** resistance from the MOSFET gate (GPIO7 net) to GND reads about **10 kΩ**. This resistor keeps the load OFF while the ESP32 is in reset, before the firmware drives the pin low. **Do not continue without it.**
- [ ] **Load bank:** about **2.5 Ω** across the load connector (4 × 10 Ω in parallel).
- [ ] **Tap dividers:** confirm the ADS1115 dividers on A0–A2 are ÷2, ÷3, ÷4, and the ACS758 output divider on A3 is ×⅔. Measure the resistors if unsure.
- [ ] **Fuse:** the 15 A fuse is fitted in the pack path.
- [ ] **Pinout:** every GPIO used matches the table in section 11, and is broken out on the Glyph board. The GPIO numbers are **provisional**: check them against the Glyph schematic or silkscreen. Avoid:
  - strapping pins GPIO0/3/45/46;
  - USB pins GPIO19/20;
  - an on-board LED.

## 2. Balance wires and cell groups

The DALY 4S balance lead has five wires: **B0 (pack −)**, B1, B2, B3, B4 (pack +). Before plugging the balance connector into the DALY, measure each wire against B0 at the plug.

| Wire | Expected against B0 (resting pack) | Measured |
|---|---|---|
| B1 | about 3.3 V (1 group) | |
| B2 | about 6.6 V (2 groups) | |
| B3 | about 9.9 V (3 groups) | |
| B4 | about 13.2 V (4 groups, = pack) | |

- [ ] Each step is one group voltage (about 3.2–3.4 V) and the order is strictly increasing. A wrong order destroys the BMS.
- [ ] Connect the DALY in the order its manual gives. Many units want B− first, then the balance plug, then P−; check the manual.
- [ ] Each group's voltage is within 50 mV of the others. If not, balance before going on.
- [ ] Measure the three tap wires that go to the ADS1115 dividers (B1, B2, B3) the same way.

## 3. Flash and first boot (ESP32 on the laptop, no pack)

```bash
cd firmware/esp32 && pio run && pio test -e native
```

```bash
cd firmware/esp32 && pio run -t upload && pio device monitor -b 115200
```

At boot the firmware prints one JSON **status line** (`{"type":"status","event":"BOOT",...}`). Type `STATUS` and Enter in the monitor to get it again; it also repeats every 60 s.

- [ ] The status line appears, and `"firmware":"1.2.0"`.
- [ ] No telemetry lines while nothing is connected. Cycles without any measurement are skipped, never sent as zeros.

## 4. I²C scan

Read `i2c` in the status line:

- [ ] `found` contains **0x40** (INA226), **0x48** (ADS1115) and **0x68** (MPU6050), and `INA226_0x40`, `ADS1115_0x48` and `MPU6050_0x68` are `true`.
- [ ] Nothing unexpected. If a device is missing, check SDA/SCL (GPIO4/5), 3.3 V and GND at the module, and the address jumpers (ADS1115 ADDR to GND = 0x48; MPU6050 AD0 low = 0x68).

## 5. Each sensor, one at a time (pack connected through the fuse, load OFF)

Telemetry lines now appear at 1 Hz. Compare against the multimeter.

| Check | Field in the telemetry line | Pass when |
|---|---|---|
| **Pack voltage (INA226)** | `pack_voltage` | Within 0.05 V of the meter at the pack terminals |
| **Taps B1–B3 → groups** | `group_voltages` G1–G4 | Each within 0.02 V of the group measured in step 2 |
| **Rest current** | `pack_current` | About +0.3 A (electronics idle draw), not negative |
| **Vibration (MPU6050)** | `accelerometer.z` | About 1.0 g lying flat; x, y near 0 |
| **Probes** | `temperatures` TEMP-01…04 | All four present and near room temperature |

**Divider ratios:**
1. Measure the real B1, B2 and B3 voltages with the meter.
2. Compute ratio = V_real ÷ (group value ÷ nominal ratio).
3. If a ratio is off by more than 0.5 %, put the measured ratio in `shared/hardware.json` `ads1115_channels`.
4. Put the same value in `board_config.h` `kAdsTapDividerRatio`.
5. Run `check_config.py`.

### DS18B20 roles by ROM id

1. Read `ds18b20.found` in the status line: four 16-hex-digit ROM ids. `count` must be 4.
2. Warm **one** probe in your hand. Watch which `TEMP-0x` rises, and which ROM `ds18b20.roles` gives that key. Repeat for each probe.
3. Write each ROM into `shared/hardware.json` `firmware.ds18b20_roms`: T1 = cell, S1 side; T2 = cell, S4 side; T3 = **load heatsink**; T4 = ambient.
4. Write the same bytes into `kTempProbeRom` in `board_config.h`. `28FF641E8C160321` becomes `{0x28, 0xFF, 0x64, 0x1E, 0x8C, 0x16, 0x03, 0x21}`.
5. Set `allow_discovery_order` / `kTempAllowDiscoveryOrder` to **false**, so a swapped probe shows as missing instead of taking another role.
6. Run `check_config.py`, re-flash, and check that `roles` shows `"source":"PINNED"` and `"present":true` for all four.

## 6. INA226 calibration against the meter

The shunt value is in **one** place (`firmware.ina226.shunt_ohm` / `kIna226ShuntOhms`). The firmware computes range, current LSB and calibration register from it. They are shown in `ina226` in the status line.

- [ ] **Read the shunt resistor on the module.** Many breakouts ship **R100 (0.1 Ω)**, which saturates near 0.8 A. The status line then shows `"warning":"SHUNT_RANGE_BELOW_8A"`. This pack needs R002 (0.002 Ω, the default here) or similar.
- [ ] **During the short load test (step 9):** compare `pack_current` with the meter in series (10 A range) or a clamp. If the reading is off by more than 2 %, compute the real shunt = configured shunt × (INA reading ÷ meter reading). Put it in both files.
- [ ] **Sign:** discharge must read **positive**. If not, swap IN+/IN− or set `current_sign` to −1 in both files.

## 7. ACS758 zero

At boot, with the load OFF, the firmware averages 32 ACS758 samples. It accepts the zero only when:
- the INA226 sees less than 0.5 A;
- the mean is within 0.25 V of the nominal 2.5 V;
- the samples spread less than 50 mV.

Read `acs758_zero` in the status line:

- [ ] `status` is `CALIBRATED` and `zero_v` is near 2.5 V (5 V supply).
- [ ] If it reads `REJECTED_OUT_OF_RANGE` near 1.65 V, the ACS758 runs from 3.3 V. Set `supply_v`, `nominal_zero_v` and `sensitivity_v_per_a` (26.4 mV/A at 3.3 V; check the datasheet) in both files.
- [ ] If it reads `SKIPPED_CURRENT_FLOWING`, disconnect the charger and reboot.
- [ ] **Under load (step 9):** `current_acs758` is within 0.3 A of `pack_current`. The Live page flags a larger difference.

## 8. DALY UART frames

Wiring: DALY TX → ESP32 RX (GPIO16), DALY RX ← ESP32 TX (GPIO15), common GND.

- [ ] **Logic level first.** With the DALY powered and idle, measure its TX pin against GND. It must not exceed **3.3 V**. If it is 5 V, fit a level shifter before connecting it to the ESP32.
- [ ] **Baud rate:** the firmware uses `firmware.daly_uart.baud` = 9600 8N1, the documented default. Some units sleep until woken by their button, a charger or a load.
- [ ] **Link health:** in the status line, `daly.valid_frames` rises (about 9 frames per second) and `checksum_errors`, `header_errors` and `timeouts` stay near 0.

**Each field against the DALY app.** No field layout has been verified against the official DALY protocol document, so check each one:
- the field layouts are in `firmware/esp32/lib/bv_core/daly_protocol.cpp`, table `kFieldSpecs`;
- each entry is marked `verified=false` and says which open-source driver it agrees with;
- the list of what to compare is in section 12.

## 9. First load-bank switch: short timed test

Preconditions:
- the backend runs on the Pi;
- the ESP32 is on the Pi's USB;
- the dashboard is in HARDWARE mode;
- the System → Signal path page shows every hop green;
- the heatsink is clear.

1. Health → **Start capacity test** → tick the checklist.
2. Watch the Live page:
   - current about **5.1 A** (12.8 V ÷ 2.5 Ω, plus 0.3 A idle);
   - T3 starts rising;
   - INA226 and ACS758 agree.
3. After **60 s**, press **Stop**. The load must switch off at once: current back to about 0.3 A. The test shows ABORTED, "Stopped by operator".

**Failsafes:** test each one with the load ON. Each must switch the load off **without the Pi** and print a `LOAD_FORCED_OFF` event.

| Failsafe | How to test | Expected reason |
|---|---|---|
| Pi link lost | Pull the USB cable during a test | Load off within **10 s**, `HEARTBEAT_TIMEOUT` |
| T3 probe missing | Unplug T3 during a test | Load off after **5 s**, `HEATSINK_PROBE_MISSING`. LOAD ON is refused while T3 is missing |
| T3 hot | Optional: warm T3 above **85 °C** with a heat gun, carefully | `HEATSINK_CRITICAL` |

- [ ] **MOSFET heating:** after 60 s at about 5 A, touch-check (or IR-check) the IRLZ44N. A 3.3 V gate drive is marginal for an IRLZ44N; if it runs hot, add a gate driver.

## 10. First full capacity test

1. Charge with the 14.6 V 5 A charger until the current tapers, then let the pack rest for 30 min. The dashboard SoC resets to 100 % at 14.6 V with tapered current.
2. Health → Start capacity test (≥ 98 % SoC is required for a SoH). At about 5.1 A, 18 Ah takes about **3.5 h**.
3. Supervise:
   - T3 stays below 70 °C, or you understand why not;
   - no DALY protection flag appears;
   - group imbalance stays below 100 mV until the knee.
4. Expected end: the backend sees pack ≤ 10.0 V or a group ≤ 2.5 V and stops the test. Or the firmware cuts first (`PACK_CUTOFF` / `GROUP_CUTOFF`). Either way the test is **COMPLETED**.
5. If the **DALY** trips before either, its under-voltage setting is above the dashboard cut-off. Compare it in the DALY app.
6. Record the measured Ah. The SoH is shown against 18 Ah. This is also the first of the **20** full-start tests the SoH/RUL model needs.

## 11. Pinout (generated from config)

Generated by the command below from `shared/hardware.json`, the same values as `board_config.h`. Regenerate after any pin change.

```bash
python3 firmware/esp32/tools/check_config.py --pinout
```

| Signal | GPIO | Notes |
|---|---:|---|
| I²C SDA | 4 | INA226 0x40, ADS1115 0x48, MPU6050 0x68 (3.3 V, pull-ups on the modules) |
| I²C SCL | 5 | same bus, 100 kHz |
| 1-Wire | 6 | 4 × DS18B20 (T1, T2 cells · T3 load heatsink · T4 ambient), 4.7 kΩ pull-up to 3.3 V |
| Load MOSFET gate | 7 | 2 × IRLZ44N, HIGH = load ON; 10 kΩ gate pull-down to GND required |
| Buzzer | 8 | active (DC) buzzer assumed, HIGH = on |
| WS2812B | 9 | status LED data |
| DALY UART TX (ESP32 → DALY RX) | 15 | 9600 baud 8N1; confirm 3.3 V logic |
| DALY UART RX (ESP32 ← DALY TX) | 16 | level-shift if the DALY port is not 3.3 V |
| Pi UART TX (unused) | 17 | alternative link only; the Pi link is USB-C (native USB CDC) |
| Pi UART RX (unused) | 18 | alternative link only |

| ADS1115 input | Signal | Divider (V_real = V_adc × ratio) |
|---|---|---:|
| A0 | B1 tap | × 2 |
| A1 | B2 tap | × 3 |
| A2 | B3 tap | × 4 |
| A3 | ACS758-50B output | × 1.5 |

GPIO status: **PROVISIONAL**: not yet checked against the PCBCupid Glyph ESP32-S3.

## 12. Values to confirm on the real hardware

Each item lives in `shared/hardware.json`, mirrored in `board_config.h`. `check_config.py` keeps the two equal.

| What | Where | Current value | Confirm by |
|---|---|---|---|
| All GPIO numbers | `controller.gpio` | see section 11 (provisional) | Glyph schematic / silkscreen (step 1) |
| Glyph USB: native CDC or a USB-UART chip | `platformio.ini` `ARDUINO_USB_CDC_ON_BOOT` | native CDC | Does `/dev/ttyACM0` (native) or `/dev/ttyUSB0` (chip) appear on the Pi? |
| PlatformIO board / flash size | `platformio.ini` `board` | esp32-s3-devkitc-1, 8 MB | Glyph documentation |
| DALY UART baud and logic level | `firmware.daly_uart.baud` | 9600, level unknown | Step 8 |
| DALY field layouts and scaling | `lib/bv_core/daly_protocol.cpp` `kFieldSpecs` | all unverified | DALY protocol document + DALY app (step 8) |
| DALY current sign (0x90) | same table, `kCurrent` | (raw − 30000) × 0.1 A, + = charge, − = discharge (the DALY native sign = BattVision convention 2) | DALY app and the DALY state byte agree: negative while discharging |
| DALY 0x97 balancing bit order | `balanceBit()` | cell N = bit N−1 of the 64-bit big-endian word | Watch balancing in the DALY app near full charge |
| DALY 0x98 bit names, byte 7 code | `kFailureNames` | published names, byte 7 forwarded raw | DALY document |
| DALY NTC count, raw 0 = absent | `kBmsNtcCount`, 0x96 | 2, raw 0 ignored | 0x94 `ntc_count`, DALY app |
| DALY trip settings (OV / UV / OC / OT) | DALY app | not recorded | Dashboard thresholds and the cut-offs must sit inside them |
| INA226 shunt | `firmware.ina226.shunt_ohm` | 0.002 Ω | Resistor marking + step 6 |
| INA226 current sign | `firmware.ina226.current_sign` | +1 | Step 6 |
| ADS1115 divider ratios | `ads1115_channels` | 2 / 3 / 4 / 1.5 | Step 5 |
| ACS758 supply, zero, sensitivity, sign | `firmware.acs758` | 5 V, 2.5 V, 40 mV/A, +1 | Step 7 |
| DS18B20 ROM ids and roles | `firmware.ds18b20_roms` | none pinned (discovery order) | Step 5 |
| Load-cut limits | `firmware.load_failsafe` | 10 s, 10.0 V, 2.5 V, 85 °C, 5 s | Agree with the DALY settings and the RX24 heatsink data |
| T3 heatsink limits 70 / 85 °C | `thresholds.heatsink_over_temperature_c` | placeholders | RX24 resistor datasheet (maximum heatsink temperature) |
| Cell thresholds | `thresholds` | cell high 3.60 / 3.62 V (charging and 30 min after: info from 3.60 V, 3.67 / 3.70 V), cell low 3.00 / 2.80 V, … | HX IFR32700 datasheet and the DALY settings |
| DALY trip settings | `bms_protection` | 3.65 / 2.50 V cell, 14.6 / 10.0 V pack, 10 / 20 A, 0 / 50 / 60 °C, 300 mV (`verified: false`) | Read them in the DALY app, then set `verified` to `true` |
| IRLZ44N with a 3.3 V gate | hardware | — | Step 9 heating check |
| Buzzer type (active, high = on) | `kBuzzerActiveHigh` | active, high | Bench |
