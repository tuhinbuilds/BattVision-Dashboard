"""SQLAlchemy ORM models for BattVision local SQLite persistence."""
from __future__ import annotations

from datetime import datetime, timezone

from sqlalchemy import Boolean, Float, Index, Integer, String, Text
from sqlalchemy.orm import Mapped, mapped_column

from app.config import settings
from app.database.connection import Base


def utc_now_iso() -> str:
    return datetime.now(timezone.utc).isoformat()


class TelemetryRecordORM(Base):
    """One raw packet (about 1 Hz). Deleted after the configured raw retention period."""
    __tablename__ = "telemetry_records"

    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    schema_version: Mapped[str] = mapped_column(String(16), nullable=False, default="1.0")
    device_id: Mapped[str] = mapped_column(String(64), nullable=False, index=True)
    sequence: Mapped[int] = mapped_column(Integer, nullable=False, index=True)
    # Effective sample time (UTC ISO): the device time when it is plausible, else received_at.
    timestamp: Mapped[str] = mapped_column(String(64), nullable=False, index=True)
    # Same instant as epoch milliseconds: used for ordering, range queries and aggregation.
    ts_ms: Mapped[int | None] = mapped_column(Integer, nullable=True, index=True)
    # Backend receive time (UTC ISO, clock offset applied) and the device's own claim, if any.
    received_at: Mapped[str] = mapped_column(String(64), nullable=False, default=utc_now_iso)
    device_timestamp: Mapped[str | None] = mapped_column(String(64), nullable=True)
    uptime_ms: Mapped[int | None] = mapped_column(Integer, nullable=True)
    source: Mapped[str] = mapped_column(String(32), nullable=False, index=True)
    # BRIDGE (USB serial on the Pi) or HTTP (POST /ingest)
    ingest_channel: Mapped[str | None] = mapped_column(String(16), nullable=True)

    # Nullable measurements - NEVER coerce missing values to 0
    pack_voltage: Mapped[float | None] = mapped_column(Float, nullable=True)
    # Canonical current (+ = charge, - = discharge; app/telemetry/polarity.py) and signed power
    # (pack_voltage x pack_current: + = energy into the pack). Null when the input convention of
    # the packet was not known (raw_pack_current keeps the reading).
    pack_current: Mapped[float | None] = mapped_column(Float, nullable=True)
    power: Mapped[float | None] = mapped_column(Float, nullable=True)
    # Raw pre-normalization values and source convention provenance (schema v9).
    raw_pack_current: Mapped[float | None] = mapped_column(Float, nullable=True)
    raw_power: Mapped[float | None] = mapped_column(Float, nullable=True)
    raw_bms_current: Mapped[float | None] = mapped_column(Float, nullable=True)
    input_current_convention: Mapped[str | None] = mapped_column(String(40), nullable=True)
    current_sign_inverted: Mapped[bool | None] = mapped_column(Boolean, nullable=True)
    # Schema v10: the convention pack_current is stored in, how the input convention was decided,
    # and whether the current contradicted the DALY's own state (a flag, never a flip).
    stored_current_convention: Mapped[str | None] = mapped_column(String(40), nullable=True)
    polarity_basis: Mapped[str | None] = mapped_column(String(48), nullable=True)
    current_state_conflict: Mapped[bool | None] = mapped_column(Boolean, nullable=True)
    soc_estimate: Mapped[float | None] = mapped_column(Float, nullable=True)
    current_acs758: Mapped[float | None] = mapped_column(Float, nullable=True)
    load_on: Mapped[bool | None] = mapped_column(Boolean, nullable=True)
    imbalance_mv: Mapped[float | None] = mapped_column(Float, nullable=True)

    temp_01: Mapped[float | None] = mapped_column(Float, nullable=True)
    temp_02: Mapped[float | None] = mapped_column(Float, nullable=True)
    temp_03: Mapped[float | None] = mapped_column(Float, nullable=True)
    temp_04: Mapped[float | None] = mapped_column(Float, nullable=True)

    accel_x: Mapped[float | None] = mapped_column(Float, nullable=True)
    accel_y: Mapped[float | None] = mapped_column(Float, nullable=True)
    accel_z: Mapped[float | None] = mapped_column(Float, nullable=True)
    gyro_x: Mapped[float | None] = mapped_column(Float, nullable=True)
    gyro_y: Mapped[float | None] = mapped_column(Float, nullable=True)
    gyro_z: Mapped[float | None] = mapped_column(Float, nullable=True)
    # Vibration over the firmware's last 1 s window (gravity and offset removed), in g:
    # adc_channels.VIB_RMS_G / VIB_PEAK_G in the packet (firmware bv-can-imu-1.2). Schema v6.
    vib_rms_g: Mapped[float | None] = mapped_column(Float, nullable=True)
    vib_peak_g: Mapped[float | None] = mapped_column(Float, nullable=True)

    # Series-group voltages G1..Gn (JSON list, nulls kept)
    cell_voltages_json: Mapped[str | None] = mapped_column(Text, nullable=True)
    bms_json: Mapped[str | None] = mapped_column(Text, nullable=True)
    sensor_status_json: Mapped[str | None] = mapped_column(Text, nullable=True)
    validity_json: Mapped[str | None] = mapped_column(Text, nullable=True)

    __table_args__ = (Index("idx_telemetry_source_ts", "source", "timestamp"),)


