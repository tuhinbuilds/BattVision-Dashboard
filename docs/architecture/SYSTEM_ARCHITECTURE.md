# BattVision system architecture

Hardware baseline: PRD v4.0. All hardware facts and alert thresholds below are defined in `shared/hardware.json`, the single source of truth read by the backend and bundled by the dashboard.

## 1. End-to-End Offline Data Flow

```text
BV-PACK-4S3P LiFePO4 (12 x HX IFR32700 · 4S3P · 12.8 V / 18 Ah / 230.4 Wh · 14.6 V full · 10.0 V cut-off)
  │  protected by the DALY Smart BMS LiFePO4 4S 12 V 60 A (only protection authority)
  ↓
SENSORS
  ├─ INA226 0x40      pack voltage and current (primary source)
  ├─ ADS1115 0x48     series taps B1-B3 on A0-A2, ACS758-50B current cross-check on A3
  ├─ 4x DS18B20       T1, T2 on cells · T3 on the load-bank heatsink · T4 ambient
  ├─ MPU6050 0x68     vibration
  └─ DALY BMS         UART to the ESP32
  ↓
PCBCupid Glyph ESP32-S3 Firmware (firmware/esp32/)
  ↓  Newline-delimited JSON packet v1.1 over USB-C serial (USB CDC, 115200 baud, 1 Hz)
  ↑  Commands: HB every 2 s · LOAD ON <id> / LOAD OFF (load-bank MOSFET, capacity tests only)
Raspberry Pi 4 Model B (4 GB) · Python FastAPI Edge Backend (backend/app/, `python -m app`)
  ├─ Shared hardware configuration loader (app/config.py <- shared/hardware.json, .env)
  ├─ USB Serial Bridge (app/hardware/serial_bridge.py · pyserial, reconnect every 2 s)
  ├─ Ingest Pipeline (app/services/pipeline.py) - one path for the bridge and HTTP ingest
  │    ├─ Telemetry Ingestion & Sequence Validator, received_at stamping (app/telemetry/ingestion.py)
  │    ├─ Coulomb-Counting SoC Service (app/telemetry/soc_service.py)
  │    ├─ Alert rules: the shared rule set, state-aware, with debounce and hysteresis (app/diagnostics/alert_rules.py)
  │    ├─ Capacity Test Service, load-bank or manual (app/services/capacity_tests.py)
  │    └─ Pack usage: equivalent full cycles, cycle observations, capacity labels (app/services/pack_usage.py)
  ├─ Link Monitor & DALY BMS adapter (app/services/link_monitor.py, app/hardware/bms_adapter.py)
  ├─ Local SQLite Database (data/telemetry/battvision.db · WAL mode · schema v8)
  │    └─ Retention job: raw 1 Hz rows kept 90 days, per-minute aggregates kept forever (app/services/history.py)
  ├─ Offline ML inference (app/ml/inference_engine.py + shared ml/predict.py via BV_ML_DIR; models in BV_MODELS_DIR; scikit-learn pinned in backend/requirements.txt)
  ├─ Local REST API + WebSocket Hub (/api/v1/* & /ws/telemetry; rule results pushed every 2 s)
  └─ Static host for the built dashboard (dist/, SPA fallback) on the same port
  ↓  Wi-Fi hotspot of the Pi (10.42.0.1 / battvision.local), no internet
React + TypeScript dashboard in any browser: phone, laptop, Pi kiosk screen (src/ -> dist/)

Development path without hardware:
  tools/fake_serial_esp32.py (pty, packet v1.1)  -> USB Serial Bridge -> Ingest Pipeline
  tools/simulated_esp32_sender.py (packet v1.0)  -> POST /api/v1/telemetry/ingest -> Ingest Pipeline
```

HTTP ingest is for the simulated sender only: it accepts loopback clients unless `BV_ALLOW_LAN_INGEST=1`, and refuses source `SERIAL_HARDWARE`, which arrives only through the serial bridge.

Load path: 2.5 Ω resistive load bank (about 5.1 A discharge), switched by the ESP32 on the backend's `LOAD ON` command. Charge path: 14.6 V 5 A CC-CV charger. Current sign convention (convention 2, database schema 10): positive = charge, negative = discharge, the DALY's native sign; normalized once at ingestion (`backend/app/telemetry/polarity.py`), `power = V × I`, Ah / Wh counters are positive magnitudes. See `docs/deployment/POLARITY_V2_RUNBOOK.md`.

