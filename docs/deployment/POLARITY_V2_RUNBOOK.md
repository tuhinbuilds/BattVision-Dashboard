# Current convention 2 — deployment, reconciliation, rollback and backup runbook (Pi `sirapay`)

Status: **prepared, not applied.** Nothing below has been run on the Pi, its databases or the ESP32. Sections A–C change
nothing on the Pi except new files in a new backup folder and an unpacked bundle in the home folder. **Section D is the
approval checkpoint.** Sections E onward need the owner's explicit go-ahead.

## 0. Facts this runbook is written for

| | |
|---|---|
| Pi | hostname `sirapay`, SSH `battvision@10.20.20.3` (the login and the service run as the same account, `battvision`) |
| Dashboard | `http://10.20.20.3:8090` (port **8090**, from `BV_PORT` in `/opt/battvision/.env`; not 8000) |
| Service | `battvision-backend.service`, install `/opt/battvision`, Python `/opt/battvision/backend/.venv/bin/python` (it is also the ML runtime: scikit-learn 1.9.1) |
| Serial | `/dev/serial/by-id/usb-Espressif_USB_JTAG_serial_debug_unit_AC:A7:04:33:A2:38-if00` (firmware `bv-can-imu-1.2`, **no flashing**) |
| Mac repo | `/Users/apple/Desktop/BattVision_Dashboard` |
| Reconciliation inputs | `/opt/battvision/data/telemetry/battvision.db` (production, schema 8) · `/home/battvision/battvision-viva-20261210-113229/data/viva_live.db` (temporary v9 deployment) · the Mac telemetry snapshot `mac_telemetry_snapshot.db` (SHA-256 `06eca2752ffaba57f4333640d2b261a7b83a2c6a7ff60c0fd52737f87df74b1b`) |
| Not inputs | the Mac's `data/debug/battvision_current_sign_investigation.db` and `data/backups/battvision_pre_fix_2026-12-10_09-51-03.db`: older copies of production. A reconciliation including them adds 0 rows. `data/telemetry/battvision.db` on the Mac: 48 SIMULATION rows |

**Terminals.**
- **Mac Terminal A**: a terminal on the MacBook, in the repo.
- **Pi Terminal B**: `ssh battvision@10.20.20.3`.
- **Pi Terminal C**: a second SSH session, for logs only.

Every block says where it runs. Paste one block at a time and read its output before the next.

**Variables (Pi Terminal B; paste once per new SSH session, and again after a reboot).** Defines the paths and a
`snap` helper that copies a database with the SQLite backup API. The helper reads through a read-only connection
(committed WAL content included) and refuses to overwrite.
```bash
T=/opt/battvision/data/telemetry; B=/opt/battvision/data/backups/cc2; W=/home/battvision/cc2; PY=/home/battvision/cc2/venv/bin/python; VIVA=/home/battvision/battvision-viva-20261210-113229/data/viva_live.db; SER=/dev/serial/by-id/usb-Espressif_USB_JTAG_serial_debug_unit_AC:A7:04:33:A2:38-if00; U=battvision-backend.service; health() { curl -s http://127.0.0.1:8090/api/v1/health | python3 -c "import json,sys; d=json.load(sys.stdin)['deployment']; db=d['database']; print('release', d['release_id'], '| code schema', d['code_schema_version'], '| db schema', db['recorded_schema_version'], '| convention v', db['current_convention_version'], d['canonical_current_convention'], '| presentation', d['hardware_presentation_mode'], '| replay', d['demo_replay_enabled'], '| sign verified', d['current_sign_verified'])"; }; snap() { (cd "$W/battvision/backend" && "$PY" -c 'import sys; from pathlib import Path; from tools import migrate_current_convention as m; s, d = Path(sys.argv[1]), Path(sys.argv[2]); assert not d.exists(), f"{d} exists: never overwritten"; m.snapshot_copy(s, d); print(d, "integrity", m.integrity(d), "sha256", m.sha256_of(d))' "$1" "$2"); }; echo variables set
```

