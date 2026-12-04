import { describe, expect, it } from 'vitest';
import cases from '../../shared/alert_rule_cases.json';
import { acknowledgeAlert, advanceAlerts, closeOpenAlerts, summariseAlerts, type AlertInstance } from '../alerts/lifecycle';
import { evaluateRules, parseBackendRules, unevaluatedRules, type RuleResult, type RuleState } from '../rules/ruleEngine';
import { buildUnavailableSnapshot, deriveImbalanceMv } from '../services/snapshotBuilders';
import { measurement, type Measurement, type TelemetrySnapshot } from '../types/measurement';
import { hw, T0 } from './helpers';

type CaseInput = Record<string, unknown>;

/** Builds a snapshot from a shared case (the backend builds its rule inputs from the same case). */
function snapshotOf(input: CaseInput, nowMs = T0): TelemetrySnapshot {
  const x = { ...cases.base, ...input } as typeof cases.base & { groups: (number | null)[] | null; bms_cells: (number | null)[] | null; accel: number[] | null; temps: Record<string, number | null>; bms_age_s: number | null; stream_age_s: number | null };
  const at = x.stream_age_s === null ? null : nowMs - x.stream_age_s * 1000;
  const m = <T,>(v: T | null | undefined): Measurement<T> => measurement(v, 'SIMULATED', 'case', at);
  const stream = x.stream_age_s === null ? 'DOWN' : x.stream_age_s * 1000 <= hw.timeouts.streamStaleMs ? 'UP' : x.stream_age_s * 1000 <= hw.timeouts.piLinkLostMs ? 'STALE' : 'DOWN';
  const base = buildUnavailableSnapshot('DEMO', hw, '', { backend: 'NOT_APPLICABLE', stream, bms: 'UP' });
  const groups = (x.groups ?? []).map((v) => m(v));
  const bmsCells = (x.bms_cells ?? Array.from({ length: hw.pack.seriesCount }, () => null)).map((v) => m(v));
  return {
    ...base,
    at,
    receivedAt: at,
    provenance: 'SIMULATED',
    unavailableReason: null,
    packVoltage: m(x.pack_voltage),
    packCurrent: m(x.pack_current),
    groupVoltages: groups,
    imbalanceMv: deriveImbalanceMv(groups, bmsCells, at),
    temperatures: hw.probes.map((p) => ({ ...m(x.temps[p.id] ?? null), probeId: p.id })),
    accel: { x: m(x.accel?.[0] ?? null), y: m(x.accel?.[1] ?? null), z: m(x.accel?.[2] ?? null) },
    bms: { ...base.bms, cellVoltages: bmsCells, lastFrameAt: x.bms_age_s === null ? null : nowMs - x.bms_age_s * 1000 },
  };
}

const prevOf = (states: Record<string, string> | undefined): RuleResult[] | undefined =>
  states ? Object.entries(states).map(([id, state]) => ({ id, state: state as RuleState }) as RuleResult) : undefined;

const evalCase = (input: CaseInput, prev?: Record<string, string>) =>
  Object.fromEntries(evaluateRules(snapshotOf(input), hw, { nowMs: T0, prev: prevOf(prev) }).map((r) => [r.id, r]));

describe('the shared rule cases (the backend runs the same file)', () => {
  for (const c of cases.cases) {
    it(c.name, () => {
      const by = evalCase(c.input as CaseInput, (c as { prev?: Record<string, string> }).prev);
      for (const [id, state] of Object.entries(c.expect)) expect(by[id]?.state, id).toBe(state);
      for (const [id, target] of Object.entries((c as { target?: Record<string, string> }).target ?? {})) expect(by[id].target.id).toBe(target);
    });
  }

  it('reports the same rule ids in the same order as the backend', () => {
    expect(evaluateRules(snapshotOf({}), hw, { nowMs: T0 }).map((r) => r.id)).toEqual([
      'CELL_OVER_VOLTAGE', 'CELL_UNDER_VOLTAGE', 'CELL_IMBALANCE', 'DISCHARGE_OVER_CURRENT', 'CHARGE_OVER_CURRENT',
      'TEMP_PACK', 'PI_LINK', 'BMS_LINK', 'SENSOR_FAULT',
    ]);
    expect(unevaluatedRules(hw, 'x').map((r) => r.id)).toEqual(evaluateRules(snapshotOf({}), hw, { nowMs: T0 }).map((r) => r.id));
  });
});

