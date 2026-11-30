# BattVision Local REST API & Telemetry Packet v1.0 / v1.1 Specification

Hardware baseline: PRD v4.0, pack `BV-PACK-4S3P` (4S3P LiFePO4, 12 × HX IFR32700, 12.8 V nominal, 14.6 V full, 10.0 V cut-off, 18 Ah, 230.4 Wh).

Versions: backend API `1.1.0`, newest packet schema `1.1` (`1.0` still accepted), SQLite schema `v5`. `GET /api/v1/health` reports all three (`api_version`, `schema_version`, `db_schema_version`).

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
- `pack_voltage`, `pack_current`: from the INA226 (primary source). **Positive current = discharge, negative = charge.**
- `group_voltages` (v1.1) / `cell_voltages`: the **4 series-group voltages `G1..G4`** in order, not individual cells. Each group is the 3 parallel cells of one series position. They are computed from the ADS1115 series taps and the pack voltage (`G1 = B1`, `G2 = B2 - B1`, `G3 = B3 - B2`, `G4 = pack - B3`) and sum to the pack voltage. A missing group is `null`. The two fields are kept equal: if only one is sent, the backend copies it to the other.
- `current_acs758` (v1.1): ACS758-50B current on ADS1115 A3, a cross-check for the INA226 only.
- `load_on` (v1.1): state of the load-bank MOSFET gate as driven by the firmware.
- `uptime_ms` (v1.1): ESP32 uptime in milliseconds (`0 .. 2^53`).
- `bms` (v1.1): DALY Smart BMS data read by the ESP32 over UART: `cell_voltages[4]`, `soc`, `chg_mos`, `dsg_mos`, `protection_flags[]` (DALY failure bits by name, `DALY_B<byte>_BIT<bit>` for unnamed bits), `cycles`, `ntc[2]`, and from firmware 1.2 also `pack_voltage` (V), `current` (A, + = discharge), `remaining_capacity_ah`, `state` (`IDLE` / `CHARGE` / `DISCHARGE`), `balancing[4]` (booleans), `temp_max`, `temp_min` (°C) and `fault_code` (DALY 0x98 byte 7, meaning unverified). Every field is `null` until a valid DALY frame, and `null` again once that field had no valid frame for 5 s. DALY scaling is in one table, `firmware/esp32/lib/bv_core/daly_protocol.cpp` `kFieldSpecs`, all entries unverified against the official DALY document. `protection_flags` is `[]` when unknown; `error_flags` then carries `BMS_LINK_LOST` or `BMS_FLAGS_STALE`, so unknown is never reported as "no fault".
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

- `POST /api/v1/capacity-tests/start`, body optional: `{"reference_capacity_ah": 18.0, "notes": ""}` (`reference_capacity_ah` defaults to the nominal pack capacity). Refused with 409 when a test is already running, when there is no live telemetry (`link.esp32_link` not `CONNECTED`), when a critical alert other than under-voltage is active, or when the serial bridge is not connected and the data is not `SIMULATION` (no load to switch). With the bridge, the backend sends `LOAD ON <test_id>`; 503 if that write fails.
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
- With both models loaded, the service estimates `soh_pct` and `rul_cycles` from at least **20** distinct completed, full-start (≥ 98 % SoC) hardware capacity tests for the configured pack. Each test needs matching resistance and temperature observations, stored in `ml_cycle_measurements` (section 6).
- Without usable inputs, the fields stay null and `note` says `UNAVAILABLE: …`. With them, `note` starts with `ESTIMATED`.
- The capacity-test SoH in `/api/v1/status` stays independent and measured.
- `projection` stays null until a curve and uncertainty band are available.

### 3.8 `GET /api/v1/ml/replay` and `GET /api/v1/ml/replay/timeline`

A read-only demonstration that replays one **held-out** Severson cell (`dataset_replay.json` in `BV_MODELS_DIR`) through the deployed models.