---

## A. MacBook — verify the release (Mac Terminal A)

```bash
cd /Users/apple/Desktop/BattVision_Dashboard
```
```bash
npm run typecheck && npx vitest run && npm run build && npm run qa:layout
```
```bash
(cd backend && .venv/bin/python -m pytest -q)
```
```bash
(cd ml && ./venv/bin/python -m pytest -q)
```
Check the rehearsal artifacts (every line `OK`):
```bash
(cd data/release-artifacts/cc2_20261211 && shasum -a 256 -c SHA256SUMS)
```

## B. MacBook — build and transfer the release (Mac Terminal A)

The ESP32 must be connected to the Pi, not the Mac. Building needs internet once (Python wheels for the Pi).
```bash
deploy/build_bundle.sh
```
```bash
cat deploy/out/battvision/BUILD_INFO
```
The dashboard in the bundle must call its own origin (no hard-coded backend address):
```bash
grep -l -E "127\.0\.0\.1:8000|localhost:8000" deploy/out/battvision/dist/assets/*.js || echo "same-origin dashboard: ok"
```
```bash
(cd deploy/out && shasum -a 256 battvision-pi.tar.gz > battvision-pi.tar.gz.sha256)
```
```bash
scp deploy/out/battvision-pi.tar.gz deploy/out/battvision-pi.tar.gz.sha256 data/release-artifacts/cc2_20261211/inputs/mac_telemetry_snapshot.db data/release-artifacts/cc2_20261211/inputs/mac_telemetry_snapshot.db.sha256 battvision@10.20.20.3:~/
```

## C. Pi — backups and dry-run while the current service keeps running (Pi Terminal B)

```bash
ssh battvision@10.20.20.3
```
Paste the **Variables** block (top of this file).

**C1. Look, change nothing.** Record the output; section E compares against it.
```bash
hostname; uptime; df -h /opt /home; python3 --version; cat /opt/battvision/backend/BUILD_INFO 2>/dev/null
```
```bash
systemctl is-enabled $U; systemctl is-active $U; systemctl cat $U
```
```bash
ls -la /etc/systemd/system/$U.d/ 2>/dev/null || echo "no drop-ins"
```
Who reads the serial port and who has the databases open. There must be at most one reader. A second backend run
from the viva folder shows up here:
```bash
sudo fuser -v "$SER" "$T/battvision.db" "$VIVA"; pgrep -af "python.*-m app|uvicorn" || echo "no backend process"
```
```bash
for p in $(sudo fuser "$SER" "$T/battvision.db" "$VIVA" 2>/dev/null); do ps -o pid=,unit=,args= -p "$p"; done
```
```bash
sudo ss -ltnp | grep -E ':(8000|8090)\b' || echo "nothing listening on 8000/8090"
```
Settings in `.env`, checked without printing the file (each line must say 1):
```bash
sudo grep -c '^BV_PORT=8090$' /opt/battvision/.env; sudo grep -c "^BV_SERIAL_PORT=$SER\$" /opt/battvision/.env
```
```bash
health 2>/dev/null || echo "the running backend predates the deployment identity endpoint (expected for the old release)"
```

**C2. Backup folder and configuration backup.**
```bash
install -d -m 750 "$B" "$B/dryrun" "$B/final" "$B/config_before" && ls -ld "$B"
```
```bash
sudo cp -a /etc/systemd/system/$U "$B/config_before/" && if [ -d /etc/systemd/system/$U.d ]; then sudo cp -a /etc/systemd/system/$U.d "$B/config_before/"; fi && sudo cp -p /opt/battvision/.env "$B/config_before/env.backup" && sudo chmod 600 "$B/config_before/env.backup"
```
The old code, venv, dashboard and `.env` (everything except `data/`), for rollback:
```bash
sudo tar -C /opt --exclude=battvision/data -czf "$B/config_before/opt_battvision_code.tgz" battvision && sudo chmod 600 "$B/config_before/opt_battvision_code.tgz" && sudo tar -tzf "$B/config_before/opt_battvision_code.tgz" | grep -c . && sudo sha256sum "$B/config_before/opt_battvision_code.tgz" | sudo tee "$B/config_before/opt_battvision_code.tgz.sha256"
```

