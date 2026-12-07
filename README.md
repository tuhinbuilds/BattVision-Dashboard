# BattVision

Offline monitoring, health tracking and capacity testing for the **BV-PACK-4S3P** LiFePO4 bench pack (PRD v4.0):
- the pack is 12 × HX IFR32700 cells in 4S3P: 12.8 V nominal, 14.6 V full, 10.0 V cut-off, 18 Ah, 230.4 Wh;
- an ESP32-S3 reads the sensors and the DALY BMS and streams JSON over USB to a Raspberry Pi 4;
- the Pi stores everything in SQLite and serves this dashboard over its own Wi-Fi hotspot, with no internet.

Every value on screen says where it came from: **measured**, **estimated** (SoC and model outputs), **simulated** (DEMO mode, hatched) or **unavailable** ("--"). HARDWARE mode never falls back to simulated data.

## The hardware

| Subsystem | Specification |
|---|---|
| Pack | `BV-PACK-4S3P`, 4S3P LiFePO4, 3.2 V / 6 Ah cells |
| BMS | DALY Smart BMS LiFePO4 4S 12 V 60 A over UART to the ESP32. It is the **only protection authority**; the dashboard monitors and alerts |
| Controller | PCBCupid Glyph ESP32-S3 (`firmware/esp32/`, PlatformIO) |
| Sensors | INA226 `0x40` (pack V and I, primary) · ADS1115 `0x48` (series taps B1–B3, ACS758-50B cross-check) · 4 × DS18B20 (T1, T2 cells · T3 load heatsink · T4 ambient) · MPU6050 `0x68` (vibration) |
| Edge computer | Raspberry Pi 4 Model B (4 GB): FastAPI backend, SQLite, the built dashboard, Wi-Fi hotspot |
| Load / charger | 2.5 Ω load bank (about 5.1 A), switched by the ESP32 only for capacity tests · 14.6 V 5 A CC-CV charger |

Current sign: positive = discharge.

All of this lives in **one file**, `shared/hardware.json`: pack, pins, sensors, probe roles, the DALY's trip settings (`bms_protection`, to verify), alert thresholds with their debounce and hysteresis, timeouts. The backend reads it at start-up, the dashboard bundles it, and `GET /api/v1/config` returns it.

The alert rules are implemented twice:
- in the backend (`backend/app/diagnostics/alert_rules.py`);
- in the dashboard (`src/rules/ruleEngine.ts`).

Both pass the same `shared/alert_rule_cases.json`. The rules warn before the DALY trips: info / warning / critical levels, state-aware (charging, discharging, rest), a 5 s debounce (10 s for current and temperature) and a safer value to clear. Rules and limits: `docs/api/API_AND_TELEMETRY_SPEC.md` section 5.

## The dashboard

| Page | What it is for |
|---|---|
| **Overview** `/` | The pack in 3D (or 2D on weak devices), the four headline values, health and alert summary |
| **Live** `/live` | Synchronised scope lanes (V, I, P, SoC) plus four group voltages with imbalance, T1–T4 with their own limits, INA226 vs ACS758, vibration and sensor status |
| **Health** `/health` | State of health ring and the SoH-vs-cycles line with a dataset reference curve and RUL estimates when measured cycle history is available. Run a capacity test, see its V–Ah curve, wear indicators (load-step resistance, sag, imbalance trend) and the model card |
| **History** `/history` | 1 h / 24 h / 7 d / 30 d / custom range. Stacked lanes with min–max bands, brush to zoom, charge and discharge sessions, CSV export with provenance, printable report |
| **Alerts** `/alerts` | What is wrong now, then the alert timeline (acknowledge, cleared history), then the 12 rules with their live state |
| **System** `/system` | The signal path ESP32 → USB → Pi → dashboard with every hop's health, Pi metrics, demo controls (scenarios, profiles, time acceleration) and settings |

Ways to move around:
- `⌘K` / `Ctrl K` opens the command palette (pages, mode, scenarios, export, kiosk).
- `K` toggles kiosk mode, which can cycle the pages every 20 s.
- It works from a 390 px phone to a 2560 px screen, with keyboard and screen reader, and in reduced-motion mode.

**DEMO** mode runs a seeded 4S3P simulator in the browser, with seven fault scenarios: overheating cell, disconnected probe, imbalance, hot heatsink, BMS link lost, Pi link lost.

**HARDWARE** mode shows only what the backend sends.

## Run it

**Dashboard (DEMO):** needs Node 20+.

```bash
npm ci
```

```bash
npm run dev
```

Then open http://localhost:5173.

**Backend:** needs Python 3.11.

```bash
cd backend && uv venv --python 3.11 .venv && uv pip install -r requirements.txt
```

```bash
cd backend && BV_SERIAL_PORT= .venv/bin/python -m app
```

The backend listens on http://127.0.0.1:8000. After `npm run build` it also serves the built dashboard there.

**Feed it without hardware.** Use a fake ESP32 on a pseudo-terminal, which goes through the real serial bridge:

```bash
cd backend && .venv/bin/python -m tools.fake_serial_esp32 --accel 60
```

Then start the backend with `BV_SERIAL_PORT=<printed path>`. Or use the simpler HTTP sender:

```bash
backend/.venv/bin/python backend/tools/simulated_esp32_sender.py --interval 1 --count 0
```

**Checks:**

```bash
npm run typecheck && npm test && npm run build
```

```bash
cd backend && .venv/bin/python -m pytest -q
```

`npm test` runs 347 Vitest tests. The backend's pytest runs 233 tests, each on a temporary SQLite file, and `ml/tests` 14; the ML tests fail (not skip) when the pinned ML runtime or the models are missing.

