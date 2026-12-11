# BattVision — current convention 2: final report (production deployment approval checkpoint)

Date: 2026-12-11. Status: **code, tests, tools, artifacts and runbook are ready in the working tree. Nothing is
deployed, migrated, flashed, committed or pushed.** The runbook is `docs/deployment/POLARITY_V2_RUNBOOK.md` (sections A–K).

## Authorization compliance

- No deployment, no live or production database write, no Pi service stop, no flashing, no BMS, limit, balancing or
  wiring change, no capacity test, no commit and no push.
- **Git disclosure (earlier turns):** one unauthorized read-only `git status --short backend/tools/recover_current_sign.py`
  ran. A later command that included `git diff --stat` was blocked before it ran. **No git command was run in this
  final task.**
- Source databases were opened read-only (`immutable=1`, or the SQLite backup API from a read-only connection). Their
  SHA-256 values are unchanged (deliverable 5).
- Owner decisions applied:
  - Convention: POSITIVE_CHARGE_NEGATIVE_DISCHARGE.
  - Reconciliation: corrected Option B, one authoritative database.
  - Legacy history: archived with provenance.
  - Dead band: strict 0.3 A; nothing removed, sensitivity reported.
  - Firmware: bv-can-imu-1.2 kept.
  - `current_sign_verified`: false.
  - Install: `/opt/battvision` under systemd, normal mode by default.
  - Lab Replay: preserved.

---

## 1. Issues addressed in this task