Time base: neither the ESP32 nor the Pi has a real-time clock. The backend stamps `received_at` on every packet and uses it as the sample time when the device sends no plausible timestamp; the dashboard sends the browser's time to `POST /api/v1/time/sync` on connect, and an offset is applied when the Pi is more than 120 s off. A DS3231 RTC module is the hardware fix.

## 2. Shared Hardware Configuration

| Consumer | How it uses `shared/hardware.json` |
|---|---|
| Backend (`backend/app/config.py`) | Loads the file once at import. Derives cell count, nominal / full / cut-off voltage, capacity, energy and the topology string from `series_count` and `parallel_count`. Thresholds, timeouts and validation bounds are read as they are. Host-specific settings (`BV_*`) come from the environment or `.env` instead. |
| Backend API | `GET /api/v1/config` returns the document unchanged. `GET /api/v1/status` reports the derived values under `battery_spec`. |
| Dashboard (`src/`) | Imports `../shared/hardware.json` at build time. |
| Simulators (`backend/tools/simulated_esp32_sender.py`, `backend/tools/fake_serial_esp32.py`) | Read topology and load resistance (the HTTP sender also the idle current). |
| Firmware (`firmware/esp32/include/board_config.h`) | Mirrors the pins, ratios, thresholds and timeouts by hand; both must be changed together. |

A change of pack topology or of an alert level is made in that file only (plus `board_config.h` for the firmware).

## 3. Dashboard architecture

Six pages, one per PRD v4 module, each a lazy route (`src/shell/routes.ts`): **Overview** `/` (3D or 2D pack, headline values, health and alert summary), **Live** `/live` (scope lanes, cell groups, probes, current cross-check, vibration, sensors), **Health** `/health` (SoH ring, SoH-vs-cycles line with EoL projection, capacity tests, wear indicators, model card), **History** `/history` (stacked lanes with min-max bands, sessions, CSV export, print), **Alerts** `/alerts` (now, timeline, rules), **System** `/system` (signal path, Pi, demo controls, settings). The shell (`src/shell/`) adds the status rail, dock, command palette (`⌘K`), toasts, boot sequence, kiosk mode (`K`) and a polite screen-reader summary.

| Layer | Where | What it does |
|---|---|---|
| Hardware model | `shared/hardware.json` → `src/config/hardware.ts` | Every limit, label and scale on screen |
| Data source | `src/services/telemetryController.ts` | DEMO: the seeded simulator (`src/sim/`), 1 Hz, time acceleration; HARDWARE: WebSocket + REST to the backend (`telemetrySocket.ts`, `backendApiService.ts`), reconnect with backoff, stale after 3 s, unavailable after 10 s. HARDWARE never falls back to the simulator |
| Honest values | `src/types/measurement.ts` | Every reading is a `Measurement` with provenance MEASURED / ESTIMATED / SIMULATED / UNAVAILABLE; missing is `null` and shows "--" |
| Stores | `src/stores/` (Zustand) | `telemetryStore` (fast, per tick), `metaStore` (mode, links), `alertStore` (persisted lifecycle), `capacityStore`, `healthStore`, `prefsStore`, view and filter stores. Pages subscribe with selectors, so a tick re-renders only what changed |
| Rules | `src/rules/ruleEngine.ts` | The same 12 rules and test cases as the backend; DEMO evaluates them in the browser, HARDWARE shows the backend's results |
| Rendering | `src/ui/Scope.tsx` (uPlot, decimated), `src/pack/` (three.js, lazy chunk, auto 2D fallback), SVG elsewhere | No chart library beyond uPlot; fonts self-hosted |

The Pi bundle is built with `VITE_DEFAULT_MODE=HARDWARE`, so a phone opening the Pi's address sees measured data first; the Vercel demo starts in DEMO.

## 4. Implementation status

