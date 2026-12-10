import { describe, expect, it } from 'vitest';
import cases from '../../shared/alert_rule_cases.json';
import { acknowledgeAlert, advanceAlerts, closeOpenAlerts, summariseAlerts, type AlertInstance } from '../alerts/lifecycle';
import {
  EMPTY_RULE_MEMORY,
  evaluateRules,
  parseBackendRules,
  runRules,
  unevaluatedRules,
  type RuleHealth,
  type RuleMemory,
  type RuleResult,
  type RuleState,
} from '../rules/ruleEngine';
import { buildUnavailableSnapshot, deriveImbalanceMv } from '../services/snapshotBuilders';
import { measurement, type BmsState, type Measurement, type TelemetrySnapshot } from '../types/measurement';
import { hw, T0 } from './helpers';

type CaseInput = Record<string, unknown>;
type CaseBms = typeof cases.base.bms;
type CaseHealth = { soh_pct: number | null; soh_basis: string | null; soh_confidence: string | null; ir_rel: number | null };
interface CaseStep { at_s: number; input: CaseInput; expect: Record<string, string> }
interface RuleCase {
  name: string;
  input?: CaseInput;
  expect?: Record<string, string>;
  steps?: CaseStep[];
  prev?: Record<string, string>;
  vib_baseline?: { minutes: number; rms_g: number };
  target?: Record<string, string>;
}

/** The cases' clock starts on a whole minute (the vibration baseline counts minutes). */
const TA = Math.floor(T0 / 60000) * 60000;

/** Builds a snapshot from a shared case (the backend builds its rule inputs from the same case). */
function snapshotOf(input: CaseInput, nowMs = TA): TelemetrySnapshot {
  const x = { ...cases.base, ...input } as typeof cases.base & {
    groups: (number | null)[] | null; bms_cells: (number | null)[] | null; accel: number[] | null;
    temps: Record<string, number | null>; bms_age_s: number | null; stream_age_s: number | null; vib_rms_g: number | null;
  };
  const bms: CaseBms | null = input.bms === null ? null : { ...cases.base.bms, ...((input.bms as Partial<CaseBms>) ?? {}) };
  const prov = x.source === 'SIMULATION' ? 'SIMULATED' : 'MEASURED';
  const at = x.stream_age_s === null ? null : nowMs - x.stream_age_s * 1000;
  const m = <T,>(v: T | null | undefined): Measurement<T> => measurement(v, prov, 'case', at);
  const base = buildUnavailableSnapshot('DEMO', hw, '', { backend: 'NOT_APPLICABLE', stream: 'UP', bms: 'UP' });
  const groups = (x.groups ?? []).map((v) => m(v));
  const bmsCells = (x.bms_cells ?? Array.from({ length: hw.pack.seriesCount }, () => null)).map((v) => m(v));
  return {
    ...base,
    at,
    receivedAt: at,
    provenance: at === null ? 'UNAVAILABLE' : prov,
    unavailableReason: null,
    packVoltage: m(x.pack_voltage),
    packCurrent: m(x.pack_current),
    groupVoltages: groups,
    imbalanceMv: deriveImbalanceMv(groups, bmsCells, at),
    temperatures: hw.probes.map((p) => ({ ...m(x.temps[p.id] ?? null), probeId: p.id })),
    accel: { x: m(x.accel?.[0] ?? null), y: m(x.accel?.[1] ?? null), z: m(x.accel?.[2] ?? null) },
    vibrationRmsG: m<number>(x.vib_rms_g),
    bms: {
      ...base.bms,
      cellVoltages: bmsCells,
      soc: m(bms?.soc ?? null),
      state: m((bms?.state ?? null) as BmsState | null),
      chargeMosOn: m(bms?.chg_mos ?? null),
      dischargeMosOn: m(bms?.dsg_mos ?? null),
      protectionFlags: bms ? [...bms.protection_flags] : null,
      faultCode: bms ? bms.fault_code : null,
      lastFrameAt: x.bms_age_s === null ? null : nowMs - x.bms_age_s * 1000,
    },
  };
}