| # | Issue | Resolution |
|---|---|---|
| 1 | Presentation mode incomplete | Health now shows, for the Severson reference cell: capacity and IR over life, a capacity measurements table, wear indicators, calibration validation, a cycle unit note and explicit unavailable reasons (`backend/app/ml/presentation.py`, `src/health/ReferencePresentationPanel.tsx`). The "Pack calibration" row no longer shows the reference fit as the pack's. A separate "Reference calibration" row is labelled in-memory demo (`src/health/Panels.tsx`) |
| 2 | Auto refit could run in presentation mode | Skipped when `BV_HARDWARE_PRESENTATION=1` (`backend/app/main.py`, tested) |
| 3 | SoC drifted from the DALY: 83.85 vs 99.6 %, 49.01 vs 69.3 % | New anchoring policy: never integrates through gaps, never carries a seed across unmonitored time (deliverable 3) |
| 4 | Full-charge rules differed: SoC used 14.6 V / 0.25 A, pack usage 14.4 V | One shared rule, `backend/app/telemetry/full_charge.py`: V ≥ 14.4 V and \|I\| < 0.25 A, used by both. Protection limits unchanged |
| 5 | 300 s wall-clock integration fallback | Removed. Integration is ≤ 10 s only. Gaps ≤ 300 s hold the value; longer gaps re-seed or invalidate |
| 6 | Legacy diagnostics and alerts dropped by Option B | Archived as stored in `legacy_archive`, with input, path, input SHA-256, schema, table, row id and `evaluated_under` (`LEGACY_CONVENTION_SCHEMA_n`). Never live |
| 7 | **Reconciliation bug found this task:** one boot held by three inputs cut at different points merged rows twice (1,160 duplicate keys when the Mac's older production copies were added) | `reconcile_databases.py` 1.2.0 groups twin sessions into a boot cluster and compares each copy with every row the cluster already merged. The short-session rule is now symmetric. Regression test covers three input orders |
| 8 | Identical rows outside a twin session were silently merged | Quarantined as `EXACT_MATCH_OUTSIDE_TWIN_SESSION`, never counted twice |
| 9 | No machine check before swapping the database | New `backend/tools/verify_candidate.py`. It checks integrity, schema 10, migrations recorded, the SHA-256 against the report, inputs unchanged, every input row present or quarantined (newest rows named), row count and canonical sign |
| 10 | Runbook had placeholders, port 8000, unsafe swap and lossy rollback | Rewritten for `sirapay` (section 7 below), with a test that it has no placeholders, uses 8090 and parses the real health API |
| 11 | Presentation drop-in survived reboots | Now a runtime drop-in under `/run/systemd/system/…`, cleared at boot, so the Pi always boots in normal mode |
| 12 | No backup routine | `deploy/battvision-backup.{py,service,timer}`: nightly consistent snapshot, integrity check, `.sha256`, keeps 14, and a Mac pull command. The bundle carries it; it is installed by hand (runbook K) |
| 13 | `.gitignore` gaps | Now ignored:<br>• every `*.db` / `*.sqlite*` and WAL / SHM / journal;<br>• `data/debug/`, `data/backups/`, `data/mac-telemetry/`, `data/release-artifacts/`, `backend/data/`, export and experiment contents;<br>• `.env.*` (but not `.env.example`) and key / credential files.<br>Still tracked: `ml/models/*.joblib`, `model_card.json`, `shared/*.json` fixtures |
| 14 | Frontend SoC text | `socAnchorText` and `socUnavailableReason` say whether the estimate is seeded from the DALY, anchored at full charge, held, or invalid after a long gap |

## 2. Presentation coverage (`BV_HARDWARE_PRESENTATION=1`)

**How it was verified.** Two isolated backends ran on the Mac: normal on 8091, presentation on 8092. Each had a scratch
database, models and exports. Both were fed the **same controlled packets through a pty into the real serial bridge**
(`SERIAL_HARDWARE`, device `bv-esp32s3-can-01`):
- 300 s idle at −0.2 A with the latest physical cell voltages;
- 600 s at −3 A;
- 600 s at +3 A;
- then a 1 Hz idle stream.

All six routes were opened in the in-app browser in both modes. Screenshots were taken of the Health reference sections,
and page text was read on every route. This is not the standalone DEMO simulator.

| Component | Populated? | Data source | Visually verified? |
|---|---|---|---|
| Completed reference cycle observations | Yes, 7 observation rows; 68-point timeline over 250 cycles | Severson 2018-04-12_c41 trace (`dataset_replay.json`) + deployed models | Yes (section present, page text) |
| Cycle history and units | Yes: "laboratory cycles of the reference cell, not the pack's EFC" | trace | Yes (banner text) |
| Capacity-test history (reference) | Yes: 3 paired capacity checks at cycles 50 / 150 / 250 | trace capacity | Yes (screenshot of table) |
| ≥ 2 capacity measurements | Yes: 1.0547, 1.0531, 1.0495 Ah | trace | Yes |
| Measured capacity | 1.0495 Ah at cycle 250 | trace | Yes |
| Capacity-derived SoH | 95.89 / 95.73 / **95.41 %** (Ah ÷ 1.1 Ah) | trace | Yes |
| Model SoH | 97.68 / 96.96 / **95.81 %** | deployed GBR 2.0.0 | Yes |
| Calibrated SoH | 96.99 / 96.28 / **95.12 %** (offset fit) | in-memory reference calibration | Yes |
| Predicted RUL | **433 cycles** (actual 536; error −103) | deployed RF 2.0.0 | Yes (Overview, charts) |
| Capacity over life chart | Yes, with paired-check markers | trace | Yes (screenshot) |
| Predicted vs measured SoH chart | Yes | trace + models | Yes (screenshot) |
| Predicted vs actual RUL chart | Yes | trace + models | Yes (screenshot) |
| Internal resistance and trend | 18.55 → 18.31 mΩ (−0.56 %), chart | trace | Yes (screenshot) |
| Voltage sag | **Unavailable**: the trace has no voltage curves | — | Yes (reason shown) |
| Group imbalance, load-step resistance | **Unavailable**: single-cell reference | — | Yes (reason shown) |
| Temperature features | Tavg / Tmax in the feature vector; peak 36.5 → 38.3 °C | trace | Yes |
| Wear indicators | Capacity −4.59 % vs nominal, IR, peak temperature, SoH slope −0.0121 pp/cycle, prediction error | trace + models | Yes (page text) |
| ML feature vector | Cycle 250, IR, IR slope, Tavg/Tmax, 20-cycle window, SoH estimate and slope | models' feature code | Yes (screenshot) |
| Calibration checkpoints and validation | Checkpoints 50 / 150 / 250. Leave-one-out MAE 0.81 pp vs uncorrected 1.14 pp, so the offset is ON | in-memory fit | Yes (screenshot) |
| Model confidence | normal, ±1.29 pp SoH, ±242 cycles RUL | model card error bands | Yes (Overview text) |
| Model card and metrics | 25 held-out cells. MAE 1.27 pp, RMSE 1.91, R² 0.810; CV 1.21 pp; RUL MAE 243 (CV 193) | `model_card.json` | Yes (page text) |
| Reference-source indicator | "REF DEMO" on Overview SoH/RUL, Health banner, System "presentation mode ON (reference predictions only)" | — | Yes |

**Isolation and genuineness (verified).**
- Physical results were identical in both modes: discharge 0.4998 Ah, charge 0.4998 Ah, EFC 0.0278, SoC 99.4 %
  (`BMS_SEED`). The charge did **not** raise EFC.
- Normal mode showed SoH/RUL as "—" (no measured capacity yet).
- The presentation database held 0 capacity labels, 0 capacity tests, 0 cycle observations and 0 inference records, and
  no calibration file was written.
- Capacity start, calibration refit and rollback return **409** in presentation mode; start returned 200 in normal mode
  (that scratch test was aborted).
- Live, History and Alerts carry genuine data only. No reference-driven alert was raised.
- The Lab Replay control is unchanged.

**Six routes.**

| Route | Normal mode | Presentation mode |
|---|---|---|
| Overview | Genuine values; SoH and RUL "—" | Genuine values; SoH and RUL marked REF DEMO |
| Live | Genuine | Genuine |
| Health | Genuine; reference sections absent | All the reference sections above, plus genuine pack usage and tests; capacity-test button disabled |
| History | Two sessions, 0.500 Ah each | Same two sessions |
| Alerts | 20 rules, 16 pass, 4 not evaluated | Same |
| System | Deployment row: release verify-normal, schema 10/10, presentation off | Deployment row: presentation on |

## 3. SoC and integration audit

**Why the estimate drifted.**
- **Production: 83.85 % vs DALY 99.6 %.** The old recompute seeded the estimate once and carried it across
  unmonitored periods. Those were Pi-off gaps and boots, while the DALY's cycle counter shows the pack was used without
  the Pi. The estimate could never re-anchor, so it ended 15.75 pp low.
- **Hardware (viva): 49.01 % vs DALY 69.3 %.** The same mechanism. The largest gap is the block of rows 185–1850. The
  DALY SoC went from 42.1 % before that block to 32.6 % after it, and the old recompute bridged it with a 1 s step.

**The 1,678 rows versus "0 ambiguous".**
- 1,678 hardware rows (and 770 production rows: 768 `NO_DATA`, 2 `OK`) carry **no current at all**. For the 1,678 hardware
  rows, the BMS link reported `NO_DATA` with no voltage, current or raw value.
- "Ambiguous" counts only rows that *have* a current whose sign cannot be resolved: **0**. The 1,678 rows are now
  counted separately as origin `NO_CURRENT_MEASURED`.
- They are **missing measurements, not recoverable**.
- What *was* recoverable was recovered:
  - 5,464 hardware rows with raw v9 columns (`V9_RAW_COLUMNS`; 5,371 of them had stored signs restored);
  - every v8 row stored as sent (`V8_STORED_AS_SENT`).

**New anchoring policy** (`backend/app/telemetry/soc_service.py`). Continuity is measured from the last sample *with* current.
- **Integrate** only within one boot (same device, 0 < Δuptime ≤ 10 s). Without uptime, wall dt ≤ 10 s.
- **Hold** for gaps ≤ 300 s: no integration; `unmonitored_s` grows. `calibrated` turns false once unmonitored time
  exceeds 60 s.
- **Gap over 300 s, or unknown** (a reboot, a backward clock):
  - re-seed from the DALY SoC in the same packet (`RESEED_AFTER_GAP`, anchor `BMS_SEED`);
  - otherwise `INVALIDATED_AFTER_GAP` with SoC unavailable. **An old seed is never carried across an unmonitored
    period.**
- **Full-charge anchor:** the shared rule V ≥ 14.4 V and |I| < 0.25 A (raw current, so 0.28 A does not count).
- Every packet carries `soc_anchor`, `soc_calibrated` and `soc_unmonitored_s`, and the dashboard explains them.
- SoC is **not forced** to the DALY. The DALY value is used only as a seed after a gap. Ah is never inferred from SoC.

**Results with the policy.**

| Database | Final estimate vs DALY | Re-seeds after a gap | Rows without current (held) | Full-charge anchors |
|---|---|---|---|---|
| Production | 99.58 vs 99.6 | 21 | 770 | 0 |
| Viva | 69.29 vs 69.3 | 1 | 1,678 | 0 |
| Candidate | 99.58 vs 99.6 | 23 | 2,450 | 0 |

The pack never met the full-charge rule, so no full-charge event was declared, falsely or otherwise.

**Preserved:**
- sign correctness;
- uptime-based integration (no crossing of reboots or > 10 s gaps);
- the split trapezoid at zero crossings;
- capacity-test safeguards (charge during a test invalidates it; missing current or a gap prevents an underestimated
  label).

**Unresolved, not blocking:**
- SoC is unavailable after a gap if a packet lacks a DALY SoC. Not seen in the data: 0 invalidations.
- Recording stops during the deployment swap. The SoC re-seeds afterwards.

## 4. Durable local artifacts (non-git, ignored)

`/Users/apple/Desktop/BattVision_Dashboard/data/release-artifacts/cc2_20261211/` (see its `README.md`):
- `candidate_cc2_rehearsal.db`: tool 1.2.0, schema 10, 57,226 rows, verifier **PASS**.
- `reports/`:
  - three dry-runs;
  - the reconcile report;
  - the verifier output;
  - the five-input check showing the Mac's older copies add 0 rows.
- `inputs/mac_telemetry_snapshot.db` (+ `.sha256`): the file the runbook copies to the Pi.
- `superseded_tool_1_1_0/` and `previous_scratch_candidate/`: kept for traceability, not for use.
- `SHA256SUMS` (17 files, all OK) and `INTEGRITY.txt`.

**polarity_v3_qv7SKZ vs polarity_v2_6lEaG9.** v3 was my working copy; v2 is your backup set. Both hold
`original_production.db` and `current_hardware.db`, and they are **byte-identical**. The SHA-256 values below were
re-verified today and match the backup's SHA256SUMS.

## 5. Checksums and integrity

| File | SHA-256 | integrity_check |
|---|---|---|
| `original_production.db` (v2 = v3) | `05eb6e00c82a250d651d771d32f8a8eb937065532da9c85452f0360f47b96985` | ok (schema 8, 47,776 rows) |
| `current_hardware.db` (v2 = v3) | `7fd8721b4dcb48b17a1482c225d1023dd2064289460d76b0f39668cd8f9f3147` | ok (schema 9, 7,142 rows) |
| `data/mac-telemetry/battvision.db` / `-wal` | `a8f0e37a…291e033` / `d7f257fd…19745c1` | source, not modified |
| `mac_telemetry_snapshot.db` | `06eca2752ffaba57f4333640d2b261a7b83a2c6a7ff60c0fd52737f87df74b1b` | ok (schema 8, 25,081 rows) |
| `candidate_cc2_rehearsal.db` (1.2.0) | `c84a197c7c3c27ea6c2290aa3f3c82df3a8aeb81d49b364ffc8c554b91b57f9e` | ok (schema 10, 57,226 rows) |
| superseded 1.1.0 rehearsal | `68249b97d48767cadd8761a87fbae88c6c2a735083097dd1afa14b6aca560434` | ok |
| previous scratch candidate | `c5630cdf5c89bb87592a5453f2b3d192166dba9041ebb2bb7e273aff07662322` | ok (54,918 rows) |

Every dry-run and reconciliation reported its inputs unchanged: the SHA-256 of the db, WAL and SHM was equal before and after.

## 6. Reconciliation inputs

**Final inputs, all three read from fresh snapshots on the Pi at deployment:**
- **`/opt/battvision/data/telemetry/battvision.db`** (production, schema 8). A fresh snapshot is taken after every
  writer stops, so everything after 15:27:45 IST is included.
- **`/home/battvision/battvision-viva-20261210-113229/data/viva_live.db`** (temporary v9 deployment; its last row
  in the backup is 11:39:53 IST).
- **Mac telemetry snapshot** (`mac_telemetry_snapshot.db`). It was inspected, not blindly imported:
  - 22,773 of its rows are twins of production sessions and are dropped;
  - **2,308 rows are unique**: Dec 9 18:44–19:40 IST, recorded while the ESP32 was on the Mac.

**Excluded after inspection:**
- `data/debug/battvision_current_sign_investigation.db` and `data/backups/battvision_pre_fix_2026-12-10_09-51-03.db`:
  older copies of production. They add 0 rows (five-input check).
- The Mac's `data/telemetry/battvision.db`: 48 SIMULATION rows from before the hardware existed.

**Rehearsal on the backups:**
- 62 boot sessions; 33 overlap in wall time (clock-uncertain).
- The Pi clock steps back up to 14,117 s and forward up to 250,195 s within a boot. Wall time is never used for
  identity or order.
- 0 conflicts and 0 exact-match quarantines.
- Discharge 7.267 Ah, charge 11.914 Ah, EFC 0.4037; 0 capacity labels or tests.
- Legacy archive: 36 + 126 + 31 diagnostic events.

**Dead-band sensitivity (reported, nothing removed):**
- 15,547 samples read exactly ±0.3 A.
- The strict rule counts **1.306 Ah (≈ 0.073 EFC)** while the DALY said IDLE, and 0.030 Ah with the discharge MOSFET off.
  This is up from 1.289 Ah, because the unique Mac rows are now included.
- A 0.35 A band would give 5.983 Ah / EFC 0.332.

## 7. Runbook

`docs/deployment/POLARITY_V2_RUNBOOK.md`, written for `sirapay`. It uses SSH `battvision@10.20.20.3`, port 8090,
`/opt/battvision`, the by-id serial path and the Mac repo path. There are no placeholders: one Variables line per SSH
session defines everything.

| Section | Purpose |
|---|---|
| A | Mac verification |
| B | Bundle build, same-origin check, SHA-256 and transfer |
| C | Pi discovery, configuration and code backup, offline rehearsal venv, read-only snapshots, dry-runs and a verified rehearsal |
| **D** | **Approval checkpoint** |
| E | Stop every writer (a viva backend is detected and stopped safely), check free, final snapshots, reconcile, `VERIFY PASS`, atomic swap, installer |
| F | Normal verification: release id = BUILD_INFO, schema 10, convention 2, presentation false, one serial reader, port 8090, `.env` and hardening kept, rows growing |
| G / H | Presentation on and off with the runtime drop-in; Lab Replay setting kept |
| I | Restart and reboot checks |
| J | Rollback without losing telemetry |
| K | Nightly backup timer and Mac pull |

Rollback (J) in detail:
- the schema-10 file is kept aside;
- the old code is restored with the E2 production snapshot;
- the old code is never given schema 10;
- re-reconciliation is rehearsed by a test.

## 8. This report

Updated: it replaces the earlier report, and its decisions are applied as the owner chose.

## 9. Test and build results (final code)

| Check | Result |
|---|---|
| Backend pytest (`backend/.venv`) | **286 passed**, 0 failed |
| ML pytest (`ml/venv`) | **14 passed** |
| Vitest | **360 passed**, 23 files |
| Typecheck | clean |
| `npm run build` | ok (chunk-size warning only) |
| `qa:layout` | passed (console `ERR_CONNECTION_REFUSED` only, because no backend is running) |
| Browser, six routes × two modes, controlled serial packets | done (deliverable 2) |
| Rehearsal candidate verifier | PASS |

New regression tests:
- polarity parity across modes;
- charge adds no EFC, discharge does;
- no integration through gaps or missing current;
- SoC re-seed / invalidate after gaps and after a reboot with a backward clock; never pulled to the DALY; 10 s rule
  without uptime; shared full-charge rule;
- reconciliation:
  - post-backup rows kept and none counted twice;
  - idempotency and legacy archive;
  - exact-match quarantine;
  - one boot in three inputs, three orders;
- candidate verifier: passes, and catches a lost row;
- installer pre-flight on v9, candidate and empty databases; normal-mode defaults;
- rollback keeps post-migration telemetry;
- daily backup: WAL included, retention touches only its own files;
- runbook: no placeholders, port 8090, health parser against the real API;
- presentation coverage and isolation (backend and frontend);
- SoC anchor text.

**Not run:**
- nothing on the Pi: commands, reboot, systemd behaviour;
- the bundle build (`deploy/build_bundle.sh` downloads wheels; not needed for verification);
- firmware builds;
- physical acceptance.

## 10. Remaining blockers and open items

1. **Owner approval of the deployment (section D).** This is the only blocker.
2. Physical acceptance (rest / charge / discharge) and the sign-off of `current_sign_verified`. These follow deployment
   and do not block it.
3. **91 mV cell imbalance** at rest (S1 / S4 at 3.338 V vs 3.427 / 3.429 V). It needs a physical check of the groups and
   balance leads. Not a software blocker; BMS settings are unchanged.
4. The dead band question: 1.306 Ah counted while the DALY said IDLE. It is kept as decided and reported.
5. Recording stops for a few minutes during section E. The ESP32 has no buffer.
6. Whether a viva backend is still running is unknown from here. C1 detects it, and E1 stops it safely.

## 11. Exact next commands

After you approve, follow runbook B → C (Pi Terminal B) → D → E → F → I → K, as written. The first commands are:
```bash
cd /Users/apple/Desktop/BattVision_Dashboard
```
```bash
deploy/build_bundle.sh
```
To review and commit this work yourself (not run by me):
```bash
git status
```

## 12. Flashing

**Not required.** Firmware `bv-can-imu-1.2` sends the DALY current with its native sign (+ = charge), which is
convention 2. The device contract in `shared/hardware.json` covers it. No 1.3 build or flash was made or is needed.
