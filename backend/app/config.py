"""
Central configuration for the BattVision Offline Edge Backend.

Pack specification, BMS, controller pinout, sensor map, diagnostic thresholds, timeouts and
validation bounds are NOT defined in this module. They are loaded once, at import, from
``shared/hardware.json`` (PRD v4.0): the single source of truth that the React dashboard
bundles as well and that ``GET /api/v1/config`` serves unchanged.

Every pack-level figure is derived from the series / parallel counts and the per-cell values
in that file, so a different topology is a JSON-only change.
"""
from __future__ import annotations

import copy
import json
import os
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Dict, Optional, Tuple

PROJECT_ROOT = Path(__file__).resolve().parents[2]
DATA_DIR = PROJECT_ROOT / "data"


def _load_dotenv() -> None:
    """Loads .env (project root, then backend/) without overriding variables already set."""
    try:
        from dotenv import load_dotenv
    except ImportError:  # python-dotenv is in requirements.txt; tolerate its absence in tools
        return
    for candidate in (PROJECT_ROOT / ".env", PROJECT_ROOT / "backend" / ".env"):
        if candidate.is_file():
            load_dotenv(candidate, override=False)


_load_dotenv()
HARDWARE_CONFIG_PATH = PROJECT_ROOT / "shared" / "hardware.json"

CURRENT_SIGN_CONVENTION = "POSITIVE_DISCHARGE_NEGATIVE_CHARGE"


def load_hardware_document(path: Path = HARDWARE_CONFIG_PATH) -> Dict[str, Any]:
    """Reads the shared hardware document. Fails loudly: the backend has no fallback spec."""
    try:
        with path.open("r", encoding="utf-8") as handle:
            document = json.load(handle)
    except FileNotFoundError as exc:
        raise RuntimeError(
            f"Shared hardware configuration not found at {path}. "
            "The backend takes its pack specification and thresholds only from this file."
        ) from exc
    if not isinstance(document, dict):
        raise RuntimeError(f"Shared hardware configuration at {path} must be a JSON object.")
    return document


# Loaded exactly once per process.
HARDWARE_DOCUMENT: Dict[str, Any] = load_hardware_document()


def get_hardware_document() -> Dict[str, Any]:
    """Returns a copy of the document exactly as loaded (same keys, same values)."""
    return copy.deepcopy(HARDWARE_DOCUMENT)


def _derived(value: float) -> float:
    """Removes binary floating-point noise from derived pack figures (e.g. 230.40000000000003)."""
    return round(float(value), 6)


@dataclass(frozen=True)
class BatterySpecConfig:
    """Pack specification derived from ``pack`` in shared/hardware.json."""
    pack_id: str
    chemistry: str
    topology: str
    cell_model: str
    cell_format: str
    cell_count: int
    series_groups: int
    parallel_cells_per_group: int
    cell_nominal_voltage_v: float
    cell_full_voltage_v: float
    cell_cutoff_voltage_v: float
    cell_capacity_ah: float
    pack_nominal_voltage_v: float
    pack_nominal_capacity_ah: float
    pack_nominal_energy_wh: float
    pack_full_charge_voltage_v: float
    pack_cutoff_voltage_v: float

    @classmethod
    def from_document(cls, document: Dict[str, Any]) -> "BatterySpecConfig":
        pack = document["pack"]
        cell = pack["cell"]
        series = int(pack["series_count"])
        parallel = int(pack["parallel_count"])
        cell_nominal_v = float(cell["nominal_voltage_v"])
        cell_full_v = float(cell["full_voltage_v"])
        cell_cutoff_v = float(cell["cutoff_voltage_v"])
        cell_capacity_ah = float(cell["capacity_ah"])
        pack_nominal_v = _derived(series * cell_nominal_v)
        pack_capacity_ah = _derived(parallel * cell_capacity_ah)
        return cls(
            pack_id=str(pack["id"]),
            chemistry=str(pack["chemistry"]),
            topology=f"{series}S{parallel}P",
            cell_model=str(cell["model"]),
            cell_format=str(cell["format"]),
            cell_count=series * parallel,
            series_groups=series,
            parallel_cells_per_group=parallel,
            cell_nominal_voltage_v=cell_nominal_v,
            cell_full_voltage_v=cell_full_v,
            cell_cutoff_voltage_v=cell_cutoff_v,
            cell_capacity_ah=cell_capacity_ah,
            pack_nominal_voltage_v=pack_nominal_v,
            pack_nominal_capacity_ah=pack_capacity_ah,
            pack_nominal_energy_wh=_derived(pack_nominal_v * pack_capacity_ah),
            pack_full_charge_voltage_v=_derived(series * cell_full_v),
            pack_cutoff_voltage_v=_derived(series * cell_cutoff_v),
        )