# Columns summarised per minute: (raw column, aggregate column prefix)
AGGREGATED_CHANNELS = (
    ("pack_voltage", "v"),
    ("pack_current", "i"),
    ("power", "p"),
    ("soc_estimate", "soc"),
    ("temp_01", "t1"),
    ("temp_02", "t2"),
    ("temp_03", "t3"),
    ("temp_04", "t4"),
    ("imbalance_mv", "imb"),
)


class TelemetryMinuteORM(Base):
    """
    Per-minute min / mean / max of the main channels. Kept forever (about 525k rows a year),
    so long-range history survives the raw-telemetry retention window.
    """
    __tablename__ = "telemetry_minute"

    minute_ms: Mapped[int] = mapped_column(Integer, primary_key=True)  # start of the minute, UTC
    sample_count: Mapped[int] = mapped_column(Integer, nullable=False)
    # Rows from the simulated sender (source SIMULATION): lets the dashboard label provenance
    sim_count: Mapped[int] = mapped_column(Integer, nullable=False, default=0)
    # Ah moved in this minute, both as positive magnitudes (discharge = canonical current < 0,
    # charge = canonical current > 0), split at sign changes; gaps and reboots are skipped.
    ah_discharge: Mapped[float | None] = mapped_column(Float, nullable=True)
    ah_charge: Mapped[float | None] = mapped_column(Float, nullable=True)
    # Energy in the same way (schema v10): Wh out of / into the pack, both positive magnitudes.
    wh_discharge: Mapped[float | None] = mapped_column(Float, nullable=True)
    wh_charge: Mapped[float | None] = mapped_column(Float, nullable=True)

    v_min: Mapped[float | None] = mapped_column(Float, nullable=True)
    v_mean: Mapped[float | None] = mapped_column(Float, nullable=True)
    v_max: Mapped[float | None] = mapped_column(Float, nullable=True)
    i_min: Mapped[float | None] = mapped_column(Float, nullable=True)
    i_mean: Mapped[float | None] = mapped_column(Float, nullable=True)
    i_max: Mapped[float | None] = mapped_column(Float, nullable=True)
    p_min: Mapped[float | None] = mapped_column(Float, nullable=True)
    p_mean: Mapped[float | None] = mapped_column(Float, nullable=True)
    p_max: Mapped[float | None] = mapped_column(Float, nullable=True)
    soc_min: Mapped[float | None] = mapped_column(Float, nullable=True)
    soc_mean: Mapped[float | None] = mapped_column(Float, nullable=True)
    soc_max: Mapped[float | None] = mapped_column(Float, nullable=True)
    t1_min: Mapped[float | None] = mapped_column(Float, nullable=True)
    t1_mean: Mapped[float | None] = mapped_column(Float, nullable=True)
    t1_max: Mapped[float | None] = mapped_column(Float, nullable=True)
    t2_min: Mapped[float | None] = mapped_column(Float, nullable=True)
    t2_mean: Mapped[float | None] = mapped_column(Float, nullable=True)
    t2_max: Mapped[float | None] = mapped_column(Float, nullable=True)
    t3_min: Mapped[float | None] = mapped_column(Float, nullable=True)
    t3_mean: Mapped[float | None] = mapped_column(Float, nullable=True)
    t3_max: Mapped[float | None] = mapped_column(Float, nullable=True)
    t4_min: Mapped[float | None] = mapped_column(Float, nullable=True)
    t4_mean: Mapped[float | None] = mapped_column(Float, nullable=True)
    t4_max: Mapped[float | None] = mapped_column(Float, nullable=True)
    imb_min: Mapped[float | None] = mapped_column(Float, nullable=True)
    imb_mean: Mapped[float | None] = mapped_column(Float, nullable=True)
    imb_max: Mapped[float | None] = mapped_column(Float, nullable=True)
    # Per-channel sample counts are needed to merge minutes into larger buckets correctly.
    v_n: Mapped[int] = mapped_column(Integer, nullable=False, default=0)
    i_n: Mapped[int] = mapped_column(Integer, nullable=False, default=0)
    p_n: Mapped[int] = mapped_column(Integer, nullable=False, default=0)
    soc_n: Mapped[int] = mapped_column(Integer, nullable=False, default=0)
    t1_n: Mapped[int] = mapped_column(Integer, nullable=False, default=0)
    t2_n: Mapped[int] = mapped_column(Integer, nullable=False, default=0)
    t3_n: Mapped[int] = mapped_column(Integer, nullable=False, default=0)
    t4_n: Mapped[int] = mapped_column(Integer, nullable=False, default=0)
    imb_n: Mapped[int] = mapped_column(Integer, nullable=False, default=0)


