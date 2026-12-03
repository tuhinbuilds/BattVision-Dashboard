/**
 * Stateless alert rules, driven only by the shared thresholds in the hardware config.
 *
 * - Comparisons are strict: a cell at exactly the warning value (a normal end of charge
 *   at 3.65 V) does not fire.
 * - Missing inputs give NOT_EVALUATED, never PASS.
 * - T3 (load-bank heatsink) uses its own limits; the 45 °C cell limit never applies to it.
 *
 * - Hysteresis: given the previous results, a firing rule steps down only once its value is
 *   back past the limit by a margin (1 % of the limit, 0.5 °C for temperatures; see
 *   shared/hardware.json "alerts"), so a value hovering at a limit fires once.
 *
 * The backend runs the same rules with the same ids (backend/app/diagnostics/alert_rules.py),
 * checked against the same cases (shared/alert_rule_cases.json). In HARDWARE the backend's
 * results are shown; this engine runs only on simulated data in DEMO.
 */
import { HardwareConfig, ProbeSpec, ThresholdPair, measurementSources, sensorFitted } from '../config/hardware';
import { fmt, isValidNumber } from '../lib/format';
import type { Measurement, Provenance, TelemetrySnapshot } from '../types/measurement';

export type RuleState = 'PASS' | 'WARNING' | 'CRITICAL' | 'NOT_EVALUATED';

export type RuleTargetKind = 'GROUP' | 'PROBE' | 'PACK' | 'LINK' | 'SENSOR';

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
}

export interface RuleContext {
  /** Dashboard clock, used for the link-age rules. */
  nowMs: number;
  /** The previous evaluation, for hysteresis (omit for a stateless evaluation). */
  prev?: RuleResult[];
}

const RANK: Record<RuleState, number> = { NOT_EVALUATED: 0, PASS: 1, WARNING: 2, CRITICAL: 3 };

/**
 * Strict comparison plus hysteresis: a rule that was firing keeps its level while the value
 * stays within `margin(limit)` of that level's limit.
 */
export function classify(
  value: number,
  t: ThresholdPair,
  prev: RuleState | undefined,
  margin: (limit: number) => number
): Exclude<RuleState, 'NOT_EVALUATED'> {
  const raw = compare(value, t);
  if (prev !== 'WARNING' && prev !== 'CRITICAL') return raw;
  const above = t.direction === 'above';
  const holds = (limit: number) => (above ? value > limit - margin(limit) : value < limit + margin(limit));
  if (prev === 'CRITICAL' && raw !== 'CRITICAL' && holds(t.critical)) return 'CRITICAL';
  if (RANK[raw] < RANK.WARNING && holds(t.warning)) return 'WARNING';
  return raw;
}

function compare(value: number, t: ThresholdPair): Exclude<RuleState, 'NOT_EVALUATED'> {
  if (t.direction === 'above') {
    if (value > t.critical) return 'CRITICAL';
    if (value > t.warning) return 'WARNING';
    return 'PASS';
  }
  if (value < t.critical) return 'CRITICAL';
  if (value < t.warning) return 'WARNING';
  return 'PASS';
}

function thresholdLabel(t: ThresholdPair, unit: string, decimals: number): string {
  const op = t.direction === 'above' ? '>' : '<';
  return `warning ${op} ${fmt(t.warning, unit, decimals)} · critical ${op} ${fmt(t.critical, unit, decimals)}`;
}

function worse(a: RuleState, b: RuleState): RuleState {
  return RANK[b] > RANK[a] ? b : a;
}

interface CellReading {
  groupId: string;
  value: number;
  provenance: Provenance;
  source: string;
}

/** Rule on the hottest probe whose place in the pack is not mapped (the DALY's NTC probes). */
export const TEMP_PACK = 'TEMP_PACK';
export const TEMP_PACK_NAME = 'Pack temperature (hottest BMS probe)';
const unmapped = (hw: HardwareConfig): ProbeSpec[] => hw.probes.filter((p) => p.role === 'BMS_NTC');

/** Rule name of a temperature probe (the backend's probe_rule_name gives the same text). */
export function probeRuleName(probe: ProbeSpec): string {
  if (probe.role === 'LOAD_HEATSINK') return `Heatsink temperature (${probe.id})`;
  if (probe.role === 'BMS_NTC') return `BMS probe temperature (${probe.id})`;
  return `${probe.label} temperature (${probe.id})`;
}