**C3. Unpack the release and build a rehearsal venv from its wheels.** This is offline and installs nothing under `/opt`.
```bash
cd ~ && sha256sum -c battvision-pi.tar.gz.sha256 && sha256sum -c mac_telemetry_snapshot.db.sha256
```
```bash
mkdir -p "$W" && tar xzf ~/battvision-pi.tar.gz -C "$W" && cat "$W/battvision/BUILD_INFO"
```
```bash
python3 -m venv --without-pip "$W/venv" && "$PY" "$(ls -d "$W"/battvision/wheels/pip-*.whl)/pip" install --no-index --find-links "$W/battvision/wheels" --no-cache-dir --disable-pip-version-check --quiet -r "$W/battvision/backend/requirements.txt" && "$PY" -c "import sqlalchemy, sklearn; print('rehearsal venv ok, scikit-learn', sklearn.__version__)"
```

**C4. Snapshots of the live databases.** They are read-only; the running service is not paused.
```bash
snap "$T/battvision.db" "$B/dryrun/production.db"
```
```bash
snap "$VIVA" "$B/dryrun/viva.db"
```
```bash
install -m 640 ~/mac_telemetry_snapshot.db "$B/mac_telemetry_snapshot.db" && (cd "$B" && sha256sum mac_telemetry_snapshot.db) && (cd "$B/dryrun" && sha256sum production.db viva.db > SHA256SUMS && cat SHA256SUMS)
```

**C5. Dry-run the migration of each input.** This writes reports only:
```bash
cd "$W/battvision/backend" && for n in production viva; do "$PY" -m tools.migrate_current_convention --db "$B/dryrun/$n.db" --dry-run --report "$B/dryrun/dryrun_$n.json" | tail -4; done
```
Rehearse the reconciliation and verify it:
```bash
cd "$W/battvision/backend" && "$PY" -m tools.reconcile_databases --input mac_telemetry="$B/mac_telemetry_snapshot.db" --input original_production="$B/dryrun/production.db" --input current_hardware="$B/dryrun/viva.db" --out "$B/dryrun/candidate.db" --report "$B/dryrun/reconcile.json"
```
```bash
cd "$W/battvision/backend" && "$PY" -m tools.verify_candidate --candidate "$B/dryrun/candidate.db" --report "$B/dryrun/reconcile.json" --input mac_telemetry="$B/mac_telemetry_snapshot.db" --input original_production="$B/dryrun/production.db" --input current_hardware="$B/dryrun/viva.db" | tail -25
```
What to expect, compared with the Mac rehearsal (`data/release-artifacts/cc2_20261211/reports/`):
- `VERIFY PASS`, schema 10, `non_canonical_rows` 0.
- Production has **at least** 47,776 rows and viva at least 7,142; the Mac snapshot has 25,081.
- 22,773 production rows are dropped as twins of the Mac rows.
- Merged rows = all unique rows (57,226 plus anything recorded since 15:27:45 IST).
- 0 conflicts. Discharge ≈ 7.27 Ah or more; EFC ≈ 0.40 or more.
- Each input's newest row is reported as present, with its wall time.

## D. APPROVAL CHECKPOINT

Copy the reports to the Mac for review (Mac Terminal A):
```bash
mkdir -p data/release-artifacts/cc2_pi_dryrun && scp 'battvision@10.20.20.3:/opt/battvision/data/backups/cc2/dryrun/*.json' 'battvision@10.20.20.3:/opt/battvision/data/backups/cc2/dryrun/SHA256SUMS' data/release-artifacts/cc2_pi_dryrun/
```
Stop here. The owner reviews the dry-run reports and approves sections E–F (deployment) explicitly. Until then the Pi is
unchanged apart from `/opt/battvision/data/backups/cc2/` and `~/cc2/`.

