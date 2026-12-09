"""
Alert rules: the one rule set of BattVision, run by the backend in HARDWARE mode.

The dashboard runs the very same rules on simulated data in DEMO mode
(``src/rules/ruleEngine.ts``): same rule ids, levels, comparisons, hysteresis and debounce.
Both are checked against the same cases in ``shared/alert_rule_cases.json``.

Goal: warn BEFORE the DALY's own protection trips, without false alarms.

- Every limit comes from ``shared/hardware.json``: ``thresholds`` (levels info / warning /
  critical, each with its own comparison, a clear margin and the ``bms_protection`` setting it
  sits under) and ``alerts`` (debounce times, state and window parameters).
- State-aware: charging when the canonical pack current (+ = charge) is at or above
  +state_dead_band_a, discharging at or below -state_dead_band_a, otherwise the DALY's own state (bms.state), otherwise rest. Cell / pack
  high, temperature and imbalance use different limits per state.
- Charge-aware: reaching the charger's normal end of charge is not a fault. The charging cell /
  pack over-voltage limits sit above the DALY trip and the charger's CV (they catch a BMS that is
  slow to cut off, or a charger above its setting) and stay in force for post_charge_settle_s
  after the state leaves CHARGE, while the cells relax; the at-rest imbalance rule is skipped
  then. A DALY report made only of its cell over-voltage flags while the highest cell is at or
  below charge_end_max_cell_v is the BMS ending a charge: INFO.
- Debounce: a condition must hold for its debounce time (5 s; current and temperature 10 s;
  links 0 s, their limit is an age) before it raises a level. It drops at once.
- Hysteresis: a raised level stays until the value is back past that level's limit by the
  threshold's clear_margin (0.05 V per cell, 0.2 V pack, 3 degC, 10 mV, 0.5 A, 2 % SOC).
- Missing inputs give NOT_EVALUATED, never PASS.
- These are monitoring alerts only. The DALY BMS is the only protection authority.

The engine is pure: ``evaluate(inputs, state, now_s)`` returns the results and the next state
(levels shown, pending raises, the 2-minute temperature history, the vibration baseline), so
the backend can store a packet first and only then keep the new state.
"""
from __future__ import annotations

import math
from dataclasses import asdict, dataclass, field, replace
from statistics import median
from typing import Dict, List, Mapping, Optional, Sequence, Tuple

from app.config import BatterySpecConfig, DiagnosticThresholds, HardwareConfig, ThresholdLimit, settings
from app.telemetry.polarity import charge_component_a, discharge_component_a

PASS, INFO, WARNING, CRITICAL, NOT_EVALUATED = "PASS", "INFO", "WARNING", "CRITICAL", "NOT_EVALUATED"
_RANK = {NOT_EVALUATED: 0, PASS: 1, INFO: 2, WARNING: 3, CRITICAL: 4}
_RAISED = (INFO, WARNING, CRITICAL)

CHARGE, DISCHARGE, REST = "CHARGE", "DISCHARGE", "REST"
STATE_WORD = {CHARGE: "charging", DISCHARGE: "discharging", REST: "at rest"}

# Rule ids (identical to the dashboard).
CELL_OVER_VOLTAGE = "CELL_OVER_VOLTAGE"
CELL_UNDER_VOLTAGE = "CELL_UNDER_VOLTAGE"
PACK_OVER_VOLTAGE = "PACK_OVER_VOLTAGE"
PACK_UNDER_VOLTAGE = "PACK_UNDER_VOLTAGE"
CELL_IMBALANCE = "CELL_IMBALANCE"
TEMP_PACK = "TEMP_PACK"
TEMP_SPREAD = "TEMP_SPREAD"
TEMP_RISE = "TEMP_RISE"
CHARGE_OVER_CURRENT = "CHARGE_OVER_CURRENT"
DISCHARGE_OVER_CURRENT = "DISCHARGE_OVER_CURRENT"
SMALL_CURRENT = "SMALL_CURRENT"
BMS_SOC = "BMS_SOC"
SOH_LEVEL = "SOH_LEVEL"
IR_RISE = "IR_RISE"
BMS_PROTECTION = "BMS_PROTECTION"
BMS_MOSFET = "BMS_MOSFET"
BMS_LINK = "BMS_LINK"
PI_LINK = "PI_LINK"
VIBRATION = "VIBRATION"
SENSOR_FAULT = "SENSOR_FAULT"
TEMP_PACK_NAME = "Pack temperature (BMS probes)"
PACK_PROBE_ROLES = ("CELL", "BMS_NTC")

_UNIT_LABEL = {"C": "°C", "C/min": "°C/min", "x": "×"}
_DECIMALS = {"V": 2, "mV": 0, "A": 1, "C": 0, "C/min": 1, "%": 0, "s": 0, "x": 1}
_OP_LABEL = {">": ">", ">=": "≥", "<": "<", "<=": "≤"}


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
    # The DALY setting this rule warns ahead of ("3.65 V"), "" when the BMS has none for it.
    bms_trip_label: str = ""
    # The hardware.json threshold that applied (state-dependent), None for rules without one.
    limit_key: Optional[str] = None
    # Pack state the limits were chosen for: CHARGE / DISCHARGE / REST (None when not state-aware).
    pack_state: Optional[str] = None
    # A raise waiting for its debounce: "warning in 3 s", else "".
    pending_label: str = ""

    def to_dict(self) -> Dict[str, object]:
        return asdict(self)


