/**
 * Alert rules on simulated data (DEMO). The backend runs the very same rules in HARDWARE
 * (backend/app/diagnostics/alert_rules.py): same ids, levels, comparisons, hysteresis and
 * debounce, checked against the same cases (shared/alert_rule_cases.json).
 *
 * Goal: warn BEFORE the DALY's own protection trips, without false alarms.
 *
 * - Every limit comes from shared/hardware.json: `thresholds` (levels info / warning /
 *   critical, each with its own comparison, a clear margin and the `bms_protection` setting it
 *   sits under) and `alerts` (debounce times, state and window parameters).
 * - State-aware: charging when the pack current is below -stateDeadBandA, discharging above
 *   +stateDeadBandA, otherwise the DALY's own state, otherwise rest.
 * - Charge-aware: reaching the charger's normal end of charge is not a fault. The charging cell /
 *   pack over-voltage limits sit above the DALY trip and the charger's CV and stay in force for
 *   postChargeSettleS after the state leaves CHARGE while the cells relax; the at-rest imbalance
 *   rule is skipped then. A DALY report made only of its cell over-voltage flags while the
 *   highest cell is at or below chargeEndMaxCellV is the BMS ending a charge: INFO.
 * - Debounce: a condition must hold for its debounce time (5 s; current and temperature 10 s;
 *   links 0 s) before it raises a level. It drops at once.
 * - Hysteresis: a raised level stays until the value is back past that level's limit by the
 *   threshold's clear margin.
 * - Missing inputs give NOT_EVALUATED, never PASS.
 * - Monitoring alerts only: the DALY BMS is the only protection authority.
 *
 * `runRules` is pure: it returns the results and the next memory (levels shown, pending
 * raises, the temperature history, the vibration baseline). `evaluateRules` is a one-off
 * judgement without debounce (the level the inputs reach once held), for summaries and tests.
 */
import {
  AlertLevel,
  CompareOp,
  HardwareConfig,
  ProbeSpec,
  ThresholdLevels,
  isPackProbe,
  measurementSources,
  sensorFitted,
} from '../config/hardware';
import { fmt, isValidNumber } from '../lib/format';
import { chargeComponentA, dischargeComponentA, isCharging, isDischarging } from '../lib/currentDirection';
import type { Provenance, TelemetrySnapshot } from '../types/measurement';

export type RuleState = 'PASS' | 'INFO' | 'WARNING' | 'CRITICAL' | 'NOT_EVALUATED';
export type RuleTargetKind = 'GROUP' | 'PROBE' | 'PACK' | 'LINK' | 'SENSOR';
export type PackState = 'CHARGE' | 'DISCHARGE' | 'REST';

export interface RuleResult {
  id: string;
  name: string;
  state: RuleState;
  /** What the rule looks at, e.g. "S3" or "T1". */
  target: { kind: RuleTargetKind; id: string };
  observed: number | null;
  observedLabel: string;
  thresholdLabel: string;
  /** Provenance of the input the rule was evaluated on. */
  provenance: Provenance;
  explanation: string;
  /** The DALY setting this rule warns ahead of ("3.65 V"); "" when the BMS has none for it. */
  bmsTripLabel: string;
  /** The hardware.json threshold that applied (state-dependent); null for rules without one. */
  limitKey: string | null;
  /** Pack state the limits were chosen for (null when the rule is not state-aware). */
  packState: PackState | null;
  /** A raise waiting for its debounce: "warning in 3 s", else "". */
  pendingLabel: string;
}

/** Slow inputs from the stored history (HARDWARE: the backend has them; DEMO: none). */
export interface RuleHealth {
  sohPct: number | null;
  /** MEASURED (capacity label) or ESTIMATE (model). */
  sohBasis: 'MEASURED' | 'ESTIMATE' | null;
  sohConfidence: string | null;
  /** Latest internal resistance / resistance when new. */
  irRel: number | null;
}

/** Everything the rules remember between evaluations. Times are dashboard-clock ms. */
export interface RuleMemory {
  levels: Record<string, RuleState>;
  pending: Record<string, Partial<Record<AlertLevel, number>>>;
  /** [t, hottest pack probe] for the rate-of-rise rule. */
  temps: [number, number][];
  /** [minute, median resting RMS] for the vibration baseline. */
  vibMinutes: [number, number][];
  /** The minute being filled: [minute, RMS values]. */
  vibCurrent: [number, number[]] | null;
  /** Last time the pack state was CHARGE (post-charge settle window); absent = never. */
  lastChargeMs?: number | null;
}

export const EMPTY_RULE_MEMORY: RuleMemory = { levels: {}, pending: {}, temps: [], vibMinutes: [], vibCurrent: null, lastChargeMs: null };

export interface RuleContext {
  /** Dashboard clock (ms): link ages, debounce and windows. */
  nowMs: number;
  /** What the rules remember (omit for a fresh start). */
  memory?: RuleMemory;
  health?: RuleHealth;
  /** False re-judges the last snapshot (link ages, debounce) without adding it to the histories. */
  newSample?: boolean;
}

/** What the rules look at, independent of the snapshot format (the backend's RuleInputs). */
interface RuleInputs {
  provenance: Provenance;
  hasPacket: boolean;
  packVoltage: number | null;
  packCurrent: number | null;
  groups: (number | null)[];
  bmsCells: (number | null)[];
  /** Probe id -> value. */
  temps: Record<string, number | null>;
  accel: [number | null, number | null, number | null];
  streamAgeS: number | null;
  streamUp: boolean;
  bmsAgeS: number | null;
  bmsPresent: boolean;
  bmsSoc: number | null;
  bmsState: string | null;
  chgMos: boolean | null;
  dsgMos: boolean | null;
  protectionFlags: string[] | null;
  faultCode: number | null;
  vibRmsG: number | null;
  health: RuleHealth;
}

const NO_HEALTH: RuleHealth = { sohPct: null, sohBasis: null, sohConfidence: null, irRel: null };
const RANK: Record<RuleState, number> = { NOT_EVALUATED: 0, PASS: 1, INFO: 2, WARNING: 3, CRITICAL: 4 };
const LEVELS: AlertLevel[] = ['INFO', 'WARNING', 'CRITICAL'];
const STATE_WORD: Record<PackState, string> = { CHARGE: 'charging', DISCHARGE: 'discharging', REST: 'at rest' };

export const TEMP_PACK = 'TEMP_PACK';
export const TEMP_PACK_NAME = 'Pack temperature (BMS probes)';

const UNIT_LABEL: Record<string, string> = { C: '°C', 'C/min': '°C/min', x: '×' };
const DECIMALS: Record<string, number> = { V: 2, mV: 0, A: 1, C: 0, 'C/min': 1, '%': 0, s: 0, x: 1 };
const OP_LABEL: Record<CompareOp, string> = { '>': '>', '>=': '≥', '<': '<', '<=': '≤' };

