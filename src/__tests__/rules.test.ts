import { describe, expect, it } from 'vitest';
import { activeAlerts, evaluateRules, overallRuleState, RuleResult } from '../rules/ruleEngine';
import { snapshotFromBackendPacket, BackendTelemetryPayload } from '../services/backendApiService';
import { buildUnavailableSnapshot } from '../services/snapshotBuilders';
import { designHw, hw, T0 } from './helpers';

const packet = (over: Partial<BackendTelemetryPayload> = {}): BackendTelemetryPayload => ({
  schema_version: '1.0',
  device_id: 'ESP32-TEST',
  sequence: 1,
  timestamp: new Date(T0).toISOString(),
  source: 'SERIAL_HARDWARE',
  pack_voltage: 13.2,
  pack_current: 5.1,
  state_of_charge: 80,
  temperatures: { 'TEMP-01': 30, 'TEMP-02': 31, 'TEMP-03': 29, 'TEMP-04': 26 },
  accelerometer: { x: 0.001, y: 0.002, z: 1.001 },
  gyroscope: { x: 0.1, y: 0.1, z: 0.1 },
  cell_voltages: [3.3, 3.3, 3.3, 3.3],
  ...over,
});

const evaluate = (over: Partial<BackendTelemetryPayload> = {}, cfg = hw): RuleResult[] => {
  const snap = snapshotFromBackendPacket(packet(over), cfg, { receivedAt: T0, prevBmsLastFrameAt: null });
  return evaluateRules(snap, cfg, { nowMs: T0 });
};
const state = (rules: RuleResult[], id: string): string => rules.find((r) => r.id === id)?.state ?? 'MISSING';

