"""
Alert rules: the one rule set of BattVision, run by the backend in HARDWARE mode.

The dashboard runs the very same rules on simulated data in DEMO mode
(``src/rules/ruleEngine.ts``): same rule ids, names, targets, strict comparisons and
hysteresis. Both are checked against the same cases in ``shared/alert_rule_cases.json``.

- Every threshold comes from ``shared/hardware.json`` (``settings.thresholds``).
- Comparisons are strict: a value exactly AT a limit does not fire (a normal end of charge
  at 3.65 V per cell is not an over-voltage).
- Missing inputs give NOT_EVALUATED, never PASS.
- Hysteresis: a firing rule keeps its level while its value stays within a margin of that
  level's limit (1 % of the limit, 0.5 degC for temperatures), so a value hovering at a
  limit fires once.
- Which sensor a reading comes from follows the "fitted" flags in ``shared/hardware.json``:
  in a build without the INA226 / ADS1115 / DS18B20 the pack values, the group voltages and
  the temperatures are all the DALY's, and the labels say so.
- These are monitoring alerts only. The DALY BMS is the only protection authority.
"""
from __future__ import annotations

import math
from dataclasses import asdict, dataclass
from typing import Callable, Dict, List, Optional, Tuple

from app.config import BatterySpecConfig, DiagnosticThresholds, HardwareConfig, ThresholdLimit, settings

PASS, WARNING, CRITICAL, NOT_EVALUATED = "PASS", "WARNING", "CRITICAL", "NOT_EVALUATED"
_RANK = {NOT_EVALUATED: 0, PASS: 1, WARNING: 2, CRITICAL: 3}

# Rule ids (identical to the dashboard). Temperature rules are TEMP_<probe id> for probes with a
# known place (cell, heatsink, ambient), and one TEMP_PACK rule on the hottest of the probes
# whose place in the pack is not mapped (the DALY's NTC probes, role BMS_NTC).
CELL_OVER_VOLTAGE = "CELL_OVER_VOLTAGE"
CELL_UNDER_VOLTAGE = "CELL_UNDER_VOLTAGE"
CELL_IMBALANCE = "CELL_IMBALANCE"
DISCHARGE_OVER_CURRENT = "DISCHARGE_OVER_CURRENT"
CHARGE_OVER_CURRENT = "CHARGE_OVER_CURRENT"
PI_LINK = "PI_LINK"
BMS_LINK = "BMS_LINK"
SENSOR_FAULT = "SENSOR_FAULT"
TEMP_PACK = "TEMP_PACK"
TEMP_PACK_NAME = "Pack temperature (hottest BMS probe)"
UNMAPPED_PROBE_ROLE = "BMS_NTC"


@dataclass
class AlertRuleResult:
    id: str
    name: str
    state: str
    target_kind: str  # GROUP | PROBE | PACK | LINK | SENSOR
    target_id: str
    observed: Optional[float]
    observed_label: str
    threshold_label: str
    provenance: str  # MEASURED | SIMULATED | UNAVAILABLE
    explanation: str

    def to_dict(self) -> Dict[str, object]:
        return asdict(self)


@dataclass
class RuleInputs:
    """What the rules look at, independent of the packet format."""

    source: Optional[str]  # packet source (SIMULATION -> SIMULATED provenance), None = no data
    pack_voltage: Optional[float]
    pack_current: Optional[float]
    group_voltages: List[Optional[float]]
    bms_cell_voltages: List[Optional[float]]
    temperatures: Dict[str, Optional[float]]  # probe packet key -> value
    accel: Tuple[Optional[float], Optional[float], Optional[float]]
    stream_age_s: Optional[float]  # None = no frame ever received
    stream_up: bool
    bms_age_s: Optional[float]  # None = no DALY frame ever received


def _fmt(value: Optional[float], unit: str, decimals: int) -> str:
    if value is None or not math.isfinite(value):
        return "—"
    return f"{value:.{decimals}f} {unit}".strip()


def classify(value: float, limit: ThresholdLimit, prev: Optional[str], margin: Callable[[float], float]) -> str:
    above = limit.direction == "above"
    if above:
        raw = CRITICAL if value > limit.critical else WARNING if value > limit.warning else PASS
    else:
        raw = CRITICAL if value < limit.critical else WARNING if value < limit.warning else PASS
    if prev not in (WARNING, CRITICAL):
        return raw

    def holds(lim: float) -> bool:
        return value > lim - margin(lim) if above else value < lim + margin(lim)

    if prev == CRITICAL and raw != CRITICAL and holds(limit.critical):
        return CRITICAL
    if _RANK[raw] < _RANK[WARNING] and holds(limit.warning):
        return WARNING
    return raw