**Switch:** off unless the backend runs with `BV_DEMO_REPLAY=1`. On the Pi, `setup_pi.sh --demo-replay` turns it on and `--no-demo-replay` turns it off, through a systemd drop-in. It never writes telemetry, capacity tests or model status.

**Responses:**
- Off: `{"enabled": false}`.
- `/ml/replay` when on: `enabled: true`, `provenance: "SIMULATED"`, `source` ("Severson dataset replay, cell …"), and the current `cycle`, `prediction` {`soh_pct`, `rul_cycles`, `model_version`} and `actual` {`soh_pct`, `rul_cycles`}. The frame advances every 2 s and loops.
- `/ml/replay/timeline`: the same header plus `frames[]` (every cycle from the 20th valid observation) and `card` (`name`, `version`, `algorithm`, `trained_on`, `targets` {soh, rul: `cells`, `unit`, `mae`, `rmse`, `r2`}, `errors` as in 3.7).
- If the trace does not match a held-out cell or the deployed model version: `{"enabled": true, "provenance": "SIMULATED", "error": "…"}`.

**Dashboard polling:** the dashboard asks `/ml/replay` once at start. It polls every 10 s only while the replay is on and the backend answers. It asks again when HARDWARE mode sees the backend reconnect. It downloads `/timeline` only when the replay turns on or changes source.

### `GET /api/v1/config`

The response body is the JSON document itself. Top-level keys:

`config_version`, `prd_version`, `pack`, `bms`, `controller`, `edge_computer`, `esp32_pi_link`, `sensors`, `ads1115_channels`, `group_voltage_formulas`, `temperature_probes`, `load_bank`, `charger`, `protection`, `soc_method`, `thresholds`, `timeouts`, `validation_bounds`.