const ok = (v: unknown): v is number => isValidNumber(v);
const unitLabel = (unit: string): string => UNIT_LABEL[unit] ?? unit;

function fmtU(value: number | null | undefined, unit: string, decimals?: number): string {
  return fmt(value ?? null, unitLabel(unit), decimals ?? DECIMALS[unit] ?? 2);
}

const rank = (s: RuleState): number => RANK[s];

function valueOf(l: ThresholdLevels, lv: AlertLevel): number | null {
  return lv === 'INFO' ? l.info : lv === 'WARNING' ? l.warning : l.critical;
}

/** Defined levels, mildest first. */
export function levelsOf(l: ThresholdLevels): AlertLevel[] {
  return LEVELS.filter((lv) => valueOf(l, lv) !== null && l.ops[lv]);
}

function reached(l: ThresholdLevels, value: number, lv: AlertLevel): boolean {
  const limit = valueOf(l, lv);
  const op = l.ops[lv];
  if (limit === null || !op) return false;
  if (op === '>') return value > limit;
  if (op === '>=') return value >= limit;
  if (op === '<') return value < limit;
  return value <= limit;
}

/** True while a raised level must stay: the value is not yet back past the limit by the clear margin. */
function holds(l: ThresholdLevels, value: number, lv: AlertLevel): boolean {
  const limit = valueOf(l, lv);
  const op = l.ops[lv];
  if (limit === null || !op) return false;
  return op.startsWith('>') ? value >= limit - l.clearMargin : value <= limit + l.clearMargin;
}

/** The worst level the value reaches, else null. */
export function classify(l: ThresholdLevels, value: number): AlertLevel | null {
  const lvls = levelsOf(l);
  for (let k = lvls.length - 1; k >= 0; k -= 1) if (reached(l, value, lvls[k])) return lvls[k];
  return null;
}

/**
 * The level the value reaches, with hysteresis: a raised level (prev) stays while the value is
 * not yet back past that level's limit by the clear margin; it steps down level by level.
 */
export function levelFor(l: ThresholdLevels, value: number, prev: RuleState | undefined): RuleState {
  const raw: RuleState = classify(l, value) ?? 'PASS';
  if ((prev === 'INFO' || prev === 'WARNING' || prev === 'CRITICAL') && rank(prev) > rank(raw)) {
    const lvls = levelsOf(l);
    for (let k = lvls.length - 1; k >= 0; k -= 1) {
      const lv = lvls[k];
      if (rank(raw) < rank(lv) && rank(lv) <= rank(prev) && holds(l, value, lv)) return lv;
    }
  }
  return raw;
}

/** "warning ≥ 3.60 V · critical ≥ 3.62 V" (optionally "charging: …"). */
export function limitLabel(l: ThresholdLevels, prefix = ''): string {
  const text = levelsOf(l)
    .map((lv) => `${lv.toLowerCase()} ${OP_LABEL[l.ops[lv] as CompareOp]} ${fmtU(valueOf(l, lv), l.unit)}`)
    .join(' · ');
  return prefix ? `${prefix}: ${text}` : text;
}

function worst(...states: RuleState[]): RuleState {
  return states.reduce((a, b) => (rank(b) > rank(a) ? b : a));
}

/** Charging / discharging from the sign of the canonical current (+ = charge) outside the dead-band, else the DALY's state, else rest. */
export function packStateOf(current: number | null, bmsState: string | null, deadBand: number): PackState {
  if (ok(current)) {
    if (isCharging(current, deadBand)) return 'CHARGE';
    if (isDischarging(current, deadBand)) return 'DISCHARGE';
  }
  if (bmsState === 'CHARGE' || bmsState === 'DISCHARGE') return bmsState;
  return 'REST';
}

function median(values: number[]): number {
  const v = [...values].sort((a, b) => a - b);
  const mid = Math.floor(v.length / 2);
  return v.length % 2 ? v[mid] : (v[mid - 1] + v[mid]) / 2;
}

const round = (value: number, decimals: number): number => {
  const f = 10 ** decimals;
  return Math.round(value * f) / f;
};

/** Median of the per-minute resting RMS medians, and how many minutes it has. */
export function vibrationBaseline(memory: RuleMemory, minMinutes: number): { baseline: number | null; minutes: number } {
  const n = memory.vibMinutes.length;
  if (n < minMinutes) return { baseline: null, minutes: n };
  return { baseline: median(memory.vibMinutes.map(([, v]) => v)), minutes: n };
}

/** Rule name of a probe outside the pack (the backend's probe_rule_name gives the same text). */
export function probeRuleName(probe: ProbeSpec): string {
  if (probe.role === 'LOAD_HEATSINK') return `Heatsink temperature (${probe.id})`;
  return `${probe.label} temperature (${probe.id})`;
}

/** The rules' view of a snapshot (the backend's rule_inputs_for). */
function inputsOf(s: TelemetrySnapshot, hw: HardwareConfig, nowMs: number, health: RuleHealth): RuleInputs {
  const streamAgeS = s.receivedAt === null ? null : (nowMs - s.receivedAt) / 1000;
  const bmsAgeS = s.bms.lastFrameAt === null ? null : (nowMs - s.bms.lastFrameAt) / 1000;
  const hasPacket = s.receivedAt !== null && s.provenance !== 'UNAVAILABLE';
  const streamUp = hasPacket && streamAgeS !== null && streamAgeS <= hw.timeouts.piLinkLostMs / 1000;
  const provenance: Provenance = hasPacket ? s.provenance : 'UNAVAILABLE';
  const empty: RuleInputs = {
    provenance, hasPacket, packVoltage: null, packCurrent: null, groups: [], bmsCells: [], temps: {},
    accel: [null, null, null], streamAgeS: hasPacket ? streamAgeS : null, streamUp: false, bmsAgeS: hasPacket ? bmsAgeS : null,
    bmsPresent: false, bmsSoc: null, bmsState: null, chgMos: null, dsgMos: null, protectionFlags: null, faultCode: null,
    vibRmsG: null, health,
  };
  // Link lost: the last snapshot is history, not a reading. Only the link rules are judged.
  if (!streamUp) return empty;
  const bmsPresent = s.bms.protectionFlags !== null;
  const temps: Record<string, number | null> = {};
  hw.probes.forEach((p, idx) => {
    const v = s.temperatures[idx]?.value;
    temps[p.id] = ok(v) ? v : null;
  });
  const num = (v: unknown): number | null => (ok(v) ? v : null);
  return {
    ...empty,
    packVoltage: num(s.packVoltage.value),
    packCurrent: num(s.packCurrent.value),
    groups: s.groupVoltages.map((g) => num(g.value)),
    bmsCells: s.bms.cellVoltages.map((c) => num(c.value)),
    temps,
    accel: [num(s.accel.x.value), num(s.accel.y.value), num(s.accel.z.value)],
    streamUp: true,
    bmsPresent,
    bmsSoc: bmsPresent ? num(s.bms.soc.value) : null,
    bmsState: bmsPresent ? s.bms.state.value : null,
    chgMos: bmsPresent ? s.bms.chargeMosOn.value : null,
    dsgMos: bmsPresent ? s.bms.dischargeMosOn.value : null,
    protectionFlags: bmsPresent ? s.bms.protectionFlags : null,
    faultCode: bmsPresent ? s.bms.faultCode : null,
    vibRmsG: num(s.vibrationRmsG.value),
  };
}