@dataclass(frozen=True)
class HealthInputs:
    """Slow inputs from the stored history (refreshed by the maintenance job, not per packet)."""
    soh_pct: Optional[float] = None
    soh_basis: Optional[str] = None  # MEASURED (capacity label) | ESTIMATE (model)
    soh_confidence: Optional[str] = None  # model confidence tier (normal / medium / low)
    ir_rel: Optional[float] = None  # latest internal resistance / resistance when new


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
    bms_present: bool = False  # this packet carries a valid DALY frame
    bms_soc: Optional[float] = None
    bms_state: Optional[str] = None  # IDLE | CHARGE | DISCHARGE (the DALY's own)
    chg_mos: Optional[bool] = None
    dsg_mos: Optional[bool] = None
    protection_flags: Optional[List[str]] = None
    fault_code: Optional[int] = None
    vib_rms_g: Optional[float] = None
    health: HealthInputs = field(default_factory=HealthInputs)


@dataclass(frozen=True)
class RuleState:
    """Everything the rules remember between evaluations (per device)."""
    levels: Mapping[str, str] = field(default_factory=dict)  # level shown per rule (for hysteresis)
    pending: Mapping[str, Mapping[str, float]] = field(default_factory=dict)  # rule -> level -> since (s)
    temps: Tuple[Tuple[float, float], ...] = ()  # (t, hottest pack probe) for the rise rule
    vib_minutes: Tuple[Tuple[int, float], ...] = ()  # (minute, median resting RMS) for the baseline
    vib_current: Optional[Tuple[int, Tuple[float, ...]]] = None  # minute being filled
    last_charge_s: Optional[float] = None  # last time the pack state was CHARGE (settle window)


def _ok(v: Optional[float]) -> bool:
    return v is not None and isinstance(v, (int, float)) and not isinstance(v, bool) and math.isfinite(v)


def _unit(unit: str) -> str:
    return _UNIT_LABEL.get(unit, unit)


def _fmt(value: Optional[float], unit: str, decimals: Optional[int] = None) -> str:
    if not _ok(value):
        return "—"
    d = _DECIMALS.get(unit, 2) if decimals is None else decimals
    return f"{value:.{d}f} {_unit(unit)}".strip()


def limit_label(limit: ThresholdLimit, prefix: str = "") -> str:
    """'warning ≥ 3.60 V · critical ≥ 3.62 V' (optionally 'charging: …')."""
    parts = [f"{lv.lower()} {_OP_LABEL[limit.op(lv)]} {_fmt(limit.value(lv), limit.unit)}" for lv in limit.levels()]
    text = " · ".join(parts)
    return f"{prefix}: {text}" if prefix else text


def level_for(limit: ThresholdLimit, value: float, prev: Optional[str]) -> str:
    """The level the value reaches, with hysteresis: a raised level (prev) stays while the value
    is not yet back past that level's limit by the clear margin; it steps down level by level."""
    raw = limit.classify(value) or PASS
    if prev in _RAISED and _RANK[prev] > _RANK[raw]:
        for lv in reversed(limit.levels()):
            if _RANK[raw] < _RANK[lv] <= _RANK[prev] and limit.holds(value, lv):
                return lv
    return raw


def worst(*states: str) -> str:
    return max(states, key=lambda s: _RANK[s])


def pack_state_of(current: Optional[float], bms_state: Optional[str], dead_band: float) -> str:
    """Charging / discharging from the sign of the canonical current (+ = charge) outside the
    dead-band, else the DALY's own state, else rest."""
    if _ok(current):
        if current >= dead_band:
            return CHARGE
        if current <= -dead_band:
            return DISCHARGE
    if bms_state in (CHARGE, DISCHARGE):
        return bms_state
    return REST