---

## E. Final backup, reconciliation and installation (Pi Terminal B; only after approval)

Recording stops from E1 until F starts (a few minutes). The ESP32 has no buffer, so that window is not recorded. The SoC
re-seeds from the DALY afterwards.

**E1. Stop every writer.** Stop the production service:
```bash
sudo systemctl stop $U && systemctl is-active $U
```
If C1 showed a second backend (the viva copy), stop it. A system or user systemd unit is stopped and disabled, so it
cannot start at boot and take the serial port. A plain process (for example one started from an SSH shell) gets SIGTERM,
so it commits and exits. The loop never stops a session manager (`user@….service`) or a login scope:
```bash
for p in $(sudo fuser "$SER" "$T/battvision.db" "$VIVA" 2>/dev/null); do u=$(ps -o unit= -p "$p" | tr -d ' '); uu=$(ps -o uunit= -p "$p" | tr -d ' '); case "$u" in user@*.service) case "$uu" in *.service) echo "stopping user unit $uu"; systemctl --user stop "$uu"; systemctl --user disable "$uu";; *) echo "SIGTERM to $p"; sudo kill -TERM "$p";; esac;; *.service) echo "stopping unit $u"; sudo systemctl stop "$u"; sudo systemctl disable "$u";; *) echo "SIGTERM to $p"; sudo kill -TERM "$p";; esac; done
```
Nothing may hold the databases or the port now. **Do not continue unless this prints the "free" line:**
```bash
if sudo fuser "$SER" "$T/battvision.db" "$VIVA" 2>/dev/null; then echo "STOP: still in use (PIDs above)"; else echo "databases and serial port are free"; fi
```

**E2. Final snapshots.** No writer is attached, so these are complete and final:
```bash
snap "$T/battvision.db" "$B/final/production_final.db"
```
```bash
snap "$VIVA" "$B/final/viva_final.db"
```
```bash
(cd "$B/final" && sha256sum production_final.db viva_final.db > SHA256SUMS && cat SHA256SUMS)
```

**E3. Build the candidate and verify it.**
```bash
cd "$W/battvision/backend" && "$PY" -m tools.reconcile_databases --input mac_telemetry="$B/mac_telemetry_snapshot.db" --input original_production="$B/final/production_final.db" --input current_hardware="$B/final/viva_final.db" --out "$B/final/candidate.db" --report "$B/final/reconcile.json"
```
```bash
cd "$W/battvision/backend" && "$PY" -m tools.verify_candidate --candidate "$B/final/candidate.db" --report "$B/final/reconcile.json" --input mac_telemetry="$B/mac_telemetry_snapshot.db" --input original_production="$B/final/production_final.db" --input current_hardware="$B/final/viva_final.db" > "$B/final/verify.json"; tail -1 "$B/final/verify.json"
```
**Continue only on `VERIFY PASS`.** On FAIL, start the old service again (`sudo systemctl start $U`): nothing has been
replaced yet.
```bash
(cd "$B/final" && sha256sum candidate.db reconcile.json verify.json >> SHA256SUMS && cat SHA256SUMS)
```

**E4. Swap the database atomically.** The service is stopped and nothing holds the file. The old file and its WAL/SHM are
moved, not deleted, so they stay together and readable:
```bash
install -m 640 "$B/final/candidate.db" "$T/battvision.db.cc2-new" && sync && install -d -m 750 "$B/final/replaced_live" && for f in battvision.db battvision.db-wal battvision.db-shm; do if [ -e "$T/$f" ]; then mv "$T/$f" "$B/final/replaced_live/$f"; fi; done && mv "$T/battvision.db.cc2-new" "$T/battvision.db" && sync && sha256sum "$T/battvision.db" "$B/final/candidate.db" && ls -la "$T" "$B/final/replaced_live"
```
The two SHA-256 values must be equal.