describe('required alert behaviour', () => {
  it('3.65 V per cell does not fire', () => {
    expect(evalCase({ groups: [3.65, 3.65, 3.65, 3.65], bms_cells: [3.65, 3.65, 3.65, 3.65] }).CELL_OVER_VOLTAGE.state).toBe('PASS');
  });

  it('3.66 V fires a warning', () => {
    const r = evalCase({ groups: [3.65, 3.66, 3.65, 3.65], bms_cells: null }).CELL_OVER_VOLTAGE;
    expect(r.state).toBe('WARNING');
    expect(r.target.id).toBe('S2');
  });

  it('a flapping value fires once', () => {
    let rules: RuleResult[] = [];
    let alerts: AlertInstance[] = [];
    const values = [3.64, 3.66, 3.649, 3.661, 3.65, 3.662, 3.648, 3.66];
    values.forEach((v, k) => {
      rules = evaluateRules(snapshotOf({ groups: [v, 3.6, 3.6, 3.6], bms_cells: null }), hw, { nowMs: T0 + k * 1000, prev: rules });
      alerts = advanceAlerts(alerts, rules, T0 + k * 1000, 'DEMO');
    });
    const ov = alerts.filter((a) => a.ruleId === 'CELL_OVER_VOLTAGE');
    expect(ov).toHaveLength(1);
    expect(ov[0].state).toBe('ACTIVE');
    expect(ov[0].detectedAt).toBe(T0 + 1000); // the detection time never moves
    // without hysteresis the same values would have fired four times
    let raw: AlertInstance[] = [];
    values.forEach((v, k) => {
      raw = advanceAlerts(raw, evaluateRules(snapshotOf({ groups: [v, 3.6, 3.6, 3.6], bms_cells: null }), hw, { nowMs: T0 + k * 1000 }), T0 + k * 1000, 'DEMO');
    });
    expect(raw.filter((a) => a.ruleId === 'CELL_OVER_VOLTAGE')).toHaveLength(4);
  });

  it('ack + clear + re-trigger gives a new ACTIVE alert; the old one stays cleared', () => {
    const hot = (t: number) => evaluateRules(snapshotOf({ temps: { T1: t, T2: 31, T3: 29, T4: 26 } }), hw, { nowMs: T0 });
    let alerts = advanceAlerts([], hot(48), T0, 'DEMO');
    const first = alerts.find((a) => a.ruleId === 'TEMP_PACK')!;
    expect(first.state).toBe('ACTIVE');
    alerts = acknowledgeAlert(alerts, first.id, T0 + 1000);
    expect(alerts.find((a) => a.id === first.id)!.state).toBe('ACKNOWLEDGED');
    alerts = advanceAlerts(alerts, hot(30), T0 + 2000, 'DEMO');
    expect(alerts.find((a) => a.id === first.id)).toMatchObject({ state: 'CLEARED', clearedAt: T0 + 2000, detectedAt: T0 });
    alerts = advanceAlerts(alerts, hot(49), T0 + 3000, 'DEMO');
    const t1 = alerts.filter((a) => a.ruleId === 'TEMP_PACK');
    expect(t1).toHaveLength(2);
    const again = t1.find((a) => a.id !== first.id)!;
    expect(again).toMatchObject({ state: 'ACTIVE', detectedAt: T0 + 3000 });
    expect(new Set(alerts.map((a) => a.id)).size).toBe(alerts.length); // stable unique ids
  });

  it('missing input gives NOT_EVALUATED, never PASS, and does not clear an open alert', () => {
    const missing = evaluateRules(snapshotOf({ temps: { T1: null, T2: null, T3: null, T4: null } }), hw, { nowMs: T0 });
    const pack = missing.find((r) => r.id === 'TEMP_PACK')!;
    expect(pack.state).toBe('NOT_EVALUATED');
    expect(pack.observed).toBeNull();
    let alerts = advanceAlerts([], evaluateRules(snapshotOf({ temps: { T1: 50, T2: 31, T3: 29, T4: 26 } }), hw, { nowMs: T0 }), T0, 'DEMO');
    alerts = advanceAlerts(alerts, missing, T0 + 1000, 'DEMO');
    expect(alerts.find((a) => a.ruleId === 'TEMP_PACK')!.state).toBe('ACTIVE');
  });
});