@dataclass(frozen=True)
class HardwareConfig:
    """Hardware identity taken from shared/hardware.json plus the host serial port (environment)."""
    controller: str
    gpio_provisional: bool
    edge_computer_model: str
    edge_computer_ram_gb: float
    bms_model: str
    bms_interface: str
    bms_rated_current_a: float
    bms_protection_authority: bool
    esp32_pi_link: str
    esp32_pi_framing: str
    serial_port: Optional[str]
    serial_baud_rate: int
    # GPIO numbers of the wired functions; None = that function is not wired in this build
    # (listed with the reason under controller.gpio_unused).
    can_tx_gpio: Optional[int]
    can_rx_gpio: Optional[int]
    i2c_sda_gpio: Optional[int]
    i2c_scl_gpio: Optional[int]
    onewire_gpio: Optional[int]
    load_mosfet_gate_gpio: Optional[int]
    daly_uart_tx_gpio: Optional[int]
    daly_uart_rx_gpio: Optional[int]
    load_bank_resistance_ohm: float
    # False = the load bank cannot be switched in this build (no capacity test can run).
    load_bank_fitted: bool
    load_bank_fitted_note: str
    # Ids of the sensors with "fitted": true, in file order, and each sensor's key in the
    # packet's sensor_status (e.g. DALY -> BMS_CAN).
    fitted_sensors: Tuple[str, ...]
    sensor_status_keys: Dict[str, str]
    # False until the DALY current direction has been checked on this pack.
    current_sign_verified: bool
    current_sign_convention: str = CURRENT_SIGN_CONVENTION

    def sensor_fitted(self, sensor_id: str) -> bool:
        return sensor_id in self.fitted_sensors

    @property
    def pack_source(self) -> str:
        """Sensor that gives pack voltage and current: the INA226 when fitted, else the DALY."""
        return "INA226" if self.sensor_fitted("INA226") else "DALY"

    @property
    def group_voltage_source(self) -> str:
        """Sensor that gives the series-group voltages: the ADS1115 taps when fitted, else the DALY."""
        return "ADS1115" if self.sensor_fitted("ADS1115") else "DALY"

    @property
    def temperature_source(self) -> str:
        """Sensor behind TEMP-01..: DS18B20 probes when fitted, else the DALY NTC probes."""
        return "DS18B20" if self.sensor_fitted("DS18B20") else "DALY"

    @classmethod
    def from_document(cls, document: Dict[str, Any]) -> "HardwareConfig":
        bms = document["bms"]
        controller = document["controller"]
        gpio = controller["gpio"]
        edge = document["edge_computer"]
        link = document["esp32_pi_link"]
        load_bank = document["load_bank"]
        sensors = document["sensors"]

        def pin(name: str) -> Optional[int]:
            value = gpio.get(name)
            return int(value) if isinstance(value, (int, float)) and not isinstance(value, bool) else None

        return cls(
            controller=str(controller["model"]),
            gpio_provisional=bool(controller.get("gpio_provisional", False)),
            edge_computer_model=str(edge["model"]),
            edge_computer_ram_gb=float(edge["ram_gb"]),
            bms_model=str(bms["model"]),
            bms_interface=str(bms["interface"]),
            bms_rated_current_a=float(bms["rated_current_a"]),
            bms_protection_authority=bool(bms["protection_authority"]),
            esp32_pi_link=str(link["primary"]),
            esp32_pi_framing=str(link["framing"]),
            # The device node depends on the host (e.g. /dev/ttyACM0); unset means not configured.
            serial_port=os.getenv("BV_SERIAL_PORT") or None,
            serial_baud_rate=int(os.getenv("BV_SERIAL_BAUD") or link["baud"]),
            can_tx_gpio=pin("can_tx"),
            can_rx_gpio=pin("can_rx"),
            i2c_sda_gpio=pin("i2c_sda"),
            i2c_scl_gpio=pin("i2c_scl"),
            onewire_gpio=pin("onewire"),
            load_mosfet_gate_gpio=pin("load_mosfet_gate"),
            daly_uart_tx_gpio=pin("daly_uart_tx"),
            daly_uart_rx_gpio=pin("daly_uart_rx"),
            load_bank_resistance_ohm=float(load_bank["resistance_ohm"]),
            # A missing flag means fitted (documents written before the flag existed).
            load_bank_fitted=bool(load_bank.get("fitted", True)),
            load_bank_fitted_note=str(load_bank.get("fitted_note", "")),
            fitted_sensors=tuple(str(s["id"]) for s in sensors if bool(s.get("fitted", True))),
            sensor_status_keys={str(s["id"]): str(s.get("status_key", s["id"])) for s in sensors},
            current_sign_verified=bool(bms.get("current_sign", {}).get("verified", True)),
        )