/**
 * Every valid per-group voltage from both lists: the group voltages (ADS1115 taps when
 * fitted, otherwise the DALY's own cell voltages) and the DALY block.
 */
function cellReadings(s: TelemetrySnapshot, hw: HardwareConfig): CellReading[] {
  const out: CellReading[] = [];
  const add = (list: Measurement[], label: string): void => {
    list.forEach((m, i) => {
      if (isValidNumber(m.value)) {
        out.push({ groupId: `S${i + 1}`, value: m.value, provenance: m.provenance, source: label });
      }
    });
  };
  add(s.groupVoltages, measurementSources(hw).groups === 'ADS1115' ? 'ADS1115 tap' : 'DALY');
  add(s.bms.cellVoltages, 'DALY');
  return out;
}

function notEvaluated(
  id: string,
  name: string,
  target: RuleResult['target'],
  thresholdText: string,
  why: string
): RuleResult {
  return {
    id,
    name,
    state: 'NOT_EVALUATED',
    target,
    observed: null,
    observedLabel: fmt(null),
    thresholdLabel: thresholdText,
    provenance: 'UNAVAILABLE',
    explanation: why,
  };
}

export function evaluateRules(
  s: TelemetrySnapshot,
  hw: HardwareConfig,
  ctx: RuleContext
): RuleResult[] {
  const t = hw.thresholds;
  const results: RuleResult[] = [];
  const cells = cellReadings(s, hw);
  const prevState = (id: string): RuleState | undefined => ctx.prev?.find((r) => r.id === id)?.state;
  const relMargin = (limit: number) => Math.abs(limit) * hw.alerts.hysteresisRelative;
  const tempMargin = () => hw.alerts.hysteresisTemperatureC;

  // --- cell over / under voltage: worst reading across both sources ---
  const cellRule = (
    id: string,
    name: string,
    pair: ThresholdPair,
    pickWorst: (a: CellReading, b: CellReading) => CellReading
  ): void => {
    const label = thresholdLabel(pair, 'V', 2);
    if (!cells.length) {
      results.push(notEvaluated(id, name, { kind: 'PACK', id: hw.pack.id }, label, 'No cell-group voltage available.'));
      return;
    }
    const worst = cells.reduce(pickWorst);
    const state = classify(worst.value, pair, prevState(id), relMargin);
    results.push({
      id,
      name,
      state,
      target: { kind: 'GROUP', id: worst.groupId },
      observed: worst.value,
      observedLabel: `${fmt(worst.value, 'V', 3)} on ${worst.groupId} (${worst.source})`,
      thresholdLabel: label,
      provenance: worst.provenance,
      explanation:
        state === 'PASS'
          ? 'All cell-group voltages are within limits.'
          : `${worst.groupId} is ${pair.direction} the ${state.toLowerCase()} limit. The DALY BMS remains the only protection authority.`,
    });
  };
  cellRule('CELL_OVER_VOLTAGE', 'Cell over-voltage', t.cellOverVoltageV, (a, b) => (b.value > a.value ? b : a));
  cellRule('CELL_UNDER_VOLTAGE', 'Cell under-voltage', t.cellUnderVoltageV, (a, b) => (b.value < a.value ? b : a));

  // --- imbalance ---
  {
    const label = thresholdLabel(t.cellImbalanceMv, 'mV', 0);
    const v = s.imbalanceMv.value;
    if (!isValidNumber(v)) {
      results.push(
        notEvaluated('CELL_IMBALANCE', 'Cell imbalance', { kind: 'PACK', id: hw.pack.id }, label, 'Needs every series-group voltage.')
      );
    } else {
      const state = classify(v, t.cellImbalanceMv, prevState('CELL_IMBALANCE'), relMargin);
      const values = s.groupVoltages.map((g) => g.value);
      const valid = values.every(isValidNumber) ? (values as number[]) : s.bms.cellVoltages.map((c) => c.value ?? NaN);
      const lowIndex = valid.indexOf(Math.min(...valid.filter(isValidNumber)));
      results.push({
        id: 'CELL_IMBALANCE',
        name: 'Cell imbalance',
        state,
        target: { kind: 'GROUP', id: `S${Math.max(0, lowIndex) + 1}` },
        observed: v,
        observedLabel: `${fmt(v, 'mV', 0)} max − min`,
        thresholdLabel: label,
        provenance: s.imbalanceMv.provenance,
        explanation:
          state === 'PASS'
            ? 'Series-group voltages are balanced.'
            : `Series-group voltages differ by more than the ${state.toLowerCase()} limit.`,
      });
    }
  }

  // --- over-current: discharge is positive, charge is negative ---
  {
    const i = s.packCurrent.value;
    const dLabel = thresholdLabel(t.dischargeOverCurrentA, 'A', 1);
    const cLabel = thresholdLabel(t.chargeOverCurrentA, 'A', 1);
    if (!isValidNumber(i)) {
      results.push(notEvaluated('DISCHARGE_OVER_CURRENT', 'Discharge over-current', { kind: 'PACK', id: hw.pack.id }, dLabel, 'Pack current unavailable.'));
      results.push(notEvaluated('CHARGE_OVER_CURRENT', 'Charge over-current', { kind: 'PACK', id: hw.pack.id }, cLabel, 'Pack current unavailable.'));
    } else {
      const dischargeA = Math.max(0, i);
      const chargeA = Math.max(0, -i);
      const dState = classify(dischargeA, t.dischargeOverCurrentA, prevState('DISCHARGE_OVER_CURRENT'), relMargin);
      const cState = classify(chargeA, t.chargeOverCurrentA, prevState('CHARGE_OVER_CURRENT'), relMargin);
      results.push({
        id: 'DISCHARGE_OVER_CURRENT',
        name: 'Discharge over-current',
        state: dState,
        target: { kind: 'PACK', id: hw.pack.id },
        observed: dischargeA,
        observedLabel: fmt(dischargeA, 'A', 2),
        thresholdLabel: dLabel,
        provenance: s.packCurrent.provenance,
        explanation: dState === 'PASS' ? 'Discharge current is within limits.' : 'Discharge current is above the limit for this pack.',
      });
      results.push({
        id: 'CHARGE_OVER_CURRENT',
        name: 'Charge over-current',
        state: cState,
        target: { kind: 'PACK', id: hw.pack.id },
        observed: chargeA,
        observedLabel: fmt(chargeA, 'A', 2),
        thresholdLabel: cLabel,
        provenance: s.packCurrent.provenance,
        explanation: cState === 'PASS' ? 'Charge current is within limits.' : 'Charge current is above the limit for this charger.',
      });
    }
  }

  // --- temperatures: the hottest unmapped probe as one rule (their place is unknown, so no
  // probe stands for a particular cell), then every probe with a known place on its own ---
  const pack = unmapped(hw);
  if (pack.length) {
    const pair = t[pack[0].threshold];
    const label = thresholdLabel(pair, '°C', 0);
    let hot: { probe: ProbeSpec; m: Measurement } | null = null;
    hw.probes.forEach((probe, idx) => {
      const m = s.temperatures[idx];
      if (probe.role !== 'BMS_NTC' || !m || !isValidNumber(m.value)) return;
      if (!hot || m.value > (hot.m.value as number)) hot = { probe, m };
    });
    const h = hot as { probe: ProbeSpec; m: Measurement } | null;
    if (!h) {
      results.push(notEvaluated(TEMP_PACK, TEMP_PACK_NAME, { kind: 'PROBE', id: pack[0].id }, label, 'No BMS probe has a reading.'));
    } else {
      const value = h.m.value as number;
      const state = classify(value, pair, prevState(TEMP_PACK), tempMargin);
      results.push({
        id: TEMP_PACK,
        name: TEMP_PACK_NAME,
        state,
        target: { kind: 'PROBE', id: h.probe.id },
        observed: value,
        observedLabel: `${fmt(value, '°C', 1)} on ${h.probe.id}`,
        thresholdLabel: label,
        provenance: h.m.provenance,
        explanation: state === 'PASS' ? 'Every BMS probe is within its limits.' : `BMS probe ${h.probe.id} (location not mapped) is above its ${state.toLowerCase()} limit.`,
      });
    }
  }
  hw.probes.forEach((probe, idx) => {
    if (probe.role === 'BMS_NTC') return;
    const pair = t[probe.threshold];
    const label = thresholdLabel(pair, '°C', 0);
    const id = `TEMP_${probe.id}`;
    const name = probeRuleName(probe);
    const m = s.temperatures[idx];
    if (!m || !isValidNumber(m.value)) {
      results.push(notEvaluated(id, name, { kind: 'PROBE', id: probe.id }, label, `${probe.id} has no reading.`));
      return;
    }
    const state = classify(m.value, pair, prevState(id), tempMargin);
    results.push({
      id,
      name,
      state,
      target: { kind: 'PROBE', id: probe.id },
      observed: m.value,
      observedLabel: fmt(m.value, '°C', 1),
      thresholdLabel: label,
      provenance: m.provenance,
      explanation: state === 'PASS' ? `${probe.label} is within its limits.` : `${probe.label} is above its ${state.toLowerCase()} limit.`,
    });
  });

  // --- link rules ---
  const streamAge = s.receivedAt === null ? null : ctx.nowMs - s.receivedAt;
  const streamUp = s.links.stream === 'UP' || s.links.stream === 'STALE';
  {
    const limitS = hw.timeouts.piLinkLostMs / 1000;
    const label = `no frame from the ESP32 for > ${fmt(limitS, 's', 0)}`;
    const lost = streamAge === null || streamAge > hw.timeouts.piLinkLostMs;
    results.push({
      id: 'PI_LINK',
      name: 'Pi link',
      state: lost ? 'WARNING' : 'PASS',
      target: { kind: 'LINK', id: 'ESP32-PI' },
      observed: streamAge === null ? null : streamAge / 1000,
      observedLabel: streamAge === null ? 'no frame received' : `last frame ${fmt(streamAge / 1000, 's', 1)} ago`,
      thresholdLabel: label,
      provenance: s.provenance,
      explanation: lost ? 'No telemetry frames are arriving. The ESP32 buffers meanwhile.' : 'Telemetry frames are arriving.',
    });
  }
  {
    const limitS = hw.timeouts.bmsLinkLostMs / 1000;
    const label = `no valid DALY frame for > ${fmt(limitS, 's', 0)}`;
    if (!streamUp || streamAge === null) {
      results.push(notEvaluated('BMS_LINK', 'BMS link', { kind: 'LINK', id: 'DALY' }, label, 'No telemetry stream to carry BMS frames.'));
    } else {
      const bmsAge = s.bms.lastFrameAt === null ? null : ctx.nowMs - s.bms.lastFrameAt;
      const lost = bmsAge === null || bmsAge > hw.timeouts.bmsLinkLostMs;
      results.push({
        id: 'BMS_LINK',
        name: 'BMS link',
        state: lost ? 'WARNING' : 'PASS',
        target: { kind: 'LINK', id: 'DALY' },
        observed: bmsAge === null ? null : bmsAge / 1000,
        observedLabel: bmsAge === null ? 'no DALY frame received' : `last DALY frame ${fmt(bmsAge / 1000, 's', 1)} ago`,
        thresholdLabel: label,
        provenance: s.provenance,
        explanation: lost ? 'The DALY BMS is not sending frames. Its own protection keeps working.' : 'DALY frames are arriving.',
      });
    }
  }

  // --- sensor fault: a channel that should be reporting but has no value ---
  {
    const label = 'no response or out of range';
    if (!streamUp || s.provenance === 'UNAVAILABLE') {
      results.push(notEvaluated('SENSOR_FAULT', 'Sensor fault', { kind: 'SENSOR', id: 'ALL' }, label, 'No telemetry stream.'));
    } else {
      const missing: string[] = [];
      // Named after the sensor fitted in this build; a sensor that is not fitted is not a fault.
      const sources = measurementSources(hw);
      if (s.packVoltage.value === null) missing.push(`${sources.pack} voltage`);
      if (s.packCurrent.value === null) missing.push(`${sources.pack} current`);
      s.groupVoltages.forEach((g, i) => {
        if (g.value === null) missing.push(sources.groups === 'ADS1115' ? `ADS1115 group S${i + 1}` : `DALY cell S${i + 1}`);
      });
      s.temperatures.forEach((m) => {
        if (m.value === null) missing.push(`${sources.temperatures === 'DS18B20' ? 'DS18B20' : 'DALY probe'} ${m.probeId}`);
      });
      if (sensorFitted(hw, 'MPU6050') && (s.accel.x.value === null || s.accel.y.value === null || s.accel.z.value === null)) missing.push('MPU6050');
      results.push({
        id: 'SENSOR_FAULT',
        name: 'Sensor fault',
        state: missing.length ? 'WARNING' : 'PASS',
        target: { kind: 'SENSOR', id: missing[0] ?? 'ALL' },
        observed: missing.length,
        observedLabel: missing.length ? `not reporting: ${missing.join(', ')}` : 'all sensors reporting',
        thresholdLabel: label,
        provenance: s.provenance,
        explanation: missing.length ? 'One or more sensors have no reading. Rules that need them are not evaluated.' : 'Every sensor in the stream has a reading.',
      });
    }
  }

  return results;
}