interface Options {
  debounce: boolean;
  newSample: boolean;
}

function evaluate(
  x: RuleInputs,
  hw: HardwareConfig,
  memory: RuleMemory,
  nowMs: number,
  opts: Options
): { results: RuleResult[]; memory: RuleMemory } {
  const t = hw.thresholds;
  const a = hw.alerts;
  const packId = hw.pack.id;
  const prov = x.provenance;
  const levels = memory.levels;
  const out: RuleResult[] = [];
  const kinds: Record<string, string> = {};
  const tripLabel = (l: ThresholdLevels | null): string => {
    if (!l || !l.bmsTrip) return '';
    const v = hw.bmsProtection.values[l.bmsTrip];
    return ok(v) ? fmtU(v, l.unit) : '';
  };
  const add = (r: Omit<RuleResult, 'pendingLabel' | 'bmsTripLabel' | 'limitKey' | 'packState'> & Partial<RuleResult>, kind: string): void => {
    out.push({ bmsTripLabel: '', limitKey: null, packState: null, pendingLabel: '', ...r });
    kinds[r.id] = kind;
  };
  const notEvaluated = (
    id: string, name: string, kind: RuleTargetKind, target: string, label: string, why: string,
    limit: ThresholdLevels | null = null, debounce = 'default'
  ): void => {
    add({
      id, name, state: 'NOT_EVALUATED', target: { kind, id: target }, observed: null, observedLabel: fmt(null),
      thresholdLabel: label, provenance: 'UNAVAILABLE', explanation: why, bmsTripLabel: tripLabel(limit), limitKey: limit ? limit.key : null,
    }, debounce);
  };

  const pstate = packStateOf(x.packCurrent, x.bmsState, a.stateDeadBandA);
  const charging = pstate === 'CHARGE';
  let lastChargeMs = memory.lastChargeMs ?? null;
  if (charging && opts.newSample) lastChargeMs = nowMs;
  // post-charge settle window: the charging over-voltage limits stay while the cells relax
  const settling = !charging && lastChargeMs !== null && nowMs - lastChargeMs >= 0 && nowMs - lastChargeMs <= a.postChargeSettleS * 1000;
  const chargeLimits = charging || settling;
  const word = settling ? 'settling after a charge' : STATE_WORD[pstate];
  const settleMin = `${+(a.postChargeSettleS / 60).toPrecision(6)}`;
  const chargerV = `${+hw.charger.voltageV.toPrecision(6)}`;
  const sources = measurementSources(hw);

  // every valid group reading from both lists: the group voltages (ADS1115 taps when fitted,
  // otherwise the DALY's own cell voltages) and the DALY block
  const groupLabel = sources.groups === 'ADS1115' ? 'ADS1115 tap' : 'DALY';
  const cells: { gid: string; value: number; src: string }[] = [];
  ([[groupLabel, x.groups], ['DALY', x.bmsCells]] as [string, (number | null)[]][]).forEach(([label, values]) => {
    values.forEach((v, i) => {
      if (ok(v)) cells.push({ gid: `S${i + 1}`, value: v, src: label });
    });
  });

  // --- 1. cell high (charge-aware) and 2. cell low
  const high = chargeLimits ? t.cellOverVoltageChargingV : t.cellOverVoltageV;
  const highPrefix = charging ? 'charging' : settling ? `after charge (${settleMin} min)` : 'rest or discharge';
  const cellTrip = tripLabel(t.cellOverVoltageV) || 'its';
  const cellRules: [string, string, ThresholdLevels, boolean, string][] = [
    ['CELL_OVER_VOLTAGE', 'Cell high', high, true, highPrefix],
    ['CELL_UNDER_VOLTAGE', 'Cell low', t.cellUnderVoltageV, false, ''],
  ];
  for (const [id, name, limit, pickMax, prefix] of cellRules) {
    const label = limitLabel(limit, prefix);
    if (!cells.length) {
      notEvaluated(id, name, 'PACK', packId, label, 'No cell-group voltage available.', limit);
      continue;
    }
    const pick = cells.reduce((acc, c) => ((pickMax ? c.value > acc.value : c.value < acc.value) ? c : acc));
    const st = levelFor(limit, pick.value, levels[id]);
    let why: string;
    if (st === 'PASS') why = 'All cell-group voltages are within limits.';
    else if (st === 'INFO' && id === 'CELL_OVER_VOLTAGE') why = `Top of charge / balancing: ${pick.gid} at ${fmtU(pick.value, 'V', 3)} ${charging ? 'while charging' : word}.`;
    else if (id === 'CELL_OVER_VOLTAGE' && chargeLimits) {
      why = st === 'WARNING' ? `${pick.gid} is above the DALY's ${cellTrip} trip: the BMS is slow to cut off.`
        : `${pick.gid} is well above the DALY's ${cellTrip} trip: the BMS did not cut off.`;
    }
    else why = `${pick.gid} is ${pickMax ? 'high' : 'low'} (${st.toLowerCase()}, ${word}). The DALY BMS remains the only protection authority.`;
    add({
      id, name, state: st, target: { kind: 'GROUP', id: pick.gid }, observed: pick.value,
      observedLabel: `${fmtU(pick.value, 'V', 3)} on ${pick.gid} (${pick.src})`, thresholdLabel: label, provenance: prov,
      explanation: why, bmsTripLabel: tripLabel(limit), limitKey: limit.key, packState: id === 'CELL_OVER_VOLTAGE' ? pstate : null,
    }, limit.debounce);
  }

  // --- 3. pack high (charge-aware) and pack low
  const phigh = chargeLimits ? t.packOverVoltageChargingV : t.packOverVoltageV;
  const packRules: [string, string, ThresholdLevels, string][] = [
    ['PACK_OVER_VOLTAGE', 'Pack high', phigh, highPrefix],
    ['PACK_UNDER_VOLTAGE', 'Pack low', t.packUnderVoltageV, ''],
  ];
  for (const [id, name, limit, prefix] of packRules) {
    const label = limitLabel(limit, prefix);
    const v = x.packVoltage;
    if (!ok(v)) {
      notEvaluated(id, name, 'PACK', packId, label, 'Pack voltage unavailable.', limit);
      continue;
    }
    const st = levelFor(limit, v, levels[id]);
    const side = id === 'PACK_OVER_VOLTAGE' ? 'high' : 'low';
    let why: string;
    if (st === 'PASS') why = 'Pack voltage is within limits.';
    else if (id === 'PACK_OVER_VOLTAGE' && chargeLimits) {
      why = st === 'INFO' ? `Top of charge: the charger holds ${chargerV} V (${word}).`
        : st === 'WARNING' ? `Pack voltage is above the charger's ${chargerV} V setting.`
        : `The charger has gone above its ${chargerV} V setting.`;
    } else why = `Pack voltage is ${side} (${st.toLowerCase()}, ${word}).`;
    add({
      id, name, state: st, target: { kind: 'PACK', id: packId }, observed: v, observedLabel: fmtU(v, 'V'), thresholdLabel: label,
      provenance: prov, explanation: why,
      bmsTripLabel: tripLabel(limit), limitKey: limit.key, packState: id === 'PACK_OVER_VOLTAGE' ? pstate : null,
    }, limit.debounce);
  }

  // --- 4. imbalance: max - min of the group voltages (else the DALY cells), limits by current
  {
    const atRest = !ok(x.packCurrent) || Math.abs(x.packCurrent) < a.restCurrentA;
    const limit = atRest ? t.cellImbalanceMv : t.cellImbalanceLoadMv;
    const label = limitLabel(limit, atRest ? `at rest (|I| < ${a.restCurrentA} A)` : 'with current');
    let src: number[] | null = null;
    for (const values of [x.groups, x.bmsCells]) {
      if (values.length >= hw.pack.seriesCount && values.every(ok)) {
        src = values as number[];
        break;
      }
    }
    if (!src) {
      notEvaluated('CELL_IMBALANCE', 'Cell imbalance', 'PACK', packId, label, 'Needs every series-group voltage.', limit);
    } else if (atRest && chargeLimits) {
      // cells spread out at the top of charge and while they relax: not a resting imbalance
      notEvaluated('CELL_IMBALANCE', 'Cell imbalance', 'PACK', packId, label,
        settling ? `Settling after a charge: the resting imbalance is judged ${settleMin} min after the charge ends.`
          : 'End of charge: the resting imbalance is not judged at the top of charge.', limit);
    } else {
      const lo = Math.min(...src);
      const mv = Math.round((Math.max(...src) - lo) * 1000);
      const st = levelFor(limit, mv, levels.CELL_IMBALANCE);
      const low = src.indexOf(lo);
      add({
        id: 'CELL_IMBALANCE', name: 'Cell imbalance', state: st, target: { kind: 'GROUP', id: `S${low + 1}` }, observed: mv,
        observedLabel: `${fmtU(mv, 'mV')} max − min`, thresholdLabel: label, provenance: prov,
        explanation: st === 'PASS' ? 'Series-group voltages are balanced.'
          : `Series-group voltages differ (${st.toLowerCase()}, ${atRest ? 'at rest' : 'with current'}); S${low + 1} is lowest.`,
        bmsTripLabel: tripLabel(limit), limitKey: limit.key, packState: atRest ? 'REST' : pstate,
      }, limit.debounce);
    }
  }

  // --- 5. temperatures: hottest / coldest pack probe, spread, rate of rise
  const packProbes = hw.probes.filter(isPackProbe);
  const readings = packProbes.filter((p) => ok(x.temps[p.id])).map((p) => ({ id: p.id, value: x.temps[p.id] as number }));
  const hot = readings.length ? readings.reduce((acc, r) => (r.value > acc.value ? r : acc)) : null;
  const cold = readings.length ? readings.reduce((acc, r) => (r.value < acc.value ? r : acc)) : null;
  if (packProbes.length) {
    const hotLimit = charging ? t.chargeOverTemperatureC : t.cellOverTemperatureC;
    const coldLimit = t.chargeUnderTemperatureC;
    const label = charging ? `${limitLabel(hotLimit, 'charging')} · ${limitLabel(coldLimit)}` : limitLabel(hotLimit, 'rest or discharge');
    const first = packProbes[0].id;
    if (!hot || !cold) {
      notEvaluated(TEMP_PACK, TEMP_PACK_NAME, 'PROBE', first, label, 'No BMS probe has a reading.', hotLimit, 'temperature');
    } else {
      const prev = levels[TEMP_PACK];
      const stHot = levelFor(hotLimit, hot.value, prev);
      const stCold: RuleState = charging ? levelFor(coldLimit, cold.value, prev) : 'PASS';
      const coldDecides = rank(stCold) > rank(stHot);
      const st = worst(stHot, stCold);
      const pick = coldDecides ? cold : hot;
      const limit = coldDecides ? coldLimit : hotLimit;
      add({
        id: TEMP_PACK, name: TEMP_PACK_NAME, state: st, target: { kind: 'PROBE', id: pick.id }, observed: pick.value,
        observedLabel: `hottest ${fmtU(hot.value, 'C', 1)} on ${hot.id} · coldest ${fmtU(cold.value, 'C', 1)} on ${cold.id}`,
        thresholdLabel: label, provenance: prov,
        explanation: st === 'PASS' ? 'Every BMS probe is within its limits.'
          : `BMS probe ${pick.id} is too ${coldDecides ? 'cold' : 'hot'} (${st.toLowerCase()}, ${word}). Probe locations are not mapped.`,
        bmsTripLabel: tripLabel(limit), limitKey: limit.key, packState: pstate,
      }, 'temperature');
    }

    const sl = t.temperatureSpreadC;
    if (!hot || !cold || readings.length < 2) {
      notEvaluated('TEMP_SPREAD', 'Probe spread', 'PROBE', first, limitLabel(sl), 'Needs at least two BMS probe readings.', sl, 'temperature');
    } else {
      const spread = round(hot.value - cold.value, 3);
      const st = levelFor(sl, spread, levels.TEMP_SPREAD);
      add({
        id: 'TEMP_SPREAD', name: 'Probe spread', state: st, target: { kind: 'PROBE', id: hot.id }, observed: spread,
        observedLabel: `${fmtU(spread, 'C', 1)} (${hot.id} − ${cold.id})`, thresholdLabel: limitLabel(sl), provenance: prov,
        explanation: st === 'PASS' ? 'The BMS probes agree.' : 'One part of the pack is warmer than the rest: check airflow and load spread.',
        limitKey: sl.key,
      }, 'temperature');
    }
  }

  // rate of rise of the hottest probe over the window (needs the window's worth of history)
  const windowMs = a.temperatureRiseWindowS * 1000;
  let temps = [...memory.temps];
  if (opts.newSample && hot) temps.push([nowMs, hot.value]);
  temps = temps.filter(([at]) => at <= nowMs);
  const older = temps.filter(([at]) => at <= nowMs - windowMs);
  const keepFrom = older.length ? older[older.length - 1][0] : temps.length ? temps[0][0] : nowMs;
  temps = temps.filter(([at]) => at >= keepFrom);
  if (packProbes.length) {
    const rl = t.temperatureRiseCPerMin;
    const windowMin = a.temperatureRiseWindowS / 60;
    const label = limitLabel(rl, `over ${windowMin} min`);
    const ref = older.length ? older[older.length - 1] : null;
    if (!hot || !ref || nowMs - ref[0] > windowMs + 60000) {
      notEvaluated('TEMP_RISE', 'Temperature rise', 'PROBE', hot ? hot.id : packProbes[0].id, label,
        `Needs ${windowMin} min of probe readings.`, rl, 'temperature');
    } else {
      const rate = round((hot.value - ref[1]) / ((nowMs - ref[0]) / 60000), 3);
      const st = levelFor(rl, rate, levels.TEMP_RISE);
      add({
        id: 'TEMP_RISE', name: 'Temperature rise', state: st, target: { kind: 'PROBE', id: hot.id }, observed: rate,
        observedLabel: fmtU(rate, 'C/min', 2), thresholdLabel: label, provenance: prov,
        explanation: st === 'PASS' ? 'The pack temperature is steady.' : 'The hottest probe is rising fast: check the load and the airflow.',
        limitKey: rl.key,
      }, 'temperature');
    }
  }

  // other probes with a known place (heatsink, ambient) keep their own limits
  for (const probe of hw.probes) {
    if (isPackProbe(probe)) continue;
    const limit = t[probe.threshold];
    const id = `TEMP_${probe.id}`;
    const name = probeRuleName(probe);
    const label = limitLabel(limit);
    const v = x.temps[probe.id];
    if (!ok(v)) {
      notEvaluated(id, name, 'PROBE', probe.id, label, `${probe.id} has no reading.`, limit, 'temperature');
      continue;
    }
    const st = levelFor(limit, v, levels[id]);
    add({
      id, name, state: st, target: { kind: 'PROBE', id: probe.id }, observed: v, observedLabel: fmtU(v, 'C', 1), thresholdLabel: label,
      provenance: prov, explanation: st === 'PASS' ? `${probe.label} is within its limits.` : `${probe.label} is above its ${st.toLowerCase()} limit.`,
      bmsTripLabel: tripLabel(limit), limitKey: limit.key,
    }, 'temperature');
  }

  // --- 6. current: canonical + = charge, - = discharge; small steady current
  {
    const dl = t.dischargeOverCurrentA;
    const cl = t.chargeOverCurrentA;
    const [lo, hi] = a.smallCurrentBandA;
    const smallLabel = `info ${lo}–${hi} A for ${a.smallCurrentHoldS / 60} min`;
    const i = x.packCurrent;
    if (!ok(i)) {
      notEvaluated('DISCHARGE_OVER_CURRENT', 'Discharge current', 'PACK', packId, limitLabel(dl), 'Pack current unavailable.', dl, 'current');
      notEvaluated('CHARGE_OVER_CURRENT', 'Charge current', 'PACK', packId, limitLabel(cl), 'Pack current unavailable.', cl, 'current');
      notEvaluated('SMALL_CURRENT', 'Small steady current', 'PACK', packId, smallLabel, 'Pack current unavailable.', null, 'small_current');
    } else {
      const dsg = dischargeComponentA(i);
      const chg = chargeComponentA(i);
      const ds = levelFor(dl, dsg, levels.DISCHARGE_OVER_CURRENT);
      const cs = levelFor(cl, chg, levels.CHARGE_OVER_CURRENT);
      add({
        id: 'DISCHARGE_OVER_CURRENT', name: 'Discharge current', state: ds, target: { kind: 'PACK', id: packId }, observed: dsg,
        observedLabel: fmtU(dsg, 'A', 2), thresholdLabel: limitLabel(dl), provenance: prov,
        explanation: ds === 'PASS' ? 'Discharge current is within limits.' : `Discharge current is high (${ds.toLowerCase()}).`,
        bmsTripLabel: tripLabel(dl), limitKey: dl.key,
      }, dl.debounce);
      add({
        id: 'CHARGE_OVER_CURRENT', name: 'Charge current', state: cs, target: { kind: 'PACK', id: packId }, observed: chg,
        observedLabel: fmtU(chg, 'A', 2), thresholdLabel: limitLabel(cl), provenance: prov,
        explanation: cs === 'PASS' ? 'Charge current is within limits.' : `Charge current is high (${cs.toLowerCase()}). The charger gives ${hw.charger.currentA} A.`,
        bmsTripLabel: tripLabel(cl), limitKey: cl.key,
      }, cl.debounce);
      const small = lo <= Math.abs(i) && Math.abs(i) < hi;
      add({
        id: 'SMALL_CURRENT', name: 'Small steady current', state: small ? 'INFO' : 'PASS', target: { kind: 'PACK', id: packId },
        observed: Math.abs(i), observedLabel: fmtU(Math.abs(i), 'A', 2), thresholdLabel: smallLabel, provenance: prov,
        explanation: small ? 'Small load or sensor offset? A steady current just above the dead-band.' : 'No small steady current.',
      }, 'small_current');
    }
  }

  // --- 7. BMS SOC
  {
    const lowL = t.socLowPct;
    const fullL = t.socFullPct;
    const label = `${limitLabel(lowL)} · ${limitLabel(fullL)}`;
    if (!ok(x.bmsSoc)) {
      notEvaluated('BMS_SOC', 'BMS SOC', 'PACK', packId, label, 'No SOC from the DALY.');
    } else {
      const soc = x.bmsSoc;
      const prev = levels.BMS_SOC;
      const stLow = levelFor(lowL, soc, prev);
      const stFull = levelFor(fullL, soc, prev);
      const st = worst(stLow, stFull);
      const limit = rank(stLow) >= rank(stFull) ? lowL : fullL;
      add({
        id: 'BMS_SOC', name: 'BMS SOC', state: st, target: { kind: 'PACK', id: packId }, observed: soc, observedLabel: fmtU(soc, '%'),
        thresholdLabel: label, provenance: prov,
        explanation: st === 'PASS' ? 'BMS SOC is in the normal range.' : st === 'INFO' ? 'Charge complete (BMS SOC 100 %).'
          : `BMS SOC is low (${st.toLowerCase()}): recharge soon.`,
        limitKey: limit.key,
      }, limit.debounce);
    }
  }

  // --- 8. SoH and internal resistance: only trustworthy inputs
  {
    const h = x.health;
    const sl = t.sohPct;
    const trusted = ok(h.sohPct) && (h.sohBasis === 'MEASURED' || (h.sohBasis === 'ESTIMATE' && a.sohMinConfidence.includes(h.sohConfidence ?? '')));
    if (!trusted) {
      const why = !ok(h.sohPct) ? 'No SoH yet.'
        : `The model estimate has ${h.sohConfidence || 'no'} confidence; this rule needs a measured SoH or ${a.sohMinConfidence.join(' / ')} confidence.`;
      notEvaluated('SOH_LEVEL', 'State of health', 'PACK', packId, limitLabel(sl), why, sl);
    } else {
      const soh = h.sohPct as number;
      const st = levelFor(sl, soh, levels.SOH_LEVEL);
      const basis = h.sohBasis === 'MEASURED' ? 'measured' : `model estimate, ${h.sohConfidence} confidence`;
      add({
        id: 'SOH_LEVEL', name: 'State of health', state: st, target: { kind: 'PACK', id: packId }, observed: soh,
        observedLabel: `${fmtU(soh, '%', 1)} (${basis})`, thresholdLabel: limitLabel(sl),
        provenance: h.sohBasis === 'MEASURED' ? 'MEASURED' : prov !== 'SIMULATED' ? 'ESTIMATED' : prov,
        explanation: st === 'PASS' ? 'State of health is fine.' : `Capacity has faded (${st.toLowerCase()}).`, limitKey: sl.key,
      }, sl.debounce);
    }
    const il = t.irRisePct;
    if (!ok(h.irRel)) {
      notEvaluated('IR_RISE', 'Internal resistance', 'PACK', packId, limitLabel(il), 'No internal resistance from a load step yet.', il);
    } else {
      const rise = round((h.irRel - 1) * 100, 2);
      const st = levelFor(il, rise, levels.IR_RISE);
      add({
        id: 'IR_RISE', name: 'Internal resistance', state: st, target: { kind: 'PACK', id: packId }, observed: rise,
        observedLabel: `${rise >= 0 ? '+' : ''}${rise.toFixed(0)} % vs new`, thresholdLabel: limitLabel(il), provenance: 'MEASURED',
        explanation: st === 'PASS' ? 'Internal resistance is close to new.' : `Internal resistance has grown (${st.toLowerCase()}).`, limitKey: il.key,
      }, il.debounce);
    }
  }

  // --- 9. BMS status: protection flags, MOSFETs, data age, ESP32 frames
  const flagLabel = `any protection flag = critical · cell over-voltage at ≤ ${fmtU(a.chargeEndMaxCellV, 'V')} = info (charge end)`;
  const mosLabel = 'charge or discharge MOSFET off = warning';
  if (!x.bmsPresent) {
    notEvaluated('BMS_PROTECTION', 'BMS protection', 'LINK', 'DALY', flagLabel, 'No DALY frame in this packet.');
    notEvaluated('BMS_MOSFET', 'BMS MOSFETs', 'LINK', 'DALY', mosLabel, 'No DALY frame in this packet.');
  } else {
    const flags = (x.protectionFlags ?? []).filter((f) => f);
    const topCell = cells.length ? Math.max(...cells.map((c) => c.value)) : null;
    // the DALY ending a charge: only its cell over-voltage flags, highest cell not above the limit
    const chargeEnd = flags.length > 0 && flags.every((f) => a.chargeEndFlags.includes(f))
      && topCell !== null && topCell <= a.chargeEndMaxCellV + 1e-9;
    const trip = tripLabel(t.cellOverVoltageV);
    const endText = trip ? `Charge ended by BMS (cell reached ${trip})` : 'Charge ended by BMS (cell over-voltage)';
    add({
      id: 'BMS_PROTECTION', name: 'BMS protection', state: chargeEnd ? 'INFO' : flags.length ? 'CRITICAL' : 'PASS', target: { kind: 'LINK', id: 'DALY' },
      observed: flags.length, observedLabel: flags.length ? flags.join(', ') : 'no protection flag', thresholdLabel: flagLabel, provenance: prov,
      explanation: chargeEnd ? endText
        : flags.length ? 'The DALY reports a protection event: it has acted on its own limits.' : 'The DALY reports no protection event.',
    }, 'default');
    if (x.chgMos === null || x.dsgMos === null) {
      notEvaluated('BMS_MOSFET', 'BMS MOSFETs', 'LINK', 'DALY', mosLabel, 'The DALY did not report its MOSFET states.');
    } else {
      const off = ([['charge', x.chgMos], ['discharge', x.dsgMos]] as [string, boolean][]).filter(([, on]) => !on).map(([n]) => n);
      const reason = flags.length ? flags.join(', ') : x.faultCode ? `fault code ${x.faultCode}` : 'reason not reported';
      // the charge MOSFET opening is how the DALY ends a charge
      const ended = chargeEnd && off.length === 1 && off[0] === 'charge';
      add({
        id: 'BMS_MOSFET', name: 'BMS MOSFETs', state: ended ? 'INFO' : off.length ? 'WARNING' : 'PASS', target: { kind: 'LINK', id: 'DALY' },
        observed: off.length, observedLabel: off.length ? `${off.join(' and ')} off · ${reason}` : 'charge and discharge on',
        thresholdLabel: mosLabel, provenance: prov,
        explanation: ended ? `The DALY switched charge off to end the charge (${reason}).`
          : off.length ? `The DALY has switched ${off.join(' and ')} off (${reason}).` : 'Both MOSFETs are on.',
      }, 'default');
    }
  }

  {
    const pl = t.esp32FrameAgeS;
    const bl = t.bmsFrameAgeS;
    if (x.streamAgeS === null) {
      add({
        id: 'PI_LINK', name: 'ESP32 frames', state: 'WARNING', target: { kind: 'LINK', id: 'ESP32-PI' }, observed: null,
        observedLabel: 'no frame received', thresholdLabel: limitLabel(pl), provenance: prov,
        explanation: 'No telemetry frame has arrived yet.', limitKey: pl.key,
      }, 'links');
    } else {
      const st = levelFor(pl, x.streamAgeS, undefined);
      add({
        id: 'PI_LINK', name: 'ESP32 frames', state: st, target: { kind: 'LINK', id: 'ESP32-PI' }, observed: x.streamAgeS,
        observedLabel: `last frame ${fmtU(x.streamAgeS, 's', 1)} ago`, thresholdLabel: limitLabel(pl), provenance: prov,
        explanation: st === 'PASS' ? 'Telemetry frames are arriving.' : 'No telemetry frames are arriving. The ESP32 buffers meanwhile.',
        limitKey: pl.key,
      }, 'links');
    }
    if (!x.streamUp || x.streamAgeS === null) {
      notEvaluated('BMS_LINK', 'BMS data', 'LINK', 'DALY', limitLabel(bl), 'No telemetry stream to carry BMS frames.', bl, 'links');
    } else if (x.bmsAgeS === null) {
      add({
        id: 'BMS_LINK', name: 'BMS data', state: 'WARNING', target: { kind: 'LINK', id: 'DALY' }, observed: null,
        observedLabel: 'no DALY frame received', thresholdLabel: limitLabel(bl), provenance: prov,
        explanation: 'The DALY BMS is not sending frames. Its own protection keeps working.', limitKey: bl.key,
      }, 'links');
    } else {
      const st = levelFor(bl, x.bmsAgeS, undefined);
      add({
        id: 'BMS_LINK', name: 'BMS data', state: st, target: { kind: 'LINK', id: 'DALY' }, observed: x.bmsAgeS,
        observedLabel: `last DALY frame ${fmtU(x.bmsAgeS, 's', 1)} ago`, thresholdLabel: limitLabel(bl), provenance: prov,
        explanation: st === 'PASS' ? 'DALY frames are arriving.' : 'The DALY BMS is not sending frames. Its own protection keeps working.',
        limitKey: bl.key,
      }, 'links');
    }
  }

  // --- 10. vibration against the learned resting baseline
  let vibMinutes = [...memory.vibMinutes];
  let vibCurrent = memory.vibCurrent;
  if (opts.newSample) {
    const minute = Math.floor(nowMs / 60000);
    if (vibCurrent && vibCurrent[0] !== minute) {
      if (vibCurrent[1].length) vibMinutes.push([vibCurrent[0], median(vibCurrent[1])]);
      vibCurrent = null;
    }
    if (ok(x.vibRmsG) && pstate === 'REST' && x.streamUp) {
      vibCurrent = [minute, [...(vibCurrent ? vibCurrent[1] : []), x.vibRmsG]];
    }
    const horizon = minute - Math.trunc(a.vibrationBaselineWindowH * 60);
    vibMinutes = vibMinutes.filter(([m]) => m > horizon);
  }
  {
    const minMinutes = Math.round(a.vibrationBaselineMinH * 60);
    const { baseline, minutes: have } = vibrationBaseline({ ...memory, vibMinutes }, minMinutes);
    const vl = t.vibrationRatio;
    const label = limitLabel(vl, 'RMS / resting baseline');
    if (!ok(x.vibRmsG)) {
      notEvaluated('VIBRATION', 'Vibration', 'SENSOR', 'MPU6050', label, 'No vibration reading.', vl, 'vibration');
    } else if (baseline === null) {
      notEvaluated('VIBRATION', 'Vibration', 'SENSOR', 'MPU6050', label, `Learning baseline: ${have} of ${minMinutes} min of resting data.`, vl, 'vibration');
    } else if (baseline <= 0) {
      notEvaluated('VIBRATION', 'Vibration', 'SENSOR', 'MPU6050', label, 'The resting baseline is 0 g.', vl, 'vibration');
    } else {
      const ratio = round(x.vibRmsG / baseline, 3);
      const st = levelFor(vl, ratio, levels.VIBRATION);
      add({
        id: 'VIBRATION', name: 'Vibration', state: st, target: { kind: 'SENSOR', id: 'MPU6050' }, observed: ratio,
        observedLabel: `${fmtU(x.vibRmsG, 'g', 3)} RMS · ${ratio.toFixed(1)}× baseline ${baseline.toFixed(3)} g`, thresholdLabel: label,
        provenance: prov,
        explanation: st === 'PASS' ? 'Vibration is at its usual level.' : 'Vibration is well above its usual resting level: check the mounting.',
        limitKey: vl.key,
      }, vl.debounce);
    }
  }

  // --- sensor fault: a channel that should report but has no value
  {
    const label = 'no response or out of range';
    if (!x.streamUp || !x.hasPacket) {
      notEvaluated('SENSOR_FAULT', 'Sensor fault', 'SENSOR', 'ALL', label, 'No telemetry stream.');
    } else {
      const missing: string[] = [];
      if (x.packVoltage === null) missing.push(`${sources.pack} voltage`);
      if (x.packCurrent === null) missing.push(`${sources.pack} current`);
      for (let gi = 0; gi < hw.pack.seriesCount; gi += 1) {
        if (x.groups[gi] === null || x.groups[gi] === undefined) {
          missing.push(groupLabel !== 'DALY' ? `ADS1115 group S${gi + 1}` : `DALY cell S${gi + 1}`);
        }
      }
      const probeSrc = sources.temperatures === 'DS18B20' ? 'DS18B20' : 'DALY probe';
      for (const p of hw.probes) if (x.temps[p.id] === null || x.temps[p.id] === undefined) missing.push(`${probeSrc} ${p.id}`);
      // A sensor that is not fitted is not a fault: only fitted sensors are expected to report.
      if (sensorFitted(hw, 'MPU6050') && x.accel.some((v) => v === null)) missing.push('MPU6050');
      add({
        id: 'SENSOR_FAULT', name: 'Sensor fault', state: missing.length ? 'WARNING' : 'PASS', target: { kind: 'SENSOR', id: missing[0] ?? 'ALL' },
        observed: missing.length, observedLabel: missing.length ? `not reporting: ${missing.join(', ')}` : 'all sensors reporting',
        thresholdLabel: label, provenance: prov,
        explanation: missing.length ? 'One or more sensors have no reading. Rules that need them are not evaluated.' : 'Every sensor in the stream has a reading.',
      }, 'default');
    }
  }

  // --- debounce: a higher level shows only after it held for its time; lower shows at once
  const newLevels: Record<string, RuleState> = { ...memory.levels };
  const newPending: RuleMemory['pending'] = {};
  for (const r of out) {
    const kind = kinds[r.id] ?? 'default';
    const delayS = kind === 'small_current' ? a.smallCurrentHoldS : a.debounceS[kind] ?? a.debounceS.default ?? 0;
    const shown = memory.levels[r.id] ?? 'PASS';
    if (r.state === 'NOT_EVALUATED') continue; // keep the level for hysteresis; a gap restarts any pending raise
    const cand = r.state;
    if (!opts.debounce || rank(cand) <= rank(shown) || delayS <= 0) {
      newLevels[r.id] = cand;
      continue;
    }
    const inRange = (lv: AlertLevel): boolean => rank(shown) < rank(lv) && rank(lv) <= rank(cand);
    const pend: Partial<Record<AlertLevel, number>> = {};
    for (const [lv, since] of Object.entries(memory.pending[r.id] ?? {}) as [AlertLevel, number][]) if (inRange(lv)) pend[lv] = since;
    for (const lv of LEVELS) if (inRange(lv) && pend[lv] === undefined) pend[lv] = nowMs;
    const due = (Object.keys(pend) as AlertLevel[]).filter((lv) => nowMs - (pend[lv] as number) >= delayS * 1000 - 1e-6);
    const level: RuleState = due.length ? due.reduce((acc, lv) => (rank(lv) > rank(acc) ? lv : acc)) : shown;
    for (const lv of Object.keys(pend) as AlertLevel[]) if (rank(lv) <= rank(level)) delete pend[lv];
    const left = Object.keys(pend) as AlertLevel[];
    if (left.length) {
      newPending[r.id] = pend;
      const top = left.reduce((acc, lv) => (rank(lv) > rank(acc) ? lv : acc));
      const leftS = Math.max(0, delayS - (nowMs - (pend[top] as number)) / 1000);
      r.pendingLabel = `${top.toLowerCase()} in ${Math.ceil(leftS - 1e-9)} s`;
    }
    newLevels[r.id] = level;
    r.state = level;
    if (level === 'PASS') r.explanation = `Waiting ${delayS} s before raising: ${r.explanation}`;
  }
  return { results: out, memory: { levels: newLevels, pending: newPending, temps, vibMinutes, vibCurrent, lastChargeMs } };
}

