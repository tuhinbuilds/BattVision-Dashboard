# BattVision hardware integration and testing guide

Hardware baseline: PRD v4.0 (`BV-PACK-4S3P`, DALY Smart BMS LiFePO4 4S 12 V 60 A, PCBCupid Glyph ESP32-S3, Raspberry Pi 4 Model B 4 GB). Every value quoted here is defined in `shared/hardware.json`, the single source of truth for the backend and the dashboard; `GET /api/v1/config` returns that file as the running backend loaded it.

Data path on the bench: `ESP32-S3 -> USB serial (newline-delimited JSON, 115200 baud) -> serial bridge in the backend -> ingest pipeline -> SQLite + WebSocket -> dashboard`. `POST /api/v1/telemetry/ingest` exists only for the simulated HTTP sender; packets with source `SERIAL_HARDWARE` are refused there (403) and reach the backend only through the serial bridge.

## 1. Local Development & Full Pipeline Test (No Physical Battery Required)

There are two ways to feed the backend without hardware. The fake serial ESP32 exercises the same path as the real board (serial bridge, heartbeat, `LOAD ON` / `LOAD OFF`, capacity tests); the HTTP sender is the simpler stream used by the older tests.

### Option A - Fake ESP32 on a pseudo-terminal (serial bridge path)

Terminal 1:
```bash
cd backend
.venv/bin/python -m tools.fake_serial_esp32 --accel 60 --soc 95
# prints: Fake ESP32 ready. Start the backend with:  BV_SERIAL_PORT=/dev/ttys012 python -m app
```

Terminal 2 (use the path printed above):
```bash
cd backend
BV_SERIAL_PORT=/dev/ttys012 .venv/bin/python -m app
```

- The tool opens a pty pair, prints the device path and writes one packet v1.1 line per second (no `timestamp`, `uptime_ms` instead, `group_voltages`, `current_acs758`, `load_on`, `bms` block).
- Packets carry source `SIMULATION` by default, so the dashboard labels them as simulated. `--source SERIAL_HARDWARE` mimics the firmware byte for byte and is meant for tests only.
- It obeys the bridge's commands like the firmware: `LOAD ON <id>` switches the simulated 2.5 Ω load bank on (`I = V / 2.5 Ω + 0.3 A`) and is acked, `LOAD OFF` switches it off and is acked, `HB` is the heartbeat; with no heartbeat for 10 s the load switches off by itself.
- Options: `--accel 60` runs the discharge 60 × faster (a full capacity test in minutes), `--soc` sets the starting state of charge, `--no-bms` sends an empty `bms` block (the DALY adapter then stays `NOT_CONFIGURED` / goes `LOST`), `--interval`, `--count`.

### Option B - Simulated ESP32 over HTTP

Terminal 1:
```bash
cd backend
.venv/bin/python -m app
```

Terminal 2:
```bash
backend/.venv/bin/python backend/tools/simulated_esp32_sender.py --interval 1.0
```
The sender posts packet v1.0 (source `SIMULATION`) to `POST /api/v1/telemetry/ingest`. It simulates a load-bank discharge of the 4S3P pack: pack voltage about 12.0-14.6 V, about −5.1 A (`I = V / 2.5 Ω + 0.3 A` discharging; canonical convention 2: + = charge, − = discharge; the packet declares `current_convention`), 4 series-group voltages in `cell_voltages` that sum to the pack voltage, cell probes `TEMP-01` / `TEMP-02` near 27-32 °C, heatsink probe `TEMP-03` at 50-60 °C, ambient `TEMP-04` near 26 °C.
To test missing probe handling (`TEMP-03 = null`), add `--drop-temp3`. Ingest is accepted only from `127.0.0.1` / `::1`; to run the sender on another machine, start the backend with `BV_ALLOW_LAN_INGEST=1` and pass `--url http://<pi-ip>:8000/api/v1/telemetry/ingest`.