```json
{
  "config_version": "4.0.0",
  "prd_version": "4.0",
  "pack": { "id": "BV-PACK-4S3P", "series_count": 4, "parallel_count": 3, "cell": { "nominal_voltage_v": 3.2, "full_voltage_v": 3.65, "cutoff_voltage_v": 2.5, "capacity_ah": 6.0 } },
  "thresholds": { "cell_over_voltage_v": { "warning": 3.65, "critical": 3.7, "direction": "above", "unit": "V" } },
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

In a `diagnostic_alert`, `severity` (= `state`) is `WARNING` or `CRITICAL`. `observed_value` and `configured_threshold` are display strings (for example `"8.50 A"` and `"warning > 8.0 A · critical > 10.0 A"`).

## 5. Alert Rules (one rule set for the backend and the dashboard)

The backend (`backend/app/diagnostics/alert_rules.py`) and the dashboard (`src/rules/ruleEngine.ts`) run the same rules with the same ids, names and targets. Both are tested against the same cases in `shared/alert_rule_cases.json`. In HARDWARE mode the backend is the authority and the dashboard shows its results; in DEMO mode the dashboard runs the rules on simulated data.

All limits come from `thresholds`, `timeouts` and `alerts` in `shared/hardware.json`. Comparisons are strict (`>` / `<`): a value exactly at a limit does not fire, so a normal end of charge at 3.65 V per group raises nothing. A rule with missing inputs reports `NOT_EVALUATED`, never `PASS`. **Lost link:** once no frame has arrived for longer than `timeouts.pi_link_lost_seconds`, the backend judges only `PI_LINK` (firing); every value rule reports `NOT_EVALUATED` instead of judging the last, stale packet. The dashboard shows the backend's results whenever its WebSocket is open, also while no frame arrives, so a pulled USB cable shows as the Pi-link alert; with the socket closed every rule is `NOT_EVALUATED`. **Hysteresis:** a firing rule keeps its level while its value stays within a margin of that level's limit: 1 % of the limit (`alerts.hysteresis_relative`), or 0.5 °C for temperatures (`alerts.hysteresis_temperature_c`). A value hovering at a limit therefore fires once. These are monitoring alerts only; the DALY BMS is the only protection authority.

State vocabulary: `PASS` | `WARNING` | `CRITICAL` | `NOT_EVALUATED`.

| `id` | Rule | Looks at | Warning | Critical |
|---|---|---|---|---|
| `CELL_OVER_VOLTAGE` | Cell over-voltage | highest group voltage from the ADS1115 taps and the DALY cells | > 3.65 V | > 3.70 V |
| `CELL_UNDER_VOLTAGE` | Cell under-voltage | lowest group voltage from both sources | < 2.80 V | < 2.60 V |
| `CELL_IMBALANCE` | Cell imbalance | max − min of the group voltages (else of the DALY cells), target = lowest group | > 50 mV | > 100 mV |
| `DISCHARGE_OVER_CURRENT` | Discharge over-current | `pack_current` > 0 | > 8 A | > 10 A |
| `CHARGE_OVER_CURRENT` | Charge over-current | magnitude of `pack_current` < 0 | > 6 A | > 7 A |
| `TEMP_T1` … `TEMP_T4` | One rule per probe | that probe, against the threshold its `temperature_probes[].threshold` names | T1, T2, T4 > 45 °C · T3 > 70 °C | T1, T2, T4 > 55 °C · T3 > 85 °C |
| `PI_LINK` | Pi link | age of the last frame | no frame for > 10 s | n/a |
| `BMS_LINK` | BMS link | age of the last valid DALY frame (`NOT_EVALUATED` with no stream) | > 5 s | n/a |
| `SENSOR_FAULT` | Sensor fault | INA226 V and I, ADS1115 groups, DS18B20 probes, MPU6050 with no value | any missing | n/a |

Result fields: `id`, `name`, `state`, `target_kind` (`GROUP` / `PROBE` / `PACK` / `LINK` / `SENSOR`), `target_id` (e.g. `S3`, `T3`, `DALY`), `observed` (number or null), `observed_label`, `threshold_label`, `provenance` (`MEASURED` / `SIMULATED` / `UNAVAILABLE`), `explanation`.

- Every `telemetry` WebSocket message carries `rules` (the full evaluation for that packet).
- The WebSocket also pushes `alert_rules` (`{"rules": [...]}`) every 2 s, re-evaluated with the current link ages, because `PI_LINK` and `BMS_LINK` change without a packet.
- `GET /api/v1/alerts/rules` returns the same evaluation on demand; `/api/v1/diagnostics/events` includes it as `current_evaluation`.
- Events are stored only on transitions (a rule starts firing or changes level): `event_id` = `EVT-<device_id>-<rule id>-<uuid>`. A `diagnostic_alert` message carries the result fields plus the older names `rule_id`, `rule_name`, `severity`, `source_component`, `observed_value`, `configured_threshold` and `data_source`.
- A capacity test aborts on any `CRITICAL` rule except `CELL_UNDER_VOLTAGE` (its critical level lies above the 2.5 V cut-off).
- The dashboard keeps the alert lifecycle (ACTIVE → ACKNOWLEDGED → CLEARED, then a new ACTIVE alert on a re-trigger) and the acknowledgements in the browser.

## 6. SQLite Schema (`schema_migrations` v5)

Tables: `ml_cycle_measurements` (internal, see below), `telemetry_records`, `telemetry_minute`, `sensor_status`, `diagnostic_events`, `experiment_sessions`, `capacity_test_runs`, `dataset_metadata`, `model_metadata`, `inference_records`, `system_events`. A v1 database is migrated in place at start-up: the new `telemetry_records` columns are added with `ALTER TABLE` and `ts_ms` is back-filled from `timestamp`. The v1 `capacity_tests` table is no longer used (it is left untouched in migrated databases).

- `telemetry_records` (one row per accepted packet, about 1 Hz; deleted after `BV_RAW_RETENTION_DAYS`, default 30, once rolled up): `timestamp` (effective sample time, UTC ISO), `received_at`, `source`, measurements, `temp_01..04`, `accel_*`, `gyro_*`, `cell_voltages_json` (group voltages as received, nulls kept), `sensor_status_json`, `validity_json`, plus the v2 columns `ts_ms` (effective time in epoch ms, indexed; used for ordering, range queries and aggregation), `device_timestamp`, `uptime_ms`, `ingest_channel` (`BRIDGE` / `HTTP`), `current_acs758`, `load_on`, `imbalance_mv`, `bms_json`.
- `telemetry_minute` (kept forever, about 525k rows a year): `minute_ms` (primary key, start of the UTC minute), `sample_count`, `ah_discharge`, `ah_charge` (charge moved in that minute), and for each of `v`, `i`, `p`, `soc`, `t1`..`t4`, `imb` the columns `<x>_min`, `<x>_mean`, `<x>_max`, `<x>_n`. Only complete minutes are written; the job runs every `BV_MAINTENANCE_INTERVAL_S` (default 60 s), and raw rows are deleted only when they are both rolled up and older than the retention window.
- `capacity_test_runs`: `test_id` (primary key), `pack_id`, `status` (`RUNNING` / `COMPLETED` / `ABORTED`), `started_at`, `ended_at`, `stop_reason`, `start_voltage`, `end_voltage`, `min_cell_voltage`, `ah_integrated`, `wh_integrated`, `duration_s`, `mean_temp_c`, `sample_count`, `reference_capacity_ah`, `data_source`, `load_commanded`, `notes`, and since v4 `cycles_at_start`, `bms_cycles_at_start` and `curve_json` (`[[ah, v], ...]`, at most 600 points, written when the run ends). v3 added `telemetry_minute.sim_count`; v4 adds these three columns in place; v5 adds `start_soc_pct`.
- `experiment_sessions.pack_id` and `capacity_test_runs.pack_id` default to the pack ID of `shared/hardware.json`.
- `ml_cycle_measurements`: the model's per-cycle inputs, kept after raw telemetry retention deletes the 1 Hz rows:
  - `test_id` (primary key, a completed capacity test);
  - `ir` (load-step resistance proxy, Ω);
  - `tavg`, `tmax` (T1/T2 cell temperatures, °C).

  A row is written when a hardware capacity test completes after starting at ≥ 98 % SoC with a DALY cycle count. The table is created by `create_all`, needs no migration step, and does not change the schema version.

All database work for HTTP routes and the serial bridge runs in worker threads, off the event loop.

## 7. Security Rules

BattVision is a LAN-only bench device with no user accounts; these rules limit what other machines on the hotspot can do.

- **CORS**: only the origins in `BV_CORS_ORIGINS` (comma-separated; default `http://localhost` and `http://127.0.0.1` on ports 5173, 4173 and 3000). `*` is refused at start-up. No credentials; methods `GET` / `POST`; header `Content-Type`. The dashboard served by the Pi itself is same-origin and needs no entry.
- **WebSocket**: a browser `Origin` that is neither listed nor same-origin is closed with code `1008`.
- **Ingest**: `POST /api/v1/telemetry/ingest` only from `127.0.0.1` / `::1` unless `BV_ALLOW_LAN_INGEST=1` (needed to run `tools/simulated_esp32_sender.py` on another machine). Source `SERIAL_HARDWARE` is refused over HTTP (403): hardware packets arrive only through the serial bridge, so the dashboard's "live hardware" label cannot be spoofed over the network.
- **`/api/v1/health`** does not reveal file paths.
- **Processes**: on the Pi the backend runs as the unprivileged system user `battvision` (in `dialout` for the serial port) under a hardened systemd unit (`ProtectSystem=strict`, only `/opt/battvision/data` writable, `NoNewPrivileges`); the Docker image runs as uid 10001. Neither has root.
- **Not covered, by design**: there is no login. Anyone who has joined the Pi's hotspot can read every page and start or stop a capacity test; the WPA2 hotspot password is the access control (`docs/deployment/DEPLOYMENT_GUIDE.md` §1.5).