**E5. Install the release.** Run it without options, so the dataset-replay setting stays as it is. The installer:
- refuses a legacy database before it stops anything;
- keeps `.env` and `data/`;
- replaces the code, venv and unit;
- runs the ML smoke test;
- starts the service and verifies it.
```bash
cd "$W/battvision" && sudo ./setup_pi.sh
```

## F. Normal startup verification (Pi Terminal B)

```bash
health; grep '^release_id=' /opt/battvision/backend/BUILD_INFO
```
Expect:
- the release id equals BUILD_INFO;
- code schema 10, db schema 10, convention v2 `POSITIVE_CHARGE_NEGATIVE_DISCHARGE`;
- presentation **False**;
- replay as in C1;
- sign verified **False**.
```bash
systemctl is-enabled $U; systemctl is-active $U; systemctl show -p User -p NRestarts -p MainPID $U
```
One serial reader only, and it is the service:
```bash
sudo fuser -v "$SER"; systemctl show -p MainPID --value $U
```
```bash
sudo ss -ltnp | grep -E ':8090\b'; grep -l -E "127\.0\.0\.1:8000|localhost:8000" /opt/battvision/dist/assets/*.js || echo "same-origin dashboard: ok"
```
Configuration kept, hardening in place:
```bash
sudo cmp /opt/battvision/.env "$B/config_before/env.backup" && echo ".env unchanged"; sudo diff "$B/config_before/$U" /etc/systemd/system/$U; ls /etc/systemd/system/$U.d/ 2>/dev/null; systemctl show -p ProtectSystem -p ProtectHome -p NoNewPrivileges -p ReadWritePaths $U
```
Rows keep arriving on top of the candidate:
```bash
python3 -c "import sqlite3; c=sqlite3.connect('file:$T/battvision.db?mode=ro', uri=True); print('rows', c.execute('select count(*) from telemetry_records').fetchone()[0], 'newest', c.execute('select timestamp from telemetry_records order by id desc limit 1').fetchone()[0])"; sleep 10; curl -s http://127.0.0.1:8090/api/v1/status | python3 -c "import json,sys; d=json.load(sys.stdin); print(d['ingestion_stats'], d['soc'])"
```
Open `http://10.20.20.3:8090` on the Mac. Check:
- **System** shows Convention 2, the release id, schema 10, firmware bv-can-imu-1.2 and presentation off.
- **Live** current and voltage match the DALY.
- **Health** shows the physical EFC, and no SoH until a capacity test.

Logs, if needed (Pi Terminal C):
```bash
ssh battvision@10.20.20.3
```
```bash
journalctl -u battvision-backend.service -f
```

## G. Presentation mode on (Pi Terminal B; only for a presentation)

The drop-in is written under `/run`, which is cleared at every boot, so the Pi **always boots in normal mode**:
```bash
sudo install -d -m 755 /run/systemd/system/$U.d && printf '[Service]\nEnvironment=BV_HARDWARE_PRESENTATION=1\n' | sudo tee /run/systemd/system/$U.d/hardware-presentation.conf >/dev/null && sudo systemctl daemon-reload && sudo systemctl restart $U && sleep 8 && health
```
Expect presentation **True**:
```bash
curl -s http://127.0.0.1:8090/api/v1/ml/status | python3 -c "import json,sys; d=json.load(sys.stdin); print(d['prediction_source'], d['is_reference_fallback'], d['soh_pct'], d['rul_cycles'])"; curl -s http://127.0.0.1:8090/api/v1/pack/usage | python3 -c "import json,sys; d=json.load(sys.stdin); print('physical EFC', d['efc'], 'discharge Ah', d['discharge_ah'])"
```
Expect:
- `REFERENCE_DATASET True` with the reference SoH/RUL;
- the physical EFC and Ah are the same as before the restart.