class SensorStatusORM(Base):
    __tablename__ = "sensor_status"

    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    sensor_id: Mapped[str] = mapped_column(String(64), nullable=False, index=True)
    interface_type: Mapped[str] = mapped_column(String(64), nullable=False)
    status: Mapped[str] = mapped_column(String(32), nullable=False)
    last_valid_at: Mapped[str | None] = mapped_column(String(64), nullable=True)
    error_count: Mapped[int] = mapped_column(Integer, nullable=False, default=0)
    source: Mapped[str] = mapped_column(String(32), nullable=False)
    updated_at: Mapped[str] = mapped_column(String(64), nullable=False, default=utc_now_iso)


class DiagnosticEventORM(Base):
    __tablename__ = "diagnostic_events"

    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    event_id: Mapped[str] = mapped_column(String(64), nullable=False, unique=True, index=True)
    rule_id: Mapped[str] = mapped_column(String(32), nullable=False, index=True)
    severity: Mapped[str] = mapped_column(String(16), nullable=False, index=True)
    source_component: Mapped[str] = mapped_column(String(64), nullable=False)
    timestamp: Mapped[str] = mapped_column(String(64), nullable=False, index=True)
    observed_value: Mapped[str] = mapped_column(String(128), nullable=False)
    configured_threshold: Mapped[str] = mapped_column(String(128), nullable=False)
    explanation: Mapped[str] = mapped_column(Text, nullable=False)
    data_source: Mapped[str] = mapped_column(String(32), nullable=False)
    event_state: Mapped[str] = mapped_column(String(24), nullable=False, default="ACTIVE")


class ExperimentSessionORM(Base):
    __tablename__ = "experiment_sessions"

    id: Mapped[str] = mapped_column(String(64), primary_key=True)
    title: Mapped[str] = mapped_column(String(200), nullable=False)
    pack_id: Mapped[str] = mapped_column(String(64), nullable=False, default=settings.battery.pack_id)
    category: Mapped[str] = mapped_column(String(64), nullable=False)
    description: Mapped[str] = mapped_column(Text, nullable=False, default="")
    test_conditions: Mapped[str] = mapped_column(Text, nullable=False, default="")
    data_source: Mapped[str] = mapped_column(String(32), nullable=False)
    status: Mapped[str] = mapped_column(String(24), nullable=False, default="ACTIVE")
    start_timestamp: Mapped[str] = mapped_column(String(64), nullable=False, default=utc_now_iso)
    end_timestamp: Mapped[str | None] = mapped_column(String(64), nullable=True)
    notes_json: Mapped[str] = mapped_column(Text, nullable=False, default="[]")