def vibration_baseline(state: RuleState, min_minutes: int) -> Tuple[Optional[float], int]:
    """Median of the per-minute resting RMS medians, and how many minutes it has."""
    n = len(state.vib_minutes)
    if n < min_minutes:
        return None, n
    return float(median(v for _, v in state.vib_minutes)), n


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
    @staticmethod
    def _prov(source: Optional[str]) -> str:
        if source is None:
            return "UNAVAILABLE"
        return "SIMULATED" if source == "SIMULATION" else "MEASURED"

    def bms_trip_label(self, limit: Optional[ThresholdLimit]) -> str:
        if limit is None:
            return ""
        value = self.t.bms_trip(limit)
        return _fmt(value, limit.unit) if value is not None else ""

    def debounce_s(self, kind: str) -> float:
        return self.t.alerts.debounce(kind)

    def probe_rule_name(self, key: str) -> str:
        pid = self.t.probe_ids.get(key, key)
        role = self.t.probe_roles.get(key)
        if role == "LOAD_HEATSINK":
            return f"Heatsink temperature ({pid})"
        return f"{self.t.probe_labels.get(key, key)} temperature ({pid})"

    def initial_state(self) -> RuleState:
        return RuleState()

    # --------------------------------------------------------------- evaluate
    def evaluate(
        self,
        x: RuleInputs,
        state: Optional[RuleState] = None,
        now_s: float = 0.0,
        *,
        new_sample: bool = True,
    ) -> Tuple[List[AlertRuleResult], RuleState]:
        """All rules on one set of inputs at time now_s (seconds, any monotonic clock).

        new_sample=False re-judges the last packet (link ages, debounce timers) without adding
        it to the temperature history or the vibration baseline again."""
        state = state or RuleState()
        t, a = self.t, self.t.alerts
        pack_id = self.battery.pack_id
        prov = self._prov(x.source)
        levels = state.levels
        out: List[AlertRuleResult] = []
        kinds: Dict[str, str] = {}  # rule id -> debounce class

        def add(r: AlertRuleResult, kind: str) -> None:
            out.append(r)
            kinds[r.id] = kind

        def not_evaluated(rule_id: str, name: str, kind: str, target: str, label: str, why: str,
                          limit: Optional[ThresholdLimit] = None, debounce: str = "default") -> None:
            add(AlertRuleResult(rule_id, name, NOT_EVALUATED, kind, target, None, "—", label, "UNAVAILABLE", why,
                                self.bms_trip_label(limit), limit.key if limit else None), debounce)

        pstate = pack_state_of(x.pack_current, x.bms_state, a.state_dead_band_a)
        charging = pstate == CHARGE
        last_charge = state.last_charge_s
        if charging and new_sample:
            last_charge = now_s
        # post-charge settle window: the charging over-voltage limits stay while the cells relax
        settling = (not charging and last_charge is not None
                    and 0.0 <= now_s - last_charge <= a.post_charge_settle_s)
        charge_limits = charging or settling
        word = "settling after a charge" if settling else STATE_WORD[pstate]
        settle_min = f"{a.post_charge_settle_s / 60:g}"
        charger_v = settings.charger.voltage_v

        # every valid group reading from both lists: the packet's group voltages (ADS1115 taps
        # when fitted, otherwise the DALY's own cell voltages) and the DALY block
        group_label = "ADS1115 tap" if self.hw.group_voltage_source == "ADS1115" else "DALY"
        cells: List[Tuple[str, float, str]] = []
        for label, values in ((group_label, x.group_voltages), ("DALY", x.bms_cell_voltages)):
            for i, v in enumerate(values or []):
                if _ok(v):
                    cells.append((f"S{i + 1}", float(v), label))

        # --- 1. cell high (charge-aware) and 2. cell low
        high = t.cell_over_voltage_charging_v if charge_limits else t.cell_over_voltage_v
        high_prefix = "charging" if charging else f"after charge ({settle_min} min)" if settling else "rest or discharge"
        cell_trip = self.bms_trip_label(t.cell_over_voltage_v) or "its"
        for rule_id, name, limit, pick, prefix in (
            (CELL_OVER_VOLTAGE, "Cell high", high, max, high_prefix),
            (CELL_UNDER_VOLTAGE, "Cell low", t.cell_under_voltage_v, min, ""),
        ):
            label = limit_label(limit, prefix)
            if not cells:
                not_evaluated(rule_id, name, "PACK", pack_id, label, "No cell-group voltage available.", limit)
                continue
            gid, value, src = pick(cells, key=lambda c: c[1])
            st = level_for(limit, value, levels.get(rule_id))
            if st == PASS:
                why = "All cell-group voltages are within limits."
            elif st == INFO and rule_id == CELL_OVER_VOLTAGE:
                why = f"Top of charge / balancing: {gid} at {_fmt(value, 'V', 3)} {'while charging' if charging else word}."
            elif rule_id == CELL_OVER_VOLTAGE and charge_limits:
                why = (f"{gid} is above the DALY's {cell_trip} trip: the BMS is slow to cut off." if st == WARNING
                       else f"{gid} is well above the DALY's {cell_trip} trip: the BMS did not cut off.")
            else:
                side = "high" if rule_id == CELL_OVER_VOLTAGE else "low"
                why = f"{gid} is {side} ({st.lower()}, {word}). The DALY BMS remains the only protection authority."
            add(AlertRuleResult(rule_id, name, st, "GROUP", gid, value, f"{_fmt(value, 'V', 3)} on {gid} ({src})", label, prov,
                                why, self.bms_trip_label(limit), limit.key, pstate if rule_id == CELL_OVER_VOLTAGE else None),
                limit.debounce)

        # --- 3. pack high (charge-aware) and pack low
        phigh = t.pack_over_voltage_charging_v if charge_limits else t.pack_over_voltage_v
        for rule_id, name, limit, prefix in (
            (PACK_OVER_VOLTAGE, "Pack high", phigh, high_prefix),
            (PACK_UNDER_VOLTAGE, "Pack low", t.pack_under_voltage_v, ""),
        ):
            label = limit_label(limit, prefix)
            v = x.pack_voltage
            if not _ok(v):
                not_evaluated(rule_id, name, "PACK", pack_id, label, "Pack voltage unavailable.", limit)
                continue
            st = level_for(limit, float(v), levels.get(rule_id))
            side = "high" if rule_id == PACK_OVER_VOLTAGE else "low"
            if st == PASS:
                why = "Pack voltage is within limits."
            elif rule_id == PACK_OVER_VOLTAGE and charge_limits:
                why = (f"Top of charge: the charger holds {charger_v:g} V ({word})." if st == INFO
                       else f"Pack voltage is above the charger's {charger_v:g} V setting." if st == WARNING
                       else f"The charger has gone above its {charger_v:g} V setting.")
            else:
                why = f"Pack voltage is {side} ({st.lower()}, {word})."
            add(AlertRuleResult(rule_id, name, st, "PACK", pack_id, float(v), _fmt(v, "V"), label, prov, why,
                                self.bms_trip_label(limit), limit.key, pstate if rule_id == PACK_OVER_VOLTAGE else None),
                limit.debounce)

        # --- 4. imbalance: max - min of the group voltages (else the DALY cells), limits by current
        at_rest = not _ok(x.pack_current) or abs(float(x.pack_current)) < a.rest_current_a
        ilimit = t.cell_imbalance_mv if at_rest else t.cell_imbalance_load_mv
        ilabel = limit_label(ilimit, f"at rest (|I| < {a.rest_current_a:g} A)" if at_rest else "with current")
        spread_src: Optional[List[float]] = None
        for values in (x.group_voltages, x.bms_cell_voltages):
            if values and len(values) >= self.battery.series_groups and all(_ok(v) for v in values):
                spread_src = [float(v) for v in values]  # type: ignore[arg-type]
                break
        if spread_src is None:
            not_evaluated(CELL_IMBALANCE, "Cell imbalance", "PACK", pack_id, ilabel, "Needs every series-group voltage.", ilimit)
        elif at_rest and charge_limits:
            # cells spread out at the top of charge and while they relax: not a resting imbalance
            not_evaluated(CELL_IMBALANCE, "Cell imbalance", "PACK", pack_id, ilabel,
                          f"Settling after a charge: the resting imbalance is judged {settle_min} min after the charge ends."
                          if settling else "End of charge: the resting imbalance is not judged at the top of charge.", ilimit)
        else:
            mv = float(round((max(spread_src) - min(spread_src)) * 1000))
            st = level_for(ilimit, mv, levels.get(CELL_IMBALANCE))
            low = spread_src.index(min(spread_src))
            add(AlertRuleResult(CELL_IMBALANCE, "Cell imbalance", st, "GROUP", f"S{low + 1}", mv, f"{_fmt(mv, 'mV')} max − min",
                                ilabel, prov,
                                "Series-group voltages are balanced." if st == PASS
                                else f"Series-group voltages differ ({st.lower()}, {'at rest' if at_rest else 'with current'}); S{low + 1} is lowest.",
                                self.bms_trip_label(ilimit), ilimit.key, REST if at_rest else pstate),
                ilimit.debounce)

        # --- 5. temperatures: hottest / coldest pack probe, spread, rate of rise
        pack_keys = [k for k, role in t.probe_roles.items() if role in PACK_PROBE_ROLES]
        readings = [(k, float(v)) for k in pack_keys if _ok(v := x.temperatures.get(k))]
        hot = max(readings, key=lambda r: r[1]) if readings else None
        cold = min(readings, key=lambda r: r[1]) if readings else None
        pid = lambda key: t.probe_ids.get(key, key)  # noqa: E731
        if pack_keys:
            hot_limit = t.charge_over_temperature_c if charging else t.cell_over_temperature_c
            tlabel = (limit_label(hot_limit, "charging") + " · " + limit_label(t.charge_under_temperature_c)) if charging \
                else limit_label(hot_limit, "rest or discharge")
            first = pid(pack_keys[0])
            if hot is None or cold is None:
                not_evaluated(TEMP_PACK, TEMP_PACK_NAME, "PROBE", first, tlabel, "No BMS probe has a reading.", hot_limit, "temperature")
            else:
                prev = levels.get(TEMP_PACK)
                st_hot = level_for(hot_limit, hot[1], prev)
                st_cold = level_for(t.charge_under_temperature_c, cold[1], prev) if charging else PASS
                cold_decides = _RANK[st_cold] > _RANK[st_hot]
                st = worst(st_hot, st_cold)
                key, value = cold if cold_decides else hot
                limit = t.charge_under_temperature_c if cold_decides else hot_limit
                why = ("Every BMS probe is within its limits." if st == PASS
                       else f"BMS probe {pid(key)} is too {'cold' if cold_decides else 'hot'} ({st.lower()}, {word}). Probe locations are not mapped.")
                add(AlertRuleResult(TEMP_PACK, TEMP_PACK_NAME, st, "PROBE", pid(key), value,
                                    f"hottest {_fmt(hot[1], 'C', 1)} on {pid(hot[0])} · coldest {_fmt(cold[1], 'C', 1)} on {pid(cold[0])}",
                                    tlabel, prov, why, self.bms_trip_label(limit), limit.key, pstate), "temperature")

            slimit = t.temperature_spread_c
            if hot is None or cold is None or len(readings) < 2:
                not_evaluated(TEMP_SPREAD, "Probe spread", "PROBE", first, limit_label(slimit), "Needs at least two BMS probe readings.", slimit, "temperature")
            else:
                spread = round(hot[1] - cold[1], 3)
                st = level_for(slimit, spread, levels.get(TEMP_SPREAD))
                add(AlertRuleResult(TEMP_SPREAD, "Probe spread", st, "PROBE", pid(hot[0]), spread,
                                    f"{_fmt(spread, 'C', 1)} ({pid(hot[0])} − {pid(cold[0])})", limit_label(slimit), prov,
                                    "The BMS probes agree." if st == PASS else "One part of the pack is warmer than the rest: check airflow and load spread.",
                                    "", slimit.key), "temperature")

        # rate of rise of the hottest probe over the window (needs the window's worth of history)
        window = a.temperature_rise_window_s
        temps = list(state.temps)
        if new_sample and hot is not None:
            temps.append((now_s, hot[1]))
        temps = [s for s in temps if s[0] <= now_s]
        older = [s for s in temps if s[0] <= now_s - window]
        keep_from = older[-1][0] if older else (temps[0][0] if temps else now_s)
        temps = [s for s in temps if s[0] >= keep_from]
        rlimit = t.temperature_rise_c_per_min
        rlabel = limit_label(rlimit, f"over {window / 60:g} min")
        if pack_keys:
            ref = older[-1] if older else None
            if hot is None or ref is None or now_s - ref[0] > window + 60:
                not_evaluated(TEMP_RISE, "Temperature rise", "PROBE", pid(hot[0]) if hot else pid(pack_keys[0]), rlabel,
                              f"Needs {window / 60:g} min of probe readings.", rlimit, "temperature")
            else:
                rate = round((hot[1] - ref[1]) / ((now_s - ref[0]) / 60.0), 3)
                st = level_for(rlimit, rate, levels.get(TEMP_RISE))
                add(AlertRuleResult(TEMP_RISE, "Temperature rise", st, "PROBE", pid(hot[0]), rate, _fmt(rate, "C/min", 2), rlabel, prov,
                                    "The pack temperature is steady." if st == PASS else "The hottest probe is rising fast: check the load and the airflow.",
                                    "", rlimit.key), "temperature")

        # other probes with a known place (heatsink, ambient) keep their own limits
        for key, threshold_key in t.probe_thresholds.items():
            if key in pack_keys:
                continue
            limit = t.limit(threshold_key)
            rule_id = f"TEMP_{pid(key)}"
            name = self.probe_rule_name(key)
            label = limit_label(limit)
            value = x.temperatures.get(key)
            if not _ok(value):
                not_evaluated(rule_id, name, "PROBE", pid(key), label, f"{pid(key)} has no reading.", limit, "temperature")
                continue
            st = level_for(limit, float(value), levels.get(rule_id))
            probe_label = t.probe_labels.get(key, pid(key))
            add(AlertRuleResult(rule_id, name, st, "PROBE", pid(key), float(value), _fmt(float(value), "C", 1), label, prov,
                                f"{probe_label} is within its limits." if st == PASS else f"{probe_label} is above its {st.lower()} limit.",
                                self.bms_trip_label(limit), limit.key), "temperature")

        # --- 6. current: canonical + = charge, - = discharge; small steady current
        d_lim, c_lim = t.discharge_over_current_a, t.charge_over_current_a
        lo, hi = a.small_current_band_a
        small_label = f"info {lo:g}–{hi:g} A for {a.small_current_hold_s / 60:g} min"
        i = x.pack_current
        if not _ok(i):
            not_evaluated(DISCHARGE_OVER_CURRENT, "Discharge current", "PACK", pack_id, limit_label(d_lim), "Pack current unavailable.", d_lim, "current")
            not_evaluated(CHARGE_OVER_CURRENT, "Charge current", "PACK", pack_id, limit_label(c_lim), "Pack current unavailable.", c_lim, "current")
            not_evaluated(SMALL_CURRENT, "Small steady current", "PACK", pack_id, small_label, "Pack current unavailable.", None, "small_current")
        else:
            i = float(i)
            chg, dsg = charge_component_a(i), discharge_component_a(i)
            ds = level_for(d_lim, dsg, levels.get(DISCHARGE_OVER_CURRENT))
            cs = level_for(c_lim, chg, levels.get(CHARGE_OVER_CURRENT))
            add(AlertRuleResult(DISCHARGE_OVER_CURRENT, "Discharge current", ds, "PACK", pack_id, dsg, _fmt(dsg, "A", 2), limit_label(d_lim), prov,
                                "Discharge current is within limits." if ds == PASS else f"Discharge current is high ({ds.lower()}).",
                                self.bms_trip_label(d_lim), d_lim.key), d_lim.debounce)
            add(AlertRuleResult(CHARGE_OVER_CURRENT, "Charge current", cs, "PACK", pack_id, chg, _fmt(chg, "A", 2), limit_label(c_lim), prov,
                                "Charge current is within limits." if cs == PASS else f"Charge current is high ({cs.lower()}). The charger gives {settings.charger.current_a:g} A.",
                                self.bms_trip_label(c_lim), c_lim.key), c_lim.debounce)
            small = lo <= abs(i) < hi
            add(AlertRuleResult(SMALL_CURRENT, "Small steady current", INFO if small else PASS, "PACK", pack_id, abs(i), _fmt(abs(i), "A", 2),
                                small_label, prov,
                                "Small load or sensor offset? A steady current just above the dead-band." if small else "No small steady current.",
                                "", None), "small_current")

        # --- 7. BMS SOC
        soc_low, soc_full = t.soc_low_pct, t.soc_full_pct
        soc_label = limit_label(soc_low) + " · " + limit_label(soc_full)
        if not _ok(x.bms_soc):
            not_evaluated(BMS_SOC, "BMS SOC", "PACK", pack_id, soc_label, "No SOC from the DALY.", None)
        else:
            soc = float(x.bms_soc)
            prev = levels.get(BMS_SOC)
            st_low, st_full = level_for(soc_low, soc, prev), level_for(soc_full, soc, prev)
            st = worst(st_low, st_full)
            limit = soc_low if _RANK[st_low] >= _RANK[st_full] else soc_full
            why = ("BMS SOC is in the normal range." if st == PASS else
                   "Charge complete (BMS SOC 100 %)." if st == INFO else f"BMS SOC is low ({st.lower()}): recharge soon.")
            add(AlertRuleResult(BMS_SOC, "BMS SOC", st, "PACK", pack_id, soc, _fmt(soc, "%"), soc_label, prov, why, "", limit.key), limit.debounce)

        # --- 8. SoH and internal resistance: only trustworthy inputs
        h = x.health
        soh_lim = t.soh_pct
        trusted = _ok(h.soh_pct) and (h.soh_basis == "MEASURED" or (h.soh_basis == "ESTIMATE" and h.soh_confidence in a.soh_min_confidence))
        if not trusted:
            why = ("No SoH yet." if not _ok(h.soh_pct) else
                   f"The model estimate has {h.soh_confidence or 'no'} confidence; this rule needs a measured SoH or {' / '.join(a.soh_min_confidence)} confidence.")
            not_evaluated(SOH_LEVEL, "State of health", "PACK", pack_id, limit_label(soh_lim), why, soh_lim)
        else:
            soh = float(h.soh_pct)  # type: ignore[arg-type]
            st = level_for(soh_lim, soh, levels.get(SOH_LEVEL))
            basis = "measured" if h.soh_basis == "MEASURED" else f"model estimate, {h.soh_confidence} confidence"
            add(AlertRuleResult(SOH_LEVEL, "State of health", st, "PACK", pack_id, soh, f"{_fmt(soh, '%', 1)} ({basis})", limit_label(soh_lim),
                                "MEASURED" if h.soh_basis == "MEASURED" else "ESTIMATED" if prov != "SIMULATED" else prov,
                                "State of health is fine." if st == PASS else f"Capacity has faded ({st.lower()}).", "", soh_lim.key), soh_lim.debounce)
        ir_lim = t.ir_rise_pct
        if not _ok(h.ir_rel):
            not_evaluated(IR_RISE, "Internal resistance", "PACK", pack_id, limit_label(ir_lim), "No internal resistance from a load step yet.", ir_lim)
        else:
            rise = round((float(h.ir_rel) - 1.0) * 100.0, 2)  # type: ignore[arg-type]
            st = level_for(ir_lim, rise, levels.get(IR_RISE))
            add(AlertRuleResult(IR_RISE, "Internal resistance", st, "PACK", pack_id, rise, f"{rise:+.0f} % vs new", limit_label(ir_lim), "MEASURED",
                                "Internal resistance is close to new." if st == PASS else f"Internal resistance has grown ({st.lower()}).", "", ir_lim.key),
                ir_lim.debounce)

        # --- 9. BMS status: protection flags, MOSFETs, data age, ESP32 frames
        flag_label = f"any protection flag = critical · cell over-voltage at ≤ {_fmt(a.charge_end_max_cell_v, 'V')} = info (charge end)"
        if not x.bms_present:
            not_evaluated(BMS_PROTECTION, "BMS protection", "LINK", "DALY", flag_label, "No DALY frame in this packet.")
            not_evaluated(BMS_MOSFET, "BMS MOSFETs", "LINK", "DALY", "charge or discharge MOSFET off = warning", "No DALY frame in this packet.")
        else:
            flags = [f for f in (x.protection_flags or []) if f]
            top_cell = max((c[1] for c in cells), default=None)
            # the DALY ending a charge: only its cell over-voltage flags, highest cell not above the limit
            charge_end = (bool(flags) and all(f in a.charge_end_flags for f in flags)
                          and top_cell is not None and top_cell <= a.charge_end_max_cell_v + 1e-9)
            trip = self.bms_trip_label(t.cell_over_voltage_v)
            end_text = f"Charge ended by BMS (cell reached {trip})" if trip else "Charge ended by BMS (cell over-voltage)"
            st = INFO if charge_end else CRITICAL if flags else PASS
            why = (end_text if charge_end
                   else "The DALY reports a protection event: it has acted on its own limits." if flags
                   else "The DALY reports no protection event.")
            add(AlertRuleResult(BMS_PROTECTION, "BMS protection", st, "LINK", "DALY", float(len(flags)),
                                ", ".join(flags) if flags else "no protection flag",
                                flag_label,
                                prov, why, ""), "default")
            if x.chg_mos is None or x.dsg_mos is None:
                not_evaluated(BMS_MOSFET, "BMS MOSFETs", "LINK", "DALY", "charge or discharge MOSFET off = warning", "The DALY did not report its MOSFET states.")
            else:
                off = [n for n, on in (("charge", x.chg_mos), ("discharge", x.dsg_mos)) if not on]
                reason = ", ".join(flags) if flags else (f"fault code {x.fault_code}" if x.fault_code else "reason not reported")
                ended = charge_end and off == ["charge"]  # the charge MOSFET opening is how the DALY ends a charge
                why = (f"The DALY switched charge off to end the charge ({reason})." if ended
                       else f"The DALY has switched {' and '.join(off)} off ({reason})." if off else "Both MOSFETs are on.")
                add(AlertRuleResult(BMS_MOSFET, "BMS MOSFETs", INFO if ended else WARNING if off else PASS, "LINK", "DALY", float(len(off)),
                                    f"{' and '.join(off)} off · {reason}" if off else "charge and discharge on",
                                    "charge or discharge MOSFET off = warning", prov, why, ""), "default")

        pi_lim, bms_lim = t.esp32_frame_age_s, t.bms_frame_age_s
        if x.stream_age_s is None:
            add(AlertRuleResult(PI_LINK, "ESP32 frames", WARNING, "LINK", "ESP32-PI", None, "no frame received", limit_label(pi_lim), prov,
                                "No telemetry frame has arrived yet.", "", pi_lim.key), "links")
        else:
            st = level_for(pi_lim, x.stream_age_s, None)
            add(AlertRuleResult(PI_LINK, "ESP32 frames", st, "LINK", "ESP32-PI", x.stream_age_s, f"last frame {_fmt(x.stream_age_s, 's', 1)} ago",
                                limit_label(pi_lim), prov,
                                "Telemetry frames are arriving." if st == PASS else "No telemetry frames are arriving. The ESP32 buffers meanwhile.",
                                "", pi_lim.key), "links")
        if not x.stream_up or x.stream_age_s is None:
            not_evaluated(BMS_LINK, "BMS data", "LINK", "DALY", limit_label(bms_lim), "No telemetry stream to carry BMS frames.", bms_lim, "links")
        elif x.bms_age_s is None:
            add(AlertRuleResult(BMS_LINK, "BMS data", WARNING, "LINK", "DALY", None, "no DALY frame received", limit_label(bms_lim), prov,
                                "The DALY BMS is not sending frames. Its own protection keeps working.", "", bms_lim.key), "links")
        else:
            st = level_for(bms_lim, x.bms_age_s, None)
            add(AlertRuleResult(BMS_LINK, "BMS data", st, "LINK", "DALY", x.bms_age_s, f"last DALY frame {_fmt(x.bms_age_s, 's', 1)} ago",
                                limit_label(bms_lim), prov,
                                "DALY frames are arriving." if st == PASS else "The DALY BMS is not sending frames. Its own protection keeps working.",
                                "", bms_lim.key), "links")

        # --- 10. vibration against the learned resting baseline
        vib_minutes, vib_current = list(state.vib_minutes), state.vib_current
        if new_sample:
            minute = int(math.floor(now_s / 60.0))
            if vib_current is not None and vib_current[0] != minute:
                if vib_current[1]:
                    vib_minutes.append((vib_current[0], float(median(vib_current[1]))))
                vib_current = None
            if _ok(x.vib_rms_g) and pstate == REST and x.stream_up:
                values = vib_current[1] if vib_current is not None else ()
                vib_current = (minute, values + (float(x.vib_rms_g),))  # type: ignore[arg-type]
            horizon = minute - int(a.vibration_baseline_window_h * 60)
            vib_minutes = [m for m in vib_minutes if m[0] > horizon]
        next_partial = replace(state, vib_minutes=tuple(vib_minutes), vib_current=vib_current)
        min_minutes = int(round(a.vibration_baseline_min_h * 60))
        baseline, have = vibration_baseline(next_partial, min_minutes)
        vlim = t.vibration_ratio
        vlabel = limit_label(vlim, "RMS / resting baseline")
        if not _ok(x.vib_rms_g):
            not_evaluated(VIBRATION, "Vibration", "SENSOR", "MPU6050", vlabel, "No vibration reading.", vlim, "vibration")
        elif baseline is None:
            not_evaluated(VIBRATION, "Vibration", "SENSOR", "MPU6050", vlabel,
                          f"Learning baseline: {have} of {min_minutes} min of resting data.", vlim, "vibration")
        elif baseline <= 0:
            not_evaluated(VIBRATION, "Vibration", "SENSOR", "MPU6050", vlabel, "The resting baseline is 0 g.", vlim, "vibration")
        else:
            ratio = round(float(x.vib_rms_g) / baseline, 3)  # type: ignore[arg-type]
            st = level_for(vlim, ratio, levels.get(VIBRATION))
            add(AlertRuleResult(VIBRATION, "Vibration", st, "SENSOR", "MPU6050", ratio,
                                f"{_fmt(x.vib_rms_g, 'g', 3)} RMS · {ratio:.1f}× baseline {baseline:.3f} g", vlabel, prov,
                                "Vibration is at its usual level." if st == PASS else "Vibration is well above its usual resting level: check the mounting.",
                                "", vlim.key), vlim.debounce)

        # --- sensor fault: a channel that should report but has no value
        sf_label = "no response or out of range"
        if not x.stream_up or x.source is None:
            not_evaluated(SENSOR_FAULT, "Sensor fault", "SENSOR", "ALL", sf_label, "No telemetry stream.")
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
            if self.hw.sensor_fitted("MPU6050") and any(v is None for v in x.accel):
                missing.append("MPU6050")
            add(AlertRuleResult(SENSOR_FAULT, "Sensor fault", WARNING if missing else PASS, "SENSOR", missing[0] if missing else "ALL",
                                float(len(missing)), f"not reporting: {', '.join(missing)}" if missing else "all sensors reporting", sf_label, prov,
                                "One or more sensors have no reading. Rules that need them are not evaluated."
                                if missing else "Every sensor in the stream has a reading.", ""), "default")

        # --- debounce: a higher level shows only after it held for its time; lower shows at once
        new_levels: Dict[str, str] = dict(state.levels)
        new_pending: Dict[str, Dict[str, float]] = {}
        for r in out:
            kind = kinds.get(r.id, "default")
            delay = a.small_current_hold_s if kind == "small_current" else self.debounce_s(kind)
            shown = state.levels.get(r.id, PASS)
            if r.state == NOT_EVALUATED:
                continue  # keep the level for hysteresis; a gap restarts any pending raise
            cand = r.state
            if _RANK[cand] <= _RANK[shown] or delay <= 0:
                new_levels[r.id] = cand
                continue
            pend = {lv: since for lv, since in (state.pending.get(r.id) or {}).items() if _RANK[shown] < _RANK[lv] <= _RANK[cand]}
            for lv in _RAISED:
                if _RANK[shown] < _RANK[lv] <= _RANK[cand]:
                    pend.setdefault(lv, now_s)
            due = [lv for lv in pend if now_s - pend[lv] >= delay - 1e-9]
            level = max(due, key=lambda lv: _RANK[lv]) if due else shown
            pend = {lv: since for lv, since in pend.items() if _RANK[lv] > _RANK[level]}
            if pend:
                new_pending[r.id] = pend
                top = max(pend, key=lambda lv: _RANK[lv])
                left = max(0.0, delay - (now_s - pend[top]))
                r.pending_label = f"{top.lower()} in {math.ceil(left - 1e-9):.0f} s"
            new_levels[r.id] = level
            r.state = level
            if level == PASS:
                r.explanation = f"Waiting {delay:g} s before raising: {r.explanation}"
        next_state = replace(next_partial, levels=new_levels, pending=new_pending, temps=tuple(temps), last_charge_s=last_charge)
        return out, next_state


