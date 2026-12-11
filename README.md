<div align="center">

# BattVision

**Offline Edge Battery Diagnostics, Usage Tracking & Prognostics Platform**

[![Demo Video](https://img.shields.io/badge/YouTube-Live%20Demo%20Walkthrough-FF0000?style=for-the-badge&logo=youtube&logoColor=white)](https://youtu.be/modfmFWHxbY)
[![Pack](https://img.shields.io/badge/Pack-BV--PACK--4S3P%20LiFePO4-2f855a?style=for-the-badge)](#as-built-hardware-configuration)
[![Frontend](https://img.shields.io/badge/React%20%2B%20TypeScript-Vite%206-1f6feb?style=for-the-badge)](#tech-stack)
[![Backend](https://img.shields.io/badge/FastAPI%20%2B%20SQLite-Edge%20Python-0d9488?style=for-the-badge)](#tech-stack)
[![ML](https://img.shields.io/badge/Edge%20ML-SoH%20%26%20RUL%20v2.0.0-d97706?style=for-the-badge)](#machine-learning-soh--rul)

**[Watch the Live System Demo on YouTube](https://youtu.be/modfmFWHxbY)**

</div>

---

BattVision is an offline-first monitoring, health analytics, and fault diagnostics platform built for the **BV-PACK-4S3P** LiFePO4 battery pack (`12 x HX IFR32700`, `12.8 V` nominal, `18 Ah`, `230.4 Wh`).

An **ESP32-S3** reads pack telemetry from a **DALY Smart BMS** over CAN and vibration data from an **MPU6050** accelerometer, streaming newline-delimited JSON frames over USB serial to a **Raspberry Pi 4**. The Pi persists telemetry in **SQLite**, runs state-aware diagnostic rules, tracks partial-cycle usage (equivalent full cycles), evaluates **SoH / RUL** models locally, and serves the React dashboard over the local network with **zero cloud dependency**.

Every measurement displayed in the UI explicitly carries its provenance: **MEASURED**, **ESTIMATED** (Coulomb-counted SoC and ML predictions), **SIMULATED** (`DEMO` mode and Severson dataset replay), or **UNAVAILABLE** (`--`). In `HARDWARE` mode, missing data is never masked with zeros or simulated fallbacks.

---

## System Architecture

> **Architecture Diagram Placeholder**
>
> _Diagram coming soon: `docs/assets/architecture.png` will be attached here._

```text
+-----------------------------------------------------------------------------------+
|                                  BATTERY & SENSORS                                |
|   BV-PACK-4S3P (12 x 32700 LiFePO4)  -->  DALY Smart BMS (4S 60A, Protection Auth) |
|                                      -->  MPU6050 (3-Axis Vibration, I2C 0x68)    |
+-----------------------------------------+-----------------------------------------+
                                          | CAN (250 kbit/s, TJA1050) + I2C
                                          v
+-----------------------------------------------------------------------------------+
|                              EMBEDDED ACQUISITION NODE                            |
|   PCBCupid Glyph ESP32-S3: Packet framing (v1.1 JSON), vibration RMS/peak, 1 Hz   |
+-----------------------------------------+-----------------------------------------+
                                          | USB-C Serial (115200 baud)
                                          v
+-----------------------------------------------------------------------------------+
|                            RASPBERRY PI 4 EDGE BACKEND                            |
|   FastAPI + Uvicorn  -->  Validation & Ingestion  -->  SQLite (WAL, Schema v8)    |
|   Alert Rules v2 (Debounce + Hysteresis)  |  EFC Tracker & Auto Capacity Labels   |
|   Edge ML Runtime (SoH Gradient Boosting + RUL Random Forest + Pack Calibration)  |
+-----------------------------------------+-----------------------------------------+
                                          | REST + WebSockets (Local LAN / Hotspot)
                                          v
+-----------------------------------------------------------------------------------+
|                              OFFLINE REACT DASHBOARD                              |
|   3D WebGL / 2D Pack  |  Live Scopes  |  Health & Replay  |  History  |  Alerts   |
+-----------------------------------------------------------------------------------+
```

---

## Hardware & Wiring

> **Full Project Wiring Diagram Placeholder**
>
> _Diagram coming soon: `docs/assets/wiring.png` will be attached here._

All physical pack parameters, GPIO mappings, fitted sensor flags, BMS protection trip references, alert thresholds, and timeouts live in a single source of truth: [`shared/hardware.json`](shared/hardware.json) (`config_version 5.3.0`). The backend reads it at startup, the frontend bundles it, and `GET /api/v1/config` serves it.

### As-Built Hardware Configuration (`BV-PACK-4S3P`)

| Subsystem | As-Built Specification | Notes / Status |
| :--- | :--- | :--- |
| **Battery Pack** | `BV-PACK-4S3P` LiFePO4 (`12 x HX IFR32700`) | `12.8 V` nominal, `14.6 V` full, `10.0 V` cut-off, `18 Ah`, `230.4 Wh` (`U`-path busbar layout) |
| **BMS** | DALY Smart BMS LiFePO4 4S 12 V 60 A | Connected via **CAN** (`250 kbit/s`, extended IDs); Bluetooth remains on `UART-1`. **Only protection authority** |
| **Controller** | PCBCupid Glyph ESP32-S3 | `CAN TX: GPIO 17`, `CAN RX: GPIO 18` (TJA1050), `I2C SDA: GPIO 8`, `I2C SCL: GPIO 9` |
| **Active Sensors** | DALY CAN telemetry + MPU6050 (`I2C 0x68`) | Voltage, current, SoC, 4 cell voltages, 4 NTC probes (`T1-T4`), balancing, faults, RMS/peak vibration |
| **Edge Computer** | Raspberry Pi 4 Model B (4 GB) | Debian 13, Python 3.13, FastAPI on port `8090` (`sirapay`), optional on-demand hotspot |
| **Expansion Slots** | `INA226`, `ADS1115`, `ACS758-50B`, `DS18B20`, `2.5 Ohm` load bank | Declared with `"fitted": false` in `shared/hardware.json`; rules and UI adapt automatically |

> **Current Sign Convention:** Positive current (`+`) = discharge, negative current (`-`) = charge.

---

## Dashboard Capabilities

| Route | Page | What It Provides |
| :--- | :--- | :--- |
| `/` | **Overview** | Interactive 3D WebGL pack (`Three.js` / R3F with automatic 2D SVG fallback), headline readouts, vibration RMS micro-trace, SoH/RUL summary, and active alert count |
| `/live` | **Live Telemetry** | Synchronized `uPlot` oscilloscope lanes (`V`, `I`, `P`, `SoC`), 4 series-group voltages with resting/load imbalance, `T1-T4` thermal probes, vibration RMS/peak + XYZ axes, and cross-check panels |
| `/health` | **Health & ML** | **Live Pack** vs. **Lab Replay (Demo)** switcher, SoH ring, capacity-over-life trajectory against Severson reference curve, stage confidence tier, EFC usage tracker (`UsagePanel`), per-pack calibration status, and capacity test bay |
| `/history` | **History** | `1 h`, `24 h`, `7 d`, `30 d`, and custom range stacked lanes with min-max bands, brush zoom, automatic charge/discharge session detection, provenance-tagged CSV export, and printable report |
| `/alerts` | **Alerts** | Active and historical alerts with acknowledge/clear lifecycle, BMS trip threshold reference column, and live state of all diagnostic rules (`info`, `warning`, `critical` with debounce & hysteresis) |
| `/system` | **System** | End-to-end `SignalPathView` (ESP32 -> USB -> Pi -> DB -> Dashboard), fitted vs. live `SensorsPanel`, Pi CPU/RAM/disk/DB metrics, pack training data export, demo scenario controls, and settings |

### Navigation & Demo Controls
- **`Cmd+K` / `Ctrl+K`:** Opens the Command Palette (jump to routes, toggle `DEMO` / `HARDWARE` mode, switch fault scenarios, export CSV, toggle kiosk mode).
- **`K`:** Toggles Kiosk Mode (full-screen presentation view with optional 20 s page rotation).
- **7 Built-in Demo Scenarios (`DEMO` mode):** `Normal`, `Cell overheating`, `Probe disconnected`, `Cell imbalance`, `Heatsink hot`, `BMS link lost`, and `Pi link lost`, plus time acceleration (`1x`, `10x`, `60x`, `240x`).

---

## Alert Rule Engine (Dual Implementation)

The diagnostic rule engine is implemented symmetrically on both sides and verified against one shared test suite ([`shared/alert_rule_cases.json`](shared/alert_rule_cases.json)):
- **Backend (authority in `HARDWARE` mode):** [`backend/app/diagnostics/alert_rules.py`](backend/app/diagnostics/alert_rules.py)
- **Frontend (`DEMO` mode & local visibility):** [`src/rules/ruleEngine.ts`](src/rules/ruleEngine.ts)

Key properties:
- **Multi-tier thresholds:** `INFO`, `WARNING`, and `CRITICAL` levels aligned to warn before the DALY BMS protection trips (`bms_protection`).
- **State-aware evaluation:** Separate limits for `CHARGE`, `DISCHARGE`, `REST`, and a 30-minute post-charge relaxation window (`post_charge_settle_s`).
- **Anti-flap protection:** `5 s` default debounce (`10 s` for current, temperature, and vibration) plus per-rule clear hysteresis (`clear_margin`).
- **Strict missing-data handling:** Any rule missing required inputs evaluates to `NOT_EVALUATED`, never `PASS`.

---

## Machine Learning (SoH / RUL)

BattVision trains two non-invasive prognostics models (`v2.0.0`, feature schema v2) on **124 physical LFP cells** (`99` train / `25` held out, `99,256` cycle rows) from [Severson et al. (2019), Nature Energy](https://doi.org/10.1038/s41560-019-0356-8).

- **Causal Features v2:** Uses only cycle count, relative load-step internal resistance (`ir_rel`), resistance slope (`ir_slope`), cell temperatures (`tavg`, `tmax`), and history length (`window_len: 1..20`). Measured capacity is **never** required at inference time.
- **Stage Confidence Tiers:** Predictions begin from the **very first cycle observation** (`1-4`, `5-19`, and `20+` observations) and report the stage's held-out error band from [`ml/models/model_card.json`](ml/models/model_card.json).

| Target | Selected Algorithm | Held-Out MAE | Held-Out RMSE | Held-Out R² | Output Status |
| :--- | :--- | :---: | :---: | :---: | :--- |
| **SoH (%)** | Gradient Boosting | `1.27 pp` | `1.91 pp` | `0.810` | `ESTIMATED` + stage band |
| **RUL (cycles)** | Random Forest | `242.6 cycles` | `365.0 cycles` | `0.225` | `ESTIMATED` (**indicative**) |

### Everyday EFC Usage, Calibration & Retraining Loop
1. **Equivalent Full Cycles (EFC):** [`backend/app/services/pack_usage.py`](backend/app/services/pack_usage.py) integrates `discharge Ah / 18 Ah` across partial cycles. Each whole-number EFC closes an observation window with median load-step internal resistance, temperatures, depth of discharge, and resting imbalance.
2. **Automatic Capacity Labels:** Detects full-charge (`>= 14.4 V` at taper current) followed by a continuous discharge down to `3.0 V` per group, storing measured capacity labels independently of BMS SoC.
3. **Per-Pack Calibration:** From 2+ capacity labels, [`backend/app/ml/calibration.py`](backend/app/ml/calibration.py) fits an offset (or offset + scale from 5+ labels) using leave-one-label-out cross-validation, applying it **only if it beats the uncorrected model**, with full version history and API rollback.
4. **Offline Retraining:** Export pack data from the System page (`/system`) and run `ml/train.py --pack-data <file>` on a workstation; new artifacts are written only if cross-validation matches or improves baseline accuracy.

> **Transfer Limitation:** Models are trained on 1.1 Ah 18650 LFP lab cells and must be validated against measured capacity ageing on the 6 Ah 32700 4S3P bench pack. See [`ml/REPORT.md`](ml/REPORT.md) for full evaluation details and limitations.

---

## Tech Stack

- **Frontend:** React 18, TypeScript 5.6, Vite 6, React Router 7, Zustand, Three.js / React Three Fiber, uPlot, Motion, Vitest
- **Backend:** Python 3.11+, FastAPI, Uvicorn, Pydantic v2, SQLite (WAL mode, Schema v8), Pytest
- **Machine Learning:** scikit-learn (`1.9.1`), pandas, numpy, scipy, joblib
- **Embedded Firmware:** PlatformIO, Arduino / ESP-IDF (`PCBCupid Glyph ESP32-S3`), native C++ unit tests

---

## Quick Start

### 1. Frontend Dashboard (`DEMO` Mode)
Requires Node 20+:

```bash
npm ci
npm run dev
```

Open **`http://localhost:5173`**.

### 2. Edge Backend (`HARDWARE` / Replay Mode)
Requires Python 3.11+ (`uv` or `venv`):

```bash
cd backend
uv venv --python 3.11 .venv
uv pip install -r requirements.txt
BV_SERIAL_PORT= .venv/bin/python -m app
```

The backend runs on **`http://127.0.0.1:8000`** (or port `8090` on the Pi deployment) and also serves the built production SPA (`npm run build`) at `/`.

### 3. Enable the Health Page ML Dataset Replay Demo
To stream the held-out Severson test cell (`2018-04-12_c41`) through the live models on `/health` (`SIMULATED` banner), run the backend from the repository root with an absolute `BV_MODELS_DIR`:

```bash
cd backend && BV_DEMO_REPLAY=1 BV_MODELS_DIR="$PWD/../ml/models" BV_SERIAL_PORT= .venv/bin/python -m app
```

### 4. Simulate ESP32 Telemetry Without Physical Hardware
Use the virtual PTY serial emulator (passes through the real serial bridge):

```bash
cd backend && .venv/bin/python -m tools.fake_serial_esp32 --accel 60
```

Then start the backend with `BV_SERIAL_PORT=<printed_pty_path>`. Alternatively, stream over HTTP using:

```bash
backend/.venv/bin/python backend/tools/simulated_esp32_sender.py --interval 1 --count 0
```

---

## Verification & Checks

Run all test suites across frontend, backend, ML, and firmware host tests:

```bash
# Frontend typecheck, 360 Vitest tests, and production bundle
npm run typecheck && npm test && npm run build

# Backend integration, alert rules v2, EFC usage, calibration, and ML inference (286 tests)
cd backend && .venv/bin/python -m pytest -q

# ML smoke test & feature/retraining tests (14 tests)
cd backend && BV_MODELS_DIR=../ml/models .venv/bin/python -m tools.ml_smoke_test
ml/venv/bin/python -m pytest -q ml/tests

# Firmware hardware-free unit tests (21 native tests)
cd firmware/esp32 && pio test -e native
```

---

## Deployment

| Target | Workflow | Guide |
| :--- | :--- | :--- |
| **Raspberry Pi 4 (Offline Bundle)** | Run `deploy/build_bundle.sh` on a laptop to compile `dist/`, package `ml/` + trained `.joblib` artifacts, and download Linux `aarch64` wheels. On the Pi, run `sudo ./battvision/setup_pi.sh` (non-root `battvision` user, systemd `Restart=always`, port `8090`). Optional on-demand AP via `setup_hotspot.sh`. | [`docs/deployment/DEPLOYMENT_GUIDE.md`](docs/deployment/DEPLOYMENT_GUIDE.md) |
| **Docker (x86 / Cloud Host)** | Multi-stage non-root image (`Dockerfile`) running ML smoke check during build; mount a persistent volume at `/app/data`. | [`Dockerfile`](Dockerfile) |
| **Vercel (Static Demo)** | Static Vite build via `vercel.json` serving `DEMO` mode only. | [`vercel.json`](vercel.json) |

---

## Documentation Index

| Document | Contents |
| :--- | :--- |
| [`docs/architecture/SYSTEM_ARCHITECTURE.md`](docs/architecture/SYSTEM_ARCHITECTURE.md) | System layers, data flow, provenance rules, safety boundaries |
| [`docs/api/API_AND_TELEMETRY_SPEC.md`](docs/api/API_AND_TELEMETRY_SPEC.md) | Telemetry packet v1.0 / v1.1 contracts, REST & WebSocket API, SQLite schema v8, Alert Rules v2 |
| [`docs/integration/HARDWARE_AND_DEPLOYMENT_GUIDE.md`](docs/integration/HARDWARE_AND_DEPLOYMENT_GUIDE.md) | ESP32 serial bridge, virtual sender, clock sync, environment variables, bench checklist |
| [`docs/integration/BENCH_BRINGUP.md`](docs/integration/BENCH_BRINGUP.md) | Step-by-step hardware power-on and sensor verification checklist |
| [`docs/deployment/DEPLOYMENT_GUIDE.md`](docs/deployment/DEPLOYMENT_GUIDE.md) | Offline Pi installation, dataset replay toggles, ML retraining loop, Docker & Vercel |
| [`docs/VIVA_DEMO.md`](docs/VIVA_DEMO.md) | Live demonstration runbook, test numbers, and fallback plan |
| [`ml/REPORT.md`](ml/REPORT.md) | Full Severson 2019 training methodology, stage metrics, and limitations |

---

## Safety & Hardware Status Note

BattVision is strictly a **monitoring, diagnostic, and prognostic platform**. The **DALY Smart BMS** remains the sole independent hardware protection authority; BattVision never sends charge/discharge control overrides or bypasses hardware interlocks.

> **Hardware Verification Notice:** Host unit tests (`pio test -e native`: 21/21) verify the firmware protocol and safety logic off-target, while the `firmware/esp32` source still reflects the earlier pinout prior to syncing with `shared/hardware.json` v5.3.0 (`check_config.py`). Complete the physical bench checks in [`docs/integration/BENCH_BRINGUP.md`](docs/integration/BENCH_BRINGUP.md) (especially DALY current sign verification and `bms_protection` readback) before relying on live hardware thresholds.