On the dashboard:
- the Health page shows the reference sections (Severson cell 2018-04-12_c41, cycle 250);
- "Start manual capacity test" is disabled;
- Live, History and Alerts stay genuine.

Do not test the 409 refusal with a POST: if presentation were not active, it would start a real test.

## H. Switching modes (Pi Terminal B)

Presentation **off** (also happens on any reboot):
```bash
sudo rm -f /run/systemd/system/$U.d/hardware-presentation.conf && sudo systemctl daemon-reload && sudo systemctl restart $U && sleep 8 && health
```
Lab Replay (the dataset replay on the Health page, labelled SIMULATED) is a separate, persistent setting in
`/etc/systemd/system/battvision-backend.service.d/dataset-replay.conf`. Leave it as recorded in C1. To change it, re-run
the installer with `--demo-replay` or `--no-demo-replay` (`cd "$W/battvision" && sudo ./setup_pi.sh --no-demo-replay`).

## I. Restart and reboot verification (Pi Terminal B)

```bash
sudo systemctl restart $U && sleep 8 && health && sudo fuser -v "$SER"
```
```bash
sudo reboot
```
Wait about a minute and open a new SSH session. Then paste the **Variables** block again:
```bash
ssh battvision@10.20.20.3
```
```bash
health; systemctl is-active $U; ls /run/systemd/system/$U.d/ 2>/dev/null || echo "no runtime drop-in: normal mode"; sudo fuser -v "$SER"; pgrep -af battvision-viva || echo "no viva backend"; timedatectl | grep -E "synchronized|Local time"
```
Expect:
- presentation False;
- exactly one serial reader (the service);
- no viva process.
- The SoC anchor after the reboot is `BMS_SEED`, from the DALY (the backend lost its in-memory state, and the gap is not bridged).
- The wall clock may be wrong until NTP synchronises (the Pi has no RTC). Integration uses ESP32 uptime, so this does not matter.

## J. Rollback without losing telemetry (Pi Terminal B; only if the new release must be withdrawn)

The old code must never open a schema-10 database. A rollback therefore restores the old code **with the production
snapshot taken in E2**. It keeps the schema-10 file, with everything recorded since deployment, aside for a later
reconciliation.
```bash
sudo systemctl stop $U && if sudo fuser "$T/battvision.db" 2>/dev/null; then echo "STOP: database still open"; else echo "free"; fi
```
```bash
install -d -m 750 "$B/rollback/schema10_live" && for f in battvision.db battvision.db-wal battvision.db-shm; do if [ -e "$T/$f" ]; then mv "$T/$f" "$B/rollback/schema10_live/$f"; fi; done && ls -la "$B/rollback/schema10_live"
```
Move the new code aside and restore the old code, venv, dashboard, `.env` and unit from C2:
```bash
sudo install -d -m 755 /opt/battvision-cc2-code && for d in backend dist ml shared; do if [ -e "/opt/battvision/$d" ]; then sudo mv "/opt/battvision/$d" /opt/battvision-cc2-code/; fi; done && sudo sha256sum -c "$B/config_before/opt_battvision_code.tgz.sha256" && sudo tar -C /opt -xzf "$B/config_before/opt_battvision_code.tgz" && sudo cp -a "$B/config_before/$U" /etc/systemd/system/$U && sudo rm -f /run/systemd/system/$U.d/hardware-presentation.conf
```
Restore the pre-migration production database (schema 8) and check it before starting the old code:
```bash
install -m 640 "$B/final/production_final.db" "$T/battvision.db" && python3 -c "import sqlite3; c=sqlite3.connect('file:$T/battvision.db?mode=ro&immutable=1', uri=True); v=c.execute('select max(version) from schema_migrations').fetchone()[0]; print('schema', v); assert v < 10"
```
```bash
sudo systemctl daemon-reload && sudo systemctl start $U && sleep 8 && systemctl is-active $U && curl -s -o /dev/null -w "dashboard HTTP %{http_code}\n" http://127.0.0.1:8090/
```
Telemetry is now in two files:
- `$B/rollback/schema10_live/battvision.db`: deployment until rollback;
- `$T/battvision.db`: the old code from the rollback on.

