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
from typing import Any, Dict, List, Optional, Tuple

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

# The one canonical current convention (see app/telemetry/polarity.py): + = charging, - = discharging.
CURRENT_SIGN_CONVENTION = "POSITIVE_CHARGE_NEGATIVE_DISCHARGE"
LEGACY_CURRENT_SIGN_CONVENTION = "POSITIVE_DISCHARGE_NEGATIVE_CHARGE"


def _known_convention(value: Any, where: str) -> str:
    """A current convention named in shared/hardware.json; anything else stops the backend."""
    if value not in (CURRENT_SIGN_CONVENTION, LEGACY_CURRENT_SIGN_CONVENTION):
        raise ValueError(f"{where}: unknown current convention {value!r}")
    return str(value)


def _canonical_convention(value: Any) -> str:
    """bms.current_sign.convention names the system's canonical convention; only one is supported."""
    if value != CURRENT_SIGN_CONVENTION:
        raise ValueError(f"bms.current_sign.convention must be {CURRENT_SIGN_CONVENTION!r}, not {value!r}")
    return str(value)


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
    # Input convention per device id / per source (bms.current_sign.device_contracts and
    # source_contracts). A packet with neither and no explicit metadata is AMBIGUOUS.
    device_current_contracts: Dict[str, str] = field(default_factory=dict)
    source_current_contracts: Dict[str, str] = field(default_factory=dict)
    current_convention_version: int = 2

    @property
    def raw_current_convention(self) -> str:
        """Input convention of the built DALY link (the first device contract), for display."""
        return next(iter(self.device_current_contracts.values()), CURRENT_SIGN_CONVENTION)

    @property
    def daly_native_device_ids(self) -> Tuple[str, ...]:
        return tuple(d for d, c in self.device_current_contracts.items() if c == CURRENT_SIGN_CONVENTION)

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
        sign = bms.get("current_sign", {}) or {}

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
            current_sign_verified=bool(sign.get("verified", True)),
            current_sign_convention=_canonical_convention(sign.get("convention", CURRENT_SIGN_CONVENTION)),
            device_current_contracts={
                str(c["device_id"]): _known_convention(c["input_convention"], f"device contract {c['device_id']}")
                for c in sign.get("device_contracts", [])
            },
            source_current_contracts={
                str(k): _known_convention(v, f"source contract {k}") for k, v in (sign.get("source_contracts") or {}).items()
            },
            current_convention_version=int(sign.get("convention_version", 2)),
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


LEVELS = ("INFO", "WARNING", "CRITICAL")
_COMPARE = {
    ">": lambda a, b: a > b,
    ">=": lambda a, b: a >= b,
    "<": lambda a, b: a < b,
    "<=": lambda a, b: a <= b,
}


@dataclass(frozen=True)
class ThresholdLimit:
    """
    One threshold entry of shared/hardware.json: up to three levels (info, warning, critical),
    each with its own comparison (">", ">=", "<" or "<="), the margin past which a raised level
    clears, the debounce class and the BMS protection setting it sits under.
    """
    key: str
    unit: str
    info: Optional[float]
    warning: Optional[float]
    critical: Optional[float]
    ops: Tuple[Tuple[str, str], ...]  # (level, op) for each defined level
    clear_margin: float = 0.0
    bms_trip: Optional[str] = None
    debounce: str = "default"
    note: str = ""

    @property
    def direction(self) -> str:
        """"above" when larger values are worse, "below" when smaller values are worse."""
        return "below" if all(op.startswith("<") for _, op in self.ops) else "above"

    def op(self, level: str) -> Optional[str]:
        return dict(self.ops).get(level)

    def value(self, level: str) -> Optional[float]:
        return {"INFO": self.info, "WARNING": self.warning, "CRITICAL": self.critical}[level]

    def levels(self) -> Tuple[str, ...]:
        """Defined levels, mildest first."""
        return tuple(lv for lv in LEVELS if self.value(lv) is not None and self.op(lv))

    def reached(self, value: float, level: str) -> bool:
        limit, op = self.value(level), self.op(level)
        return limit is not None and op is not None and _COMPARE[op](value, limit)

    def holds(self, value: float, level: str) -> bool:
        """True while a raised level must stay: the value is not yet back past the limit by clear_margin."""
        limit, op = self.value(level), self.op(level)
        if limit is None or op is None:
            return False
        return value >= limit - self.clear_margin if op.startswith(">") else value <= limit + self.clear_margin

    def classify(self, value: float) -> Optional[str]:
        """The worst level the value reaches ("CRITICAL", "WARNING", "INFO"), else None."""
        for level in reversed(self.levels()):
            if self.reached(value, level):
                return level
        return None

    @classmethod
    def from_entry(cls, key: str, entry: Dict[str, Any]) -> "ThresholdLimit":
        ops_raw = entry.get("ops") or {}
        values: Dict[str, Optional[float]] = {}
        ops: List[Tuple[str, str]] = []
        for level in LEVELS:
            raw = entry.get(level.lower())
            values[level] = None if raw is None else float(raw)
            if raw is not None:
                op = str(ops_raw.get(level.lower(), ""))
                if op not in _COMPARE:
                    raise RuntimeError(f"Threshold '{key}' level {level.lower()} has no valid op (one of > >= < <=).")
                ops.append((level, op))
        if not ops:
            raise RuntimeError(f"Threshold '{key}' defines no level.")
        return cls(
            key=key,
            unit=str(entry["unit"]),
            info=values["INFO"],
            warning=values["WARNING"],
            critical=values["CRITICAL"],
            ops=tuple(ops),
            clear_margin=float(entry.get("clear_margin", 0.0)),
            bms_trip=entry.get("bms_trip"),
            debounce=str(entry.get("debounce", "default")),
            note=str(entry.get("note", "")),
        )