function healthOf(input: CaseInput): RuleHealth {
  const h = { ...cases.base.health, ...((input.health as Partial<CaseHealth>) ?? {}) } as CaseHealth;
  return {
    sohPct: h.soh_pct,
    sohBasis: h.soh_basis === 'MEASURED' || h.soh_basis === 'ESTIMATE' ? h.soh_basis : null,
    sohConfidence: h.soh_confidence,
    irRel: h.ir_rel,
  };
}

function memoryOf(c: RuleCase): RuleMemory {
  const minute0 = TA / 60000;
  const vib = c.vib_baseline;
  return {
    ...EMPTY_RULE_MEMORY,
    levels: { ...((c.prev ?? {}) as Record<string, RuleState>) },
    vibMinutes: vib ? Array.from({ length: vib.minutes }, (_, k): [number, number] => [minute0 - vib.minutes + k, vib.rms_g]) : [],
  };
}

/** (time, input, expect) per evaluation: a plain case is judged again after hold_s. */
function stepsOf(c: RuleCase): CaseStep[] {
  if (c.steps) return c.steps;
  return [
    { at_s: 0, input: c.input ?? {}, expect: {} },
    { at_s: cases.hold_s, input: c.input ?? {}, expect: c.expect ?? {} },
  ];
}

describe('the shared rule cases (the backend runs the same file)', () => {
  for (const c of cases.cases as RuleCase[]) {
    it(c.name, () => {
      let memory = memoryOf(c);
      let by: Record<string, RuleResult> = {};
      for (const step of stepsOf(c)) {
        const nowMs = TA + step.at_s * 1000;
        const out = runRules(snapshotOf(step.input, nowMs), hw, { nowMs, memory, health: healthOf(step.input) });
        memory = out.memory;
        by = Object.fromEntries(out.results.map((r) => [r.id, r]));
        expect(Object.keys(by)).toHaveLength(out.results.length); // each rule once per evaluation
        for (const [id, state] of Object.entries(step.expect)) {
          if (state === 'ABSENT') {
            expect(by[id], `t=${step.at_s} ${id} must not exist`).toBeUndefined();
            continue;
          }
          expect(by[id]?.state, `t=${step.at_s} ${id}: ${by[id]?.observedLabel} · ${by[id]?.explanation}`).toBe(state);
          if (state === 'NOT_EVALUATED') expect(by[id]).toMatchObject({ observed: null, provenance: 'UNAVAILABLE' });
        }
      }
      for (const [id, target] of Object.entries(c.target ?? {})) expect(by[id].target.id).toBe(target);
    });
  }

  it('reports the same rule ids in the same order as the backend', () => {
    const ids = [
      'CELL_OVER_VOLTAGE', 'CELL_UNDER_VOLTAGE', 'PACK_OVER_VOLTAGE', 'PACK_UNDER_VOLTAGE', 'CELL_IMBALANCE',
      'TEMP_PACK', 'TEMP_SPREAD', 'TEMP_RISE', 'DISCHARGE_OVER_CURRENT', 'CHARGE_OVER_CURRENT', 'SMALL_CURRENT',
      'BMS_SOC', 'SOH_LEVEL', 'IR_RISE', 'BMS_PROTECTION', 'BMS_MOSFET', 'PI_LINK', 'BMS_LINK', 'VIBRATION', 'SENSOR_FAULT',
    ];
    expect(evaluateRules(snapshotOf({}), hw, { nowMs: TA }).map((r) => r.id)).toEqual(ids);
    expect(unevaluatedRules(hw, 'x').map((r) => r.id)).toEqual(ids);
    expect(unevaluatedRules(hw, 'x').every((r) => r.state === 'NOT_EVALUATED' && r.explanation === 'x')).toBe(true);
  });
});

/** Runs the engine over a sequence of inputs one second apart (debounce and hysteresis apply). */
function run(inputs: CaseInput[], startMs = TA): RuleResult[][] {
  let memory = EMPTY_RULE_MEMORY;
  return inputs.map((input, k) => {
    const nowMs = startMs + k * 1000;
    const out = runRules(snapshotOf(input, nowMs), hw, { nowMs, memory });
    memory = out.memory;
    return out.results;
  });
}
const held = (input: CaseInput, seconds = 12): RuleResult[][] => run(Array.from({ length: seconds + 1 }, () => input));

