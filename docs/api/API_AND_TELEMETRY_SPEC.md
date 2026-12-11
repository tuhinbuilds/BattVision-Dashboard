# BattVision Local REST API & Telemetry Packet v1.0 / v1.1 Specification

Hardware baseline: PRD v4.0, pack `BV-PACK-4S3P` (4S3P LiFePO4, 12 × HX IFR32700, 12.8 V nominal, 14.6 V full, 10.0 V cut-off, 18 Ah, 230.4 Wh).

Versions: backend API `1.1.0`, newest packet schema `1.1` (`1.0` still accepted), SQLite schema `v8`. `GET /api/v1/health` reports all three (`api_version`, `schema_version`, `db_schema_version`).

## 1. Single Source of Truth: `shared/hardware.json`

`shared/hardware.json` (repository root) is the only place where hardware facts and alert levels are defined. It holds:

| Section | Content |
|---|---|
| `pack` | Pack ID, chemistry, `series_count`, `parallel_count`, per-cell nominal / full / cut-off voltage and capacity |
| `bms` | DALY Smart BMS LiFePO4 4S 12 V 60 A, UART to the ESP32, protection authority |
| `controller`, `edge_computer`, `esp32_pi_link` | PCBCupid Glyph ESP32-S3 GPIO map (provisional), Raspberry Pi 4 Model B (4 GB), USB-C serial link with newline-delimited JSON |
| `sensors`, `ads1115_channels`, `group_voltage_formulas`, `temperature_probes` | Sensor addresses, ADC channel map, group voltage formulas, probe roles and the threshold each probe uses |
| `load_bank`, `charger`, `protection`, `soc_method` | 2.5 Ω load bank, 14.6 V 5 A CC-CV charger, fuse, SoC method |
| `thresholds` | Warning and critical alert levels (see section 5) |
| `timeouts` | Stream stale (3 s), BMS link lost (5 s), Pi link lost (10 s), sensor stuck (60 s) |
| `validation_bounds` | Plausibility bounds used by ingestion |

- The backend loads the file once at import (`backend/app/config.py`). It contains no other pack specification or threshold. Pack-level values are derived: cell count = S × P, nominal voltage = S × 3.2 V, full voltage = S × 3.65 V, cut-off = S × 2.5 V, capacity = P × 6 Ah, energy = nominal voltage × capacity, topology = `"{S}S{P}P"`. A different topology is therefore a JSON-only change.
- The dashboard bundles the same file (`src/` imports `../shared/hardware.json`).
- `GET /api/v1/config` returns the document exactly as loaded, so a running dashboard can compare or replace its bundled copy.

## 2. Telemetry Packet Contract (v1.0 and v1.1)

Missing or disconnected sensor readings **MUST** be `null` (never `0`).

### 2.1 Packet v1.1 (ESP32-S3 firmware, `tools/fake_serial_esp32.py`)

One JSON object per line over USB serial. The ESP32 has no clock, so v1.1 carries `uptime_ms` and normally no `timestamp`.

```json
{
  "schema_version": "1.1",
  "device_id": "BV-ESP32-01",
  "sequence": 1024,
  "uptime_ms": 1024337,
  "source": "SERIAL_HARDWARE",
  "pack_voltage": 12.916,
  "pack_current": 5.470,
  "power": 70.65,
  "state_of_charge": null,
  "temperatures": { "TEMP-01": 28.60, "TEMP-02": 30.50, "TEMP-03": null, "TEMP-04": 26.00 },
  "accelerometer": { "x": 0.010, "y": -0.010, "z": 1.000 },
  "gyroscope": { "x": 0.30, "y": -0.20, "z": 0.10 },
  "group_voltages": [3.232, 3.226, 3.233, 3.225],
  "cell_voltages": [3.232, 3.226, 3.233, 3.225],
  "current_acs758": 5.512,
  "load_on": true,
  "bms": {
    "cell_voltages": [null, null, null, null],
    "soc": null,
    "chg_mos": null,
    "dsg_mos": null,
    "protection_flags": [],
    "cycles": null,
    "ntc": [null, null]
  },
  "error_flags": ["TEMP-03_MISSING", "BMS_LINK_LOST"]
}
```

### 2.2 Packet v1.0 (`tools/simulated_esp32_sender.py`)

```json
{
  "schema_version": "1.0",
  "device_id": "BV-ESP32-01",
  "sequence": 1024,
  "timestamp": "2026-11-18T03:40:00Z",
  "source": "SIMULATION",
  "pack_voltage": 12.916,
  "pack_current": 5.47,
  "power": 70.65,
  "state_of_charge": 77.2,
  "temperatures": { "TEMP-01": 28.6, "TEMP-02": 30.5, "TEMP-03": null, "TEMP-04": 26.0 },
  "accelerometer": { "x": 0.01, "y": -0.01, "z": 1.0 },
  "gyroscope": { "x": 0.3, "y": -0.2, "z": 0.1 },
  "cell_voltages": [3.232, 3.226, 3.233, 3.225],
  "sensor_status": { "TEMP-03": "UNAVAILABLE" },
  "validity": { "TEMP-03": false }
}
```

### 2.3 Field notes

