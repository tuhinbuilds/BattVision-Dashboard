import { describe, expect, it } from 'vitest';
import { activeAlerts, evaluateRules, overallRuleState, RuleResult } from '../rules/ruleEngine';
import { snapshotFromBackendPacket, BackendTelemetryPayload } from '../services/backendApiService';
import { buildUnavailableSnapshot } from '../services/snapshotBuilders';
import { hw, T0 } from './helpers';

const packet = (over: Partial<BackendTelemetryPayload> = {}): BackendTelemetryPayload => ({
  schema_version: '1.0',
  device_id: 'ESP32-TEST',
  sequence: 1,
  timestamp: new Date(T0).toISOString(),
  source: 'SERIAL_HARDWARE',
  pack_voltage: 13.2,
  pack_current: 5.1,
  state_of_charge: 80,
  temperatures: { 'TEMP-01': 30, 'TEMP-02': 31, 'TEMP-03': 55, 'TEMP-04': 26 },
  accelerometer: { x: 0.001, y: 0.002, z: 1.001 },
  gyroscope: { x: 0.1, y: 0.1, z: 0.1 },
  cell_voltages: [3.3, 3.3, 3.3, 3.3],
  ...over,
});

const evaluate = (over: Partial<BackendTelemetryPayload> = {}): RuleResult[] => {
  const snap = snapshotFromBackendPacket(packet(over), hw, { receivedAt: T0, prevBmsLastFrameAt: null });
  return evaluateRules(snap, hw, { nowMs: T0 });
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

  it('the heatsink probe T3 uses 70 / 85 °C; the 45 °C cell limit never applies to it', () => {
    const at60 = evaluate({ temperatures: { 'TEMP-01': 30, 'TEMP-02': 31, 'TEMP-03': 60, 'TEMP-04': 26 } });
    expect(state(at60, 'TEMP_T3')).toBe('PASS');
    const at72 = evaluate({ temperatures: { 'TEMP-01': 30, 'TEMP-02': 31, 'TEMP-03': 72, 'TEMP-04': 26 } });
    expect(state(at72, 'TEMP_T3')).toBe('WARNING');
    const at86 = evaluate({ temperatures: { 'TEMP-01': 30, 'TEMP-02': 31, 'TEMP-03': 86, 'TEMP-04': 26 } });
    expect(state(at86, 'TEMP_T3')).toBe('CRITICAL');
  });

  it('cell and ambient probes use 45 / 55 °C', () => {
    const rules = evaluate({ temperatures: { 'TEMP-01': 46, 'TEMP-02': 56, 'TEMP-03': 50, 'TEMP-04': 45 } });
    expect(state(rules, 'TEMP_T1')).toBe('WARNING');
    expect(state(rules, 'TEMP_T2')).toBe('CRITICAL');
    expect(state(rules, 'TEMP_T4')).toBe('PASS');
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
    expect(state(rules, 'TEMP_T1')).toBe('NOT_EVALUATED');
    expect(state(rules, 'TEMP_T2')).toBe('PASS');
    expect(state(rules, 'SENSOR_FAULT')).toBe('WARNING');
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