/** The rule set on one snapshot, with debounce, hysteresis and the histories (the DEMO store uses this). */
export function runRules(
  s: TelemetrySnapshot,
  hw: HardwareConfig,
  ctx: RuleContext
): { results: RuleResult[]; memory: RuleMemory } {
  const health = ctx.health ?? NO_HEALTH;
  return evaluate(inputsOf(s, hw, ctx.nowMs, health), hw, ctx.memory ?? EMPTY_RULE_MEMORY, ctx.nowMs, {
    debounce: true,
    newSample: ctx.newSample ?? true,
  });
}

/**
 * A one-off judgement without debounce: the level each rule reaches once its condition has
 * held (hysteresis still applies when `memory` is given). For summaries and tests.
 */
export function evaluateRules(s: TelemetrySnapshot, hw: HardwareConfig, ctx: RuleContext): RuleResult[] {
  const health = ctx.health ?? NO_HEALTH;
  return evaluate(inputsOf(s, hw, ctx.nowMs, health), hw, ctx.memory ?? EMPTY_RULE_MEMORY, ctx.nowMs, {
    debounce: false,
    newSample: ctx.newSample ?? true,
  }).results;
}

/** Overall state for summaries: worst of the evaluated rules; NOT_EVALUATED if none could run. */
export function overallRuleState(results: RuleResult[]): RuleState {
  return results.reduce<RuleState>((acc, r) => worst(acc, r.state), 'NOT_EVALUATED');
}