describe('required alert behaviour', () => {
  const rest = (v: number) => ({ pack_current: -0.1, groups: [v, 3.4, 3.4, 3.4], bms_cells: null });
  const charging = (v: number) => ({ pack_current: 3, groups: [v, 3.55, 3.55, 3.55], bms_cells: null, pack_voltage: 14.3 });

  it('while charging, 3.60-3.67 V is the top of charge (info), never an alert', () => {
    const rules = held(charging(3.62)).at(-1)!;
    const r = rules.find((x) => x.id === 'CELL_OVER_VOLTAGE')!;
    expect(r).toMatchObject({ state: 'INFO', packState: 'CHARGE', limitKey: 'cell_over_voltage_charging_v' });
    expect(r.explanation).toMatch(/Top of charge \/ balancing/);
    expect(r.thresholdLabel).toBe('charging: info ≥ 3.60 V · warning ≥ 3.67 V · critical ≥ 3.70 V');
    expect(r.bmsTripLabel).toBe('3.65\u00a0V'); // the DALY's cell over-voltage setting
    // INFO raises no alert
    let alerts: AlertInstance[] = [];
    held(charging(3.62)).forEach((rs, k) => { alerts = advanceAlerts(alerts, rs, TA + k * 1000, 'DEMO'); });
    expect(alerts).toHaveLength(0);
  });

  it('the same 3.62 V at rest is critical (rest limits 3.60 / 3.62 V, BMS trips at 3.65 V)', () => {
    const r = held(rest(3.62)).at(-1)!.find((x) => x.id === 'CELL_OVER_VOLTAGE')!;
    expect(r).toMatchObject({ state: 'CRITICAL', packState: 'REST', limitKey: 'cell_over_voltage_v' });
    expect(r.bmsTripLabel).toBe('3.65 V');
    // while charging 3.65 V (the DALY trip) is the normal end of charge; 3.67 V = BMS slow to cut off; 3.70 V = it did not
    expect(held(charging(3.65)).at(-1)!.find((x) => x.id === 'CELL_OVER_VOLTAGE')!.state).toBe('INFO');
    expect(held(charging(3.67)).at(-1)!.find((x) => x.id === 'CELL_OVER_VOLTAGE')!.state).toBe('WARNING');
    expect(held(charging(3.7)).at(-1)!.find((x) => x.id === 'CELL_OVER_VOLTAGE')!.state).toBe('CRITICAL');
  });

  it('debounce: a cell high for 4 s never raises; for 5 s it does', () => {
    const spike = run([rest(3.61), rest(3.61), rest(3.61), rest(3.61), rest(3.5), rest(3.5), rest(3.5)]);
    expect(spike.every((rs) => rs.find((r) => r.id === 'CELL_OVER_VOLTAGE')!.state === 'PASS')).toBe(true);
    expect(spike[0].find((r) => r.id === 'CELL_OVER_VOLTAGE')!.pendingLabel).toBe('warning in 5 s');
    expect(spike[0].find((r) => r.id === 'CELL_OVER_VOLTAGE')!.explanation).toMatch(/^Waiting 5 s before raising/);
    const hold = run(Array.from({ length: 6 }, () => rest(3.61)));
    expect(hold.map((rs) => rs.find((r) => r.id === 'CELL_OVER_VOLTAGE')!.state)).toEqual(['PASS', 'PASS', 'PASS', 'PASS', 'PASS', 'WARNING']);
  });

  it('hysteresis: a flapping cell fires once and clears only 0.05 V below the limit', () => {
    const values = [3.59, 3.61, 3.6, 3.61, 3.6, 3.61, 3.6, 3.61, 3.6, 3.61, 3.57, 3.56, 3.54];
    const results = run([...Array.from({ length: 6 }, () => rest(3.61)), ...values.map(rest)]);
    let alerts: AlertInstance[] = [];
    results.forEach((rs, k) => { alerts = advanceAlerts(alerts, rs, TA + k * 1000, 'DEMO'); });
    const ov = alerts.filter((a) => a.ruleId === 'CELL_OVER_VOLTAGE');
    expect(ov).toHaveLength(1);
    expect(ov[0].detectedAt).toBe(TA + 5000); // the detection time never moves
    expect(ov[0].bmsTripLabel).toBe('3.65 V');
    // 3.59 .. 3.56 V hold the warning (3.60 - 0.05 = 3.55 V clears it); 3.54 V clears
    expect(results.at(-2)!.find((r) => r.id === 'CELL_OVER_VOLTAGE')!.state).toBe('WARNING');
    expect(ov[0]).toMatchObject({ state: 'CLEARED', clearedAt: TA + (results.length - 1) * 1000 });
  });

  it('ack + clear + re-trigger gives a new ACTIVE alert; the old one stays cleared', () => {
    const hot = (t: number) => evaluateRules(snapshotOf({ temps: { T1: t, T2: 31, T3: 29, T4: 26 } }), hw, { nowMs: TA });
    let alerts = advanceAlerts([], hot(48), TA, 'DEMO');
    const first = alerts.find((a) => a.ruleId === 'TEMP_PACK')!;
    expect(first.state).toBe('ACTIVE');
    alerts = acknowledgeAlert(alerts, first.id, TA + 1000);
    expect(alerts.find((a) => a.id === first.id)!.state).toBe('ACKNOWLEDGED');
    alerts = advanceAlerts(alerts, hot(30), TA + 2000, 'DEMO');
    expect(alerts.find((a) => a.id === first.id)).toMatchObject({ state: 'CLEARED', clearedAt: TA + 2000, detectedAt: TA });
    alerts = advanceAlerts(alerts, hot(49), TA + 3000, 'DEMO');
    const t1 = alerts.filter((a) => a.ruleId === 'TEMP_PACK');
    expect(t1).toHaveLength(2);
    const again = t1.find((a) => a.id !== first.id)!;
    expect(again).toMatchObject({ state: 'ACTIVE', detectedAt: TA + 3000 });
    expect(new Set(alerts.map((a) => a.id)).size).toBe(alerts.length); // stable unique ids
  });

  it('an INFO result clears an open alert like PASS', () => {
    const soc = (v: number) => evaluateRules(snapshotOf({ bms: { soc: v } }), hw, { nowMs: TA });
    let alerts = advanceAlerts([], soc(15), TA, 'DEMO');
    expect(alerts.find((a) => a.ruleId === 'BMS_SOC')!.state).toBe('ACTIVE');
    alerts = advanceAlerts(alerts, soc(100), TA + 1000, 'DEMO');
    expect(alerts.find((a) => a.ruleId === 'BMS_SOC')!.state).toBe('CLEARED');
    expect(alerts.filter((a) => a.ruleId === 'BMS_SOC')).toHaveLength(1);
  });

  it('missing input gives NOT_EVALUATED, never PASS, and does not clear an open alert', () => {
    const missing = evaluateRules(snapshotOf({ temps: { T1: null, T2: null, T3: null, T4: null } }), hw, { nowMs: TA });
    const pack = missing.find((r) => r.id === 'TEMP_PACK')!;
    expect(pack.state).toBe('NOT_EVALUATED');
    expect(pack.observed).toBeNull();
    let alerts = advanceAlerts([], evaluateRules(snapshotOf({ temps: { T1: 50, T2: 31, T3: 29, T4: 26 } }), hw, { nowMs: TA }), TA, 'DEMO');
    alerts = advanceAlerts(alerts, missing, TA + 1000, 'DEMO');
    expect(alerts.find((a) => a.ruleId === 'TEMP_PACK')!.state).toBe('ACTIVE');
  });
});