@dataclass(frozen=True)
class ChargerConfig:
    mode: str
    voltage_v: float
    current_a: float
    taper_stop_current_a: float

    @classmethod
    def from_document(cls, document: Dict[str, Any]) -> "ChargerConfig":
        charger = document["charger"]
        return cls(
            mode=str(charger["mode"]),
            voltage_v=float(charger["voltage_v"]),
            current_a=float(charger["current_a"]),
            taper_stop_current_a=float(charger["taper_stop_current_a"]),
        )


@dataclass(frozen=True)
class ThresholdLimit:
    """One warning / critical pair. Comparisons are strict: a value AT the limit does not trigger."""
    key: str
    warning: float
    critical: float
    direction: str  # "above" | "below"
    unit: str

    def classify(self, value: float) -> Optional[str]:
        """Returns "CRITICAL", "WARNING" or None for a measured value."""
        if self.direction == "below":
            if value < self.critical:
                return "CRITICAL"
            if value < self.warning:
                return "WARNING"
            return None
        if value > self.critical:
            return "CRITICAL"
        if value > self.warning:
            return "WARNING"
        return None

    def scaled(self, key: str, factor: float) -> "ThresholdLimit":
        """Same limit multiplied by a factor (e.g. per-cell limit x series count)."""
        return ThresholdLimit(
            key=key,
            warning=_derived(self.warning * factor),
            critical=_derived(self.critical * factor),
            direction=self.direction,
            unit=self.unit,
        )

    @classmethod
    def from_entry(cls, key: str, entry: Dict[str, Any]) -> "ThresholdLimit":
        direction = str(entry["direction"])
        if direction not in ("above", "below"):
            raise RuntimeError(f"Threshold '{key}' has unsupported direction '{direction}'.")
        return cls(
            key=key,
            warning=float(entry["warning"]),
            critical=float(entry["critical"]),
            direction=direction,
            unit=str(entry["unit"]),
        )


# Probe roles that count as pack temperature: probes on the cells, and the DALY's own NTC probes
# (inside the pack, exact position not mapped).
PACK_PROBE_ROLES = frozenset({"CELL", "BMS_NTC"})


