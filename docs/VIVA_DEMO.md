# BattVision: viva demo guide

A 10-minute demo of the dashboard, with the exact start commands, what to say at each step, how to talk about the ML numbers, a fallback plan and a morning-of checklist.

Every number below comes from `ml/models/model_card.json` (model 1.1.0, trained 2026-11-26), `shared/hardware.json` or the code. None is rounded up.

---

## 1. Start the demo

### 1a. On the laptop (macOS, from the repository root)

**One-time setup** (needs internet once):

```bash
npm ci
```

```bash
cd backend && uv venv --python 3.11 .venv && uv pip install -r requirements.txt
```

**Build the dashboard** (the backend serves it on the same port):

```bash
VITE_API_BASE_URL='' npm run build
```

`VITE_API_BASE_URL=''` makes the page call whatever address it was opened from. Without it, the `VITE_API_BASE_URL` line in your local `.env` gets baked in, and the page only works when opened as exactly `http://127.0.0.1:8000`.

**Check that port 8000 is free.** No output means free; anything listed is an old backend to stop first:

```bash
lsof -nP -iTCP:8000 -sTCP:LISTEN
```

**Start with the dataset replay** (Health shows the SIMULATED Severson replay):

```bash
BV_DEMO_REPLAY=1 BV_MODELS_DIR="$PWD/ml/models" BV_SERIAL_PORT= backend/.venv/bin/python -m uvicorn --app-dir backend app.main:app --host 127.0.0.1 --port 8000
```