/** Overall state for summaries: worst of the evaluated rules; NOT_EVALUATED if none could run. */
export function overallRuleState(results: RuleResult[]): RuleState {
  return results.reduce<RuleState>((acc, r) => worse(acc, r.state), 'NOT_EVALUATED');
}

export function activeAlerts(results: RuleResult[]): RuleResult[] {
  return results.filter((r) => r.state === 'WARNING' || r.state === 'CRITICAL');
}

/** Every rule, NOT_EVALUATED with one reason (e.g. HARDWARE with no backend). Same ids and order. */
export function unevaluatedRules(hw: HardwareConfig, reason: string): RuleResult[] {
  const t = hw.thresholds;
  const pack = { kind: 'PACK' as const, id: hw.pack.id };
  const out: RuleResult[] = [
    notEvaluated('CELL_OVER_VOLTAGE', 'Cell over-voltage', pack, thresholdLabel(t.cellOverVoltageV, 'V', 2), reason),
    notEvaluated('CELL_UNDER_VOLTAGE', 'Cell under-voltage', pack, thresholdLabel(t.cellUnderVoltageV, 'V', 2), reason),
    notEvaluated('CELL_IMBALANCE', 'Cell imbalance', pack, thresholdLabel(t.cellImbalanceMv, 'mV', 0), reason),
    notEvaluated('DISCHARGE_OVER_CURRENT', 'Discharge over-current', pack, thresholdLabel(t.dischargeOverCurrentA, 'A', 1), reason),
    notEvaluated('CHARGE_OVER_CURRENT', 'Charge over-current', pack, thresholdLabel(t.chargeOverCurrentA, 'A', 1), reason),
  ];
  const pack0 = unmapped(hw)[0];
  if (pack0) out.push(notEvaluated(TEMP_PACK, TEMP_PACK_NAME, { kind: 'PROBE', id: pack0.id }, thresholdLabel(t[pack0.threshold], '°C', 0), reason));
  hw.probes.forEach((probe) => {
    if (probe.role === 'BMS_NTC') return;
    const name = probeRuleName(probe);
    out.push(notEvaluated(`TEMP_${probe.id}`, name, { kind: 'PROBE', id: probe.id }, thresholdLabel(t[probe.threshold], '°C', 0), reason));
  });
  out.push(notEvaluated('PI_LINK', 'Pi link', { kind: 'LINK', id: 'ESP32-PI' }, `no frame from the ESP32 for > ${fmt(hw.timeouts.piLinkLostMs / 1000, 's', 0)}`, reason));
  out.push(notEvaluated('BMS_LINK', 'BMS link', { kind: 'LINK', id: 'DALY' }, `no valid DALY frame for > ${fmt(hw.timeouts.bmsLinkLostMs / 1000, 's', 0)}`, reason));
  out.push(notEvaluated('SENSOR_FAULT', 'Sensor fault', { kind: 'SENSOR', id: 'ALL' }, 'no response or out of range', reason));
  return out;
}