/** Rules that raise an alert (INFO is a note on the Alerts page, not an alert). */
export function activeAlerts(results: RuleResult[]): RuleResult[] {
  return results.filter((r) => r.state === 'WARNING' || r.state === 'CRITICAL');
}

/** Rules at INFO: notes such as "top of charge / balancing" or "charge complete". */
export function infoNotes(results: RuleResult[]): RuleResult[] {
  return results.filter((r) => r.state === 'INFO');
}

/** Every rule, NOT_EVALUATED with one reason (e.g. HARDWARE with no backend). Same ids and order. */
export function unevaluatedRules(hw: HardwareConfig, reason: string): RuleResult[] {
  const none: RuleInputs = {
    provenance: 'UNAVAILABLE', hasPacket: false, packVoltage: null, packCurrent: null, groups: [], bmsCells: [], temps: {},
    accel: [null, null, null], streamAgeS: null, streamUp: false, bmsAgeS: null, bmsPresent: false, bmsSoc: null, bmsState: null,
    chgMos: null, dsgMos: null, protectionFlags: null, faultCode: null, vibRmsG: null, health: NO_HEALTH,
  };
  return evaluate(none, hw, EMPTY_RULE_MEMORY, 0, { debounce: false, newSample: false }).results.map((r) => ({
    ...r,
    state: 'NOT_EVALUATED',
    observed: null,
    observedLabel: fmt(null),
    provenance: 'UNAVAILABLE',
    explanation: reason,
    packState: null,
    pendingLabel: '',
  }));
}

