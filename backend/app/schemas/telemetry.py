"""
Versioned Pydantic schemas for BattVision telemetry packets (v1.0 and v1.1) and API bodies.

Every float rejects NaN and +/-Infinity (HTTP 422), missing measurements are null, and
timestamps are normalised to UTC-aware ISO-8601 strings.
"""
from __future__ import annotations

from enum import Enum
from typing import Dict, List, Literal, Optional

from pydantic import BaseModel, ConfigDict, Field, field_validator, model_validator

from app.config import settings
from app.utils.clock import parse_iso_utc

SUPPORTED_SCHEMA_VERSIONS = ("1.0", "1.1")
MAX_SEQUENCE = 2**53  # largest integer a JavaScript client can represent exactly


class StrictModel(BaseModel):
    model_config = ConfigDict(allow_inf_nan=False, extra="ignore")


class DataSourceType(str, Enum):
    SIMULATION = "SIMULATION"
    SERIAL_HARDWARE = "SERIAL_HARDWARE"
    NETWORK_HARDWARE = "NETWORK_HARDWARE"
    IMPORTED_DATA = "IMPORTED_DATA"


class Vector3Schema(StrictModel):
    x: Optional[float] = None
    y: Optional[float] = None
    z: Optional[float] = None


class BmsBlockSchema(StrictModel):
    """DALY BMS data forwarded by the ESP32 (packet v1.1). Every field null until a valid frame."""
    cell_voltages: Optional[List[Optional[float]]] = None
    soc: Optional[float] = Field(default=None, ge=0, le=100)
    chg_mos: Optional[bool] = None
    dsg_mos: Optional[bool] = None
    protection_flags: List[str] = Field(default_factory=list)
    cycles: Optional[int] = Field(default=None, ge=0, le=1_000_000)
    ntc: Optional[List[Optional[float]]] = None
    # Firmware 1.2 (all optional; scaling unverified, see firmware lib/bv_core/daly_protocol.cpp)
    pack_voltage: Optional[float] = Field(default=None, ge=0, le=100)
    current: Optional[float] = None  # A, in the packet's convention (canonical after ingestion: + = charge)
    remaining_capacity_ah: Optional[float] = Field(default=None, ge=0)
    state: Optional[Literal["IDLE", "CHARGE", "DISCHARGE"]] = None
    balancing: Optional[List[Optional[bool]]] = None
    temp_max: Optional[float] = None
    temp_min: Optional[float] = None
    fault_code: Optional[int] = Field(default=None, ge=0, le=255)

    def has_frame(self) -> bool:
        return bool(self.cell_voltages) and any(v is not None for v in self.cell_voltages or [])