class AlertRuleTracker:
    """Keeps the rule state per device and reports transitions."""

    def __init__(self, engine: AlertRuleEngine) -> None:
        self.engine = engine
        self._state: Dict[str, RuleState] = {}
        self._shown: Dict[str, Dict[str, str]] = {}
        self._seed = RuleState()
        self.latest: List[AlertRuleResult] = []

    def seed_vibration(self, minutes: Sequence[Tuple[int, float]]) -> None:
        """Starts every device's baseline from stored resting minutes (after a restart)."""
        self._seed = replace(self._seed, vib_minutes=tuple(minutes))
        for device, st in list(self._state.items()):
            if not st.vib_minutes:
                self._state[device] = replace(st, vib_minutes=tuple(minutes))

    def preview(self, device_id: str, x: RuleInputs, now_s: float, *, new_sample: bool = True
                ) -> Tuple[List[AlertRuleResult], List[AlertRuleResult], RuleState]:
        """Evaluates against the stored state without changing it.
        Returns (all results, rules that started firing or changed level, the next state)."""
        prev = self._shown.get(device_id, {})
        results, nxt = self.engine.evaluate(x, self._state.get(device_id, self._seed), now_s, new_sample=new_sample)
        started = [r for r in results if r.state in (WARNING, CRITICAL) and prev.get(r.id) != r.state]
        return results, started, nxt

    def commit(self, device_id: str, results: List[AlertRuleResult], state: RuleState) -> None:
        """Keeps these results and this state (after the packet was stored)."""
        self._state[device_id] = state
        self._shown[device_id] = {r.id: r.state for r in results}
        self.latest = results

    def firing(self, device_id: Optional[str] = None) -> Dict[str, str]:
        """rule id -> WARNING / CRITICAL for rules currently firing."""
        source = self._shown.get(device_id, {}) if device_id else {k: v for d in self._shown.values() for k, v in d.items()}
        return {k: v for k, v in source.items() if v in (WARNING, CRITICAL)}

    def reset(self) -> None:
        self._state.clear()
        self._shown.clear()
        self.latest = []