def threshold_label(limit: ThresholdLimit, unit: str, decimals: int) -> str:
    op = ">" if limit.direction == "above" else "<"
    return f"warning {op} {_fmt(limit.warning, unit, decimals)} · critical {op} {_fmt(limit.critical, unit, decimals)}"


class AlertRuleEngine:
    def __init__(
        self,
        thresholds: DiagnosticThresholds,
        battery: BatterySpecConfig,
        hardware: Optional[HardwareConfig] = None,
    ) -> None:
        self.t = thresholds
        self.battery = battery
        self._hardware = hardware

    @property
    def hw(self) -> HardwareConfig:
        """The fitted sensors: the given config, else whatever shared/hardware.json says now."""
        return self._hardware if self._hardware is not None else settings.hardware

    # ---------------------------------------------------------------- helpers
    def _not_evaluated(self, rule_id: str, name: str, kind: str, target: str, label: str, why: str) -> AlertRuleResult:
        return AlertRuleResult(rule_id, name, NOT_EVALUATED, kind, target, None, "—", label, "UNAVAILABLE", why)

    @staticmethod
    def _prov(source: Optional[str]) -> str:
        if source is None:
            return "UNAVAILABLE"
        return "SIMULATED" if source == "SIMULATION" else "MEASURED"

    def _rel(self, lim: float) -> float:
        return abs(lim) * self.t.hysteresis_relative

    def _temp(self, _lim: float) -> float:
        return self.t.hysteresis_temperature_c

    def probe_rule_name(self, key: str) -> str:
        pid = self.t.probe_ids.get(key, key)
        role = self.t.probe_roles.get(key)
        if role == "LOAD_HEATSINK":
            return f"Heatsink temperature ({pid})"
        if role == "BMS_NTC":
            return f"BMS probe temperature ({pid})"
        return f"{self.t.probe_labels.get(key, key)} temperature ({pid})"

    # --------------------------------------------------------------- evaluate
    def evaluate(self, x: RuleInputs, prev: Optional[Dict[str, str]] = None) -> List[AlertRuleResult]:
        prev = prev or {}
        t = self.t
        pack_id = self.battery.pack_id
        prov = self._prov(x.source)
        out: List[AlertRuleResult] = []

        # every valid group reading from both lists: the packet's group voltages (ADS1115 taps
        # when fitted, otherwise the DALY's own cell voltages) and the DALY block
        group_label = "ADS1115 tap" if self.hw.group_voltage_source == "ADS1115" else "DALY"
        cells: List[Tuple[str, float, str]] = []
        for label, values in ((group_label, x.group_voltages), ("DALY", x.bms_cell_voltages)):
            for i, v in enumerate(values or []):
                if v is not None and math.isfinite(v):
                    cells.append((f"S{i + 1}", float(v), label))

        # --- cell over / under voltage: the worst reading across both sources
        for rule_id, name, limit, pick in (
            (CELL_OVER_VOLTAGE, "Cell over-voltage", t.cell_over_voltage_v, max),
            (CELL_UNDER_VOLTAGE, "Cell under-voltage", t.cell_under_voltage_v, min),
        ):
            label = threshold_label(limit, "V", 2)
            if not cells:
                out.append(self._not_evaluated(rule_id, name, "PACK", pack_id, label, "No cell-group voltage available."))
                continue
            gid, value, src = pick(cells, key=lambda c: c[1])
            state = classify(value, limit, prev.get(rule_id), self._rel)
            out.append(
                AlertRuleResult(
                    rule_id, name, state, "GROUP", gid, value, f"{_fmt(value, 'V', 3)} on {gid} ({src})", label, prov,
                    "All cell-group voltages are within limits."
                    if state == PASS
                    else f"{gid} is {limit.direction} the {state.lower()} limit. The DALY BMS remains the only protection authority.",
                )
            )

        # --- imbalance: max - min of the group voltages, else of the DALY cells
        label = threshold_label(t.cell_imbalance_mv, "mV", 0)
        spread_src: Optional[List[float]] = None
        for values in (x.group_voltages, x.bms_cell_voltages):
            if values and all(v is not None and math.isfinite(v) for v in values):
                spread_src = [float(v) for v in values]  # type: ignore[arg-type]
                break
        if spread_src is None:
            out.append(self._not_evaluated(CELL_IMBALANCE, "Cell imbalance", "PACK", pack_id, label, "Needs every series-group voltage."))
        else:
            mv = float(round((max(spread_src) - min(spread_src)) * 1000))
            state = classify(mv, t.cell_imbalance_mv, prev.get(CELL_IMBALANCE), self._rel)
            low = spread_src.index(min(spread_src))
            out.append(
                AlertRuleResult(
                    CELL_IMBALANCE, "Cell imbalance", state, "GROUP", f"S{low + 1}", mv, f"{_fmt(mv, 'mV', 0)} max − min", label, prov,
                    "Series-group voltages are balanced." if state == PASS else f"Series-group voltages differ by more than the {state.lower()} limit.",
                )
            )

        # --- over-current: discharge positive, charge negative
        d_label = threshold_label(t.discharge_over_current_a, "A", 1)
        c_label = threshold_label(t.charge_over_current_a, "A", 1)
        i = x.pack_current
        if i is None or not math.isfinite(i):
            out.append(self._not_evaluated(DISCHARGE_OVER_CURRENT, "Discharge over-current", "PACK", pack_id, d_label, "Pack current unavailable."))
            out.append(self._not_evaluated(CHARGE_OVER_CURRENT, "Charge over-current", "PACK", pack_id, c_label, "Pack current unavailable."))
        else:
            dsg, chg = max(0.0, i), max(0.0, -i)
            ds = classify(dsg, t.discharge_over_current_a, prev.get(DISCHARGE_OVER_CURRENT), self._rel)
            cs = classify(chg, t.charge_over_current_a, prev.get(CHARGE_OVER_CURRENT), self._rel)
            out.append(AlertRuleResult(DISCHARGE_OVER_CURRENT, "Discharge over-current", ds, "PACK", pack_id, dsg, _fmt(dsg, "A", 2), d_label, prov,
                                       "Discharge current is within limits." if ds == PASS else "Discharge current is above the limit for this pack."))
            out.append(AlertRuleResult(CHARGE_OVER_CURRENT, "Charge over-current", cs, "PACK", pack_id, chg, _fmt(chg, "A", 2), c_label, prov,
                                       "Charge current is within limits." if cs == PASS else "Charge current is above the limit for this charger."))

        # --- temperatures: the hottest unmapped probe as one rule (their place is unknown, so
        # no probe stands for a particular cell), then every probe with a known place on its own
        unmapped = [k for k, role in t.probe_roles.items() if role == UNMAPPED_PROBE_ROLE]
        if unmapped:
            limit = t.limit(t.probe_thresholds[unmapped[0]])
            label = threshold_label(limit, "°C", 0)
            readings = [(k, float(v)) for k in unmapped if (v := x.temperatures.get(k)) is not None and math.isfinite(v)]
            if not readings:
                out.append(self._not_evaluated(TEMP_PACK, TEMP_PACK_NAME, "PROBE", t.probe_ids.get(unmapped[0], unmapped[0]), label,
                                               "No BMS probe has a reading."))
            else:
                key, value = max(readings, key=lambda r: r[1])
                pid = t.probe_ids.get(key, key)
                state = classify(value, limit, prev.get(TEMP_PACK), self._temp)
                out.append(
                    AlertRuleResult(TEMP_PACK, TEMP_PACK_NAME, state, "PROBE", pid, value, f"{_fmt(value, '°C', 1)} on {pid}", label, prov,
                                    "Every BMS probe is within its limits." if state == PASS
                                    else f"BMS probe {pid} (location not mapped) is above its {state.lower()} limit.")
                )
        for key, threshold_key in t.probe_thresholds.items():
            if key in unmapped:
                continue
            limit = t.limit(threshold_key)
            pid = t.probe_ids.get(key, key)
            rule_id = f"TEMP_{pid}"
            name = self.probe_rule_name(key)
            label = threshold_label(limit, "°C", 0)
            value = x.temperatures.get(key)
            if value is None or not math.isfinite(value):
                out.append(self._not_evaluated(rule_id, name, "PROBE", pid, label, f"{pid} has no reading."))
                continue
            state = classify(float(value), limit, prev.get(rule_id), self._temp)
            probe_label = t.probe_labels.get(key, pid)
            out.append(
                AlertRuleResult(rule_id, name, state, "PROBE", pid, float(value), _fmt(float(value), "°C", 1), label, prov,
                                f"{probe_label} is within its limits." if state == PASS else f"{probe_label} is above its {state.lower()} limit.")
            )

        # --- links
        limit_s = t.pi_link_lost_seconds
        lost = x.stream_age_s is None or x.stream_age_s > limit_s
        out.append(
            AlertRuleResult(
                PI_LINK, "Pi link", WARNING if lost else PASS, "LINK", "ESP32-PI", x.stream_age_s,
                "no frame received" if x.stream_age_s is None else f"last frame {_fmt(x.stream_age_s, 's', 1)} ago",
                f"no frame from the ESP32 for > {limit_s:.0f} s", prov,
                "No telemetry frames are arriving. The ESP32 buffers meanwhile." if lost else "Telemetry frames are arriving.",
            )
        )
        bms_label = f"no valid DALY frame for > {t.bms_link_lost_seconds:.0f} s"
        if not x.stream_up or x.stream_age_s is None:
            out.append(self._not_evaluated(BMS_LINK, "BMS link", "LINK", "DALY", bms_label, "No telemetry stream to carry BMS frames."))
        else:
            bms_lost = x.bms_age_s is None or x.bms_age_s > t.bms_link_lost_seconds
            out.append(
                AlertRuleResult(
                    BMS_LINK, "BMS link", WARNING if bms_lost else PASS, "LINK", "DALY", x.bms_age_s,
                    "no DALY frame received" if x.bms_age_s is None else f"last DALY frame {_fmt(x.bms_age_s, 's', 1)} ago",
                    bms_label, prov,
                    "The DALY BMS is not sending frames. Its own protection keeps working." if bms_lost else "DALY frames are arriving.",
                )
            )

        # --- sensor fault: a channel that should report but has no value
        sf_label = "no response or out of range"
        if not x.stream_up or x.source is None:
            out.append(self._not_evaluated(SENSOR_FAULT, "Sensor fault", "SENSOR", "ALL", sf_label, "No telemetry stream."))
        else:
            missing: List[str] = []
            pack_src = self.hw.pack_source
            if x.pack_voltage is None:
                missing.append(f"{pack_src} voltage")
            if x.pack_current is None:
                missing.append(f"{pack_src} current")
            groups = list(x.group_voltages or [])
            groups += [None] * (self.battery.series_groups - len(groups))
            for gi, g in enumerate(groups[: self.battery.series_groups]):
                if g is None:
                    missing.append(f"ADS1115 group S{gi + 1}" if group_label != "DALY" else f"DALY cell S{gi + 1}")
            probe_src = "DS18B20" if self.hw.temperature_source == "DS18B20" else "DALY probe"
            for key in t.probe_thresholds:
                if x.temperatures.get(key) is None:
                    missing.append(f"{probe_src} {t.probe_ids.get(key, key)}")
            # A sensor that is not fitted is not a fault: only fitted sensors are expected to report.
            if self.hw.sensor_fitted("MPU6050") and any(a is None for a in x.accel):
                missing.append("MPU6050")
            out.append(
                AlertRuleResult(
                    SENSOR_FAULT, "Sensor fault", WARNING if missing else PASS, "SENSOR", missing[0] if missing else "ALL",
                    float(len(missing)), f"not reporting: {', '.join(missing)}" if missing else "all sensors reporting", sf_label, prov,
                    "One or more sensors have no reading. Rules that need them are not evaluated."
                    if missing
                    else "Every sensor in the stream has a reading.",
                )
            )
        return out