class CapacityTestRunORM(Base):
    """
    A capacity test run. Every measured figure is integrated by the backend from the current
    stream; nothing is typed in. Only the backend sets COMPLETED (cut-off reached).
    """
    __tablename__ = "capacity_test_runs"

    test_id: Mapped[str] = mapped_column(String(64), primary_key=True)
    pack_id: Mapped[str] = mapped_column(String(64), nullable=False, default=settings.battery.pack_id)
    status: Mapped[str] = mapped_column(String(16), nullable=False, index=True)  # RUNNING | COMPLETED | ABORTED
    started_at: Mapped[str] = mapped_column(String(64), nullable=False)
    ended_at: Mapped[str | None] = mapped_column(String(64), nullable=True)
    stop_reason: Mapped[str | None] = mapped_column(Text, nullable=True)
    start_voltage: Mapped[float | None] = mapped_column(Float, nullable=True)
    end_voltage: Mapped[float | None] = mapped_column(Float, nullable=True)
    min_cell_voltage: Mapped[float | None] = mapped_column(Float, nullable=True)
    ah_integrated: Mapped[float] = mapped_column(Float, nullable=False, default=0.0)
    wh_integrated: Mapped[float] = mapped_column(Float, nullable=False, default=0.0)
    duration_s: Mapped[float] = mapped_column(Float, nullable=False, default=0.0)
    mean_temp_c: Mapped[float | None] = mapped_column(Float, nullable=True)
    sample_count: Mapped[int] = mapped_column(Integer, nullable=False, default=0)
    reference_capacity_ah: Mapped[float] = mapped_column(Float, nullable=False)
    data_source: Mapped[str | None] = mapped_column(String(32), nullable=True)
    load_commanded: Mapped[bool] = mapped_column(Boolean, nullable=False, default=False)
    notes: Mapped[str] = mapped_column(Text, nullable=False, default="")
    # v4: where the pack was in its life when the test started, and the V-vs-Ah curve
    cycles_at_start: Mapped[float | None] = mapped_column(Float, nullable=True)  # equivalent full cycles
    bms_cycles_at_start: Mapped[int | None] = mapped_column(Integer, nullable=True)  # DALY's own counter
    start_soc_pct: Mapped[float | None] = mapped_column(Float, nullable=True)  # SoC estimate at start (v5)
    curve_json: Mapped[str | None] = mapped_column(Text, nullable=True)  # [[ah, v], ...] downsampled
    # v7: LOAD_BANK (the backend switches the load) or MANUAL (the operator connects a resistor;
    # no LOAD ON is sent). For MANUAL: Ah already discharged since the last detected full charge
    # when the test started (null = no full charge seen), and the measured capacity from full.
    kind: Mapped[str] = mapped_column(String(16), nullable=False, default="LOAD_BANK")
    ah_before_start: Mapped[float | None] = mapped_column(Float, nullable=True)
    measured_capacity_ah: Mapped[float | None] = mapped_column(Float, nullable=True)


class PackUsageORM(Base):
    """
    Running state of one pack's usage, integrated from stored hardware telemetry (schema v7).
    Equivalent full cycles = discharge_ah / pack nominal capacity; charging never adds.
    The window_* columns accumulate the open cycle window (until the EFC passes the next whole
    number), so a restart loses nothing.
    """
    __tablename__ = "pack_usage"

    pack_id: Mapped[str] = mapped_column(String(64), primary_key=True)
    first_ts_ms: Mapped[int | None] = mapped_column(Integer, nullable=True)
    last_ts_ms: Mapped[int | None] = mapped_column(Integer, nullable=True)
    last_record_id: Mapped[int] = mapped_column(Integer, nullable=False, default=0)
    last_current_a: Mapped[float | None] = mapped_column(Float, nullable=True)  # dead-banded
    last_raw_current_a: Mapped[float | None] = mapped_column(Float, nullable=True)
    last_group_sum_v: Mapped[float | None] = mapped_column(Float, nullable=True)
    discharge_ah: Mapped[float] = mapped_column(Float, nullable=False, default=0.0)
    charge_ah: Mapped[float] = mapped_column(Float, nullable=False, default=0.0)
    bms_cycles: Mapped[int | None] = mapped_column(Integer, nullable=True)
    bms_cycles_first: Mapped[int | None] = mapped_column(Integer, nullable=True)
    windows_closed: Mapped[int] = mapped_column(Integer, nullable=False, default=0)
    window_started_ms: Mapped[int | None] = mapped_column(Integer, nullable=True)
    window_ir_json: Mapped[str] = mapped_column(Text, nullable=False, default="[]")
    window_t_sum: Mapped[float] = mapped_column(Float, nullable=False, default=0.0)
    window_t_n: Mapped[int] = mapped_column(Integer, nullable=False, default=0)
    window_t_max: Mapped[float | None] = mapped_column(Float, nullable=True)
    window_dod_sum: Mapped[float] = mapped_column(Float, nullable=False, default=0.0)
    window_dod_n: Mapped[int] = mapped_column(Integer, nullable=False, default=0)
    # Resting imbalance of the open window (schema v8): sum / count of max - min group voltage
    # in mV over samples with |I| below alerts.rest_current_a.
    window_rest_imb_sum: Mapped[float] = mapped_column(Float, nullable=False, default=0.0)
    window_rest_imb_n: Mapped[int] = mapped_column(Integer, nullable=False, default=0)
    # Discharge Ah of the open excursion (since the last charge); it ends at the next charge.
    excursion_ah: Mapped[float] = mapped_column(Float, nullable=False, default=0.0)
    # Last detected full charge and the discharge Ah since then (null = no full charge, or
    # charging happened after discharging began, so "from full" no longer holds).
    full_at_ms: Mapped[int | None] = mapped_column(Integer, nullable=True)
    ah_since_full: Mapped[float | None] = mapped_column(Float, nullable=True)
    updated_at: Mapped[str] = mapped_column(String(64), nullable=False, default=utc_now_iso)