## Deploy

| Target | How | Guide |
|---|---|---|
| **Raspberry Pi 4, offline** | On the laptop, `deploy/build_bundle.sh` builds `dist/` and downloads aarch64 wheels into one archive. On the Pi, `sudo ./battvision/setup_pi.sh` installs it with no internet, runs as the non-root user `battvision` (in `dialout`) with `Restart=always`, and checks that it answers. `setup_hotspot.sh` makes the Pi an access point, so phones open `http://10.42.0.1:8000` or `http://battvision.local:8000` | `docs/deployment/DEPLOYMENT_GUIDE.md` §1 |
| **Vercel** (online demo link) | Static build via `vercel.json`, DEMO mode only | §2 |
| **Docker** (x86 or cloud demo host) | Non-root image with a HEALTHCHECK; mount a volume on `/app/data` | §4 |

## Machine learning (SoH / RUL)

`ml/` trains two Random Forest models on the Severson 2019 LFP dataset: 124 lab cells, of which 25 are held out.

| Target | Held-out MAE | Cross-validated MAE | Shown as |
|---|---|---|---|
| SoH | ≈1.2 pp | ≈1.2 pp | ESTIMATED, with its MAE |
| RUL | ≈156 cycles | ≈104 cycles | **indicative**, with both errors |

The full evaluation and its limits are in `ml/REPORT.md`.

The backend loads the models and the shared code (`ml/predict.py`, `ml/battvision_ml/`) through two settings:
- `BV_MODELS_DIR`, the model files;
- `BV_ML_DIR`, the code (default `ml/`).

The pinned runtime is in `backend/requirements.txt`. On the real pack the models predict from the **first cycle observation**: one is stored each time the pack's equivalent full cycles (discharge Ah / 18 Ah) pass a whole number, with the median load-step resistance of that window. Each prediction carries its stage (1-4, 5-19 or 20+ observations) and the confidence tier and error band that `ml/models/model_card.json` measured for that stage. Until the first observation with a resistance, pack SoH and RUL read "unavailable". A measured capacity (manual capacity test, or a full charge followed by a discharge to 3.0 V per group) is shown separately as the measured SoH. From 2 such labels the Pi calibrates the model SoH for this pack (used only if it beats the uncorrected model in leave-one-label-out; versions kept, rollback via the API). Retraining with every pack's data is a manual loop: export on the System page → `ml/train.py --pack-data <file>` on a laptop (writes a new model only if it is no worse) → rebuild the bundle → reinstall; see `docs/deployment/DEPLOYMENT_GUIDE.md` (Retraining loop).

**Train** (laptop; needs the raw `.mat` files in `ml/data/raw/`). Retraining also rewrites `src/data/reference_ageing.json`:

```bash
python3.11 -m venv ml/venv
```

```bash
ml/venv/bin/python -m pip install -r ml/requirements-lock.txt
```

```bash
ml/venv/bin/python ml/train.py
```

**Check the models load:**

```bash
cd backend && BV_MODELS_DIR=../ml/models .venv/bin/python -m tools.ml_smoke_test
```

**Deploy to the Pi:** `deploy/build_bundle.sh` ships the code, models and wheels. `setup_pi.sh` installs them, runs the smoke test and checks the service reports `DEPLOYED`.

**Replay demo:** shows a held-out lab cell through the models, labelled SIMULATED. It is off by default.

| Where | On | Off |
|---|---|---|
| Laptop | From the repository root, start the backend with `BV_DEMO_REPLAY=1 BV_MODELS_DIR="$PWD/ml/models"` (an absolute path: a relative one is resolved from the backend's directory) | Start it without `BV_DEMO_REPLAY` |
| Pi | `sudo ./battvision/setup_pi.sh --demo-replay` | `sudo ./battvision/setup_pi.sh --no-demo-replay` |

Steps: `docs/deployment/DEPLOYMENT_GUIDE.md` (Severson dataset replay).

## Documentation

- `docs/architecture/SYSTEM_ARCHITECTURE.md`: data flow, dashboard layers, status, safety boundaries.
- `docs/api/API_AND_TELEMETRY_SPEC.md`: packets v1.0 / v1.1, REST and WebSocket, pack usage (`/api/v1/pack/usage`), alert rules, SQLite schema v8, security.
- `docs/integration/HARDWARE_AND_DEPLOYMENT_GUIDE.md`: fake and real ESP32, serial bridge, command protocol, clock, environment variables, the bench checklist.
- `docs/deployment/DEPLOYMENT_GUIDE.md`: Pi (offline bundle, service, hotspot), Vercel, laptop, Docker.
- `docs/VIVA_DEMO.md`: start commands, the 10-minute demo order, the ML numbers, fallback plan and morning checklist.

## Not verified on real hardware yet

The firmware compiles cleanly (`cd firmware/esp32 && pio run`) and its hardware-free logic passes host tests (`pio test -e native`): DALY UART protocol, load failsafes and sensor bring-up. It has not run on the real board yet. Still provisional or open:
- the GPIO map (`gpio_provisional` in `shared/hardware.json`);
- the DALY field layouts and scaling, all marked unverified against the official DALY document;
- the INA226 shunt value, the DS18B20 ROM ids, the ACS758 parameters, the thresholds and the T3 heatsink limits.

Every hardware-dependent value is listed in `shared/hardware.json` (`firmware` block). `python3 firmware/esp32/tools/check_config.py` checks that `board_config.h` matches it. First power-on, step by step: `docs/integration/BENCH_BRINGUP.md`.