**Start without the replay** (Health shows the pack's own state; the model is still deployed):

```bash
BV_MODELS_DIR="$PWD/ml/models" BV_SERIAL_PORT= backend/.venv/bin/python -m uvicorn --app-dir backend app.main:app --host 127.0.0.1 --port 8000
```

Open **http://127.0.0.1:8000**. A first visit starts in **DEMO** (simulated pack, labelled as such). The replay on Health appears in DEMO too, as long as the backend above is running.

`BV_MODELS_DIR` must be an absolute path (`$PWD/...` from the repository root). A relative path is resolved from the directory the backend runs in.

**Optional: HARDWARE mode with no hardware.** A fake ESP32 on a pseudo-terminal, through the real serial bridge. In a second terminal:

```bash
cd backend && .venv/bin/python -m tools.fake_serial_esp32 --accel 60
```

It prints a `/dev/ttys…` path. Restart the backend with `BV_SERIAL_PORT=<that path>` instead of `BV_SERIAL_PORT=`, then switch the dashboard to HARDWARE (click the mode pill in the header, or System → Settings → Mode).

### 1b. On the Raspberry Pi (offline)

**On the laptop**, build the bundle (needs internet for the Pi's Python wheels) and copy it over:

```bash
deploy/build_bundle.sh pi@battvision.local
```

(Or run it without the host and copy `deploy/out/battvision-pi.tar.gz` with a USB stick.)

**On the Pi, with the replay:**

```bash
tar xzf battvision-pi.tar.gz && sudo ./battvision/setup_pi.sh --demo-replay
```

**On the Pi, without the replay:**

```bash
tar xzf battvision-pi.tar.gz && sudo ./battvision/setup_pi.sh --no-demo-replay
```

The installer needs no internet. It installs to `/opt/battvision`, runs the ML smoke test, starts `battvision-backend.service` (auto-restart, starts at boot) and checks that the model reports `DEPLOYED`. Re-running it only switches the replay on or off; the database and `.env` are kept.

**Hotspot** (once, so phones and the laptop can connect with no router):

```bash
sudo BV_HOTSPOT_PASSWORD='your-password' BV_WIFI_COUNTRY=IN /opt/battvision/setup_hotspot.sh
```

Join the `BattVision` Wi-Fi, then open **http://10.42.0.1:8000** (or http://battvision.local:8000). On the Pi, a first visit starts in **HARDWARE** mode.

**Checks on the Pi:**

```bash
systemctl status battvision-backend
```

```bash
curl -s http://127.0.0.1:8000/api/v1/ml/status
```

```bash
journalctl -u battvision-backend -f
```

The ESP32-S3 plugs into the Pi by USB-C (`/dev/ttyACM0` by default, set in `/opt/battvision/.env`). The bridge retries every 2 s, so it can be plugged in after boot.

---

## 2. The 10-minute demo, click by click

**Before you start** (2 minutes before):
- Open the dashboard on the Overview.
- In DEMO, set System → Settings → Time acceleration to **×10** for a few minutes, so History has sessions to show, then set it back to **×1**.
- Close any toasts.

| Time | Page and clicks | Talking point (one) |
|---|---|---|
| 0:00–1:30 | **Overview.** Point at the pack (3D, or 2D on a slow machine). Hover or tap a cell group for its tooltip. Point at the four readouts and the mode pill ("Demo · simulated" / "Hardware · live"). | *Every number carries its provenance:* the glyph next to each value says MEASURED, ESTIMATED, SIMULATED or UNAVAILABLE, simulated values are hatched, and a missing value is a dash, never a made-up number. The pack is `BV-PACK-4S3P`: LiFePO4, 12 × 32700 cells, 4S3P, 12.8 V, 18 Ah, 230.4 Wh. |
| 1:30–3:00 | **Live.** Show the scope lanes (voltage, current, SoC). Scroll to Cells (ADS1115 tap next to the DALY BMS value), Temperatures (each probe against its own limits) and Current sources. | *Two independent measurements cross-check each other:* the INA226 shunt against the ACS758 Hall sensor (tolerance in the card), and the ADS1115 group taps against the DALY BMS. A disagreement is flagged, not hidden. |
| 3:00–5:30 | **Health with replay.** The yellow banner reads "SIMULATED · Severson replay, cell 2018-04-12_c41". It plays at **20×** by default; let it run, then drag "Jump to cycle" and point at the predicted-vs-actual table and the two charts. | *This is a cell the model never saw:* 2018-04-12_c41 is one of the 25 held-out test cells. Predicted and actual SoH and RUL move together, and the error column shows how far apart they are at every cycle. See section 3 for the numbers. |
| 5:30–6:30 | **History.** Pick a range, show "Pack over time" and the Sessions list (charge and discharge sessions with Ah). Mention "Export visible range as CSV" and "Print report". | *The Pi keeps every frame in SQLite*, and the History page reads aggregated ranges from it, so the record survives a browser refresh or a different device on the hotspot. |
| 6:30–8:00 | **Alerts.** Press **⌘K** (Ctrl K) → pick a fault, e.g. "Cell overheating" (DEMO only). Watch the toast, then the open alert with "Looks at", "What to check" and Acknowledge. Show the rules list and the timeline. | *Alerts use warning and critical levels with hysteresis*, so a value hovering on a limit doesn't flicker. Acknowledging silences an alert, but it stays listed until the value actually clears. The DALY BMS remains the only protection authority; the dashboard only reports. |
| 8:00–9:30 | **System.** The signal path: Sensors → ESP32-S3 → USB serial → Raspberry Pi 4 → Database → Model → Dashboard, with one pulse per frame received. Show the Pi card (CPU, RAM, disk, uptime) and set the fault back to **Normal**. | *Every hop reports its own state*, so a broken link is located at a glance: the pulse stops at the first failed hop. In DEMO the hops that aren't simulated say "not used in DEMO" instead of pretending. |
| 9:30–10:00 | Back to **Overview**. Optional: press **K** for kiosk (projector) mode, **Esc** to leave. | Summary: real-time acquisition, honest provenance, offline Pi deployment, and ML that says how wrong it can be. |

---

## 3. What to say about the ML numbers

From `ml/models/model_card.json`:

| Item | Value |
|---|---|
| Data | Severson et al. 2019, *Nature Energy*: A123 APR18650M1A LFP cells (1.1 Ah lab cells) |
| Cells | 124 used: 99 train, 25 held out. 19,398 cycle rows |
| Split | By cell (GroupShuffleSplit 80/20, seed 42), plus GroupKFold(5) on the training cells. No cell appears in both train and test. |
| Models | Random Forest for both SoH and RUL (beat the linear-regression baseline: SoH MAE 1.83 → 1.18 pp) |
| **SoH** | Held-out MAE **1.18 percentage points**, RMSE 1.82, R² 0.830. Cross-validated MAE 1.20 ± 0.12 pp |
| **RUL** | Held-out MAE **≈156 cycles**, RMSE 292, R² 0.495. Cross-validated MAE 104 ± 6 cycles. Per cell, the error is 15.3 % of the cell's cycle life on average |
| Inference | ≈19 ms per prediction (`inference_ms` in the card, measured at training time) |

How to say it:
- **SoH is the reliable number:** about ±1.2 percentage points on cells the model never saw.
- **RUL is indicative, and the dashboard says so everywhere it appears.** An average miss of ~156 cycles (about 15 % of a cell's life) is good enough to show a trend, not to promise a date. The ring shows the RUL together with both error figures.
- **18650 lab cells → 32700 pack.** The model learned from 1.1 Ah single cells cycled in a lab, but BattVision is a 4S3P pack of 32700 cells. The features are relative (internal resistance relative to the cell's own start, its slope, temperature, cycle count), which is what makes transfer plausible. But it is **not validated on our pack**; the model card says so ("Validate against measured ageing of the BattVision 32700 pack").
- **Why live pack predictions are empty today.** The backend only runs the model on the pack after **20 completed capacity tests** on the real hardware. Each must start at ≥ 98 % SoC, come from the hardware (not simulation), and finish with a measured Ah. That gives 20 distinct per-cycle observations; until then, Health shows "gives no SoH yet" instead of a guess. That is why the viva uses the **replay**: the same models running on a held-out lab cell, clearly labelled SIMULATED.

---

## 4. Fallback plan

| What fails | What to do | What you still show |
|---|---|---|
| ESP32 or sensors (no frames) | Keep the Pi running and switch the dashboard to **DEMO** (mode pill, or System → Settings → Mode). | Everything, labelled SIMULATED. The System signal path shows exactly which hop failed: a good talking point. |
| The Pi (won't boot, hotspot down, SD card) | **Laptop:** start the backend with the replay (section 1a) and open http://127.0.0.1:8000 in DEMO. | The full 10-minute demo, including the Health replay at 20×. |
| Hotspot only (the Pi runs, phones can't join) | Ethernet cable from the laptop to the Pi, or use the Pi's own screen at http://127.0.0.1:8000. | Same as normal. |
| Laptop backend won't start | `npm run dev` with no backend: DEMO works entirely in the browser. | Every page, without the replay. |
| Everything local | The Vercel link (DEMO, no backend). | Every page, without the replay. |

Keep the last good bundle `deploy/out/battvision-pi.tar.gz` on a USB stick. Re-installing on a fresh Pi needs no internet.

---

## 5. Morning-of checklist

**Power**
- [ ] Laptop charged to 100 %, charger in the bag.
- [ ] Pack charged (SoC on Overview), or at a level that suits the demo.
- [ ] Phone charged (to show the hotspot from a second device).
- [ ] Pi power supply: the official 5 V / 3 A USB-C, not a phone charger.

**Cables**
- [ ] USB-C data cable ESP32-S3 ↔ Pi (data, not charge-only), plus a spare.
- [ ] Pi power cable; Ethernet cable (hotspot fallback); HDMI + micro-HDMI adapter if you use the Pi's screen.
- [ ] XT60 load lead to the load bank; the load bank's heatsink clear of anything.
- [ ] USB stick with `battvision-pi.tar.gz`.

**Network**
- [ ] Hotspot password written down. Not in the repository, and not on a slide.
- [ ] Phone joined to `BattVision` once and opened http://10.42.0.1:8000 (mobile data off).

**Software**
- [ ] On the laptop, port 8000 is free (`lsof -nP -iTCP:8000 -sTCP:LISTEN` prints nothing) before starting the backend.
- [ ] Replay on (laptop command with `BV_DEMO_REPLAY=1`, or the Pi installed with `--demo-replay`): Health shows the yellow SIMULATED banner.
- [ ] `curl -s http://127.0.0.1:8000/api/v1/ml/status` shows `"status": "DEPLOYED"`.
- [ ] Browser: clear the site's data, or use System → Settings → "Reset local data…", so the first visit starts in the expected mode with no old alerts. Then a hard reload (⌘⇧R).
- [ ] Browser zoom 100 %, notifications off, other tabs closed, full screen (⌃⌘F).
- [ ] Alert sound off (System → Settings), unless you want it.
- [ ] Do one full run-through of section 2 with a timer.