| Component | Status | Notes |
|---|---|---|
| React + TS dashboard, six pages | **Implemented** | Checked at 360–2560 px, 125 % and 150 % zoom and print (`npm run qa:layout` checks 360, 768 and 1440 px); keyboard and screen-reader pass; 360 Vitest tests |
| Python FastAPI backend + WebSocket hub | **Implemented** | API 1.1.0; 286 pytest tests, each on a temporary SQLite file |
| Shared hardware configuration and alert rules | **Implemented** | `shared/hardware.json`, `shared/alert_rule_cases.json` (checked by both test suites) |
| SQLite persistence (schema v8) | **Implemented** | WAL; older databases migrated in place; raw rows 90 days, minute aggregates, cycle observations and capacity labels forever |
| ESP32 → Pi serial bridge | **Implemented** | `app/hardware/serial_bridge.py`, enabled by `BV_SERIAL_PORT`; heartbeat, load commands, link monitoring |
| Fake serial ESP32 / simulated HTTP sender | **Implemented** | `backend/tools/` |
| History aggregation, cycle detection, load-step resistance | **Implemented** | `/api/v1/history/aggregate`, `/api/v1/cycles`, `/api/v1/health/load-steps` |
| Backend-run capacity tests | **Implemented** | Load-bank mode (`LOAD ON`) or manual mode for the BMS-only build (operator connects a resistor; ends at 2.9 V per group or a DALY discharge cut); Ah / Wh integrated from measured current; V-vs-Ah curve stored; a completed test from full stores a capacity label |
| Per-pack calibration and retraining loop | **Implemented, not run on the pack** | Offset (2+ labels) or offset + scale (5+), on only if leave-one-label-out beats the model; versions in `data/models/calibration/`, rollback via the API; export on the System page → `ml/train.py --pack-data` (writes a new model only if no worse) |
| Pack usage (EFC, cycle observations, labels) | **Implemented, not run on the pack** | Discharge Ah / 18 Ah with a 0.3 A dead-band; one observation per equivalent full cycle with load-step IR; automatic label from full charge to 3.0 V per group (`/api/v1/pack/usage`) |
| Coulomb-counting SoC | **Implemented (uncalibrated)** | 18 Ah reference; starts from the DALY's SoC (or the packet's), resets to 100 % at 14.6 V with tapered current; labelled ESTIMATED |
| Offline Pi install | **Implemented, not run on a Pi yet** | `deploy/build_bundle.sh` (laptop) and `deploy/setup_pi.sh` (Pi): no internet, non-root service, verified start; hotspot via `deploy/setup_hotspot.sh` |
| ESP32-S3 firmware | **Compiles cleanly (`pio run`), host-tested logic, not bench verified** | Packet v1.1, command protocol, local alarms and load cut, task watchdog; GPIO map provisional |
| DALY Smart BMS data | **Implemented, scaling unverified** (0x90–0x98 in `lib/bv_core/daly_protocol`, host-tested) | Adapter reports `NOT_CONFIGURED` / `CONNECTED` / `LOST` from the packet v1.1 `bms` block |
| Edge ML SoH / RUL model | **Implemented, not validated on the pack** | Gradient Boosting (SoH) and Random Forest (RUL) models, version 2.0.0, trained on Severson 2019 (`ml/REPORT.md`). Shipped in the Pi bundle and the Docker image, and smoke-tested at install. Model 2.0.0 estimates the pack from its first cycle observation with an internal resistance, with the stage, confidence tier and MAE band of that stage. SoH is shown with its held-out MAE; RUL is shown as indicative with held-out and cross-validated MAE. The dataset replay demo is off by default. |

## 5. Safety & Electrical Engineering Boundaries

- The **DALY Smart BMS LiFePO4 4S 12 V 60 A** is the only protection authority. The dashboard thresholds are monitoring alerts and must sit inside the DALY trip settings.
- BattVision software never issues charge commands, never alters BMS protection settings, and never bypasses hardware interlocks. The only actuator it drives is the load-bank MOSFET (GPIO7), and only for a capacity test: the backend sends `LOAD ON <id>` at the start and `LOAD OFF` on every stop.
- The load cut does not depend on the Pi. The firmware switches the load off by itself and reports `LOAD_FORCED_OFF` (`firmware/esp32/lib/bv_core/load_safety`) when:
  - the Pi's `HB` heartbeat is missing for 10 s;
  - the pack is below 10.0 V, or a DALY group is below 2.5 V (cut-off: the test COMPLETES);
  - T3 ≥ 85 °C, or T3 is missing for 5 s while loaded;
  - any local critical alarm fires except under-voltage. The backend aborts the test on any critical alert except under-voltage, on a lost link, or on a backend restart. This is an additional measure, not battery protection.
- 60 A is the BMS rating, not the operating current. Normal load-bank current is about 5.1 A and the charger delivers 5 A; the pack is fused at 15 A.
- Never connect pack voltage (up to `14.6 V`) or a series tap directly to an ADS1115 or ESP32-S3 input. The taps B1-B3 go through the dividers listed in `ads1115_channels` (÷2, ÷3, ÷4).
- The ACS758-50B is a cross-check for the INA226; its ±50 A span is the sensor range, not a current the system is meant to carry.
- Charge only with the 14.6 V 5 A CC-CV charger through the DALY BMS.
- The backend is a LAN-only service without user accounts: CORS and the WebSocket accept only listed or same-origin browser origins, and HTTP ingest is loopback-only by default (see `docs/api/API_AND_TELEMETRY_SPEC.md` section 7).