@dataclass(frozen=True)
class DiagnosticThresholds:
    """
    Monitoring thresholds and timeouts from shared/hardware.json.
    These are dashboard alert levels only: the DALY BMS is the sole protection authority.
    """
    cell_over_voltage_v: ThresholdLimit
    cell_under_voltage_v: ThresholdLimit
    cell_imbalance_mv: ThresholdLimit
    discharge_over_current_a: ThresholdLimit
    charge_over_current_a: ThresholdLimit
    cell_over_temperature_c: ThresholdLimit
    heatsink_over_temperature_c: ThresholdLimit
    freshness_stale_seconds: float
    bms_link_lost_seconds: float
    pi_link_lost_seconds: float
    sensor_stuck_seconds: float
    # packet key (e.g. "TEMP-03") -> threshold key / probe role, in probe order
    # (roles: CELL, AMBIENT, LOAD_HEATSINK, or BMS_NTC = a DALY probe whose location is not mapped)
    probe_thresholds: Dict[str, str] = field(default_factory=dict)
    probe_roles: Dict[str, str] = field(default_factory=dict)
    # packet key -> probe id ("T1") and label, in probe order
    probe_ids: Dict[str, str] = field(default_factory=dict)
    probe_labels: Dict[str, str] = field(default_factory=dict)
    # A firing rule steps down only once its value is back past the limit by this margin.
    hysteresis_relative: float = 0.01
    hysteresis_temperature_c: float = 0.5

    @property
    def pack_probe_keys(self) -> Tuple[str, ...]:
        """Packet keys of the probes that measure the pack itself (not the heatsink, not ambient)."""
        return tuple(key for key, role in self.probe_roles.items() if role in PACK_PROBE_ROLES)

    def limit(self, key: str) -> ThresholdLimit:
        value = getattr(self, key, None)
        if not isinstance(value, ThresholdLimit):
            raise KeyError(f"Unknown threshold key '{key}' in shared/hardware.json")
        return value

    @classmethod
    def from_document(cls, document: Dict[str, Any]) -> "DiagnosticThresholds":
        thresholds = document["thresholds"]
        timeouts = document["timeouts"]
        probes = document["temperature_probes"]
        instance = cls(
            cell_over_voltage_v=ThresholdLimit.from_entry(
                "cell_over_voltage_v", thresholds["cell_over_voltage_v"]
            ),
            cell_under_voltage_v=ThresholdLimit.from_entry(
                "cell_under_voltage_v", thresholds["cell_under_voltage_v"]
            ),
            cell_imbalance_mv=ThresholdLimit.from_entry(
                "cell_imbalance_mv", thresholds["cell_imbalance_mv"]
            ),
            discharge_over_current_a=ThresholdLimit.from_entry(
                "discharge_over_current_a", thresholds["discharge_over_current_a"]
            ),
            charge_over_current_a=ThresholdLimit.from_entry(
                "charge_over_current_a", thresholds["charge_over_current_a"]
            ),
            cell_over_temperature_c=ThresholdLimit.from_entry(
                "cell_over_temperature_c", thresholds["cell_over_temperature_c"]
            ),
            heatsink_over_temperature_c=ThresholdLimit.from_entry(
                "heatsink_over_temperature_c", thresholds["heatsink_over_temperature_c"]
            ),
            freshness_stale_seconds=float(timeouts["stream_stale_seconds"]),
            bms_link_lost_seconds=float(timeouts["bms_link_lost_seconds"]),
            pi_link_lost_seconds=float(timeouts["pi_link_lost_seconds"]),
            sensor_stuck_seconds=float(timeouts["sensor_stuck_seconds"]),
            probe_thresholds={str(p["packet_key"]): str(p["threshold"]) for p in probes},
            probe_roles={str(p["packet_key"]): str(p["role"]) for p in probes},
            probe_ids={str(p["packet_key"]): str(p["id"]) for p in probes},
            probe_labels={str(p["packet_key"]): str(p["label"]) for p in probes},
            hysteresis_relative=float(document.get("alerts", {}).get("hysteresis_relative", 0.01)),
            hysteresis_temperature_c=float(document.get("alerts", {}).get("hysteresis_temperature_c", 0.5)),
        )
        for packet_key, threshold_key in instance.probe_thresholds.items():
            instance.limit(threshold_key)  # fail at import if a probe names an unknown threshold
            if not packet_key:
                raise RuntimeError("Temperature probe without packet_key in shared/hardware.json")
        return instance


def _validation_bounds(document: Dict[str, Any]) -> Dict[str, Tuple[float, float]]:
    return {
        str(key): (float(pair[0]), float(pair[1]))
        for key, pair in document["validation_bounds"].items()
    }


def _env_flag(name: str, default: bool = False) -> bool:
    raw = os.getenv(name)
    if raw is None or raw.strip() == "":
        return default
    return raw.strip().lower() in ("1", "true", "yes", "on")


def _env_float(name: str, default: float) -> float:
    raw = os.getenv(name)
    try:
        return float(raw) if raw not in (None, "") else default
    except ValueError:
        return default


# Browser origins allowed by default: the Vite dev / preview ports on this machine. When the
# Pi serves the built dashboard itself the page and the API share one origin, so no CORS entry
# is needed for that (the WebSocket check accepts same-origin requests explicitly).
DEFAULT_CORS_ORIGINS: Tuple[str, ...] = tuple(
    f"http://{host}:{port}"
    for host in ("localhost", "127.0.0.1")
    for port in (5173, 4173, 3000)
)