class PackCycleObservationORM(Base):
    """
    One model input per equivalent full cycle of everyday use (schema v7). ``ir_ohm`` is null
    when the window had no valid load step; such a row is kept but not used by the model.
    """
    __tablename__ = "pack_cycle_observations"

    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    pack_id: Mapped[str] = mapped_column(String(64), nullable=False, index=True)
    window: Mapped[int] = mapped_column(Integer, nullable=False)  # 1, 2, ... (EFC passed)
    cycle: Mapped[float] = mapped_column(Float, nullable=False)  # max(EFC, BMS counter)
    efc: Mapped[float] = mapped_column(Float, nullable=False)
    bms_cycles: Mapped[int | None] = mapped_column(Integer, nullable=True)
    cycles_while_unmonitored: Mapped[bool] = mapped_column(Boolean, nullable=False, default=False)
    started_ms: Mapped[int | None] = mapped_column(Integer, nullable=True)
    ended_ms: Mapped[int] = mapped_column(Integer, nullable=False, index=True)
    ir_ohm: Mapped[float | None] = mapped_column(Float, nullable=True)
    ir_steps: Mapped[int] = mapped_column(Integer, nullable=False, default=0)
    ir_note: Mapped[str | None] = mapped_column(Text, nullable=True)
    tavg: Mapped[float | None] = mapped_column(Float, nullable=True)
    tmax: Mapped[float | None] = mapped_column(Float, nullable=True)
    avg_dod_pct: Mapped[float | None] = mapped_column(Float, nullable=True)  # not a model input
    dod_excursions: Mapped[int] = mapped_column(Integer, nullable=False, default=0)
    # Mean resting imbalance (max - min group voltage, |I| < alerts.rest_current_a) in the
    # window, and how many samples it averages (schema v8; null for older rows). Not a model input.
    rest_imbalance_mv: Mapped[float | None] = mapped_column(Float, nullable=True)
    rest_imbalance_n: Mapped[int] = mapped_column(Integer, nullable=False, default=0)

    __table_args__ = (Index("uq_pack_cycle_window", "pack_id", "window", unique=True),)


class CapacityLabelORM(Base):
    """
    A measured capacity (schema v7): from a manual or load-bank capacity test, or automatic
    (full charge, then discharge to the label end voltage under load). Never from the BMS SoC.
    """
    __tablename__ = "capacity_labels"

    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    pack_id: Mapped[str] = mapped_column(String(64), nullable=False, index=True)
    kind: Mapped[str] = mapped_column(String(24), nullable=False)  # MANUAL_TEST | LOAD_BANK_TEST | AUTO_FULL_TO_CUTOFF
    at_ms: Mapped[int] = mapped_column(Integer, nullable=False, index=True)
    capacity_ah: Mapped[float] = mapped_column(Float, nullable=False)
    reference_capacity_ah: Mapped[float] = mapped_column(Float, nullable=False)
    efc: Mapped[float | None] = mapped_column(Float, nullable=True)
    cycle: Mapped[float | None] = mapped_column(Float, nullable=True)
    full_at_ms: Mapped[int | None] = mapped_column(Integer, nullable=True)
    end_min_cell_v: Mapped[float | None] = mapped_column(Float, nullable=True)
    end_current_a: Mapped[float | None] = mapped_column(Float, nullable=True)
    test_id: Mapped[str | None] = mapped_column(String(64), nullable=True)
    note: Mapped[str] = mapped_column(Text, nullable=False, default="")