### Terminal 3 - Dashboard (or open `http://127.0.0.1:8000` after `npm run build`)
```bash
npm run dev
```
Switch the dashboard to **HARDWARE** with the mode pill in the top rail (or `⌘K` / `Ctrl K` → "Switch to HARDWARE"). Values then come only from the backend: the provenance glyph next to each readout reads *measured* (or *simulated* for packets the fake tools mark `SIMULATION`), and **System → Signal path** lights each hop as data flows:
`ESP32 (fake or real) -> USB serial -> serial bridge -> ingest pipeline -> SQLite + rules -> WebSocket -> dashboard`.
With the backend stopped, HARDWARE shows "--" everywhere with the reason; it never falls back to the simulator.

`uvicorn app.main:app` (used by the Dockerfile) still works; `python -m app` is the preferred entry point because it reads `BV_HOST` / `BV_PORT` from the environment or `.env`.

## 2. Automated Backend Tests
```bash
cd backend
.venv/bin/python -m pytest -q
```
286 tests (including the 113 shared alert-rule cases in `shared/alert_rule_cases.json`, which the frontend's `npm test` checks too). Each test uses its own temporary SQLite file; the real `data/telemetry/battvision.db` is never opened. The serial bridge tests use a pty, so no hardware is needed.

## 3. Connecting the ESP32 to the Raspberry Pi

### 3.1 Find the serial port
1. Plug the PCBCupid Glyph ESP32-S3 into a Pi USB port with a data-capable USB-C cable.
2. Run `dmesg | tail` right after plugging in; the last lines name the new device.
3. List the candidates:
   ```bash
   ls /dev/ttyACM*          # ESP32-S3 native USB CDC (the usual case): /dev/ttyACM0
   ls /dev/ttyUSB*          # if the board uses a USB-UART bridge chip (CP210x, CH340): /dev/ttyUSB0
   ls -l /dev/serial/by-id/ # stable names that survive re-plugging and reboots
   ```
4. Prefer the `/dev/serial/by-id/...` path for `BV_SERIAL_PORT`: `ttyACM0` can become `ttyACM1` when the board resets or another device is plugged in.

### 3.2 Serial port permissions (dialout group)
Serial devices belong to the `dialout` group. On the Pi the backend runs as the system user `battvision`, which `deploy/setup_pi.sh` creates in `dialout` (and the unit adds `SupplementaryGroups=dialout`). Check with:
```bash
id battvision              # dialout must be listed
```
For a backend started by hand as your own user, add yourself (`sudo usermod -aG dialout $USER`) and log out and back in. Without the group the bridge logs `Cannot open <port>: [Errno 13] Permission denied` and keeps retrying.

### 3.3 Enable the serial bridge
On the Pi, set `BV_SERIAL_PORT` in `/opt/battvision/.env` (the installer creates it with `/dev/ttyACM0`) and restart the service:
```bash
sudoedit /opt/battvision/.env     # BV_SERIAL_PORT=/dev/serial/by-id/usb-Espressif_<name-shown-by-ls>-if00
sudo systemctl restart battvision-backend.service
```
On a laptop, pass it on the command line: `BV_SERIAL_PORT=/dev/cu.usbmodem<…> .venv/bin/python -m app`.
When `BV_SERIAL_PORT` is empty the bridge is not started (HTTP ingest only). When it is set, the bridge (pyserial, started in the FastAPI lifespan):
- opens the port at `BV_SERIAL_BAUD` (default 115200) and, if the port is missing or the cable is pulled, retries every 2 s;
- parses each newline-delimited JSON line with `LineFramedTelemetryTransport.parse_frame` and feeds the ingest pipeline directly (no HTTP hop); bad lines are counted, never fatal;
- treats lines with a `"type"` key and no `sequence` as firmware messages (acks, events), not telemetry;
- sends `HB` every 2 s. The firmware switches the load bank off by itself after 10 s without a heartbeat.

Check the link in `GET /api/v1/status` (`link`, `serial_bridge`) or `GET /api/v1/communication`:

| `link.esp32_link` | Meaning |
|---|---|
| `CONNECTED` | A telemetry frame arrived within the last 10 s (`timeouts.pi_link_lost_seconds`) |
| `NO_DATA` | The port is open (or HTTP ingest is in use) but no recent frame |
| `DISCONNECTED` | `BV_SERIAL_PORT` is set but the port is not open (wrong path, cable pulled, permissions) |

`link` also reports `transport` (`SERIAL` / `HTTP`), `last_frame_age_s`, `frames_per_s`, `bad_frames` and `pi_link_lost` (true whenever the state is not `CONNECTED`). The dashboard receives the same object as the `link_status` WebSocket event every 2 s.

### 3.4 Command protocol (Pi -> ESP32)
One ASCII command per line (`firmware/esp32/src/commands.cpp`):

| Command | Firmware reply |
|---|---|
| `HB` | none (heartbeat, sent every 2 s) |
| `LOAD ON <id>` | `{"type":"ack","cmd":"LOAD_ON","id":"<id>","ok":true}`, or `"ok":false` with `reason` `MISSING_ID`, `INVALID_ID`, `NO_HEARTBEAT`, or the name of any failsafe that would cut the load at once (`CRITICAL_ALARM`, `HEATSINK_CRITICAL`, `HEATSINK_PROBE_MISSING`, `GROUP_CUTOFF`, `PACK_CUTOFF`) |
| `LOAD OFF` | `{"type":"ack","cmd":"LOAD_OFF","ok":true}` |
| `STATUS` | the status line `{"type":"status","event":"REQUEST",...}` (also sent at boot and every 60 s) |
| anything else | `{"type":"ack","cmd":"UNKNOWN","ok":false,"reason":"UNKNOWN_COMMAND"}` (or `LINE_TOO_LONG` above 64 characters) |

`<id>` is the capacity-test ID: 1-32 characters from `A-Z a-z 0-9 . _ : -`.

While the load is on, the firmware checks its failsafes every loop, independent of the Pi. Limits are in `firmware.load_failsafe` in `shared/hardware.json`:

| Reason | Trips when | Backend outcome |
|---|---|---|
| `HEATSINK_CRITICAL` | T3 ≥ 85 °C | ABORTED |
| `CRITICAL_ALARM` | a local critical alarm other than under-voltage | ABORTED |
| `HEARTBEAT_TIMEOUT` | no `HB` for 10 s | ABORTED |
| `HEATSINK_PROBE_MISSING` | T3 missing for 5 s | ABORTED |
| `GROUP_CUTOFF` | a DALY group < 2.5 V | **COMPLETED** |
| `PACK_CUTOFF` | pack < 10.0 V (INA226, else DALY) | **COMPLETED** |

On a trip, the firmware switches the load off and prints `{"type":"event","event":"LOAD_FORCED_OFF","id":"<id>","reason":"…","cutoff":true|false}`. `cutoff` is true for `GROUP_CUTOFF` and `PACK_CUTOFF`.

### 3.5 Clock (no RTC on the Pi)
The Raspberry Pi 4 has no real-time clock and, on its own hotspot, no internet time, so after a reboot its clock can be far off. The ESP32 has no clock either: firmware packets carry `uptime_ms` and no `timestamp`.
- The backend stamps `received_at` on every packet; when the device timestamp is missing or before 2020, `received_at` is the sample time used for ordering, history and SoC.
- The dashboard calls `POST /api/v1/time/sync` with the browser's time on every connect. If the Pi clock differs by more than 120 s, the difference is kept in memory and applied to `received_at`. The system clock is never changed, and the offset is lost on restart (the dashboard re-syncs on connect).
- The hardware fix is a DS3231 RTC module on the Pi's I2C bus.

## 4. Environment Variables

The backend reads these from the process environment, then `<repo>/.env`, then `backend/.env` (python-dotenv; a variable that is already set is never overridden). `.env.example` lists them with comments.

| Variable | Default | Purpose |
|---|---|---|
| `BV_HOST` | `0.0.0.0` | Bind address for `python -m app` |
| `BV_PORT` | `8000` | Bind port for `python -m app` (`PORT`, if set, takes precedence, as on Render) |
| `BV_DATABASE_PATH` | `<repo>/data/telemetry/battvision.db` | SQLite database file (a relative path is resolved against the working directory) |
| `BV_MODELS_DIR` | `<repo>/data/models` | Offline ML model storage |
| `BV_EXPORTS_DIR` | `<repo>/data/exports` | CSV / JSON exports |
| `BV_SERIAL_PORT` | unset (bridge disabled) | ESP32 serial device, e.g. `/dev/ttyACM0` or `/dev/serial/by-id/...` |
| `BV_SERIAL_BAUD` | `115200` (`esp32_pi_link.baud`) | Serial baud rate |
| `BV_CORS_ORIGINS` | `http://localhost` and `http://127.0.0.1` on ports 5173, 4173, 3000 | Comma-separated browser origins for CORS and the WebSocket Origin check; `*` is refused at start-up |
| `BV_ALLOW_LAN_INGEST` | `0` | `1` accepts `POST /api/v1/telemetry/ingest` from LAN hosts, not only `127.0.0.1` / `::1` |
| `BV_RAW_RETENTION_DAYS` | `90` (minimum 1) | Days of raw 1 Hz telemetry kept; per-minute aggregates, cycle observations and capacity labels are kept forever. The pack-usage job reads raw rows before they are deleted, so an equivalent-full-cycle window must close within this time to keep its load steps |
| `BV_MAINTENANCE_INTERVAL_S` | `60` (minimum 5) | Interval of the aggregation / retention job |
| `BV_ML_DIR` | `<repo>/ml` (Pi: `/opt/battvision/ml`) | Shared ML feature / prediction code (`predict.py`, `battvision_ml/`); a clear `UNAVAILABLE` note names it when missing |
| `BV_DEMO_REPLAY` | unset (off) | `1` turns on the Severson dataset replay on Health, labelled SIMULATED (Pi: `setup_pi.sh --demo-replay`) |
| `BV_SKIP_ML` | unset | Tests only: `1` lets the ML tests skip when the ML runtime or models are absent; otherwise they fail |
| `VITE_API_BASE_URL` | unset: same origin when served by the backend, `http://127.0.0.1:8000` on the Vite ports | Dashboard build-time backend URL; leave unset for the Pi build |
| `VITE_DEFAULT_MODE` | unset (DEMO) | Mode on a visitor's first open; `deploy/build_bundle.sh` builds the Pi bundle with `HARDWARE`. A mode the visitor picks is remembered and wins |

## 5. Raspberry Pi deployment

One process (`python -m app`) serves the API, the WebSocket and the built dashboard (`dist/`, with an SPA fallback so deep links work), so phones on the Pi's hotspot load everything from the Pi with no internet. The install is fully offline: `deploy/build_bundle.sh` on the laptop builds `dist/` and downloads aarch64 wheels, and `deploy/setup_pi.sh` on the Pi installs them as the non-root service user `battvision` and verifies that the service answers. Step by step, with the Wi-Fi hotspot (`deploy/setup_hotspot.sh`, `http://10.42.0.1:8000` or `http://battvision.local:8000`): `docs/deployment/DEPLOYMENT_GUIDE.md` §1.

The backend reads `shared/hardware.json` at start-up from the installation root (`/opt/battvision/shared/hardware.json`) and refuses to start without it.

## 6. Hardware Reference (PRD v4.0)

| Item | Value |
|---|---|
| Pack | `BV-PACK-4S3P`, 12 × HX IFR32700 LiFePO4 (3.2 V, 6 Ah), 12.8 V nominal, 14.6 V full, 10.0 V cut-off, 18 Ah, 230.4 Wh |
| BMS | DALY Smart BMS LiFePO4 4S 12 V 60 A, UART to the ESP32 (GPIO15 TX / GPIO16 RX), only protection authority |
| Controller | PCBCupid Glyph ESP32-S3; I2C SDA GPIO4 / SCL GPIO5, 1-Wire GPIO6, load MOSFET gate GPIO7 (provisional map) |
| Edge computer | Raspberry Pi 4 Model B (4 GB), ESP32 link over USB-C serial (USB CDC), newline-delimited JSON packet v1.1, 115200 baud, 1 Hz |
| INA226 `0x40` | Primary pack voltage and current |
| ADS1115 `0x48` | A0 = B1 / 2, A1 = B2 / 3, A2 = B3 / 4, A3 = ACS758-50B output × 2/3 (current cross-check, sent as `current_acs758`) |
| Group voltages | `G1 = B1`, `G2 = B2 - B1`, `G3 = B3 - B2`, `G4 = pack - B3` (sent as `group_voltages` and, with the same values, `cell_voltages`) |
| DS18B20 | `TEMP-01` (T1) and `TEMP-02` (T2) on cells, `TEMP-03` (T3) on the load-bank heatsink, `TEMP-04` (T4) ambient |
| MPU6050 `0x68` | Vibration |
| Load bank | 4 × 10 Ω 100 W in parallel = 2.5 Ω, about 5.1 A; switched by 2 × IRLZ44N on GPIO7 (`LOAD ON <id>` / `LOAD OFF`, capacity tests only) |
| Charger | CC-CV, 14.6 V, 5 A |

Alert rules. The backend (`app/diagnostics/alert_rules.py`) and the dashboard (`src/rules/ruleEngine.ts`) evaluate the same rules from `shared/hardware.json` and pass the same test cases (`shared/alert_rule_cases.json`); in HARDWARE mode the backend's results are shown. They aim to warn **before** the DALY trips, without false alarms:

- **Levels** info / warning / critical, each with its own comparison. Info is a note on the Alerts page (no toast, no stored event).
- **State-aware**: charging when the current is ≤ −0.3 A, discharging when ≥ +0.3 A, otherwise the DALY's own state, otherwise rest.
- **Charge-aware**: reaching the charger's 14.6 V CV (3.65 V per cell, the DALY trip) is the normal end of charge, not a fault. The charging limits stay for 30 min after the charge ends while the cells relax, and the at-rest imbalance is not judged then.
- **Debounce**: a condition must hold 5 s before it raises (current, temperature and vibration 10 s; link ages 0 s).
- **Hysteresis**: a raised level clears only at a safer value: 0.05 V per cell, 0.2 V pack, 3 °C, 10 mV, 0.5 A, 2 % SOC.
- Each alert shows "BMS configured to trip at …" from `bms_protection` (as configured in the DALY app, **verify**).

| Quantity | Info | Warning | Critical | BMS trips at |
|---|---|---|---|---|
| Cell (each of the 4 groups) high, rest / discharge | | ≥ 3.60 V | ≥ 3.62 V | 3.65 V |
| Cell high, charging and 30 min after | ≥ 3.60 V (top of charge / balancing; 3.65 V is the normal end of charge) | ≥ 3.67 V (BMS slow to cut off) | ≥ 3.70 V (BMS did not cut off) | 3.65 V |
| Cell low | | ≤ 3.00 V | ≤ 2.80 V | 2.50 V |
| Pack high, rest / discharge · charging and 30 min after | — · ≥ 14.40 V (top of charge) | ≥ 14.40 V · ≥ 14.70 V | ≥ 14.50 V · ≥ 14.80 V (charger above its setting) | 14.6 V |
| Pack low | | ≤ 12.0 V | ≤ 11.2 V | 10.0 V |
| Imbalance at rest (\|I\| < 0.5 A; not judged while charging and for 30 min after) · with current | ≥ 20 mV · ≥ 60 mV | ≥ 50 mV · ≥ 100 mV | > 100 mV · > 150 mV | 300 mV |
| BMS probes T1–T4, charging | | < 5 °C or > 40 °C | < 0 °C or ≥ 45 °C | 0 / 50 °C |
| BMS probes T1–T4, rest / discharge | | > 45 °C | ≥ 55 °C | 60 °C |
| Probe spread · rate of rise (2 min) | | > 5 °C · > 1 °C/min | > 10 °C | |
| Charge current · discharge current | | > 5 A · > 15 A | ≥ 8 A · ≥ 18 A | 10 A · 20 A |
| BMS SOC | 100 % (charge complete) | < 20 % | < 10 % | |
| SoH (measured, or a model estimate with medium confidence or better) · internal resistance vs new | < 90 % · +15 % | < 85 % · +25 % | < 80 % · +50 % | |
| Load heatsink (design configuration, `TEMP-03`) | | > 70 °C | > 85 °C | |

Status rules: any DALY protection flag is critical, except the DALY ending a charge (only its cell over-voltage flags `CELL_OV_L1` / `CELL_OV_L2`, highest cell ≤ 3.67 V), which is info "Charge ended by BMS (cell reached 3.65 V)", with the charge MOSFET off also info; a charge or discharge MOSFET off is a warning (with the reason the BMS reports, otherwise "reason not reported"); no BMS data for > 10 s warns and > 60 s is critical, the same for ESP32 frames; a steady 0.3–0.5 A for 10 min is an info note ("small load or sensor offset?"); vibration warns at more than 2× the resting baseline (median resting RMS of the last 24 h, after at least 1 h of data) for 10 s; `SENSOR_FAULT` warns while an expected reading is missing from a live stream. MOS temperature is not measured in this build, so it has no rule. A rule whose inputs are missing is `NOT_EVALUATED`, never PASS. The full rule table with ids is in `docs/api/API_AND_TELEMETRY_SPEC.md` section 5.

Note: the charger holds 14.6 V (3.65 V per cell), which is the DALY's configured over-voltage trip. A normal CC-CV charge therefore ends at the trip: the rules show it as info (top of charge, and "Charge ended by BMS" when the DALY cuts off), never as a warning or critical. The charging warning / critical limits sit above the trip and the charger's setting. The DALY flag names are the firmware's decoding of its failure bits and are not verified on this BMS.

Capacity tests end `COMPLETED` at pack ≤ 10.0 V or lowest group ≤ 2.5 V. Cell-low, pack-low and SOC criticals are expected at the end of a discharge test and do not abort it; every other critical alert does.

## 7. Physical Hardware Integration Checklist (Before Connecting BV-PACK-4S3P)

The full first power-on procedure, with the generated pinout and the list of values to confirm, is `docs/integration/BENCH_BRINGUP.md`.
- [ ] Verify the PCBCupid Glyph ESP32-S3 pinout against the provisional GPIO map in `shared/hardware.json` (`controller.gpio`) and `firmware/esp32/include/board_config.h` (every pin there is marked `PROVISIONAL`); change both together if the board differs.
- [ ] Run an I2C bus scan on a 3.3 V bench supply and confirm INA226 `0x40`, ADS1115 `0x48` and MPU6050 `0x68`.
- [ ] Verify the tap dividers (÷2, ÷3, ÷4) and input protection before connecting B1-B3 to the ADS1115; never feed a tap or the pack voltage (up to 14.6 V) directly into an ADC or GPIO input.
- [ ] Calibrate the INA226 shunt, then measure the ACS758-50B zero-current offset and sensitivity and compare both current readings on the 2.5 Ω load bank (about 5.1 A).
- [ ] Register the four DS18B20 64-bit ROM addresses and confirm the physical positions: `TEMP-01`, `TEMP-02` on cells, `TEMP-03` on the load-bank heatsink, `TEMP-04` in free air. Use a 4.7 kΩ pull-up on GPIO6.
- [ ] Confirm the DALY Smart BMS UART wiring, logic level and baud rate, and check every field of the scaling table (`firmware/esp32/lib/bv_core/daly_protocol.cpp`, all unverified) against the DALY app. Step by step: `docs/integration/BENCH_BRINGUP.md` §8.
- [ ] Read the DALY over-voltage, under-voltage, over-current, over-temperature and imbalance trip settings in the DALY app, enter them in `shared/hardware.json` `bms_protection` and set `verified` to `true`. Confirm that every warning above sits before its trip value (the backend refuses a `bms_trip` key that does not exist in `bms_protection`).
- [ ] Confirm that the DALY BMS protections operate independently of the ESP32-S3 and the Raspberry Pi (disconnect both and repeat a trip test).
- [ ] Confirm the load heatsink limits (70 / 85 °C) against the load resistor datasheet.
- [ ] Before the first capacity test, check the load cut: start a test, stop the backend (or pull the USB cable) and confirm the firmware switches the load off within 10 s (`LOAD_FORCED_OFF` / `HEARTBEAT_TIMEOUT`).
- [ ] Connect the ESP32 to the Pi as in section 3 (`/dev/serial/by-id/...`, `dialout` group, `BV_SERIAL_PORT`) and confirm `link.esp32_link` = `CONNECTED` and `frames_per_s` ≈ 1 in `GET /api/v1/status`.