- `schema_version`: `"1.0"` or `"1.1"` (default `"1.0"` when absent); anything else is rejected. **v1.0 requires `timestamp`; v1.1 does not.**
- `sequence`: integer `0 .. 2^53` (the largest integer a JavaScript client represents exactly). A repeated sequence from the same device is a duplicate and is not stored; jumps are counted as sequence gaps.
- `timestamp`: optional ISO-8601. Normalised to UTC (a naive time is taken as UTC, any offset is converted). The backend stamps `received_at` on every packet; when `timestamp` is missing or before 2020, `received_at` is the effective sample time used for ordering, history and SoC.
- Every float rejects `NaN` and `±Infinity` (HTTP 422 on the ingest route; a counted bad line on the serial bridge).
- `pack_voltage`, `pack_current`: the pack voltage and current (on the built pack both come from the DALY; the INA226 of the design is not fitted). **Stored and served current is convention 2: positive = charge, negative = discharge** (the DALY's native sign); `power = pack_voltage × pack_current`, so discharging power is negative.
- `current_convention` (optional): `POSITIVE_CHARGE_NEGATIVE_DISCHARGE` or `POSITIVE_DISCHARGE_NEGATIVE_CHARGE`, the sign of `pack_current` / `bms.current` / `power` in this packet. Ingestion (`backend/app/telemetry/polarity.py`) resolves the input sign in a fixed order: this field, else the device contract in `shared/hardware.json` (`bv-esp32s3-can-01`, firmware bv-can-imu-1.2: DALY native = canonical; legacy `BV-ESP32-01`: inverted once), else the source contract (`SIMULATION` sends canonical), else the packet is **ambiguous**: the raw values are kept in `raw_*` and `pack_current`, `power` and `bms.current` are stored as `null` (no SoC, Ah or EFC from it). The DALY `state` byte is never used to choose a sign; a disagreement only sets `current_state_conflict`. Every stored row keeps `raw_pack_current`, `raw_power`, `raw_bms_current`, `input_current_convention`, `current_sign_inverted` and `polarity_basis`.
- `group_voltages` (v1.1) / `cell_voltages`: the **4 series-group voltages `G1..G4`** in order, not individual cells. Each group is the 3 parallel cells of one series position. They are computed from the ADS1115 series taps and the pack voltage (`G1 = B1`, `G2 = B2 - B1`, `G3 = B3 - B2`, `G4 = pack - B3`) and sum to the pack voltage. A missing group is `null`. The two fields are kept equal: if only one is sent, the backend copies it to the other.
- `current_acs758` (v1.1): ACS758-50B current on ADS1115 A3, a cross-check for the INA226 only.
- `load_on` (v1.1): state of the load-bank MOSFET gate as driven by the firmware.
- `uptime_ms` (v1.1): ESP32 uptime in milliseconds (`0 .. 2^53`).
- `bms` (v1.1): DALY Smart BMS data read by the ESP32 over UART: `cell_voltages[4]`, `soc`, `chg_mos`, `dsg_mos`, `protection_flags[]` (DALY failure bits by name, `DALY_B<byte>_BIT<bit>` for unnamed bits), `cycles`, `ntc[2]`, and from firmware 1.2 also `pack_voltage` (V), `current` (A, canonical after ingestion: + = charge, − = discharge), `remaining_capacity_ah`, `state` (`IDLE` / `CHARGE` / `DISCHARGE`), `balancing[4]` (booleans), `temp_max`, `temp_min` (°C) and `fault_code` (DALY 0x98 byte 7, meaning unverified). Every field is `null` until a valid DALY frame, and `null` again once that field had no valid frame for 5 s. DALY scaling is in one table, `firmware/esp32/lib/bv_core/daly_protocol.cpp` `kFieldSpecs`, all entries unverified against the official DALY document. `protection_flags` is `[]` when unknown; `error_flags` then carries `BMS_LINK_LOST` or `BMS_FLAGS_STALE`, so unknown is never reported as "no fault".
- `error_flags` (firmware): sensor faults (`INA226_FAIL`, `INA226_V_RANGE`, `INA226_I_RANGE`, `ADS1115_FAIL`, `ADS1115_A0..A3_STUCK`, `ADS1115_SATURATED`, `TAP_RANGE`, `ACS758_RANGE`, `G1..G4_RANGE`, `MPU6050_FAIL`, `MPU6050_STUCK`, `MPU6050_RANGE`, `TEMP-01..04_MISSING`, `TEMP_RANGE`), `BMS_LINK_LOST` / `BMS_FLAGS_STALE`, `PI_HEARTBEAT_LOST`, local alarms `LOCAL_CRIT_<alarm>` / `LOCAL_WARN_<alarm>` (`G1..G4_OVER_VOLTAGE`, `G1..G4_UNDER_VOLTAGE`, `CELL_IMBALANCE`, `DISCHARGE_OVER_CURRENT`, `CHARGE_OVER_CURRENT`, `TEMP-01..04_OVER_TEMPERATURE`), `NO_DATA_CYCLES_SKIPPED:<n>` and `FRAMES_DROPPED_OVERFLOW:<n>`. The firmware sends no frame in a cycle where no sensor value passed validation and no DALY frame arrived.
- `temperatures`: `TEMP-01` and `TEMP-02` are cell probes, `TEMP-03` is the load-bank heatsink, `TEMP-04` is ambient.
- `power` is recomputed by the backend as `pack_voltage × pack_current` when both are present. `state_of_charge` is computed on the Pi (the firmware sends `null`): coulomb counting on the INA226 current, started from the packet's `state_of_charge` or, for firmware packets, the DALY's `bms.soc` (used once, only while the counter is uninitialised), and reset to 100 % at 14.6 V with tapered charge current. `bms.soc` must be 0–100.
- Valid `source` values: `SIMULATION`, `SERIAL_HARDWARE`, `NETWORK_HARDWARE`, `IMPORTED_DATA`. `SERIAL_HARDWARE` is accepted only from the USB serial bridge.
- Serial lines that carry a `"type"` key and no `sequence` are firmware messages, not telemetry:
  - `{"type":"ack",...}`;
  - `{"type":"event","event":"LOAD_FORCED_OFF","reason":...,"cutoff":true|false}`. With `cutoff:true` and reason `PACK_CUTOFF` / `GROUP_CUTOFF` the backend COMPLETES the running capacity test; any other reason ABORTS it;
  - `{"type":"status","event":"BOOT"|"PERIODIC"|"REQUEST",...}`: I²C scan, DS18B20 ROMs and roles, INA226 calibration, ACS758 zero, DALY link counters. The latest one is shown as `device_status` in `GET /api/v1/status` and `/api/v1/communication`. See `docs/integration/HARDWARE_AND_DEPLOYMENT_GUIDE.md` section 3.4 for the command protocol.

Ingestion adds `validation_warnings` (the packet is still stored) when a value is outside `validation_bounds` or when `group_voltages` does not carry exactly `series_count` values. Rejected packets (validation, refused origin or source, storage failure, bad serial lines) are counted in `ingestion_stats.rejected` of `GET /api/v1/status`. SoC advances only after the database insert has succeeded.

## 3. REST Endpoints

| Method | Endpoint | Description |
|---|---|---|
| `GET` | `/api/v1/health` | Backend, SQLite (`database_connected` from a real `SELECT 1`), versions, freshness, BMS, ESP32 link and ML status. No file paths |
| `GET` | `/api/v1/config` | `shared/hardware.json` exactly as loaded: same keys, same values, no wrapping |
| `GET` | `/api/v1/status` | Full status: `battery_spec`, `hardware_config`, `ingestion_stats` (`accepted`, `rejected`, `duplicates`, `sequence_gaps`), `link`, `serial_bridge`, `time_sync`, `database` (incl. `minute_aggregates`, `raw_retention_days`), `bms`, `edge_metrics`, SoC/SoH/RUL, ML, `capacity_test_running` |
| `GET` | `/api/v1/system` | Raspberry Pi host metrics (see 3.4) |
| `POST` | `/api/v1/telemetry/ingest` | Validate & store a v1.0 / v1.1 packet + broadcast via WS (simulated HTTP sender only, see section 7) |
| `GET` | `/api/v1/telemetry/latest` | Latest telemetry snapshot & freshness state |
| `GET` | `/api/v1/telemetry/history?limit=120` | Raw records, newest `limit` (`1..900`) in time order; optional `source` and `since` (ISO-8601 with any offset, or epoch ms; compared as a time on `ts_ms`) |
| `GET` | `/api/v1/history/aggregate` | Min / mean / max per time bucket (see 3.1) |
| `GET` | `/api/v1/cycles` | Charge / discharge sessions and lifetime throughput (see 3.2) |
| `GET` | `/api/v1/pack/usage` | Equivalent full cycles, DALY cycle counter, cycle observations and capacity labels of this pack (see 3.9) |
| `GET` | `/api/v1/sensors` | Individual statuses for INA226, ACS758-50B, ADS1115, TEMP-01..04, MPU6050, DALY |
| `GET` | `/api/v1/communication` | ESP32 transport, `serial_bridge`, `link`, DALY BMS adapter, WebSocket clients, last receive time |
| `POST` | `/api/v1/time/sync` | Browser clock for the Pi's missing RTC (see 3.5) |
| `GET` | `/api/v1/diagnostics/events` | Current backend rule evaluation + stored diagnostic events (newest `limit`, `1..200`) |
| `GET/POST` | `/api/v1/experiments` | List or create SQLite experiment sessions |
| `GET` | `/api/v1/capacity-tests` | Stored runs + the running test with its V-vs-Ah curve (see 3.3) |
| `POST` | `/api/v1/capacity-tests/start` | Start a backend-run capacity test |
| `POST` | `/api/v1/capacity-tests/{id}/stop` | Operator stop (status `ABORTED`) |
| `GET` | `/api/v1/capacity-tests/{id}` | One run with its V-vs-Ah curve (see 3.3) |
| `GET` | `/api/v1/health/load-steps` | Load-bank on/off steps with R = −ΔV/ΔI (see 3.6) |
| `GET` | `/api/v1/ml/status` | Model status and, when present, its model card (see 3.7) |
| `GET` | `/api/v1/ml/calibration` | This pack's SoH calibration: active version, all versions, change log (see 3.10) |
| `POST` | `/api/v1/ml/calibration/refit` | Refit the calibration now from the stored labels (see 3.10) |
| `POST` | `/api/v1/ml/calibration/rollback` | Make an earlier calibration version active, body `{"version": n}` (see 3.10) |
| `GET` | `/api/v1/ml/export?format=json\|csv` | Every pack's cycle observations and capacity labels, as a download for retraining (see 3.11) |
| `GET` | `/api/v1/ml/replay` | Dataset replay status and the current frame; `{"enabled": false}` unless `BV_DEMO_REPLAY=1` (see 3.8) |
| `GET` | `/api/v1/ml/replay/timeline` | Every replay frame plus the model card scores (see 3.8) |
| `GET` | `/api/v1/alerts/rules` | The shared rule set evaluated now (see section 5) |
| `GET` | `/api/v1/logs?limit=100&category=` | Bounded structured backend log entries; `count` is the number actually returned |

`POST /api/v1/capacity-tests` with typed-in Ah no longer exists (HTTP 405); measured values are integrated by the backend.

Time parameters (`from`, `to`, `since`) accept ISO-8601 (naive = UTC, any offset) or epoch milliseconds (numbers below 10^11 are read as epoch seconds). An invalid time or `to <= from` returns 422.

`POST /api/v1/telemetry/ingest` responses: `200 {"accepted": true, "record_id", "sequence", "source", "received_at", "sequence_gap", "warnings", "triggered_rules", "new_alerts"}`; `200 {"accepted": false, "duplicate": true, ...}` for a repeated sequence; `403` from a non-loopback client (unless `BV_ALLOW_LAN_INGEST=1`) or for source `SERIAL_HARDWARE`; `422` for a validation error; `503` when the packet could not be stored.

### 3.1 `GET /api/v1/history/aggregate?from=&to=&bucket=`

- Defaults: `to` = now, `from` = `to` − 1 h, `bucket` = 60 s (`1..86400`). At most 5000 buckets; more returns 422.
- When `bucket` is a whole number of minutes, ranges already rolled up use the `telemetry_minute` table and the rest uses raw rows; otherwise only raw rows are used (so ranges older than the raw retention window need minute-multiple buckets).
- Response: `from_ms`, `to_ms`, `from`, `to`, `bucket_s`, `sources` (`"minute"`, `"raw"`), `raw_retention_days`, `channels`, `points[]`. Each point has `t_ms`, `t` (bucket start), `sample_count`, and for each channel `pack_voltage`, `pack_current`, `power`, `state_of_charge`, `T1`, `T2`, `T3`, `T4`, `imbalance_mv` an object `{"min", "mean", "max", "n"}` (values `null` and `n = 0` when the channel had no data). Empty buckets are omitted.

### 3.2 `GET /api/v1/cycles?from=&to=&min_duration_s=`

- Defaults: last 7 days, `min_duration_s` = 60 (`0..86400`).
- Sessions come from the sign of the measured current: `|I| > 0.5 A` is active (positive = `DISCHARGE`, negative = `CHARGE`). A session ends on a sign change, after 30 s of rest or at a data gap longer than 60 s. Ah and Wh are integrated with the trapezoid rule over samples at most 10 s apart.
- Each session: `type`, `start`, `end`, `start_ms`, `end_ms`, `duration_s`, `ah`, `wh`, `mean_current_a`, `start_voltage`, `end_voltage`, `max_cell_temp_c`, `max_heatsink_temp_c`.
- Also returned: `detection` (the parameters above), `count`, `discharge_sessions`, `charge_sessions`, `raw_retention_days` and `lifetime` = `discharge_ah`, `charge_ah`, `equivalent_full_cycles` (discharge Ah / 18 Ah), `reference_capacity_ah`, summed from the minute table plus raw rows not yet rolled up.

### 3.3 Capacity tests

Statuses: `RUNNING`, `COMPLETED`, `ABORTED`. Only the backend sets `COMPLETED`.

- `POST /api/v1/capacity-tests/start`, body optional: `{"reference_capacity_ah": 18.0, "notes": "", "manual": false}` (`reference_capacity_ah` defaults to the nominal pack capacity). Refused with 409 when a test is already running, when there is no live telemetry (`link.esp32_link` not `CONNECTED`), when a critical alert other than under-voltage is active, or when the serial bridge is not connected and the data is not `SIMULATION` (no load to switch). With the bridge, the backend sends `LOAD ON <test_id>`; 503 if that write fails.
- While running, Ah and Wh are integrated from the measured current and voltage of every accepted packet (samples more than 10 s apart are not integrated); start / end voltage, minimum group voltage, duration, mean cell temperature and sample count are tracked and checkpointed to the database every 30 s.
- `COMPLETED` when pack voltage ≤ 10.0 V or the lowest group ≤ 2.5 V (all four groups present).
- `ABORTED` on any `CRITICAL` alert except `CELL-UV-001` / `PACK-UV-001` (the 2.60 V critical level lies above the 2.5 V cut-off), on a lost link (no frame for more than 10 s, checked every 2 s), on `POST /api/v1/capacity-tests/{id}/stop` (404 if that test is not running), when the ESP32 refuses `LOAD ON` or reports `LOAD_FORCED_OFF` for a fault (a firmware cut-off, `PACK_CUTOFF` / `GROUP_CUTOFF` with `cutoff: true`, COMPLETES the test instead), on backend shutdown, and at start-up for any run a previous process left `RUNNING`.
- Every stop sends `LOAD OFF` when the load was commanded on.
- Run record (start, stop, list and WS `capacity_test`): `test_id` (`CAP-YYYYMMDD-HHMMSS-xxxxxx`), `pack_id`, `status`, `started_at`, `ended_at`, `stop_reason`, `start_voltage`, `end_voltage`, `min_cell_voltage`, `ah_integrated`, `wh_integrated`, `duration_s`, `mean_temp_c`, `sample_count`, `reference_capacity_ah`, `soh_pct` (`ah_integrated / reference × 100`, only for a `COMPLETED` test that started at ≥ 98 % SoC or whose start SoC is unknown; otherwise null and `stop_reason` says why), `start_soc_pct` (the SoC estimate when the test started, or null), `data_source`, `load_commanded`, `notes`, `cycles_at_start` (equivalent full cycles from the stored lifetime throughput when the test started), `bms_cycles_at_start` (the DALY counter then, or null).
- `GET /api/v1/capacity-tests/{id}`: the record plus `curve` (`[{"ah", "v"}]`): the live curve for the running test, otherwise the stored one, thinned to at most 600 points. 404 for an unknown id.
- `GET /api/v1/capacity-tests`: `count`, `tests[]` (newest 100) and `running` (the running record plus `curve`, the last 2000 `{"ah", "v"}` points, or `null`).
- The latest `COMPLETED` run feeds the SoH evaluation in `GET /api/v1/status`.
- In DEMO mode the dashboard runs the same flow on its own simulator.

### 3.4 `GET /api/v1/system`

`platform`, `machine`, `is_linux`, `cpu_pct`, `cpu_count`, `load_avg`, `memory` (`total_mb`, `available_mb`, `used_pct`), `soc_temp_c` (from `/sys/class/thermal/thermal_zone0`), `disk` (`total_gb`, `free_gb`, `used_pct`), `uptime_s` (from `/proc`), `backend_uptime_s`, `database` (`size_mb` of the SQLite file plus its write-ahead log, `file`), `time_sync`, `timestamp`. Values are real readings; anything unreadable (for example on macOS) is `null`.

### 3.5 `POST /api/v1/time/sync`

Body `{"client_epoch_ms": <browser Date.now()>}`. The dashboard calls it on every connect. If the Pi clock differs by more than 120 s, the difference is stored in memory and applied to `received_at` (and to every backend "now"); otherwise the offset is cleared. The system clock is never changed. A client time before 2020 is refused (422). Response: `server_time`, `corrected_time`, `offset_ms`, `offset_applied`, `synced_at`, `last_difference_ms`, `threshold_s`, `note`. A DS3231 RTC module is the hardware fix.

### 3.6 `GET /api/v1/health/load-steps?from=&to=`

Default range: the last 7 days. Scans raw rows for consecutive samples whose current changes by at least 2 A within 2.5 s (the load bank switching on or off) and returns `rule`, `count` and `steps[]` (newest 200, oldest first): `t_ms`, `t`, `kind` (`LOAD_ON` / `LOAD_OFF`), `delta_i_a`, `delta_v_v`, `r_ohm` (= −ΔV/ΔI, kept only between 0.005 and 1 Ω), `v_before`, `v_after`, `i_before`, `i_after`, `simulated`. The Health page shows the median of the last 10 as the pack's internal resistance, and the latest load-on drop as the voltage sag. The dashboard applies the same rule to its in-memory DEMO data.

### 3.7 `GET /api/v1/ml/status`

Where the files come from:
- `BV_MODELS_DIR`: the trained models. On the Pi this is `/opt/battvision/data/models`; in Docker `/app/ml/models`; in the repo `ml/models`.
- `BV_ML_DIR`: the shared feature and prediction code (`predict.py`, `battvision_ml/`). It defaults to `<project root>/ml`.
- Runtime: the backend's own Python environment, with scikit-learn pinned in `backend/requirements.txt` to the card's `sklearn_version`.

`status`:

| Value | Meaning |
|---|---|
| `MODEL_NOT_DEPLOYED` | No `model_card.json` in `BV_MODELS_DIR` |
| `MODEL_ARTIFACT_MISSING` | The card names a model file that is not there, or the models cannot be loaded. The `note` gives the reason, for example `ML code not found in … (set BV_ML_DIR)`, a missing package, or a scikit-learn version that does not match the card |
| `DEPLOYED` | Both models are loaded. `runtime_framework` is `scikit-learn` |

`card` (or null) contains:
- `name`, `version`, `algorithm`, `artifact`, `training_datasets[]`, `target`, `deployed_at`;
- `held_out` {`cells`, `mae`, `rmse`, `r2`, `unit`};
- `errors` {`soh`, `rul`}, each with `unit`, `held_out_cells`, `held_out_mae` and `cv_mae` / `cv_mae_std` (grouped cross-validation). These are copied from `model_card.json` and nothing is derived.

The dashboard shows `held_out_mae` next to every model SoH. Every model RUL is labelled **indicative**, with both its held-out and cross-validated MAE.

The card is written during training and re-read on every call.

Outputs:
- With both models loaded (model 2.0.0), the service estimates `soh_pct` and `rul_cycles` from the **first** cycle observation of this pack that has an internal resistance (`pack_cycle_observations`, section 3.9). There is no minimum number of observations.
- When this pack's calibration is ON (section 3.10), `soh_pct` is the calibrated SoH and the RUL is computed from the calibrated SoH series; `soh_pct_model` is always the model's own SoH and `calibrated` says which one `soh_pct` is. `calibration` is the calibration summary of 3.10 (also inside `/api/v1/status` → `ml`).
- Each estimate also returns `stage` (`1-4`, `5-19` or `20+` observations, from the model card), `confidence` (`normal` / `medium` / `low`, the tier of that stage), `soh_mae_band_pct` and `rul_mae_band_cycles` (the held-out MAE of that stage, shown as ± band) and `observations_used`.
- Without usable inputs, the fields stay null and `note` says `UNAVAILABLE: …`. With them, `note` starts with `ESTIMATED`.
- The measured SoH in `/api/v1/status` (`soh`) stays independent: it comes from the latest capacity label (section 3.9) and carries `label`.
- `projection` stays null until a curve and uncertainty band are available.

### 3.8 `GET /api/v1/ml/replay` and `GET /api/v1/ml/replay/timeline`

A read-only demonstration that replays one **held-out** Severson cell (`dataset_replay.json` in `BV_MODELS_DIR`) through the deployed models.

**Switch:** off unless the backend runs with `BV_DEMO_REPLAY=1`. On the Pi, `setup_pi.sh --demo-replay` turns it on and `--no-demo-replay` turns it off, through a systemd drop-in. It never writes telemetry, capacity tests or model status.

**Responses:**
- Off: `{"enabled": false}`.
- `/ml/replay` when on: `enabled: true`, `provenance: "SIMULATED"`, `source` ("Severson dataset replay, cell …"), and the current `cycle`, `prediction` {`soh_pct`, `rul_cycles`, `model_version`} and `actual` {`soh_pct`, `rul_cycles`}. The frame advances every 2 s and loops.
- `/ml/replay/timeline`: the same header plus `frames[]` (every cycle from the first valid observation, each with its `stage` and `confidence`) and `card` (`name`, `version`, `algorithm`, `trained_on`, `targets` {soh, rul: `cells`, `unit`, `mae`, `rmse`, `r2`}, `errors` as in 3.7).
- If the trace does not match a held-out cell or the deployed model version: `{"enabled": true, "provenance": "SIMULATED", "error": "…"}`.

**Dashboard polling:** the dashboard asks `/ml/replay` once at start. It polls every 10 s only while the replay is on and the backend answers. It asks again when HARDWARE mode sees the backend reconnect. It downloads `/timeline` only when the replay turns on or changes source.

### 3.9 `GET /api/v1/pack/usage` (equivalent full cycles, observations, labels)

The pack is shared and mostly used in partial cycles, so its age is counted by throughput. The backend integrates **stored hardware telemetry** (`SERIAL_HARDWARE` / `NETWORK_HARDWARE`; simulated rows never count) incrementally by row id, from the maintenance job and before each response. The running state is in `pack_usage`, so a restart loses nothing.

- **Dead-band:** `|I|` below `usage_tracking.current_dead_band_a` in `shared/hardware.json` (0.3 A) counts as 0 A for EFC, sessions and the coulomb-counting SoC. Current is signed in convention 2: + = charge, − = discharge (exactly ±0.3 A is active). Ah and Wh counters (`discharge_ah`, `charge_ah`, `ah_discharge`, `ah_charge`, `wh_discharge`, `wh_charge`) are positive magnitudes; EFC = discharge Ah / 18 Ah.
- **EFC** = discharge Ah / nominal pack capacity (18 Ah). Charging never adds. Example: 100 → 15 %, charge to 60 %, 60 → 20 % = 0.85 + 0.40 = 1.25 EFC.
- **Cycle number** = max(EFC, DALY `bms.cycles`). `cycles_while_unmonitored` is true when the DALY counter is above our EFC (the pack was used while the Pi was not recording).
- **Cycle observation:** each time EFC passes the next whole number, the window closes into one row of `pack_cycle_observations`: `cycle`, `ir_ohm` = median of the load-step resistances in the window (R = −ΔV/ΔI, V = the sum of the 4 group voltages, `|ΔI|` ≥ `observation_min_load_step_a` = 1 A, consecutive samples ≤ 2.5 s apart, 0.005-1.0 Ω), `tavg_c` / `tmax_c` from the BMS probes while current flows, `avg_dod_pct` (mean depth of the discharge excursions that ended in the window; recorded, not a model input), `rest_imbalance_mv` / `rest_imbalance_samples` (mean max − min of the 4 groups while the pack rests, \|I\| < `alerts.rest_current_a`; shown as a trend per cycle on the Health page; not a model input). A window with no valid load step is stored with `ir_ohm` null and a `skip_reason`; the model skips it.
- **Capacity labels** (`capacity_labels`, the measured SoH): `MANUAL_TEST` (manual capacity test, below), `LOAD_BANK_TEST` (a completed load-bank test from full), and `AUTO_FULL_TO_CUTOFF`: a full charge (pack ≥ `label_full_pack_v` = 14.4 V with `|I|` below the 0.25 A taper), then a discharge with no charging in between that takes the lowest group to ≤ `label_end_cell_v` = 3.0 V under load; capacity = Ah from full to that point. An automatic label is not taken while a capacity test covers that discharge. The BMS SoC is never used as a label.
- **Manual capacity test** (`POST /api/v1/capacity-tests/start` with `"manual": true`; the dashboard uses it when `load_bank.fitted` is false): no `LOAD ON` is sent and the load-bank / bridge checks are skipped; the operator connects a resistor load. The Pi integrates Ah until the lowest group is ≤ `manual_test_end_cell_v` = 2.9 V or the DALY switches discharge off (`dsg_mos` false). Capacity = Ah since the last detected full charge before the start (`ah_before_start`) + test Ah, stored as `measured_capacity_ah`. Without a full charge before the test, no capacity or SoH is taken and `stop_reason` says so.

Response: `pack_id`, `nominal_capacity_ah`, `sources`, `tracking`, `efc`, `discharge_ah`, `charge_ah`, `bms_cycles`, `bms_cycles_first_seen`, `cycle_number`, `cycles_while_unmonitored`, `unmonitored_cycles`, `monitoring_since`, `last_sample_at`, `window` {`next`, `progress_efc`, `started_at`, `load_steps`}, `full_charge` {`at`, `ah_since`} or null, `observations` {`count`, `model_inputs`, `skipped`, `last_at`, `items[]`}, `labels` {`count`, `latest`, `items[]`}, `rules` (the thresholds above, `taper_current_a`, `raw_retention_days`) and `note`. Before the first hardware sample `tracking` is false and the counts are null.

Raw rows are deleted after `BV_RAW_RETENTION_DAYS` (default **90**); the maintenance job updates pack usage before it deletes, so only a window longer than that loses load steps.

### 3.10 Per-pack calibration (`/api/v1/ml/calibration`)

The lab-trained model can be off by a constant (or a scale) for one pack. Each capacity label (section 3.9) is paired with the model's SoH from the cycle observations stored before the label's time (features are causal, so this is what the model said then). Code: `backend/app/ml/calibration.py`.

- **Forms:** from 2 paired labels an offset, `corrected = model + a`, `a = Σr / (n + 2)` (r = measured − model; shrunk toward 0 as if 2 more labels had shown no error). From 5 labels also offset + scale, `corrected = model + a + c (model − mean model)`, `c = Σ r (x − x̄) / (Σ (x − x̄)² + 2 × 5²)`; the form with the lower leave-one-label-out error is used (ties: offset).
- **Switch-on rule:** the correction is applied only if its **leave-one-label-out MAE** (each label predicted by a correction fitted on the others) is **lower** than the uncorrected model's MAE on the same labels. Otherwise the version is stored with `enabled: false` and the model runs uncorrected (`status: "OFF"`).
- **Versions:** every fit is a new version in `<BV_MODELS_DIR>/calibration/<pack_id>.json` (on the Pi `/opt/battvision/data/models/calibration/`, kept by a reinstall): `version`, `fitted_at`, `reason`, `model_version`, `kind`, `offset_pp`, `scale`, `n_labels`, `mae_uncorrected_pp`, `mae_loo_pp`, `mae_in_sample_pp`, `enabled`, `decision` and the `pairs` it used. Earlier versions are kept, with an `events` log (fit, rollback).
- **When it refits:** the maintenance job (every `BV_MAINTENANCE_INTERVAL_S`, default 60 s) refits when a label was added or the deployed model version changed, and once a night (first check from 02:00 local time). A refit whose result equals the latest version adds no version. A version fitted for another model version is never applied (`status: "STALE"` until the refit).
- `GET /api/v1/ml/calibration`: `pack_id`, `status` (`NOT_CALIBRATED` / `ON` / `OFF` / `STALE`), `note`, `needs_labels` (2), `labels_available`, `active_version`, `deployed_model_version`, `versions_count`, `last_check`, `nightly_date`, `fit` (the active version's figures), `rollback_versions`, plus `versions[]`, `events[]`, `unpaired[]` (labels with no observation before them) and `file`.
- `POST /api/v1/ml/calibration/refit`: the same, plus `result` (`{"changed", "result", "version"}`).
- `POST /api/v1/ml/calibration/rollback` `{"version": n}`: makes version n active (404 unknown version, 409 a version fitted for another model, 422 `n < 1`). It stays active until the next label or model change refits.

### 3.11 `GET /api/v1/ml/export` (pack data for retraining)

`format=json` (default) or `csv`, sent as an attachment `battvision-pack-data-<YYYYMMDD-HHMMSS>.<ext>`. Rows are the stored observations and labels, unchanged.

- JSON: `format` (`"battvision-pack-data"`), `format_version` (1), `exported_at`, `system_id`, `model_version` (deployed), `packs[]` with `pack_id`, `nominal_capacity_ah`, `observations[]` (`window`, `cycle`, `efc`, `bms_cycles`, `cycles_while_unmonitored`, `started_ms`, `ended_ms`, `ended_at`, `ir_ohm`, `ir_steps`, `tavg_c`, `tmax_c`, `avg_dod_pct`, `model_input`, `skip_reason`) and `labels[]` (`label_id`, `kind`, `at_ms`, `at`, `capacity_ah`, `reference_capacity_ah`, `soh_pct`, `cycle`, `efc`, `test_id`).
- CSV: one long table, column `record` = `observation` or `label`, plus `pack_id`, `model_version`, `nominal_capacity_ah` and the fields above (labels: `label_id`, `label_kind`, `at_ms`, `at`, `capacity_ah`, `reference_capacity_ah`, `soh_pct`, `label_cycle`, `label_efc`, `test_id`).
- Read by `ml/train.py --pack-data <file>` (deployment guide, "Retraining loop").

### `GET /api/v1/config`

The response body is the JSON document itself. Top-level keys:

`config_version`, `prd_version`, `pack`, `bms`, `controller`, `edge_computer`, `esp32_pi_link`, `sensors`, `ads1115_channels`, `group_voltage_formulas`, `temperature_probes`, `load_bank`, `charger`, `protection`, `soc_method`, `usage_tracking`, `bms_protection`, `thresholds`, `alerts`, `timeouts`, `validation_bounds`.

```json
{
  "config_version": "4.0.0",
  "prd_version": "4.0",
  "pack": { "id": "BV-PACK-4S3P", "series_count": 4, "parallel_count": 3, "cell": { "nominal_voltage_v": 3.2, "full_voltage_v": 3.65, "cutoff_voltage_v": 2.5, "capacity_ah": 6.0 } },
  "bms_protection": { "source": "As configured in the DALY app, verify", "verified": false, "cell_over_voltage_v": 3.65 },
  "thresholds": { "cell_over_voltage_v": { "warning": 3.6, "critical": 3.62, "ops": { "warning": ">=", "critical": ">=" }, "unit": "V", "clear_margin": 0.05, "bms_trip": "cell_over_voltage_v" } },
  "alerts": { "debounce_s": { "default": 5, "current": 10, "temperature": 10, "vibration": 10, "links": 0 } },
  "timeouts": { "stream_stale_seconds": 3 },
  "validation_bounds": { "pack_voltage_v": [0.0, 20.0] }
}
```

(Excerpt; the endpoint returns every key of the file.) Derived pack values are not added to this document; they are reported under `battery_spec` in `GET /api/v1/status`.

### Link and BMS status

- ESP32 link (`link` in `/api/v1/status`, `/api/v1/communication`, WS `link_status` and `backend_status`; `esp32_link` in `/api/v1/health`): `esp32_link` = `CONNECTED` (frame within 10 s) / `NO_DATA` (transport up or HTTP in use, no recent frame) / `DISCONNECTED` (serial port configured but not open), `transport` (`SERIAL` / `HTTP`), `serial_port`, `port_open`, `last_frame_age_s`, `last_channel` (`BRIDGE` / `HTTP`), `frames_per_s` (10 s window), `frames_total`, `bad_frames`, `pi_link_lost` (state not `CONNECTED`), `pi_link_lost_after_s`.
- DALY BMS adapter (`bms_status` in `/api/v1/health`, `bms` in `/api/v1/status` and `/api/v1/communication`): `NOT_CONFIGURED` until a packet arrives with a `bms` block holding real cell voltages, `CONNECTED` while such blocks keep arriving, `LOST` after 5 s without one. It never returns invented BMS values and never sends commands to the BMS.

## 4. WebSocket Endpoint

- `ws://<host>:8000/ws/telemetry`
- A browser `Origin` that is neither listed in `BV_CORS_ORIGINS` nor same-origin is refused with close code `1008`. Clients without an `Origin` header (scripts) are accepted.
- Server pushes JSON envelopes: `{"event": "backend_status" | "telemetry" | "diagnostic_alert" | "link_status" | "alert_rules" | "capacity_test" | "pong", "data": {...}}`.
- Broadcasts go to all clients concurrently with a 2 s send timeout per client; a slow or broken client is dropped.

| Event | When | `data` fields |
|---|---|---|
| `backend_status` | Once, on connect | `system_id`, `active_source` (string or `null`), `freshness` (`LIVE` / `STALE` / `OFFLINE`), `ml_status`, `bms_status`, `link` (link object above), `time_sync` (`offset_ms`, `offset_applied`, `synced_at`, `last_difference_ms`, `threshold_s`, `note`), `capacity_test_running` (test ID or `null`) |
| `telemetry` | On connect (latest snapshot, if any) and after every accepted packet | `id`, `schema_version`, `device_id`, `sequence`, `timestamp` (effective sample time), `received_at`, `device_timestamp` (as sent, or `null`), `uptime_ms`, `source`, `ingest_channel` (`BRIDGE` / `HTTP`), `freshness`, `pack_voltage`, `pack_current`, `power`, `state_of_charge`, `soc_status`, `temperatures`, `accelerometer`, `gyroscope`, `cell_voltages` and `group_voltages` (same 4 group voltages), `imbalance_mv` (max − min in mV, only when all groups are present), `current_acs758`, `load_on`, `bms`, `sensor_status`, `validity`, `error_flags`, `validation_warnings` |
| `diagnostic_alert` | When a rule starts firing or changes level (not on every packet while it stays active) | the rule result (see section 5) plus `rule_id`, `rule_name`, `severity`, `source_component`, `observed_value`, `configured_threshold`, `data_source` |
| `alert_rules` | Every 2 s | `rules`: the full rule set re-evaluated with the current link ages |
| `link_status` | Every 2 s | the link object (`esp32_link`, `transport`, `last_frame_age_s`, `frames_per_s`, `bad_frames`, `pi_link_lost`, ...) |
| `capacity_test` | On start, after each sample while running (progress), and once with the final record | capacity test run record (section 3.3) |
| `pong` | Reply to a `ping` text frame | `ok` |

In a `diagnostic_alert`, `severity` (= `state`) is `WARNING` or `CRITICAL`. `observed_value` and `configured_threshold` are display strings (for example `"16.20 A"` and `"warning > 15.0 A · critical ≥ 18.0 A"`).

## 5. Alert Rules (one rule set for the backend and the dashboard)

The backend (`backend/app/diagnostics/alert_rules.py`) and the dashboard (`src/rules/ruleEngine.ts`) run the same rules with the same ids, names, levels, comparisons, debounce and hysteresis. Both are tested against the same cases in `shared/alert_rule_cases.json`. In HARDWARE mode the backend is the authority and the dashboard shows its results; in DEMO mode the dashboard runs the rules on simulated data.

Goal: warn **before** the DALY's own protection trips, without false alarms. These are monitoring alerts only; the DALY BMS is the only protection authority.

**Where the numbers live.** Everything is in `shared/hardware.json`:

- `thresholds`: one entry per limit with up to three levels (`info`, `warning`, `critical`), a comparison per level (`ops`, e.g. `{"warning": ">=", "critical": ">="}`), the `clear_margin` (hysteresis), the `debounce` class and `bms_trip` (the key in `bms_protection` the limit warns ahead of).
- `bms_protection`: the DALY's own trip settings, **as configured in the DALY app, verify** (`verified: false` until someone reads them from the BMS): cell OV 3.65 V, cell UV 2.50 V, pack OV 14.6 V, pack UV 10.0 V, charge OC 10 A, discharge OC 20 A, charge temperature 0 / 50 °C, discharge temperature 60 °C, imbalance 300 mV. Each alert shows "BMS configured to trip at …" from here.
- `alerts`: `debounce_s` (`default` 5 s, `current` 10 s, `temperature` 10 s, `vibration` 10 s, `links` 0 s), `state_dead_band_a` (0.3 A), `rest_current_a` (0.5 A), `temperature_rise_window_s` (120 s), `small_current_band_a` ([0.3, 0.5] A), `small_current_hold_s` (600 s), `vibration_baseline_window_h` (24), `vibration_baseline_min_h` (1), `soh_min_confidence` (`normal`, `medium`), `post_charge_settle_s` (1800 s), `charge_end_flags` (`CELL_OV_L1`, `CELL_OV_L2`), `charge_end_max_cell_v` (3.67 V).

**State-aware.** The pack is charging when `pack_current` ≤ −0.3 A, discharging when ≥ +0.3 A, otherwise in the DALY's own `bms.state` (`CHARGE` / `DISCHARGE`), otherwise at rest. Cell high, pack high, the pack temperature and imbalance use different limits per state; the result says which (`pack_state`, `limit_key`).

**Charge-aware.** Reaching the charger's normal end of charge is not a fault. The charger holds 14.6 V (3.65 V per cell), which is also the DALY's configured cell over-voltage trip, so the charging over-voltage limits sit *above* the trip on purpose: a cell at 3.60–3.67 V and a pack at 14.4–14.7 V while charging are info (top of charge); a cell at 3.67 V held for the debounce means the BMS is slow to cut off (warning), 3.70 V means it did not cut off (critical); a pack at 14.7 V is above the charger's setting (warning), 14.8 V means the charger has gone above its 14.6 V setting (critical).
- **Post-charge settle window**: for `post_charge_settle_s` (30 min) after the state leaves `CHARGE`, cell high and pack high keep the charging limits (`threshold_label` starts "after charge (30 min):", `pack_state` is the present state) and the at-rest imbalance rule is `NOT_EVALUATED`, because the cells relax from ~3.6 V to ~3.4 V and spread out at the top of charge. The at-rest imbalance is also not judged while charging with \|I\| < 0.5 A (the CV tail). The rest / discharge limits apply again after the window.
- **Charge ended by the BMS**: a DALY report whose flags are all in `charge_end_flags` (its cell over-voltage flags) while the highest cell is at or below `charge_end_max_cell_v` (3.67 V) is `BMS_PROTECTION` INFO, "Charge ended by BMS (cell reached 3.65 V)", and the charge MOSFET switched off with it is `BMS_MOSFET` INFO. Any other flag, a higher cell, no cell voltage to check, or the discharge MOSFET off too is judged as before. The DALY flag names come from the firmware's decoding of the DALY failure bits and are not verified on this BMS.

**Debounce.** A level must hold for its debounce time before it is raised (`pending_label` says e.g. "warning in 3 s" meanwhile). A lower level shows at once. A `NOT_EVALUATED` gap restarts a pending raise.

**Hysteresis.** A raised level stays until the value is back past that level's limit by `clear_margin`: 0.05 V per cell, 0.2 V pack, 3 °C, 10 mV imbalance, 0.5 A, 2 % SOC (0 for SoH, internal resistance, rate of rise and vibration). It steps down one level at a time.

**Missing data.** A rule with missing inputs reports `NOT_EVALUATED`, never `PASS`. Once no frame has arrived for longer than `timeouts.pi_link_lost_seconds`, the backend judges only the link rules; every value rule reports `NOT_EVALUATED` instead of judging the last, stale packet. With the dashboard's WebSocket closed every rule is `NOT_EVALUATED`.

State vocabulary: `PASS` | `INFO` | `WARNING` | `CRITICAL` | `NOT_EVALUATED`. `INFO` is a note ("top of charge / balancing", "charge complete", "small load or sensor offset?"): it is shown on the Alerts page, but it is never stored as an event, never toasts and needs no acknowledgement; it clears an open alert like `PASS`.

| `id` | Name | Looks at | Info | Warning | Critical | BMS trips at |
|---|---|---|---|---|---|---|
| `CELL_OVER_VOLTAGE` | Cell high | highest of the 4 group voltages (ADS1115 taps and DALY cells) | charging and 30 min after: ≥ 3.60 V "top of charge / balancing" (3.65 V is the normal end of charge) | rest / discharge ≥ 3.60 V · charging and 30 min after ≥ 3.67 V (BMS slow to cut off) | rest / discharge ≥ 3.62 V · charging and 30 min after ≥ 3.70 V (BMS did not cut off) | 3.65 V |
| `CELL_UNDER_VOLTAGE` | Cell low | lowest group voltage | | ≤ 3.00 V | ≤ 2.80 V | 2.50 V |
| `PACK_OVER_VOLTAGE` | Pack high | `pack_voltage` | charging and 30 min after: ≥ 14.40 V "top of charge" (the charger's 14.6 V CV) | rest / discharge ≥ 14.40 V · charging and 30 min after ≥ 14.70 V | rest / discharge ≥ 14.50 V · charging and 30 min after ≥ 14.80 V (charger above its 14.6 V setting) | 14.60 V |
| `PACK_UNDER_VOLTAGE` | Pack low | `pack_voltage` | | ≤ 12.0 V | ≤ 11.2 V | 10.00 V |
| `CELL_IMBALANCE` | Cell imbalance | max − min of the 4 groups (else of the DALY cells), target = lowest group | at rest (\|I\| < 0.5 A) ≥ 20 mV · with current ≥ 60 mV | at rest ≥ 50 mV · with current ≥ 100 mV | at rest > 100 mV · with current > 150 mV (at rest: `NOT_EVALUATED` while charging and for 30 min after) | 300 mV |
| `TEMP_PACK` | Pack temperature (BMS probes) | hottest and coldest of the DALY probes T1–T4 | | charging < 5 °C or > 40 °C · rest / discharge > 45 °C | charging < 0 °C or ≥ 45 °C · rest / discharge ≥ 55 °C | 60 °C discharge (charge 0 / 50 °C) |
| `TEMP_SPREAD` | Probe spread | hottest − coldest probe | | > 5 °C | > 10 °C | |
| `TEMP_RISE` | Temperature rise | hottest probe over 2 min (`NOT_EVALUATED` until 2 min of readings) | | > 1.0 °C/min | | |
| `TEMP_<id>` | e.g. Heatsink temperature (T3) | a probe outside the pack (design configuration only), on the threshold its `temperature_probes[].threshold` names | | > 70 °C | > 85 °C | |
| `DISCHARGE_OVER_CURRENT` | Discharge current | `pack_current` > 0 | | > 15 A | ≥ 18 A | 20.0 A |
| `CHARGE_OVER_CURRENT` | Charge current | magnitude of `pack_current` < 0 | | > 5 A | ≥ 8 A | 10.0 A |
| `SMALL_CURRENT` | Small steady current | \|I\| in 0.3–0.5 A for 10 min | "small load or sensor offset?" | | | |
| `BMS_SOC` | BMS SOC | the DALY's `bms.soc` | 100 % "charge complete" | < 20 % | < 10 % | |
| `SOH_LEVEL` | State of health | latest measured SoH (capacity label), else the model estimate with confidence `normal` or `medium` | < 90 % | < 85 % | < 80 % | |
| `IR_RISE` | Internal resistance | latest cycle-observation resistance vs the mean of the first (up to 20) | +15 % | +25 % | +50 % | |
| `BMS_PROTECTION` | BMS protection | `bms.protection_flags` | only `CELL_OV_L1` / `CELL_OV_L2` with the highest cell ≤ 3.67 V: "Charge ended by BMS (cell reached 3.65 V)" | | any other flag | |
| `BMS_MOSFET` | BMS MOSFETs | `bms.chg_mos`, `bms.dsg_mos` (reason: the flags, else `fault code N`, else "reason not reported") | charge off at a charge end by the BMS | either off | | |
| `PI_LINK` | ESP32 frames | age of the last frame | | > 10 s (or no frame yet) | > 60 s | |
| `BMS_LINK` | BMS data | age of the last valid DALY frame (`NOT_EVALUATED` with no stream) | | > 10 s (or no DALY frame yet) | > 60 s | |
| `VIBRATION` | Vibration | `VIB_RMS_G` / resting baseline (median of the per-minute medians at rest over the last 24 h; "learning baseline" until 1 h of resting data) | | > 2× for 10 s | | |
| `SENSOR_FAULT` | Sensor fault | every fitted sensor that should report but has no value | | any missing | | |

Every limit above is the file's value; the table is a reading aid. MOS temperature is not measured in this build, so there is no rule for it.

Result fields: `id`, `name`, `state`, `target_kind` (`GROUP` / `PROBE` / `PACK` / `LINK` / `SENSOR`), `target_id` (e.g. `S3`, `T3`, `DALY`), `observed` (number or null), `observed_label`, `threshold_label` (every level with its comparison, e.g. `"charging: info ≥ 3.60 V · warning ≥ 3.67 V · critical ≥ 3.70 V"`), `provenance` (`MEASURED` / `SIMULATED` / `ESTIMATED` / `UNAVAILABLE`), `explanation`, `bms_trip_label` (e.g. `"3.65 V"`, `""` when the BMS has no setting for it), `limit_key` (the `thresholds` key that applied, or null), `pack_state` (`CHARGE` / `DISCHARGE` / `REST`, or null when the rule is not state-aware) and `pending_label` (`"warning in 3 s"` while a raise waits for its debounce, else `""`).

- Every `telemetry` WebSocket message carries `rules` (the full evaluation for that packet).
- The WebSocket also pushes `alert_rules` (`{"rules": [...]}`) every 2 s, re-evaluated with the current link ages and debounce timers (without adding the old packet to the temperature history or the vibration baseline again), because the link rules change without a packet.
- `GET /api/v1/alerts/rules` returns the same evaluation on demand; `/api/v1/diagnostics/events` includes it as `current_evaluation`.
- Events are stored only on transitions to `WARNING` or `CRITICAL` (a rule starts firing or changes level): `event_id` = `EVT-<device_id>-<rule id>-<uuid>`. A `diagnostic_alert` message carries the result fields plus the older names `rule_id`, `rule_name`, `severity`, `source_component`, `observed_value`, `configured_threshold` and `data_source`.
- The SoH and resistance inputs are refreshed by the backend's maintenance job and at start-up; the vibration baseline is seeded at start-up from the stored resting rows of the last 24 h.
- A capacity test aborts on any `CRITICAL` rule except `CELL_UNDER_VOLTAGE`, `PACK_UNDER_VOLTAGE` and `BMS_SOC` (the end of a discharge test is meant to reach them).
- The dashboard keeps the alert lifecycle (ACTIVE → ACKNOWLEDGED → CLEARED, then a new ACTIVE alert on a re-trigger) and the acknowledgements in the browser.

## 6. SQLite Schema (`schema_migrations` v10)

**v9 / v10 — current convention 2.** v9 added the raw-input and provenance columns of `telemetry_records`: `raw_pack_current`, `raw_power`, `raw_bms_current`, `input_current_convention`, `stored_current_convention`, `current_sign_inverted`, `polarity_basis`, `current_state_conflict`. v10 (with the `data_migrations` table) means every stored current, power and Ah figure is in convention 2 (+ = charge, − = discharge, `power = V × I`). The backend refuses to start on a schema 1–9 database that holds telemetry; convert it first with `backend/tools/migrate_current_convention.py` (dry run, `--out` candidate, or `--apply --backup`), which keeps the raw values, records the conversion in `data_migrations` (`current_convention_v2`) and is idempotent. Several databases are merged into one candidate with `backend/tools/reconcile_databases.py` (boot-session level, never by sequence number or wall clock alone; conflicting rows go to `reconciliation_quarantine`). Runbook: `docs/deployment/POLARITY_V2_RUNBOOK.md`.

Tables: `pack_usage`, `pack_cycle_observations`, `capacity_labels` (section 3.9), `ml_cycle_measurements` (legacy, see below), `telemetry_records`, `telemetry_minute`, `sensor_status`, `diagnostic_events`, `experiment_sessions`, `capacity_test_runs`, `dataset_metadata`, `model_metadata`, `inference_records`, `system_events`. A v1 database is migrated in place at start-up: the new `telemetry_records` columns are added with `ALTER TABLE` and `ts_ms` is back-filled from `timestamp`. The v1 `capacity_tests` table is no longer used (it is left untouched in migrated databases).

- `telemetry_records` (one row per accepted packet, about 1 Hz; deleted after `BV_RAW_RETENTION_DAYS`, default 90, once rolled up): `timestamp` (effective sample time, UTC ISO), `received_at`, `source`, measurements, `temp_01..04`, `accel_*`, `gyro_*`, `cell_voltages_json` (group voltages as received, nulls kept), `sensor_status_json`, `validity_json`, plus the v2 columns `ts_ms` (effective time in epoch ms, indexed; used for ordering, range queries and aggregation), `device_timestamp`, `uptime_ms`, `ingest_channel` (`BRIDGE` / `HTTP`), `current_acs758`, `load_on`, `imbalance_mv`, `bms_json`.
- `telemetry_minute` (kept forever, about 525k rows a year): `minute_ms` (primary key, start of the UTC minute), `sample_count`, `ah_discharge`, `ah_charge` (charge moved in that minute), and for each of `v`, `i`, `p`, `soc`, `t1`..`t4`, `imb` the columns `<x>_min`, `<x>_mean`, `<x>_max`, `<x>_n`. Only complete minutes are written; the job runs every `BV_MAINTENANCE_INTERVAL_S` (default 60 s), and raw rows are deleted only when they are both rolled up and older than the retention window.
- `capacity_test_runs`: `test_id` (primary key), `pack_id`, `status` (`RUNNING` / `COMPLETED` / `ABORTED`), `started_at`, `ended_at`, `stop_reason`, `start_voltage`, `end_voltage`, `min_cell_voltage`, `ah_integrated`, `wh_integrated`, `duration_s`, `mean_temp_c`, `sample_count`, `reference_capacity_ah`, `data_source`, `load_commanded`, `notes`, and since v4 `cycles_at_start`, `bms_cycles_at_start` and `curve_json` (`[[ah, v], ...]`, at most 600 points, written when the run ends). v3 added `telemetry_minute.sim_count`; v4 adds these three columns in place; v5 adds `start_soc_pct`; v7 adds `kind` (`LOAD_BANK` / `MANUAL`), `ah_before_start` and `measured_capacity_ah`.
- `experiment_sessions.pack_id` and `capacity_test_runs.pack_id` default to the pack ID of `shared/hardware.json`.
- `pack_usage` (one row per pack): running discharge / charge Ah, the last processed row id, DALY counter (first and latest), the open window (start, load-step resistances, temperatures), the current discharge excursion and the full-charge state for automatic labels.
- `pack_cycle_observations`: `pack_id`, `window` (unique per pack), `cycle`, `efc`, `bms_cycles`, `cycles_while_unmonitored`, `started_ms`, `ended_ms`, `ir_ohm` (null when no load step), `ir_steps`, `ir_note` (the skip reason), `tavg`, `tmax`, `avg_dod_pct`, `dod_excursions`, and since v8 `rest_imbalance_mv` (mean max − min of the groups while \|I\| < `alerts.rest_current_a`, null when the pack never rested in the window) and `rest_imbalance_n` (resting samples). These are the model inputs and are kept after raw retention. v8 also adds `pack_usage.window_rest_imb_sum` / `window_rest_imb_n` (the open window's running sum).
- `capacity_labels`: `pack_id`, `kind`, `at_ms`, `capacity_ah`, `reference_capacity_ah`, `efc`, `cycle`, `full_at_ms`, `end_min_cell_v`, `end_current_a`, `test_id`, `note` (the API adds `soh_pct` = capacity / reference × 100).
- `ml_cycle_measurements`: per-test model inputs of schema v4-v6 (completed capacity tests). Kept for old databases; no longer written or read.

All database work for HTTP routes and the serial bridge runs in worker threads, off the event loop.

## 7. Security Rules

BattVision is a LAN-only bench device with no user accounts; these rules limit what other machines on the hotspot can do.

- **CORS**: only the origins in `BV_CORS_ORIGINS` (comma-separated; default `http://localhost` and `http://127.0.0.1` on ports 5173, 4173 and 3000). `*` is refused at start-up. No credentials; methods `GET` / `POST`; header `Content-Type`. The dashboard served by the Pi itself is same-origin and needs no entry.
- **WebSocket**: a browser `Origin` that is neither listed nor same-origin is closed with code `1008`.
- **Ingest**: `POST /api/v1/telemetry/ingest` only from `127.0.0.1` / `::1` unless `BV_ALLOW_LAN_INGEST=1` (needed to run `tools/simulated_esp32_sender.py` on another machine). Source `SERIAL_HARDWARE` is refused over HTTP (403): hardware packets arrive only through the serial bridge, so the dashboard's "live hardware" label cannot be spoofed over the network.
- **`/api/v1/health`** does not reveal file paths.
- **Processes**: on the Pi the backend runs as the unprivileged system user `battvision` (in `dialout` for the serial port) under a hardened systemd unit (`ProtectSystem=strict`, only `/opt/battvision/data` writable, `NoNewPrivileges`); the Docker image runs as uid 10001. Neither has root.
- **Not covered, by design**: there is no login. Anyone who has joined the Pi's hotspot can read every page and start or stop a capacity test; the WPA2 hotspot password is the access control (`docs/deployment/DEPLOYMENT_GUIDE.md` §1.5).