class TelemetryPacketV1(StrictModel):
    """
    Telemetry packet between the ESP32-S3 (or a simulator) and the backend.

    v1.0: ``timestamp`` required, ``cell_voltages`` = series-group voltages G1..Gn.
    v1.1: ``timestamp`` optional (the ESP32 has no clock; the Pi stamps received_at) plus
          ``group_voltages``, ``current_acs758``, ``load_on``, ``uptime_ms`` and ``bms``.
    ``group_voltages`` and ``cell_voltages`` are kept equal so both readers work.

    pack_voltage / pack_current come from the INA226 when it is fitted, otherwise from the DALY
    (the hardware as built: firmware bv-can-imu-1.2 reads the DALY over CAN and has no INA226,
    ADS1115, ACS758 or DS18B20; TEMP-01..TEMP-04 are then the DALY NTC probes, group_voltages
    the DALY cell voltages, and vibration RMS / peak arrive in adc_channels as VIB_RMS_G /
    VIB_PEAK_G). Current direction: the packet's ``current_convention`` if given, else the
    device / source contract in shared/hardware.json (see app/telemetry/polarity.py); after
    ingestion every stored and broadcast value is canonical: + = charge, - = discharge. Missing measurements MUST be
    null - never 0.
    """
    schema_version: str = Field(default="1.0")
    device_id: str = Field(..., min_length=2, max_length=64)
    sequence: int = Field(..., ge=0, le=MAX_SEQUENCE)
    timestamp: Optional[str] = None
    source: DataSourceType
    current_convention: Optional[
        Literal["POSITIVE_DISCHARGE_NEGATIVE_CHARGE", "POSITIVE_CHARGE_NEGATIVE_DISCHARGE"]
    ] = None

    pack_voltage: Optional[float] = None
    pack_current: Optional[float] = None
    power: Optional[float] = None
    state_of_charge: Optional[float] = None

    temperatures: Dict[str, Optional[float]] = Field(
        default_factory=lambda: {
            "TEMP-01": None,
            "TEMP-02": None,
            "TEMP-03": None,
            "TEMP-04": None,
        }
    )
    accelerometer: Vector3Schema = Field(default_factory=Vector3Schema)
    gyroscope: Vector3Schema = Field(default_factory=Vector3Schema)
    adc_channels: Dict[str, Optional[float]] = Field(default_factory=dict)
    cell_voltages: Optional[List[Optional[float]]] = Field(default=None, max_length=32)

    # v1.1 optional fields
    group_voltages: Optional[List[Optional[float]]] = Field(default=None, max_length=32)
    current_acs758: Optional[float] = None
    load_on: Optional[bool] = None
    uptime_ms: Optional[int] = Field(default=None, ge=0, le=MAX_SEQUENCE)
    bms: Optional[BmsBlockSchema] = None

    sensor_status: Dict[str, str] = Field(default_factory=dict)
    validity: Dict[str, bool] = Field(default_factory=dict)
    error_flags: List[str] = Field(default_factory=list)

    @field_validator("schema_version")
    @classmethod
    def check_schema_version(cls, v: str) -> str:
        if v not in SUPPORTED_SCHEMA_VERSIONS:
            raise ValueError(
                f"Unsupported schema_version '{v}'. Expected one of {', '.join(SUPPORTED_SCHEMA_VERSIONS)}."
            )
        return v

    @field_validator("timestamp")
    @classmethod
    def normalise_timestamp(cls, v: Optional[str]) -> Optional[str]:
        if v is None:
            return None
        try:
            return parse_iso_utc(v).isoformat()
        except ValueError as exc:
            raise ValueError(f"Invalid ISO-8601 timestamp: '{v}'") from exc

    @model_validator(mode="after")
    def check_version_fields(self) -> "TelemetryPacketV1":
        if self.schema_version == "1.0" and self.timestamp is None:
            raise ValueError("schema_version 1.0 requires a timestamp")
        if self.group_voltages is None and self.cell_voltages is not None:
            self.group_voltages = list(self.cell_voltages)
        elif self.cell_voltages is None and self.group_voltages is not None:
            self.cell_voltages = list(self.group_voltages)
        return self


class ExperimentCreateSchema(StrictModel):
    title: str = Field(..., min_length=2, max_length=200)
    category: str = Field(default="General observation")
    description: str = Field(default="")
    test_conditions: str = Field(default="")
    data_source: DataSourceType = Field(default=DataSourceType.SIMULATION)


class CapacityTestStartSchema(StrictModel):
    """Starting a test takes no measured values: the backend integrates them from current."""
    reference_capacity_ah: float = Field(
        default=settings.battery.pack_nominal_capacity_ah, gt=0, le=1000
    )
    notes: str = Field(default="", max_length=2000)
    # True: no LOAD ON is sent; the operator connects a resistor load (builds without load
    # switching). The test ends at usage_tracking.manual_test_end_cell_v or a BMS discharge cut.
    manual: bool = False


class CalibrationRollbackSchema(StrictModel):
    """POST /api/v1/ml/calibration/rollback: make an earlier calibration version active."""
    version: int = Field(ge=1)


class TimeSyncSchema(StrictModel):
    client_epoch_ms: int = Field(..., ge=0, le=MAX_SEQUENCE)