@dataclass(frozen=True)
class UsageTrackingConfig:
    """``usage_tracking`` in shared/hardware.json: dead-band, cycle observations, capacity labels."""
    current_dead_band_a: float
    observation_min_load_step_a: float
    label_full_pack_v: float
    label_end_cell_v: float
    manual_test_end_cell_v: float

    def dead_banded(self, current_a: Optional[float]) -> Optional[float]:
        """
        Strict dead-band filter: |I| < current_dead_band_a (0.3 A) counts as 0.0 A;
        exact boundary +/-0.3 A (and |I| > 0.3 A) is retained as active, matching
        ``alerts.small_current_band_a = [0.3, 0.5)``, ``alert_rules.pack_state_of``,
        and ``src/ui/flow.ts``. ``None`` stays ``None``.
        """
        if current_a is None:
            return None
        return 0.0 if abs(current_a) < self.current_dead_band_a else float(current_a)

    @classmethod
    def from_document(cls, document: Dict[str, Any]) -> "UsageTrackingConfig":
        usage = document.get("usage_tracking", {})
        return cls(
            current_dead_band_a=float(usage.get("current_dead_band_a", 0.3)),
            observation_min_load_step_a=float(usage.get("observation_min_load_step_a", 1.0)),
            label_full_pack_v=float(usage.get("label_full_pack_v", 14.4)),
            label_end_cell_v=float(usage.get("label_end_cell_v", 3.0)),
            manual_test_end_cell_v=float(usage.get("manual_test_end_cell_v", 2.9)),
        )


@dataclass(frozen=True)
class BmsProtectionConfig:
    """``bms_protection``: the DALY's own trip settings as typed in from the DALY app (unverified)."""
    source: str
    verified: bool
    values: Dict[str, float]

    @classmethod
    def from_document(cls, document: Dict[str, Any]) -> "BmsProtectionConfig":
        raw = document.get("bms_protection", {})
        values = {str(k): float(v) for k, v in raw.items()
                  if isinstance(v, (int, float)) and not isinstance(v, bool)}
        return cls(source=str(raw.get("source", "")), verified=bool(raw.get("verified", False)), values=values)


@dataclass(frozen=True)
class AlertRulesConfig:
    """``alerts``: debounce times and the state / window parameters of the rules."""
    debounce_s: Dict[str, float]
    state_dead_band_a: float
    rest_current_a: float
    temperature_rise_window_s: float
    small_current_band_a: Tuple[float, float]
    small_current_hold_s: float
    vibration_baseline_window_h: float
    vibration_baseline_min_h: float
    soh_min_confidence: Tuple[str, ...]
    # Charge-aware: after the state leaves CHARGE the charging over-voltage limits stay this long.
    post_charge_settle_s: float = 1800.0
    # DALY protection flags that mean "the BMS ended a charge" (its cell over-voltage bits) ...
    charge_end_flags: Tuple[str, ...] = ("CELL_OV_L1", "CELL_OV_L2")
    # ... when the highest cell is at or below this.
    charge_end_max_cell_v: float = 3.67

    def debounce(self, kind: str) -> float:
        return float(self.debounce_s.get(kind, self.debounce_s.get("default", 0.0)))

    @classmethod
    def from_document(cls, document: Dict[str, Any]) -> "AlertRulesConfig":
        a = document.get("alerts", {})
        band = a.get("small_current_band_a", [0.3, 0.5])
        return cls(
            debounce_s={str(k): float(v) for k, v in a.get("debounce_s", {"default": 5}).items()},
            state_dead_band_a=float(a.get("state_dead_band_a", 0.3)),
            rest_current_a=float(a.get("rest_current_a", 0.5)),
            temperature_rise_window_s=float(a.get("temperature_rise_window_s", 120)),
            small_current_band_a=(float(band[0]), float(band[1])),
            small_current_hold_s=float(a.get("small_current_hold_s", 600)),
            vibration_baseline_window_h=float(a.get("vibration_baseline_window_h", 24)),
            vibration_baseline_min_h=float(a.get("vibration_baseline_min_h", 1)),
            soh_min_confidence=tuple(str(x) for x in a.get("soh_min_confidence", ["normal", "medium"])),
            post_charge_settle_s=float(a.get("post_charge_settle_s", 1800)),
            charge_end_flags=tuple(str(x) for x in a.get("charge_end_flags", ["CELL_OV_L1", "CELL_OV_L2"])),
            charge_end_max_cell_v=float(a.get("charge_end_max_cell_v", 3.67)),
        )