describe('alert rules use the shared thresholds', () => {
  it('a normal end of charge at exactly 3.65 V per cell raises NO over-voltage alert', () => {
    const rules = evaluate({ pack_voltage: 14.6, pack_current: -0.25, cell_voltages: [3.65, 3.65, 3.65, 3.65] });
    expect(state(rules, 'CELL_OVER_VOLTAGE')).toBe('PASS');
    expect(activeAlerts(rules).map((r) => r.id)).not.toContain('CELL_OVER_VOLTAGE');
  });

  it('3.66 V is a warning and 3.71 V is critical', () => {
    expect(state(evaluate({ cell_voltages: [3.3, 3.66, 3.3, 3.3] }), 'CELL_OVER_VOLTAGE')).toBe('WARNING');
    expect(state(evaluate({ cell_voltages: [3.3, 3.71, 3.3, 3.3] }), 'CELL_OVER_VOLTAGE')).toBe('CRITICAL');
    const r = evaluate({ cell_voltages: [3.3, 3.71, 3.3, 3.3] }).find((x) => x.id === 'CELL_OVER_VOLTAGE')!;
    expect(r.target).toEqual({ kind: 'GROUP', id: 'S2' });
  });

  it('under-voltage: below 2.80 V warning, below 2.60 V critical, exactly 2.80 V passes', () => {
    expect(state(evaluate({ cell_voltages: [3.2, 3.2, 2.8, 3.2] }), 'CELL_UNDER_VOLTAGE')).toBe('PASS');
    expect(state(evaluate({ cell_voltages: [3.2, 3.2, 2.79, 3.2] }), 'CELL_UNDER_VOLTAGE')).toBe('WARNING');
    expect(state(evaluate({ cell_voltages: [3.2, 3.2, 2.59, 3.2] }), 'CELL_UNDER_VOLTAGE')).toBe('CRITICAL');
  });

  it('imbalance: 50 mV passes, 70 mV warns, 120 mV is critical', () => {
    expect(state(evaluate({ cell_voltages: [3.3, 3.3, 3.25, 3.3] }), 'CELL_IMBALANCE')).toBe('PASS');
    expect(state(evaluate({ cell_voltages: [3.3, 3.3, 3.23, 3.3] }), 'CELL_IMBALANCE')).toBe('WARNING');
    expect(state(evaluate({ cell_voltages: [3.3, 3.3, 3.18, 3.3] }), 'CELL_IMBALANCE')).toBe('CRITICAL');
  });

  it('current: discharge and charge have separate limits', () => {
    expect(state(evaluate({ pack_current: 5.1 }), 'DISCHARGE_OVER_CURRENT')).toBe('PASS');
    expect(state(evaluate({ pack_current: 8.5 }), 'DISCHARGE_OVER_CURRENT')).toBe('WARNING');
    expect(state(evaluate({ pack_current: 10.5 }), 'DISCHARGE_OVER_CURRENT')).toBe('CRITICAL');
    expect(state(evaluate({ pack_current: -5.0 }), 'CHARGE_OVER_CURRENT')).toBe('PASS');
    expect(state(evaluate({ pack_current: -6.5 }), 'CHARGE_OVER_CURRENT')).toBe('WARNING');
    expect(state(evaluate({ pack_current: -7.5 }), 'CHARGE_OVER_CURRENT')).toBe('CRITICAL');
    // a charge current never trips the discharge rule
    expect(state(evaluate({ pack_current: -7.5 }), 'DISCHARGE_OVER_CURRENT')).toBe('PASS');
  });

  it('as built, one pack rule judges the hottest of the four BMS probes on the 45 / 55 °C limits', () => {
    const rules = evaluate({ temperatures: { 'TEMP-01': 46, 'TEMP-02': 56, 'TEMP-03': 50, 'TEMP-04': 45 } });
    expect(rules.filter((r) => r.id.startsWith('TEMP_')).map((r) => r.id)).toEqual(['TEMP_PACK']);
    const pack = rules.find((r) => r.id === 'TEMP_PACK')!;
    expect(pack).toMatchObject({ state: 'CRITICAL', name: 'Pack temperature (hottest BMS probe)', target: { kind: 'PROBE', id: 'T2' }, observed: 56 });
    expect(pack.observedLabel).toBe('56.0\u00a0°C on T2');
    expect(pack.thresholdLabel).toContain('45');
    expect(state(evaluate({ temperatures: { 'TEMP-01': 44, 'TEMP-02': 45, 'TEMP-03': 30, 'TEMP-04': 26 } }), 'TEMP_PACK')).toBe('PASS'); // at the limit
  });

  it('readings and faults are named after the DALY, the only source in this build', () => {
    const over = evaluate({ cell_voltages: [3.3, 3.71, 3.3, 3.3] }).find((r) => r.id === 'CELL_OVER_VOLTAGE')!;
    expect(over.observedLabel).toContain('on S2 (DALY)');
    const fault = evaluate({ pack_current: null, temperatures: { 'TEMP-01': null, 'TEMP-02': 31, 'TEMP-03': 29, 'TEMP-04': 26 } })
      .find((r) => r.id === 'SENSOR_FAULT')!;
    expect(fault.state).toBe('WARNING');
    expect(fault.observedLabel).toContain('DALY current');
    expect(fault.observedLabel).toContain('DALY probe T1');
    expect(fault.observedLabel).not.toMatch(/INA226|ADS1115|DS18B20/);
    // the gyroscope is not read by this firmware: a null gyroscope is not a sensor fault
    expect(state(evaluate({ gyroscope: { x: null, y: null, z: null } }), 'SENSOR_FAULT')).toBe('PASS');
  });

  it('with a heatsink probe fitted (design config), T3 uses 70 / 85 °C and never the cell limit', () => {
    const at = (t3: number) => evaluate({ temperatures: { 'TEMP-01': 30, 'TEMP-02': 31, 'TEMP-03': t3, 'TEMP-04': 26 } }, designHw);
    expect(state(at(60), 'TEMP_T3')).toBe('PASS');
    expect(state(at(72), 'TEMP_T3')).toBe('WARNING');
    expect(state(at(86), 'TEMP_T3')).toBe('CRITICAL');
    expect(at(72).find((r) => r.id === 'TEMP_T3')!.name).toBe('Heatsink temperature (T3)');
    const over = evaluate({ cell_voltages: [3.3, 3.71, 3.3, 3.3] }, designHw).find((r) => r.id === 'CELL_OVER_VOLTAGE')!;
    expect(over.observedLabel).toContain('ADS1115 tap');
  });

  it('missing inputs are NOT_EVALUATED, never PASS', () => {
    const rules = evaluate({
      pack_current: null,
      cell_voltages: null,
      temperatures: { 'TEMP-01': null, 'TEMP-02': 31, 'TEMP-03': 50, 'TEMP-04': 26 },
    });
    expect(state(rules, 'CELL_OVER_VOLTAGE')).toBe('NOT_EVALUATED');
    expect(state(rules, 'CELL_UNDER_VOLTAGE')).toBe('NOT_EVALUATED');
    expect(state(rules, 'CELL_IMBALANCE')).toBe('NOT_EVALUATED');
    expect(state(rules, 'DISCHARGE_OVER_CURRENT')).toBe('NOT_EVALUATED');
    expect(state(rules, 'CHARGE_OVER_CURRENT')).toBe('NOT_EVALUATED');
    // T1 missing: the pack rule judges the three probes that report (T3 at 50 °C warns), and
    // the missing probe is a sensor fault
    expect(state(rules, 'TEMP_PACK')).toBe('WARNING');
    expect(state(rules, 'SENSOR_FAULT')).toBe('WARNING');
    expect(rules.find((r) => r.id === 'SENSOR_FAULT')!.observedLabel).toContain('DALY probe T1');
  });

  it('with no data at all nothing passes', () => {
    const snap = buildUnavailableSnapshot('HARDWARE', hw, 'Backend not connected', { backend: 'DOWN', stream: 'DOWN', bms: 'DOWN' });
    const rules = evaluateRules(snap, hw, { nowMs: T0 });
    expect(rules.some((r) => r.state === 'PASS')).toBe(false);
    expect(state(rules, 'PI_LINK')).toBe('WARNING');
    expect(rules.filter((r) => r.id !== 'PI_LINK').every((r) => r.state === 'NOT_EVALUATED')).toBe(true);
    expect(overallRuleState(rules)).toBe('WARNING');
  });

  it('link rules use the configured timeouts (BMS 5 s, Pi 10 s)', () => {
    const withBms = snapshotFromBackendPacket(
      packet({ bms: { cell_voltages: [3.3, 3.3, 3.3, 3.3], soc: 80, chg_mos: true, dsg_mos: true, cycles: 3 } }),
      hw,
      { receivedAt: T0, prevBmsLastFrameAt: null }
    );
    expect(state(evaluateRules(withBms, hw, { nowMs: T0 + 4000 }), 'BMS_LINK')).toBe('PASS');
    expect(state(evaluateRules(withBms, hw, { nowMs: T0 + 6000 }), 'BMS_LINK')).toBe('WARNING');
    expect(state(evaluateRules(withBms, hw, { nowMs: T0 + 9000 }), 'PI_LINK')).toBe('PASS');
    expect(state(evaluateRules(withBms, hw, { nowMs: T0 + 11000 }), 'PI_LINK')).toBe('WARNING');
  });
});