To redeploy later, repeat C–E. Add `--input schema10_after_rollback="$B/rollback/schema10_live/battvision.db"` to the
`reconcile_databases` and `verify_candidate` commands. The fresh production snapshot carries the rollback period.
`tests/test_current_polarity_and_recovery.py::test_rollback_never_loses_telemetry_recorded_after_the_migration` rehearses
exactly this.

## K. Daily backups to the Mac

**On the Pi (Pi Terminal B), once after F.** This installs a timer that takes a consistent snapshot every night at 02:30.
- Same read-only backup API as `snap`; integrity check; `.sha256` beside each file.
- The newest 14 `daily_*.db` are kept. Nothing else is touched.
```bash
sudo install -d -m 755 /opt/battvision/backup && sudo install -m 755 "$W/battvision/battvision-backup.py" /opt/battvision/backup/ && sudo install -m 644 "$W/battvision/battvision-backup.service" "$W/battvision/battvision-backup.timer" /etc/systemd/system/ && sudo systemctl daemon-reload && sudo systemctl enable --now battvision-backup.timer && systemctl list-timers battvision-backup.timer --no-pager
```
Run it once now:
```bash
sudo systemctl start battvision-backup.service && journalctl -u battvision-backup.service -n 3 --no-pager && ls -l /opt/battvision/data/backups/daily/
```
**On the Mac (Mac Terminal A), daily or whenever the Mac is on the bench network.** This pulls and verifies the snapshots
(`data/backups/` is git-ignored):
```bash
mkdir -p /Users/apple/Desktop/BattVision_Dashboard/data/backups/pi-daily && scp 'battvision@10.20.20.3:/opt/battvision/data/backups/daily/daily_*' /Users/apple/Desktop/BattVision_Dashboard/data/backups/pi-daily/
```
```bash
cd /Users/apple/Desktop/BattVision_Dashboard/data/backups/pi-daily && for f in *.sha256; do shasum -a 256 -c "$f"; done
```
Also pull the deployment record once after E:
```bash
mkdir -p /Users/apple/Desktop/BattVision_Dashboard/data/release-artifacts/cc2_pi_final && scp 'battvision@10.20.20.3:/opt/battvision/data/backups/cc2/final/*.json' 'battvision@10.20.20.3:/opt/battvision/data/backups/cc2/final/SHA256SUMS' /Users/apple/Desktop/BattVision_Dashboard/data/release-artifacts/cc2_pi_final/
```

---

## Physical acceptance (after F, with the owner present)

Do not change BMS settings, protection or balancing thresholds, or wiring, and do not force a MOSFET. No capacity test is
authorized by this runbook.
1. **Rest:** the DALY shows 0 or about −0.1 to −0.2 A. The dashboard shows Idle and the Ah counters do not move.
2. **Charge (14.6 V charger):**
   - DALY state CHARGE; `pack_current` > 0; flow "Charging"; `power` > 0;
   - `charge_ah` rises; **EFC does not change**.
3. **Discharge (bench load):**
   - DALY state DISCHARGE; `pack_current` < 0; flow "Discharging"; `power` < 0;
   - `discharge_ah` and EFC rise by about Ah / 18.
4. `current_sign_verified` stays **false** until the owner signs off 2–3. Sign-off is a new release with
   `bms.current_sign.verified: true` in `shared/hardware.json`.

**Open hardware item:** cell imbalance of 91 mV at rest (3.338 / 3.427 / 3.429 / 3.338 V; S1 and S4 low). This needs a
physical check of the S1/S4 groups and the balance leads. Do not change the balancing settings.