# Probe roles that count as pack temperature: probes on the cells, and the DALY's own NTC probes
# (inside the pack, exact position not mapped).
PACK_PROBE_ROLES = frozenset({"CELL", "BMS_NTC"})


@dataclass(frozen=True)
class DiagnosticThresholds:
    """
    Monitoring thresholds and timeouts from shared/hardware.json (``thresholds``, ``alerts``,
    ``bms_protection``, ``timeouts``, ``temperature_probes``).
    These are dashboard alert levels only: the DALY BMS is the sole protection authority.
    """
    limits: Dict[str, ThresholdLimit]
    alerts: AlertRulesConfig
    bms_protection: BmsProtectionConfig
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

    def __getattr__(self, name: str) -> ThresholdLimit:
        # thresholds.cell_over_voltage_v etc. read straight from the shared file
        limits = self.__dict__.get("limits") or {}
        if name in limits:
            return limits[name]
        raise AttributeError(name)

    @property
    def pack_probe_keys(self) -> Tuple[str, ...]:
        """Packet keys of the probes that measure the pack itself (not the heatsink, not ambient)."""
        return tuple(key for key, role in self.probe_roles.items() if role in PACK_PROBE_ROLES)

    def limit(self, key: str) -> ThresholdLimit:
        value = self.limits.get(key)
        if value is None:
            raise KeyError(f"Unknown threshold key '{key}' in shared/hardware.json")
        return value

    def bms_trip(self, limit: ThresholdLimit) -> Optional[float]:
        """The DALY setting this threshold sits under, or None."""
        return self.bms_protection.values.get(limit.bms_trip) if limit.bms_trip else None

    @classmethod
    def from_document(cls, document: Dict[str, Any]) -> "DiagnosticThresholds":
        thresholds = document["thresholds"]
        timeouts = document["timeouts"]
        probes = document["temperature_probes"]
        instance = cls(
            limits={str(k): ThresholdLimit.from_entry(str(k), v) for k, v in thresholds.items()},
            alerts=AlertRulesConfig.from_document(document),
            bms_protection=BmsProtectionConfig.from_document(document),
            freshness_stale_seconds=float(timeouts["stream_stale_seconds"]),
            bms_link_lost_seconds=float(timeouts["bms_link_lost_seconds"]),
            pi_link_lost_seconds=float(timeouts["pi_link_lost_seconds"]),
            sensor_stuck_seconds=float(timeouts["sensor_stuck_seconds"]),
            probe_thresholds={str(p["packet_key"]): str(p["threshold"]) for p in probes},
            probe_roles={str(p["packet_key"]): str(p["role"]) for p in probes},
            probe_ids={str(p["packet_key"]): str(p["id"]) for p in probes},
            probe_labels={str(p["packet_key"]): str(p["label"]) for p in probes},
        )
        required = (
            "cell_over_voltage_v", "cell_over_voltage_charging_v", "cell_under_voltage_v",
            "pack_over_voltage_v", "pack_over_voltage_charging_v", "pack_under_voltage_v",
            "cell_imbalance_mv", "cell_imbalance_load_mv", "charge_over_current_a", "discharge_over_current_a",
            "cell_over_temperature_c", "charge_over_temperature_c", "charge_under_temperature_c",
            "temperature_spread_c", "temperature_rise_c_per_min", "soc_low_pct", "soc_full_pct", "soh_pct",
            "ir_rise_pct", "vibration_ratio", "esp32_frame_age_s", "bms_frame_age_s",
        )
        for key in required:
            instance.limit(key)  # fail at import when the shared file lacks a rule's threshold
        for packet_key, threshold_key in instance.probe_thresholds.items():
            instance.limit(threshold_key)  # fail at import if a probe names an unknown threshold
            if not packet_key:
                raise RuntimeError("Temperature probe without packet_key in shared/hardware.json")
        for lim in instance.limits.values():
            if lim.bms_trip and lim.bms_trip not in instance.bms_protection.values:
                raise RuntimeError(f"Threshold '{lim.key}' names bms_trip '{lim.bms_trip}', which bms_protection lacks.")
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
    # Raw 1 Hz telemetry is deleted after this many days (default 90); per-minute aggregates are
    # kept. Cycle observations are built from raw rows, so a window must close within this time.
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
            raw_retention_days=max(1.0, _env_float("BV_RAW_RETENTION_DAYS", 90.0)),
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
    usage: UsageTrackingConfig = field(
        default_factory=lambda: UsageTrackingConfig.from_document(HARDWARE_DOCUMENT)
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