class CycleMeasurementORM(Base):
    """Per-test ML inputs of schema v4-v6 (completed capacity tests). Kept for old databases;
    since v7 the model reads pack_cycle_observations instead."""
    __tablename__ = "ml_cycle_measurements"

    test_id: Mapped[str] = mapped_column(String(64), primary_key=True)
    ir: Mapped[float] = mapped_column(Float, nullable=False)
    tavg: Mapped[float] = mapped_column(Float, nullable=False)
    tmax: Mapped[float] = mapped_column(Float, nullable=False)


class DatasetMetadataORM(Base):
    __tablename__ = "dataset_metadata"

    dataset_id: Mapped[str] = mapped_column(String(64), primary_key=True)
    name: Mapped[str] = mapped_column(String(200), nullable=False)
    category: Mapped[str] = mapped_column(String(64), nullable=False)
    chemistry: Mapped[str] = mapped_column(String(32), nullable=False, default="LiFePO4")
    record_count: Mapped[int] = mapped_column(Integer, nullable=False, default=0)
    validation_status: Mapped[str] = mapped_column(String(32), nullable=False, default="UNVALIDATED")
    created_at: Mapped[str] = mapped_column(String(64), nullable=False, default=utc_now_iso)
    notes: Mapped[str] = mapped_column(Text, nullable=False, default="")


class ModelMetadataORM(Base):
    __tablename__ = "model_metadata"

    model_id: Mapped[str] = mapped_column(String(64), primary_key=True)
    model_name: Mapped[str] = mapped_column(String(128), nullable=False)
    model_version: Mapped[str] = mapped_column(String(32), nullable=False)
    model_type: Mapped[str] = mapped_column(String(64), nullable=False)
    runtime_framework: Mapped[str] = mapped_column(String(64), nullable=False)
    file_path: Mapped[str] = mapped_column(String(256), nullable=False)
    deployed: Mapped[bool] = mapped_column(Boolean, nullable=False, default=False)
    registered_at: Mapped[str] = mapped_column(String(64), nullable=False, default=utc_now_iso)


class InferenceRecordORM(Base):
    __tablename__ = "inference_records"

    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    model_id: Mapped[str] = mapped_column(String(64), nullable=False, index=True)
    timestamp: Mapped[str] = mapped_column(String(64), nullable=False, index=True)
    soh_pct: Mapped[float | None] = mapped_column(Float, nullable=True)
    rul_cycles: Mapped[float | None] = mapped_column(Float, nullable=True)
    latency_ms: Mapped[float | None] = mapped_column(Float, nullable=True)
    data_source: Mapped[str] = mapped_column(String(32), nullable=False)


class SystemEventORM(Base):
    __tablename__ = "system_events"

    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    timestamp: Mapped[str] = mapped_column(String(64), nullable=False, index=True)
    category: Mapped[str] = mapped_column(String(32), nullable=False, index=True)
    severity: Mapped[str] = mapped_column(String(16), nullable=False)
    message: Mapped[str] = mapped_column(Text, nullable=False)
    source: Mapped[str] = mapped_column(String(32), nullable=False)


class DataMigrationORM(Base):
    """
    One row per data conversion applied to this database (e.g. current convention 1 -> 2):
    which tool, when, from / to which convention version, and its JSON report. The schema
    version in schema_migrations says which columns exist; this table says what was done to
    the data, so a conversion can never run twice.
    """
    __tablename__ = "data_migrations"

    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    name: Mapped[str] = mapped_column(String(64), nullable=False, index=True)
    applied_at: Mapped[str] = mapped_column(String(64), nullable=False, default=utc_now_iso)
    from_version: Mapped[int | None] = mapped_column(Integer, nullable=True)
    to_version: Mapped[int | None] = mapped_column(Integer, nullable=True)
    tool: Mapped[str | None] = mapped_column(String(128), nullable=True)
    report_json: Mapped[str | None] = mapped_column(Text, nullable=True)