const RULE_STATES: RuleState[] = ['PASS', 'INFO', 'WARNING', 'CRITICAL', 'NOT_EVALUATED'];
const TARGET_KINDS: RuleTargetKind[] = ['GROUP', 'PROBE', 'PACK', 'LINK', 'SENSOR'];
const PROVENANCES: Provenance[] = ['MEASURED', 'SIMULATED', 'ESTIMATED'];
const PACK_STATES: PackState[] = ['CHARGE', 'DISCHARGE', 'REST'];

/** The backend's rule results (telemetry `rules`, or the `alert_rules` push) -> RuleResult[]. */
export function parseBackendRules(raw: unknown): RuleResult[] | null {
  if (!Array.isArray(raw)) return null;
  const out: RuleResult[] = [];
  const str = (v: unknown): string => (typeof v === 'string' ? v : '');
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const r = item as Record<string, unknown>;
    const state = RULE_STATES.find((x) => x === r.state);
    const kind = TARGET_KINDS.find((x) => x === r.target_kind);
    if (typeof r.id !== 'string' || !state || !kind) continue;
    const prov = PROVENANCES.find((x) => x === r.provenance) ?? 'UNAVAILABLE';
    out.push({
      id: r.id,
      name: typeof r.name === 'string' ? r.name : r.id,
      state,
      target: { kind, id: str(r.target_id) },
      observed: isValidNumber(r.observed) ? r.observed : null,
      observedLabel: typeof r.observed_label === 'string' ? r.observed_label : fmt(null),
      thresholdLabel: str(r.threshold_label),
      provenance: state === 'NOT_EVALUATED' ? 'UNAVAILABLE' : prov,
      explanation: str(r.explanation),
      bmsTripLabel: str(r.bms_trip_label),
      limitKey: typeof r.limit_key === 'string' ? r.limit_key : null,
      packState: PACK_STATES.find((x) => x === r.pack_state) ?? null,
      pendingLabel: str(r.pending_label),
    });
  }
  return out;
}