describe('alert lifecycle details', () => {
  it('an escalation to critical needs a new acknowledgement; nothing changes when nothing changed', () => {
    const at = (v: number, prev?: RuleResult[]) => evaluateRules(snapshotOf({ temps: { T1: 30, T2: 31, T3: v, T4: 26 } }), hw, { nowMs: T0, prev });
    let rules = at(47); // above the 45 °C warning of a BMS probe
    let alerts = advanceAlerts([], rules, T0, 'DEMO');
    const id = alerts.find((a) => a.ruleId === 'TEMP_PACK')!.id;
    alerts = acknowledgeAlert(alerts, id, T0 + 1);
    expect(advanceAlerts(alerts, rules, T0 + 2, 'DEMO')).toBe(alerts); // same values: same array
    rules = at(57, rules); // above its 55 °C critical
    alerts = advanceAlerts(alerts, rules, T0 + 3, 'DEMO');
    expect(alerts.find((a) => a.id === id)).toMatchObject({ state: 'ACTIVE', severity: 'CRITICAL', peak: 'CRITICAL', detectedAt: T0 });
    expect(summariseAlerts(alerts)).toMatchObject({ open: 1, critical: true, unacknowledgedCritical: true });
    alerts = closeOpenAlerts(alerts, T0 + 4, 'Data source changed');
    expect(summariseAlerts(alerts)).toMatchObject({ open: 0, critical: false });
  });

  it('parses the backend rule results (HARDWARE: the backend is the authority)', () => {
    const parsed = parseBackendRules([
      { id: 'TEMP_T3', name: 'Heatsink temperature (T3)', state: 'WARNING', target_kind: 'PROBE', target_id: 'T3', observed: 72.1, observed_label: '72.1 °C', threshold_label: 'warning > 70 °C', provenance: 'MEASURED', explanation: 'x' },
      { id: 'TEMP_T2', name: 'T2', state: 'NOT_EVALUATED', target_kind: 'PROBE', target_id: 'T2', observed: null, provenance: 'MEASURED' },
      { id: 'BAD', state: 'MAYBE', target_kind: 'PROBE' },
    ]);
    expect(parsed).toHaveLength(2);
    expect(parsed![0]).toMatchObject({ id: 'TEMP_T3', state: 'WARNING', target: { kind: 'PROBE', id: 'T3' }, observed: 72.1, provenance: 'MEASURED' });
    expect(parsed![1].provenance).toBe('UNAVAILABLE');
    expect(parseBackendRules({})).toBeNull();
  });
});

describe('alert peak', () => {
  it('keeps the worst value seen (lowest for under-voltage)', () => {
    const t3 = (v: number) => evaluateRules(snapshotOf({ temps: { T1: 30, T2: 31, T3: v, T4: 26 } }), hw, { nowMs: T0 });
    let alerts = advanceAlerts([], t3(71), T0, 'DEMO');
    alerts = advanceAlerts(alerts, t3(74), T0 + 1, 'DEMO');
    alerts = advanceAlerts(alerts, t3(72), T0 + 2, 'DEMO');
    expect(alerts[0]).toMatchObject({ peakValue: 74, lastValue: 72 });
    const uv = (v: number) => evaluateRules(snapshotOf({ groups: [v, 3.0, 3.0, 3.0], bms_cells: null }), hw, { nowMs: T0 });
    let low = advanceAlerts([], uv(2.75), T0, 'DEMO');
    low = advanceAlerts(low, uv(2.7), T0 + 1, 'DEMO');
    low = advanceAlerts(low, uv(2.78), T0 + 2, 'DEMO');
    expect(low.find((a) => a.ruleId === 'CELL_UNDER_VOLTAGE')!.peakValue).toBe(2.7);
  });
});