describe('alert lifecycle details', () => {
  it('an escalation to critical needs a new acknowledgement; nothing changes when nothing changed', () => {
    const at = (v: number) => evaluateRules(snapshotOf({ temps: { T1: v - 2, T2: v - 1, T3: v, T4: v - 3 } }), hw, { nowMs: TA });
    let rules = at(47); // above the 45 °C warning (discharging)
    let alerts = advanceAlerts([], rules, TA, 'DEMO');
    const id = alerts.find((a) => a.ruleId === 'TEMP_PACK')!.id;
    alerts = acknowledgeAlert(alerts, id, TA + 1);
    expect(advanceAlerts(alerts, rules, TA + 2, 'DEMO')).toBe(alerts); // same values: same array
    rules = at(57); // at or above the 55 °C critical
    alerts = advanceAlerts(alerts, rules, TA + 3, 'DEMO');
    expect(alerts.find((a) => a.id === id)).toMatchObject({ state: 'ACTIVE', severity: 'CRITICAL', peak: 'CRITICAL', detectedAt: TA });
    expect(summariseAlerts(alerts)).toMatchObject({ open: 1, critical: true, unacknowledgedCritical: true });
    alerts = closeOpenAlerts(alerts, TA + 4, 'Data source changed');
    expect(summariseAlerts(alerts)).toMatchObject({ open: 0, critical: false });
  });

  it('parses the backend rule results (HARDWARE: the backend is the authority)', () => {
    const parsed = parseBackendRules([
      {
        id: 'CELL_OVER_VOLTAGE', name: 'Cell high', state: 'INFO', target_kind: 'GROUP', target_id: 'S2', observed: 3.62,
        observed_label: '3.620 V on S2 (DALY)', threshold_label: 'charging: info ≥ 3.60 V', provenance: 'MEASURED', explanation: 'x',
        bms_trip_label: '', limit_key: 'cell_over_voltage_charging_v', pack_state: 'CHARGE', pending_label: '',
      },
      { id: 'TEMP_PACK', name: 'Pack temperature (BMS probes)', state: 'PASS', target_kind: 'PROBE', target_id: 'T4', observed: 30, provenance: 'MEASURED', pending_label: 'warning in 4 s', bms_trip_label: '60 °C' },
      { id: 'SOH_LEVEL', name: 'State of health', state: 'INFO', target_kind: 'PACK', target_id: 'P', observed: 88, provenance: 'ESTIMATED' },
      { id: 'TEMP_T2', name: 'T2', state: 'NOT_EVALUATED', target_kind: 'PROBE', target_id: 'T2', observed: null, provenance: 'MEASURED' },
      { id: 'BAD', state: 'MAYBE', target_kind: 'PROBE' },
    ]);
    expect(parsed).toHaveLength(4);
    expect(parsed![0]).toMatchObject({ id: 'CELL_OVER_VOLTAGE', state: 'INFO', target: { kind: 'GROUP', id: 'S2' }, limitKey: 'cell_over_voltage_charging_v', packState: 'CHARGE' });
    expect(parsed![1]).toMatchObject({ pendingLabel: 'warning in 4 s', bmsTripLabel: '60 °C', packState: null, limitKey: null });
    expect(parsed![2].provenance).toBe('ESTIMATED');
    expect(parsed![3].provenance).toBe('UNAVAILABLE');
    expect(parseBackendRules({})).toBeNull();
  });
});

describe('alert peak', () => {
  it('keeps the worst value seen (lowest for under-voltage)', () => {
    const cur = (v: number) => evaluateRules(snapshotOf({ pack_current: v }), hw, { nowMs: TA });
    let alerts = advanceAlerts([], cur(-16), TA, 'DEMO');
    alerts = advanceAlerts(alerts, cur(-17.5), TA + 1, 'DEMO');
    alerts = advanceAlerts(alerts, cur(-16.5), TA + 2, 'DEMO');
    expect(alerts.find((a) => a.ruleId === 'DISCHARGE_OVER_CURRENT')).toMatchObject({ peakValue: 17.5, lastValue: 16.5 });
    const uv = (v: number) => evaluateRules(snapshotOf({ groups: [v, 3.2, 3.2, 3.2], bms_cells: null }), hw, { nowMs: TA });
    let low = advanceAlerts([], uv(2.95), TA, 'DEMO');
    low = advanceAlerts(low, uv(2.9), TA + 1, 'DEMO');
    low = advanceAlerts(low, uv(2.98), TA + 2, 'DEMO');
    expect(low.find((a) => a.ruleId === 'CELL_UNDER_VOLTAGE')!.peakValue).toBe(2.9);
  });
});