def _cors_origins() -> Tuple[str, ...]:
    raw = os.getenv("BV_CORS_ORIGINS")
    if raw is None or raw.strip() == "":
        return DEFAULT_CORS_ORIGINS
    origins = tuple(o.strip().rstrip("/") for o in raw.split(",") if o.strip())
    if "*" in origins:
        raise RuntimeError("BV_CORS_ORIGINS must list explicit origins; '*' is not allowed.")
    return origins


@dataclass(frozen=True)
class RuntimeConfig:
    """Host-specific settings from the environment (.env), not from shared/hardware.json."""
    cors_origins: Tuple[str, ...]
    # POST /api/v1/telemetry/ingest is accepted only from this machine unless enabled
    # (needed when the simulated sender runs on another LAN host).
    allow_lan_ingest: bool
    # Raw 1 Hz telemetry is deleted after this many days; per-minute aggregates are kept.
    raw_retention_days: float
    # How often the retention / aggregation job runs.
    maintenance_interval_seconds: float
    serial_heartbeat_seconds: float
    serial_reconnect_seconds: float
    # A clock difference above this (browser vs Pi) is stored as an offset for received_at.
    time_sync_threshold_seconds: float
    ws_send_timeout_seconds: float
    link_broadcast_seconds: float

    @classmethod
    def from_env(cls) -> "RuntimeConfig":
        return cls(
            cors_origins=_cors_origins(),
            allow_lan_ingest=_env_flag("BV_ALLOW_LAN_INGEST", False),
            raw_retention_days=max(1.0, _env_float("BV_RAW_RETENTION_DAYS", 30.0)),
            maintenance_interval_seconds=max(5.0, _env_float("BV_MAINTENANCE_INTERVAL_S", 60.0)),
            serial_heartbeat_seconds=2.0,
            serial_reconnect_seconds=2.0,
            time_sync_threshold_seconds=120.0,
            ws_send_timeout_seconds=2.0,
            link_broadcast_seconds=2.0,
        )


@dataclass(frozen=True)
class Settings:
    system_id: str = "BATTVISION-EDGE-01"
    api_version: str = "1.1.0"
    # Newest telemetry packet schema understood (1.0 is still accepted).
    schema_version: str = "1.1"
    host: str = os.getenv("BV_HOST", "0.0.0.0")
    port: int = int(os.getenv("PORT", os.getenv("BV_PORT", "8000")))
    database_path: Path = Path(
        os.getenv("BV_DATABASE_PATH", str(DATA_DIR / "telemetry" / "battvision.db"))
    )
    models_dir: Path = Path(os.getenv("BV_MODELS_DIR", str(DATA_DIR / "models")))
    # Shared feature / prediction code (predict.py, battvision_ml/). Same layout in the repo,
    # the Pi bundle and the Docker image; see app/ml/runtime.py.
    ml_dir: Path = Path(os.getenv("BV_ML_DIR", str(PROJECT_ROOT / "ml")))
    exports_dir: Path = Path(os.getenv("BV_EXPORTS_DIR", str(DATA_DIR / "exports")))
    frontend_dist_dir: Path = PROJECT_ROOT / "dist"
    hardware_config_path: Path = HARDWARE_CONFIG_PATH
    runtime: RuntimeConfig = field(default_factory=RuntimeConfig.from_env)
    # Everything below comes from shared/hardware.json
    hardware_config_version: str = str(HARDWARE_DOCUMENT.get("config_version", ""))
    prd_version: str = str(HARDWARE_DOCUMENT.get("prd_version", ""))
    battery: BatterySpecConfig = field(
        default_factory=lambda: BatterySpecConfig.from_document(HARDWARE_DOCUMENT)
    )
    hardware: HardwareConfig = field(
        default_factory=lambda: HardwareConfig.from_document(HARDWARE_DOCUMENT)
    )
    charger: ChargerConfig = field(
        default_factory=lambda: ChargerConfig.from_document(HARDWARE_DOCUMENT)
    )
    thresholds: DiagnosticThresholds = field(
        default_factory=lambda: DiagnosticThresholds.from_document(HARDWARE_DOCUMENT)
    )
    # Keys as in the JSON: pack_voltage_v, pack_current_a, cell_voltage_v, temperature_c,
    # accel_g, gyro_dps
    sensor_validation_bounds: Dict[str, Tuple[float, float]] = field(
        default_factory=lambda: _validation_bounds(HARDWARE_DOCUMENT)
    )


settings = Settings()
