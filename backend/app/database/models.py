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
    pack_current: Mapped[float | None] = mapped_column(Float, nullable=True)
    power: Mapped[float | None] = mapped_column(Float, nullable=True)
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
    # Charge moved in this minute (from consecutive raw samples); positive = discharge
    ah_discharge: Mapped[float | None] = mapped_column(Float, nullable=True)
    ah_charge: Mapped[float | None] = mapped_column(Float, nullable=True)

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


class CycleMeasurementORM(Base):
    """Internal ML inputs retained after the raw telemetry expires."""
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
