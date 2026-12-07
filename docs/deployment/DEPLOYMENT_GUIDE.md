# BattVision deployment guide

BattVision runs in three places:

| Where | What runs | Data | Guide |
|---|---|---|---|
| **Raspberry Pi 4 on the bench** (the real target, PRD v4) | FastAPI backend + SQLite + the built dashboard, one process, offline, own Wi-Fi hotspot | Real ESP32-S3 packets over USB serial | §1 |
| **Vercel** (online demo link) | The dashboard only, static | DEMO mode: the in-browser simulator, labelled SIMULATED | §2 |
| **Laptop** (development) | Vite dev server + backend, or the backend serving `dist/` | Simulator, fake ESP32, or a real ESP32 on USB | §3 |

A Docker image exists for an x86 or cloud demo host (§4); the Pi does not use it.

---

## 1. Raspberry Pi 4, offline

The Pi needs **no internet, no Node and no apt** to install. The laptop builds everything once into one archive:
- the dashboard is built on the laptop (`dist/`);
- the backend's Python packages are downloaded on the laptop as wheels for linux/aarch64;
- the Pi installs from that archive with `pip install --no-index`.

### 1.1 What you need

- Raspberry Pi 4 Model B with **64-bit Raspberry Pi OS** (Bookworm or later; `uname -m` must say `aarch64`).
- Its Python version: run `python3 -V` on the Pi. Bookworm ships 3.11 (the default), Trixie 3.13.
- On the laptop:
  - Node 20+ with `node_modules` installed (`npm ci` once, online);
  - [uv](https://docs.astral.sh/uv/) (`brew install uv`) or a Python 3 with pip.

### 1.2 Build the bundle (laptop, online)

```bash
deploy/build_bundle.sh
```

For a Pi on Python 3.13 or with a newer glibc, set the versions first:

```bash
PI_PYTHON=3.13 PI_GLIBC=2_41 deploy/build_bundle.sh
```

The script:
1. type-checks and builds the dashboard into the bundle. That build starts in **HARDWARE** mode on a visitor's first open (`VITE_DEFAULT_MODE=HARDWARE`). The repo's own `dist/` and the Vercel build still start in DEMO.
2. runs `deploy/download_wheels.sh`. It downloads every package in `backend/requirements.txt`, plus `greenlet` and `pip`, as wheels for linux/aarch64. With uv present it then resolves `requirements.txt` against those wheels alone, using the Pi's platform markers. So the bundle is proven complete before it leaves the laptop.
3. assembles `deploy/out/battvision/`:

   | Path | Contents |
   |---|---|
   | `dist/` | built dashboard |
   | `wheels/` | Python wheels |
   | `backend/app`, `backend/tools` | backend code |
   | `shared/` | hardware config |
   | `setup_pi.sh`, `setup_hotspot.sh` | install scripts |
   | `battvision-backend.service` | systemd unit |
   | `env.example` | example `.env` |
   | `BUILD_INFO` | build details |

4. packs that folder as `deploy/out/battvision-pi.tar.gz`, about 20 MB.

To copy the archive at the same time, give the Pi's address:

```bash
deploy/build_bundle.sh pi@<pi-address>
```

Otherwise copy it any way you like, for example with `scp` or a USB stick.

### 1.3 Install (Pi, offline)

```bash
tar xzf battvision-pi.tar.gz
```

```bash
sudo ./battvision/setup_pi.sh
```

`setup_pi.sh` uses `set -euo pipefail` and stops at the first error. It does this:

1. **Checks:** it runs as root on aarch64, the Pi's Python matches the wheels, and the bundle is complete.
2. **Creates the service user `battvision`:** a system user with no login shell, in the `dialout` group so it can open the ESP32 serial port.
3. **Installs to `/opt/battvision`:**
   - Code (`dist/`, `shared/`, `backend/app`, `backend/tools`) is owned by root and read-only for the service.
   - `data/` (the SQLite database, exports, models) belongs to `battvision`. A database from an older root-run install is kept and handed over.
   - `/opt/battvision/.env` is created from the example only if it does not exist. It is readable by the service.
4. **Creates the venv `backend/.venv`** with `python3 -m venv --without-pip`, then runs pip from its own wheel. This works even where `python3-venv` / ensurepip is missing. It installs everything from `wheels/` with `--no-index`, checks the imports and precompiles the code.
5. **Installs and starts the systemd unit** `battvision-backend.service`: `User=battvision`, `Restart=always`, never gives up restarting, starts at boot, read-only file system except `data/`.
6. **Verifies the service really started.** The script fails, printing the last 60 log lines, unless:
   - within 30 s `/api/v1/health` answers JSON and `/` serves the dashboard;
   - 5 s later the unit is still active with no restarts;
   - the unit runs as `battvision`.

Re-running the script is an upgrade. It replaces the code, the venv and the unit, and keeps `data/` and `.env`.

### 1.4 Connect the ESP32-S3

`/opt/battvision/.env` starts with `BV_SERIAL_PORT=/dev/ttyACM0` (ESP32-S3 native USB CDC).

1. Plug the ESP32-S3 into the Pi.
2. Find its stable name:

   ```bash
   ls -l /dev/serial/by-id/
   ```

   A board with a USB-UART chip appears as `/dev/ttyUSB0` instead.
3. Put that path in `/opt/battvision/.env`, for example `BV_SERIAL_PORT=/dev/serial/by-id/usb-Espressif_..._if00`.
4. Restart the service:

   ```bash
   sudo systemctl restart battvision-backend.service
   ```

5. Check the link:

   ```bash
   curl -s http://127.0.0.1:8000/api/v1/status
   ```

   `link.esp32_link` should be `CONNECTED`, with `frames_per_s` near 1. In the dashboard, System → Signal path shows every hop.

The bridge retries every 2 s, so the ESP32 can be plugged in before or after the service starts. More detail, including the command protocol and the clock, is in `docs/integration/HARDWARE_AND_DEPLOYMENT_GUIDE.md` §3.

### 1.5 Wi-Fi hotspot for phones

The Pi can be its own access point, so phones and laptops reach the dashboard with no router. Run this once on the Pi, from a keyboard or over Ethernet: if you are connected over Wi-Fi, it ends your SSH session.

```bash
sudo BV_WIFI_COUNTRY=IN BV_HOTSPOT_PASSWORD='choose-8+-chars' /opt/battvision/setup_hotspot.sh BattVision
```

`BV_WIFI_COUNTRY` is needed only if the Wi-Fi country was never set. Use your own two-letter code.

The script:
- needs NetworkManager (Raspberry Pi OS Bookworm or later);
- sets the hostname to `battvision`;
- creates the connection `battvision-hotspot`: WPA2-AES, 2.4 GHz, `10.42.0.1/24`, DHCP and DNS for the clients, starts at boot;
- brings the connection up and checks that it is active.

Then on a phone:

1. Join the Wi-Fi `BattVision`.
2. Open **http://10.42.0.1:8000**, or **http://battvision.local:8000**.
   - `battvision.local` needs mDNS (avahi-daemon runs by default on Raspberry Pi OS).
   - It works on iPhone, macOS, Windows 10+ and most Android 12+ phones. Otherwise use the IP.
3. If the phone says "no internet", choose to stay connected.
4. If the page still does not load, turn mobile data off. Android may otherwise send the request over mobile data.

The dashboard and the API share one origin (`http://10.42.0.1:8000`), so no CORS setting is needed. The WebSocket accepts same-origin pages.

**Undo the hotspot:**

```bash
sudo nmcli connection delete battvision-hotspot
```

**Access control:** the backend has no user accounts by design (playbook Part A). The hotspot password is the access control. Anyone on the hotspot can view the dashboard and start or stop a capacity test. HTTP ingest is loopback-only, and real-hardware packets come only from the USB bridge.

### 1.6 Kiosk screen on the Pi

On a monitor attached to the Pi, open Chromium in kiosk mode:

```bash
chromium-browser --kiosk http://127.0.0.1:8000
```

In the dashboard, press **K** for its own kiosk mode, which turns on the 20 s page cycle if enabled in System → Settings.

### 1.7 Operate

| What | Command |
|---|---|
| Status | `sudo systemctl status battvision-backend.service` |
| Logs | `journalctl -u battvision-backend.service -f` |
| Restart after editing `.env` | `sudo systemctl restart battvision-backend.service` |
| Database | `/opt/battvision/data/telemetry/battvision.db` (SQLite WAL; raw 1 Hz rows kept 30 days, minute aggregates forever) |
| Back up the database | `sudo systemctl stop battvision-backend.service`, copy the `.db` file, then `sudo systemctl start battvision-backend.service` |
| Uninstall | `sudo systemctl disable --now battvision-backend.service`, remove `/etc/systemd/system/battvision-backend.service`, then remove `/opt/battvision` (this deletes the database) |

The Pi has no real-time clock. The dashboard sends the browser's time on connect (`POST /api/v1/time/sync`). Fit a DS3231 RTC if timestamps must be right after an offline reboot with no browser connected.

**An install made with the old `setup_sbc.sh`** (root service, whole repo copied with `node_modules` and `src/`) is upgraded in place by `setup_pi.sh`. The leftover `node_modules/`, `src/` and similar folders in `/opt/battvision` are unused and can be deleted.

### 1.8 Troubleshooting

| Symptom | Cause / fix |
|---|---|
| `this Pi has Python 3.13 but the wheels are for 3.11` | Rebuild on the laptop with `PI_PYTHON=3.13`. |
| `pip install` on the Pi says a distribution was not found | The bundle was built without uv, so it was not checked. Install uv on the laptop and rebuild, or set `PI_GLIBC` to the Pi's glibc (`ldd --version`). |
| `deploy/download_wheels.sh` crashes in pip with `invalid literal for int()` or a pyexpat error on macOS | That Python is broken (seen with a Homebrew 3.14 whose pyexpat could not load). The script uses uv's helper venv first; install uv. |
| Service active but the ESP32 link is `DISCONNECTED` | Wrong `BV_SERIAL_PORT`, or the cable is power-only. Check `ls -l /dev/serial/by-id/` and run `id battvision`; it must list `dialout`. |
| Phone cannot open the page | Turn mobile data off; try the IP instead of `battvision.local`. |

---

## 2. Vercel: online demo link

The dashboard is a static SPA. `vercel.json` builds with `npm run build`, serves `dist/` and rewrites every path to `index.html`, so deep links like `/health` work.

On Vercel there is no backend:
- the health probe fails safely and the app stays in **DEMO** mode;
- every value is simulated and labelled so (hatch, `SIMULATED` glyph, print header);
- HARDWARE mode can be selected, and it honestly shows "--" with the reason "no backend".

The build imports `shared/hardware.json`, so `shared/` must be committed.

To deploy:
1. Import the GitHub repository in Vercel. The preset is detected as Vite.
2. Deploy. No environment variables are needed.

Leave `VITE_API_BASE_URL` and `VITE_DEFAULT_MODE` unset there.

---

## 3. Laptop: development and demo

| Run | Commands |
|---|---|
| **Dashboard only (DEMO)** | `npm ci` then `npm run dev`, and open `http://localhost:5173` |
| **Backend** (second terminal; empty `BV_SERIAL_PORT` = no bridge) | `cd backend` · `uv venv --python 3.11 .venv` · `uv pip install -r requirements.txt` · `BV_SERIAL_PORT= .venv/bin/python -m app` |
| **Production build served by the backend** (what the Pi serves) | `npm run build`, then open `http://127.0.0.1:8000` |
| **Data source: fake ESP32 on a pty** (packet v1.1 through the real serial bridge) | `cd backend && .venv/bin/python -m tools.fake_serial_esp32 --accel 60`, then start the backend with `BV_SERIAL_PORT=<printed pty path>` |
| **Data source: simulated sender over HTTP** (packet v1.0) | `backend/.venv/bin/python backend/tools/simulated_esp32_sender.py --interval 1 --count 0` |

The Vite dev server talks to `http://127.0.0.1:8000` by default; the backend's CORS default lists the Vite ports. Switch the dashboard to **HARDWARE** with the mode pill in the rail, or the command palette (`⌘K` / `Ctrl K`).

To keep the real database untouched while experimenting, point the backend at a scratch folder:

```bash
BV_DATABASE_PATH=/tmp/bv/test.db BV_EXPORTS_DIR=/tmp/bv/exports BV_MODELS_DIR=/tmp/bv/models BV_SERIAL_PORT= .venv/bin/python -m app
```

---

## 4. Docker (x86 or cloud demo host)

```bash
docker build -t battvision .
```

```bash
docker run -p 8000:8000 -v battvision-data:/app/data battvision
```

- **Stage 1** (node:20-alpine): typecheck, then build.
- **Stage 2** (python:3.11-slim): runs `python -m app` as the non-root user `battvision` (uid 10001). Only `/app/data` is writable.
- A `HEALTHCHECK` polls `/api/v1/health` every 30 s.
- **Mount a volume on `/app/data`**, or every stored row is lost with the container.
- Hosts that set `PORT` (Render, Railway) override `BV_PORT`.
- There is no ESP32 in the cloud and HTTP ingest accepts only loopback, so a hosted backend shows no live data unless something inside the container sends packets.

---

## 5. Pre-flight checklist

- [ ] `npm run typecheck`, `npm run build` and `npm test` pass.
- [ ] `cd backend && .venv/bin/python -m pytest -q` passes. Every test uses a temporary SQLite file.
- [ ] `deploy/build_bundle.sh` ends with "OK: resolved offline" and writes `deploy/out/battvision-pi.tar.gz`.
- [ ] On the Pi, `setup_pi.sh` ends with "BattVision is running as 'battvision'".
- [ ] After a reboot, `systemctl is-active battvision-backend.service` says `active`, and the hotspot is up.
- [ ] A phone on the hotspot opens `http://10.42.0.1:8000` and sees the Overview with MEASURED values once the ESP32 is connected.
- [ ] `GET /api/v1/config` returns `shared/hardware.json` (pack `BV-PACK-4S3P`).
- [ ] `GET /api/v1/status` shows `link.esp32_link = CONNECTED` with `frames_per_s` near 1.
- [ ] System → Signal path shows every hop green. Unplugging the USB cable turns the ESP32 hop red and raises the "ESP32 frames" alert after 10 s (critical after 60 s).
- [ ] The DALY trip settings in `shared/hardware.json` `bms_protection` match the DALY app, and `verified` is `true` (until then every alert card says "As configured in the DALY app, verify").

## Retraining loop: pack data → new model

The model improves for each pack in two ways, and neither retrains continuously.

**1. On the Pi, automatically: per-pack calibration.** From 2 capacity labels (manual capacity test, or a full charge followed by a discharge to 3.0 V per group) the Pi fits a small correction of the model SoH for this pack. The correction is switched on only if it beats the uncorrected model in leave-one-label-out. It refits when a label is added and once a night; every version is kept in `/opt/battvision/data/models/calibration/<pack_id>.json`, and an operator can roll back (`POST /api/v1/ml/calibration/rollback`). The Health page and the model card say "calibrated on N labels (date) · error before → after", or why there is no correction yet. Details: `docs/api/API_AND_TELEMETRY_SPEC.md` §3.10.

**2. On a laptop, by hand: global retraining with every pack's data.**

1. **Export from the Pi.** System page → "Pack data for retraining" → Export JSON (or CSV). Or:

   ```bash
   curl -o battvision-pack-data.json "http://10.42.0.1:8000/api/v1/ml/export?format=json"
   ```

   The file holds every cycle observation and capacity label per pack, with the pack ID and the deployed model version.

2. **Retrain on the laptop** (needs the Severson `.mat` files in `ml/data/raw/` and the ML venv, see the README):

   ```bash
   ml/venv/bin/python ml/train.py --pack-data battvision-pack-data.json
   ```

   It refits the deployed algorithms in `ml/models` with one SoH row per capacity label added (grouped CV keeps each pack in one fold; `--pack-weight` sets their sample weight, default 1). It then compares the new model with the current one on the **same 25 held-out Severson cells** (SoH and RUL MAE) and on the packs' labels left out one at a time (by pack when there are several packs, otherwise by label). The new model is written **only if it is no worse on every check**: the version goes up (2.0.0 → 2.1.0) and `model_card.json` (`pack_data`, `pack_updates`), `ml/REPORT.md` ("Pack data") and the figures are rewritten. The comparison is always written to `ml/reports/pack_update_last.json`; the exit code is 0 when the model was written and 3 when it was not.

3. **Rebuild the bundle:**

   ```bash
   deploy/build_bundle.sh
   ```

4. **Reinstall on the Pi** (section 1.3). The new model files replace the old ones in `data/models`. The database and the calibration versions are kept. The calibration of the old model is not applied to the new one: it refits at the next maintenance check.

Run the ML and backend tests before rebuilding (`ml/venv/bin/python -m pytest ml/tests -q`, `backend/.venv/bin/python -m pytest backend/tests -q`).

## Severson dataset replay for the viva

Replay is off by default. When it is on:
- the Health page has two views, "Live pack" and "Lab replay (demo)", with one button at the top ("Show lab replay (demo)" / "Back to live pack"). The other pages show only this pack; the yellow SIMULATED banner appears only inside the replay view;
- which view opens: hardware frames fresh (60 s or newer) -> "Live pack"; no frame for more than 60 s, or the backend reports no serial device -> "Lab replay (demo)" with the note "Hardware not connected - showing lab replay"; when frames come back it returns to "Live pack", unless the person picked the replay. A manual pick lasts for the browser session only (sessionStorage `battvision.healthView`). With replay off the toggle is disabled and the live view says why;
- the live view never shows replay numbers; until the pack has its first valid observation it says "Waiting for the first cycle observation - needs a load step and 1 equivalent cycle";
- the "Lab replay (demo)" view compares predicted and actual SoH and RUL for a held-out Severson cell;
- the replay starts at the cell's first valid observation; each frame carries its stage (cycles 1-4, 5-19, 20+) and the confidence tier stored in `model_card.json`.

**Playback:**
- The Health page loops at 20× by default, which takes about 77 s for the bundled cell. At 1×, each cycle takes 2 s.
- Controls: Pause, 1× / 5× / 20×, the jump slider, Restart. They are local to each browser.

**What the numbers are:**
- Actual SoH uses the same trailing capacity median as training.
- Actual RUL is the official cycle life minus the displayed cycle.
- Every RUL is labelled *indicative* with its held-out MAE (≈156 cycles) and cross-validated MAE (≈104 cycles). SoH shows its held-out MAE (≈1.2 pp). All figures come from `ml/models/model_card.json`.
- Replay uses a read-only endpoint and leaves live telemetry, capacity tests and model status alone.

### Laptop

From the repository root:

```bash
python3.11 -m venv backend/.venv
backend/.venv/bin/python -m pip install -r backend/requirements.txt
npm run build
BV_DEMO_REPLAY=1 BV_MODELS_DIR="$PWD/ml/models" backend/.venv/bin/python -m uvicorn --app-dir backend app.main:app --host 127.0.0.1 --port 8000
```

`backend/requirements.txt` includes the pinned ML runtime (numpy, pandas, scikit-learn, scipy, joblib). Then open [Health on the laptop](http://127.0.0.1:8000/health). Restart without `BV_DEMO_REPLAY=1` to turn replay off.

Check the models load before a demo:

```bash
cd backend && BV_MODELS_DIR=../ml/models .venv/bin/python -m tools.ml_smoke_test
```

### Raspberry Pi

`deploy/build_bundle.sh` ships everything the Pi needs:
- the ML runtime wheels;
- the shared ML code (`ml/predict.py`, `ml/battvision_ml/`);
- the five model files from one training run (`battvision_soh.joblib`, `battvision_rul.joblib`, `model_card.json`, `reference_ageing.json`, `dataset_replay.json`).

`setup_pi.sh` then:
1. installs the models into `/opt/battvision/data/models` (`BV_MODELS_DIR`), owned by `battvision`;
2. installs the ML code into `/opt/battvision/ml` (`BV_ML_DIR`);
3. runs `tools/ml_smoke_test` as the service user, and stops if both models cannot be loaded and used for one prediction;
4. after start-up, checks that the service reports `DEPLOYED`.

**Turn replay on** while installing or upgrading:

```bash
sudo ./battvision/setup_pi.sh --demo-replay
```

This writes the drop-in `/etc/systemd/system/battvision-backend.service.d/dataset-replay.conf` (`BV_DEMO_REPLAY=1`).

**Turn it off:**

```bash
sudo ./battvision/setup_pi.sh --no-demo-replay
```

Without either flag, the current setting is kept. To turn it off by hand instead, delete the drop-in, then run `sudo systemctl daemon-reload && sudo systemctl restart battvision-backend`.

**New models:** after retraining, rebuild the bundle and re-run `setup_pi.sh`. All five model files are replaced as one set.