const RULE_STATES: RuleState[] = ['PASS', 'WARNING', 'CRITICAL', 'NOT_EVALUATED'];
const TARGET_KINDS: RuleTargetKind[] = ['GROUP', 'PROBE', 'PACK', 'LINK', 'SENSOR'];

/** The backend's rule results (telemetry `rules`, or the `alert_rules` push) -> RuleResult[]. */
export function parseBackendRules(raw: unknown): RuleResult[] | null {
  if (!Array.isArray(raw)) return null;
  const out: RuleResult[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const r = item as Record<string, unknown>;
    const state = RULE_STATES.find((x) => x === r.state);
    const kind = TARGET_KINDS.find((x) => x === r.target_kind);
    if (typeof r.id !== 'string' || !state || !kind) continue;
    const prov = r.provenance === 'MEASURED' || r.provenance === 'SIMULATED' ? r.provenance : 'UNAVAILABLE';
    out.push({
      id: r.id,
      name: typeof r.name === 'string' ? r.name : r.id,
      state,
      target: { kind, id: typeof r.target_id === 'string' ? r.target_id : '' },
      observed: isValidNumber(r.observed) ? r.observed : null,
      observedLabel: typeof r.observed_label === 'string' ? r.observed_label : fmt(null),
      thresholdLabel: typeof r.threshold_label === 'string' ? r.threshold_label : '',
      provenance: state === 'NOT_EVALUATED' ? 'UNAVAILABLE' : prov,
      explanation: typeof r.explanation === 'string' ? r.explanation : '',
    });
  }
  return out;
}