class AlertRuleTracker:
    """Keeps the previous states (hysteresis) per device and reports transitions."""

    def __init__(self, engine: AlertRuleEngine) -> None:
        self.engine = engine
        self._prev: Dict[str, Dict[str, str]] = {}
        self.latest: List[AlertRuleResult] = []

    def preview(self, device_id: str, x: RuleInputs) -> Tuple[List[AlertRuleResult], List[AlertRuleResult]]:
        """Evaluates against the stored previous states without changing them.
        Returns (all results, rules that started firing or changed level)."""
        prev = self._prev.get(device_id, {})
        results = self.engine.evaluate(x, prev)
        started = [r for r in results if r.state in (WARNING, CRITICAL) and prev.get(r.id) != r.state]
        return results, started

    def commit(self, device_id: str, results: List[AlertRuleResult]) -> None:
        """Keeps these results as the previous states (after the packet was stored)."""
        self._prev[device_id] = {r.id: r.state for r in results}
        self.latest = results

    def firing(self, device_id: Optional[str] = None) -> Dict[str, str]:
        """rule id -> WARNING / CRITICAL for rules currently firing."""
        source = self._prev.get(device_id, {}) if device_id else {k: v for d in self._prev.values() for k, v in d.items()}
        return {k: v for k, v in source.items() if v in (WARNING, CRITICAL)}

    def reset(self) -> None:
        self._prev.clear()
        self.latest = []
