import { describe, expect, it } from 'vitest';
import {
  activeAlerts,
  EMPTY_RULE_MEMORY,
  evaluateRules,
  infoNotes,
  levelFor,
  limitLabel,
  overallRuleState,
  packStateOf,
  RuleResult,
  runRules,
} from '../rules/ruleEngine';
import { snapshotFromBackendPacket, BackendTelemetryPayload } from '../services/backendApiService';
import { buildUnavailableSnapshot } from '../services/snapshotBuilders';
import { designHw, hw, T0 } from './helpers';

const BMS = { cell_voltages: [3.3, 3.3, 3.3, 3.3], soc: 60, chg_mos: true, dsg_mos: true, cycles: 3, state: null, protection_flags: [], fault_code: null };

const packet = (over: Partial<BackendTelemetryPayload> = {}): BackendTelemetryPayload => ({
  schema_version: '1.0',
  device_id: 'ESP32-TEST',
  sequence: 1,
  timestamp: new Date(T0).toISOString(),
  source: 'SERIAL_HARDWARE',
  pack_voltage: 13.2,
  pack_current: -5.1,
  state_of_charge: 80,
  temperatures: { 'TEMP-01': 30, 'TEMP-02': 31, 'TEMP-03': 29, 'TEMP-04': 27 },
  accelerometer: { x: 0.001, y: 0.002, z: 1.001 },
  gyroscope: { x: 0.1, y: 0.1, z: 0.1 },
  cell_voltages: [3.3, 3.3, 3.3, 3.3],
  bms: BMS,
  ...over,
});

/** A pack whose four groups read `cells` (DALY block and packet alike). */
const cells = (v: number[], over: Partial<BackendTelemetryPayload> = {}): Partial<BackendTelemetryPayload> => ({
  cell_voltages: v,
  bms: { ...BMS, cell_voltages: v },
  ...over,
});

const snap = (over: Partial<BackendTelemetryPayload> = {}, cfg = hw) =>
  snapshotFromBackendPacket(packet(over), cfg, { receivedAt: T0, prevBmsLastFrameAt: null });

/** One-off judgement: the level each rule reaches once its debounce has passed. */
const evaluate = (over: Partial<BackendTelemetryPayload> = {}, cfg = hw): RuleResult[] => evaluateRules(snap(over, cfg), cfg, { nowMs: T0 });
const rule = (rules: RuleResult[], id: string): RuleResult => rules.find((r) => r.id === id)!;
const state = (rules: RuleResult[], id: string): string => rules.find((r) => r.id === id)?.state ?? 'MISSING';
const REST = { pack_current: -0.1 };
const CHARGING = { pack_current: 3 };

describe('pack state from the sign of the current', () => {
  it('canonical current (+ = charge): charging from +0.3 A, discharging from -0.3 A, else the DALY state, else rest', () => {
    expect(packStateOf(0.3, null, 0.3)).toBe('CHARGE');
    expect(packStateOf(-0.3, null, 0.3)).toBe('DISCHARGE');
    expect(packStateOf(0.29, null, 0.3)).toBe('REST');
    expect(packStateOf(-0.29, null, 0.3)).toBe('REST');
    expect(packStateOf(0.1, 'CHARGE', 0.3)).toBe('CHARGE');
    expect(packStateOf(null, 'IDLE', 0.3)).toBe('REST');
  });

  it('the DALY state decides inside the dead-band', () => {
    const r = rule(evaluate(cells([3.62, 3.55, 3.55, 3.55], { pack_current: -0.1, bms: { ...BMS, cell_voltages: [3.62, 3.55, 3.55, 3.55], state: 'CHARGE' } })), 'CELL_OVER_VOLTAGE');
    expect(r).toMatchObject({ state: 'INFO', packState: 'CHARGE' });
  });
});

describe('1-2. cell high and low', () => {
  it('at rest or discharging: warning from 3.60 V, critical from 3.62 V', () => {
    expect(state(evaluate(cells([3.3, 3.59, 3.3, 3.3], REST)), 'CELL_OVER_VOLTAGE')).toBe('PASS');
    expect(state(evaluate(cells([3.3, 3.6, 3.3, 3.3], REST)), 'CELL_OVER_VOLTAGE')).toBe('WARNING');
    expect(state(evaluate(cells([3.3, 3.62, 3.3, 3.3])), 'CELL_OVER_VOLTAGE')).toBe('CRITICAL');
    const r = rule(evaluate(cells([3.3, 3.62, 3.3, 3.3])), 'CELL_OVER_VOLTAGE');
    expect(r).toMatchObject({ target: { kind: 'GROUP', id: 'S2' }, packState: 'DISCHARGE', bmsTripLabel: '3.65 V' });
    expect(r.thresholdLabel).toBe('rest or discharge: warning ≥ 3.60 V · critical ≥ 3.62 V');
  });

  it('while charging: 3.60-3.67 V is info "top of charge / balancing" (3.65 V is the DALY trip), 3.67 V warns, 3.70 V is critical', () => {
    expect(state(evaluate(cells([3.55, 3.59, 3.55, 3.55], CHARGING)), 'CELL_OVER_VOLTAGE')).toBe('PASS');
    for (const v of [3.6, 3.62, 3.65, 3.669]) {
      const r = rule(evaluate(cells([3.55, v, 3.55, 3.55], CHARGING)), 'CELL_OVER_VOLTAGE');
      expect(r.state).toBe('INFO');
      expect(r.explanation).toContain('Top of charge / balancing');
    }
    const slow = rule(evaluate(cells([3.55, 3.67, 3.55, 3.55], CHARGING)), 'CELL_OVER_VOLTAGE');
    expect(slow.state).toBe('WARNING');
    expect(slow.explanation).toBe("S2 is above the DALY's 3.65 V trip: the BMS is slow to cut off.");
    const stuck = rule(evaluate(cells([3.55, 3.7, 3.55, 3.55], CHARGING)), 'CELL_OVER_VOLTAGE');
    expect(stuck.state).toBe('CRITICAL');
    expect(stuck.explanation).toContain('the BMS did not cut off');
    expect(infoNotes(evaluate(cells([3.55, 3.62, 3.55, 3.55], CHARGING))).map((r) => r.id)).toContain('CELL_OVER_VOLTAGE');
    expect(activeAlerts(evaluate(cells([3.55, 3.62, 3.55, 3.55], CHARGING))).map((r) => r.id)).not.toContain('CELL_OVER_VOLTAGE');
  });

  it('cell low: warning at 3.00 V, critical at 2.80 V (inclusive)', () => {
    expect(state(evaluate(cells([3.2, 3.2, 3.01, 3.2])), 'CELL_UNDER_VOLTAGE')).toBe('PASS');
    expect(state(evaluate(cells([3.2, 3.2, 3.0, 3.2])), 'CELL_UNDER_VOLTAGE')).toBe('WARNING');
    expect(state(evaluate(cells([3.2, 3.2, 2.8, 3.2])), 'CELL_UNDER_VOLTAGE')).toBe('CRITICAL');
    expect(rule(evaluate(cells([3.2, 3.2, 2.8, 3.2])), 'CELL_UNDER_VOLTAGE').bmsTripLabel).toBe('2.50 V');
  });
});

describe('3. pack high and low', () => {
  it('rest or discharge: 14.40 V warns, 14.50 V is critical; charging: the 14.6 V CV is info, 14.7 V warns, 14.8 V is critical', () => {
    expect(state(evaluate({ pack_voltage: 14.4, ...REST }), 'PACK_OVER_VOLTAGE')).toBe('WARNING');
    expect(state(evaluate({ pack_voltage: 14.5, ...REST }), 'PACK_OVER_VOLTAGE')).toBe('CRITICAL');
    expect(state(evaluate({ pack_voltage: 14.3, ...CHARGING }), 'PACK_OVER_VOLTAGE')).toBe('PASS');
    const cv = rule(evaluate({ pack_voltage: 14.6, ...CHARGING }), 'PACK_OVER_VOLTAGE');
    expect(cv).toMatchObject({ state: 'INFO', bmsTripLabel: '14.60 V', packState: 'CHARGE' });
    expect(cv.explanation).toBe('Top of charge: the charger holds 14.6 V (charging).');
    expect(state(evaluate({ pack_voltage: 14.7, ...CHARGING }), 'PACK_OVER_VOLTAGE')).toBe('WARNING');
    const over = rule(evaluate({ pack_voltage: 14.8, ...CHARGING }), 'PACK_OVER_VOLTAGE');
    expect(over.state).toBe('CRITICAL');
    expect(over.explanation).toBe('The charger has gone above its 14.6 V setting.');
  });

  it('pack low: 12.0 V warns, 11.2 V is critical', () => {
    expect(state(evaluate({ pack_voltage: 12.1 }), 'PACK_UNDER_VOLTAGE')).toBe('PASS');
    expect(state(evaluate({ pack_voltage: 12.0 }), 'PACK_UNDER_VOLTAGE')).toBe('WARNING');
    expect(state(evaluate({ pack_voltage: 11.2 }), 'PACK_UNDER_VOLTAGE')).toBe('CRITICAL');
    expect(rule(evaluate({ pack_voltage: 11.2 }), 'PACK_UNDER_VOLTAGE').bmsTripLabel).toBe('10.00 V');
  });
});

describe('4. imbalance', () => {
  it('at rest: watch 20 mV, warning 50 mV, critical above 100 mV', () => {
    expect(state(evaluate(cells([3.3, 3.3, 3.29, 3.3], REST)), 'CELL_IMBALANCE')).toBe('PASS');
    expect(state(evaluate(cells([3.3, 3.3, 3.28, 3.3], REST)), 'CELL_IMBALANCE')).toBe('INFO');
    expect(state(evaluate(cells([3.3, 3.3, 3.25, 3.3], REST)), 'CELL_IMBALANCE')).toBe('WARNING');
    expect(state(evaluate(cells([3.3, 3.3, 3.2, 3.3], REST)), 'CELL_IMBALANCE')).toBe('WARNING'); // 100 mV: not above 100
    expect(state(evaluate(cells([3.3, 3.3, 3.19, 3.3], REST)), 'CELL_IMBALANCE')).toBe('CRITICAL');
    expect(rule(evaluate(cells([3.3, 3.3, 3.25, 3.3], REST)), 'CELL_IMBALANCE').thresholdLabel).toMatch(/^at rest \(\|I\| < 0.5 A\)/);
  });

  it('with current: watch 60 mV, warning 100 mV, critical above 150 mV (the DALY balances at 300 mV)', () => {
    expect(state(evaluate(cells([3.3, 3.3, 3.25, 3.3])), 'CELL_IMBALANCE')).toBe('PASS');
    expect(state(evaluate(cells([3.3, 3.3, 3.24, 3.3])), 'CELL_IMBALANCE')).toBe('INFO');
    expect(state(evaluate(cells([3.3, 3.3, 3.2, 3.3])), 'CELL_IMBALANCE')).toBe('WARNING');
    expect(state(evaluate(cells([3.3, 3.3, 3.14, 3.3])), 'CELL_IMBALANCE')).toBe('CRITICAL');
    expect(rule(evaluate(cells([3.3, 3.3, 3.14, 3.3])), 'CELL_IMBALANCE')).toMatchObject({ target: { id: 'S3' }, bmsTripLabel: '300 mV' });
  });
});

describe('5. temperatures (BMS probes T1-T4)', () => {
  const temps = (t: [number, number, number, number], over: Partial<BackendTelemetryPayload> = {}) =>
    evaluate({ temperatures: { 'TEMP-01': t[0], 'TEMP-02': t[1], 'TEMP-03': t[2], 'TEMP-04': t[3] }, ...over });

  it('rest or discharge: warning above 45 °C, critical from 55 °C, on the hottest probe', () => {
    expect(state(temps([44, 45, 43, 42]), 'TEMP_PACK')).toBe('PASS');
    expect(state(temps([44, 46, 43, 42]), 'TEMP_PACK')).toBe('WARNING');
    const r = rule(temps([52, 55, 53, 51]), 'TEMP_PACK');
    expect(r).toMatchObject({ state: 'CRITICAL', name: 'Pack temperature (BMS probes)', target: { kind: 'PROBE', id: 'T2' }, observed: 55, bmsTripLabel: '60 °C' });
    expect(r.observedLabel).toBe('hottest 55.0 °C on T2 · coldest 51.0 °C on T4');
  });

  it('charging: warning below 5 °C or above 40 °C, critical below 0 °C or from 45 °C', () => {
    expect(state(temps([38, 40, 39, 37], CHARGING), 'TEMP_PACK')).toBe('PASS');
    expect(state(temps([38, 41, 39, 37], CHARGING), 'TEMP_PACK')).toBe('WARNING');
    expect(state(temps([43, 45, 44, 42], CHARGING), 'TEMP_PACK')).toBe('CRITICAL');
    expect(state(temps([6, 5, 6, 7], CHARGING), 'TEMP_PACK')).toBe('PASS');
    const cold = rule(temps([6, 4, 6, 7], CHARGING), 'TEMP_PACK');
    expect(cold).toMatchObject({ state: 'WARNING', target: { id: 'T2' }, limitKey: 'charge_under_temperature_c' });
    expect(cold.explanation).toContain('too cold');
    expect(state(temps([2, -1, 2, 3], CHARGING), 'TEMP_PACK')).toBe('CRITICAL');
    // the same cold pack at rest is fine: only charging has a low limit
    expect(state(temps([2, -1, 2, 3], REST), 'TEMP_PACK')).toBe('PASS');
  });

  it('spread between probes: warning above 5 °C, critical above 10 °C', () => {
    expect(state(temps([30, 35, 31, 32]), 'TEMP_SPREAD')).toBe('PASS');
    expect(state(temps([30, 35.5, 31, 32]), 'TEMP_SPREAD')).toBe('WARNING');
    expect(state(temps([30, 40.5, 31, 32]), 'TEMP_SPREAD')).toBe('CRITICAL');
  });

  it('rate of rise: needs 2 minutes of history, warns above 1 °C/min', () => {
    let memory = EMPTY_RULE_MEMORY;
    const at = (t: number, s: number) => {
      const out = runRules(
        snapshotFromBackendPacket(packet({ temperatures: { 'TEMP-01': t, 'TEMP-02': 29, 'TEMP-03': 28, 'TEMP-04': 28 } }), hw, { receivedAt: T0 + s * 1000, prevBmsLastFrameAt: null }),
        hw,
        { nowMs: T0 + s * 1000, memory }
      );
      memory = out.memory;
      return rule(out.results, 'TEMP_RISE');
    };
    expect(at(30, 0).state).toBe('NOT_EVALUATED');
    expect(at(31, 60).state).toBe('NOT_EVALUATED');
    const r = at(32.5, 120); // +2.5 °C in 2 min = 1.25 °C/min, waiting for its 10 s
    expect(r).toMatchObject({ state: 'PASS', observed: 1.25, pendingLabel: 'warning in 10 s' });
    expect(at(32.8, 130).state).toBe('WARNING');
  });

  it('MOS temperature is not measured in this build: no rule', () => {
    expect(evaluate().some((r) => /MOS_TEMP/.test(r.id))).toBe(false);
  });

  it('with a heatsink probe fitted (design config), T3 uses its own limits and never the cell limit', () => {
    const at = (t3: number) => evaluate({ temperatures: { 'TEMP-01': 30, 'TEMP-02': 31, 'TEMP-03': t3, 'TEMP-04': 26 } }, designHw);
    expect(state(at(60), 'TEMP_T3')).toBe('PASS');
    expect(state(at(72), 'TEMP_T3')).toBe('WARNING');
    expect(state(at(86), 'TEMP_T3')).toBe('CRITICAL');
    expect(rule(at(72), 'TEMP_T3').name).toBe('Heatsink temperature (T3)');
    expect(state(at(72), 'TEMP_PACK')).toBe('PASS');
  });
});

describe('6. current', () => {
  it('discharge: warning above 15 A, critical from 18 A; charge: warning above 5 A, critical from 8 A', () => {
    expect(state(evaluate({ pack_current: -15 }), 'DISCHARGE_OVER_CURRENT')).toBe('PASS');
    expect(state(evaluate({ pack_current: -15.1 }), 'DISCHARGE_OVER_CURRENT')).toBe('WARNING');
    expect(state(evaluate({ pack_current: -18 }), 'DISCHARGE_OVER_CURRENT')).toBe('CRITICAL');
    expect(rule(evaluate({ pack_current: -18 }), 'DISCHARGE_OVER_CURRENT').bmsTripLabel).toBe('20.0 A');
    expect(state(evaluate({ pack_current: 5 }), 'CHARGE_OVER_CURRENT')).toBe('PASS');
    expect(state(evaluate({ pack_current: 5.1 }), 'CHARGE_OVER_CURRENT')).toBe('WARNING');
    expect(state(evaluate({ pack_current: 8 }), 'CHARGE_OVER_CURRENT')).toBe('CRITICAL');
    expect(rule(evaluate({ pack_current: 8 }), 'CHARGE_OVER_CURRENT').bmsTripLabel).toBe('10.0 A');
    expect(state(evaluate({ pack_current: 8 }), 'DISCHARGE_OVER_CURRENT')).toBe('PASS');
  });

  it('0.3-0.5 A flowing steadily for 10 min is an info note (small load or sensor offset?)', () => {
    let memory = EMPTY_RULE_MEMORY;
    const at = (i: number, s: number) => {
      const out = runRules(snapshotFromBackendPacket(packet({ pack_current: i }), hw, { receivedAt: T0 + s * 1000, prevBmsLastFrameAt: null }), hw, { nowMs: T0 + s * 1000, memory });
      memory = out.memory;
      return rule(out.results, 'SMALL_CURRENT');
    };
    expect(at(0.4, 0)).toMatchObject({ state: 'PASS', pendingLabel: 'info in 600 s' });
    expect(at(0.4, 599).state).toBe('PASS');
    const r = at(0.4, 600);
    expect(r.state).toBe('INFO');
    expect(r.explanation).toContain('Small load or sensor offset?');
  });
});

describe('7-9. SOC, health and BMS status', () => {
  it('BMS SOC: info at 100 %, warning below 20 %, critical below 10 %', () => {
    const soc = (v: number) => state(evaluate({ bms: { ...BMS, soc: v } }), 'BMS_SOC');
    expect([soc(100), soc(60), soc(20), soc(19.9), soc(9.9)]).toEqual(['INFO', 'PASS', 'PASS', 'WARNING', 'CRITICAL']);
  });

  it('SoH and internal resistance need trustworthy inputs (none in DEMO)', () => {
    const rules = evaluate();
    expect(state(rules, 'SOH_LEVEL')).toBe('NOT_EVALUATED');
    expect(state(rules, 'IR_RISE')).toBe('NOT_EVALUATED');
    const s = snap();
    const soh = (h: Parameters<typeof evaluateRules>[2]['health']) => state(evaluateRules(s, hw, { nowMs: T0, health: h }), 'SOH_LEVEL');
    expect(soh({ sohPct: 84, sohBasis: 'MEASURED', sohConfidence: null, irRel: null })).toBe('WARNING');
    expect(soh({ sohPct: 84, sohBasis: 'ESTIMATE', sohConfidence: 'low', irRel: null })).toBe('NOT_EVALUATED');
    expect(soh({ sohPct: 79, sohBasis: 'ESTIMATE', sohConfidence: 'medium', irRel: null })).toBe('CRITICAL');
    const ir = rule(evaluateRules(s, hw, { nowMs: T0, health: { sohPct: null, sohBasis: null, sohConfidence: null, irRel: 1.3 } }), 'IR_RISE');
    expect(ir).toMatchObject({ state: 'WARNING', observedLabel: '+30 % vs new' });
  });

  it('any DALY protection flag is critical; a MOSFET off warns with the reason, or "reason not reported"', () => {
    const flagged = evaluate({ bms: { ...BMS, protection_flags: ['CELL_OV'], chg_mos: false } });
    expect(rule(flagged, 'BMS_PROTECTION')).toMatchObject({ state: 'CRITICAL', observedLabel: 'CELL_OV' });
    expect(rule(flagged, 'BMS_MOSFET')).toMatchObject({ state: 'WARNING', observedLabel: 'charge off · CELL_OV' });
    const silent = rule(evaluate({ bms: { ...BMS, dsg_mos: false } }), 'BMS_MOSFET');
    expect(silent.observedLabel).toBe('discharge off · reason not reported');
    expect(rule(evaluate({ bms: { ...BMS, dsg_mos: false, fault_code: 4 } }), 'BMS_MOSFET').observedLabel).toBe('discharge off · fault code 4');
    expect(state(evaluate(), 'BMS_PROTECTION')).toBe('PASS');
    expect(state(evaluate({ bms: null }), 'BMS_PROTECTION')).toBe('NOT_EVALUATED');
  });

  it('data age: BMS and ESP32 warn after 10 s and are critical after 60 s', () => {
    const withBms = snap();
    expect(state(evaluateRules(withBms, hw, { nowMs: T0 + 9000 }), 'BMS_LINK')).toBe('PASS');
    expect(state(evaluateRules(withBms, hw, { nowMs: T0 + 9000 }), 'PI_LINK')).toBe('PASS');
    expect(state(evaluateRules(withBms, hw, { nowMs: T0 + 11000 }), 'PI_LINK')).toBe('WARNING');
    expect(state(evaluateRules(withBms, hw, { nowMs: T0 + 61000 }), 'PI_LINK')).toBe('CRITICAL');
    // a frame without a DALY block: the BMS data age grows while ESP32 frames keep arriving
    const noBms = snapshotFromBackendPacket(packet({ bms: null }), hw, { receivedAt: T0 + 30000, prevBmsLastFrameAt: T0 });
    expect(rule(evaluateRules(noBms, hw, { nowMs: T0 + 30000 }), 'BMS_LINK')).toMatchObject({ state: 'WARNING' });
  });
});

describe('10. vibration', () => {
  it('learns a resting baseline for an hour before it judges', () => {
    const r = rule(evaluate({ vibration: { rms_g: 0.01, peak_g: 0.02 } }), 'VIBRATION');
    expect(r.state).toBe('NOT_EVALUATED');
    expect(r.explanation).toBe('Learning baseline: 0 of 60 min of resting data.');
  });
});

describe('debounce and hysteresis', () => {
  const series = (inputs: Partial<BackendTelemetryPayload>[]) => {
    let memory = EMPTY_RULE_MEMORY;
    return inputs.map((over, k) => {
      const nowMs = T0 + k * 1000;
      const out = runRules(snapshotFromBackendPacket(packet(over), hw, { receivedAt: nowMs, prevBmsLastFrameAt: null }), hw, { nowMs, memory });
      memory = out.memory;
      return out.results;
    });
  };

  it('current needs 10 s; a 9 s burst never raises', () => {
    const burst = series([...Array.from({ length: 9 }, () => ({ pack_current: -16 })), { pack_current: -5 }]);
    expect(burst.every((rs) => state(rs, 'DISCHARGE_OVER_CURRENT') === 'PASS')).toBe(true);
    const hold = series(Array.from({ length: 11 }, () => ({ pack_current: -16 })));
    expect(state(hold[9], 'DISCHARGE_OVER_CURRENT')).toBe('PASS');
    expect(rule(hold[9], 'DISCHARGE_OVER_CURRENT').pendingLabel).toBe('warning in 1 s');
    expect(state(hold[10], 'DISCHARGE_OVER_CURRENT')).toBe('WARNING');
  });

  it('a raised level drops at once when the value is well clear', () => {
    const out = series([...Array.from({ length: 11 }, () => ({ pack_current: -16 })), { pack_current: -5 }]);
    expect(state(out[11], 'DISCHARGE_OVER_CURRENT')).toBe('PASS');
  });

  it('hysteresis margins come from the file: 0.05 V per cell, 0.2 V pack, 3 °C, 10 mV, 0.5 A, 2 % SOC', () => {
    const t = hw.thresholds;
    expect([t.cellOverVoltageV, t.cellUnderVoltageV, t.packOverVoltageV, t.cellOverTemperatureC, t.cellImbalanceMv, t.dischargeOverCurrentA, t.socLowPct].map((l) => l.clearMargin))
      .toEqual([0.05, 0.05, 0.2, 3, 10, 0.5, 2]);
    expect(levelFor(t.dischargeOverCurrentA, 14.6, 'WARNING')).toBe('WARNING');
    expect(levelFor(t.dischargeOverCurrentA, 14.4, 'WARNING')).toBe('PASS');
    expect(levelFor(t.cellOverTemperatureC, 53, 'CRITICAL')).toBe('CRITICAL'); // 55 - 3 = 52 clears
    expect(levelFor(t.cellOverTemperatureC, 51, 'CRITICAL')).toBe('WARNING'); // steps down one level
    expect(levelFor(t.cellImbalanceMv, 41, 'WARNING')).toBe('WARNING');
    expect(levelFor(t.cellImbalanceMv, 39, 'WARNING')).toBe('INFO');
  });

  it('labels show every level with its comparison', () => {
    expect(limitLabel(hw.thresholds.socLowPct)).toBe('warning < 20 % · critical < 10 %');
    expect(limitLabel(hw.thresholds.dischargeOverCurrentA)).toBe('warning > 15.0 A · critical ≥ 18.0 A');
  });
});

describe('sensors and missing data', () => {
  it('readings and faults are named after the DALY, the only source in this build', () => {
    const over = rule(evaluate(cells([3.3, 3.71, 3.3, 3.3])), 'CELL_OVER_VOLTAGE');
    expect(over.observedLabel).toContain('on S2 (DALY)');
    const fault = rule(evaluate({ pack_current: null, temperatures: { 'TEMP-01': null, 'TEMP-02': 31, 'TEMP-03': 29, 'TEMP-04': 26 } }), 'SENSOR_FAULT');
    expect(fault.state).toBe('WARNING');
    expect(fault.observedLabel).toContain('DALY current');
    expect(fault.observedLabel).toContain('DALY probe T1');
    expect(fault.observedLabel).not.toMatch(/INA226|ADS1115|DS18B20/);
    // the gyroscope is not read by this firmware: a null gyroscope is not a sensor fault
    expect(state(evaluate({ gyroscope: { x: null, y: null, z: null } }), 'SENSOR_FAULT')).toBe('PASS');
    const design = rule(evaluate(cells([3.3, 3.71, 3.3, 3.3]), designHw), 'CELL_OVER_VOLTAGE');
    expect(design.observedLabel).toContain('ADS1115 tap');
  });

  it('missing inputs are NOT_EVALUATED, never PASS', () => {
    const rules = evaluate({
      pack_current: null,
      pack_voltage: null,
      cell_voltages: null,
      bms: null,
      temperatures: { 'TEMP-01': null, 'TEMP-02': 31, 'TEMP-03': 50, 'TEMP-04': 46 },
    });
    for (const id of ['CELL_OVER_VOLTAGE', 'CELL_UNDER_VOLTAGE', 'PACK_OVER_VOLTAGE', 'PACK_UNDER_VOLTAGE', 'CELL_IMBALANCE',
      'DISCHARGE_OVER_CURRENT', 'CHARGE_OVER_CURRENT', 'SMALL_CURRENT', 'BMS_SOC', 'BMS_PROTECTION', 'BMS_MOSFET']) {
      expect(state(rules, id), id).toBe('NOT_EVALUATED');
    }
    // T1 missing: the pack rule judges the probes that report (T3 at 50 °C warns), and the
    // missing probe is a sensor fault
    expect(state(rules, 'TEMP_PACK')).toBe('WARNING');
    expect(state(rules, 'SENSOR_FAULT')).toBe('WARNING');
    expect(rule(rules, 'SENSOR_FAULT').observedLabel).toContain('DALY probe T1');
  });

  it('with no data at all nothing passes', () => {
    const none = buildUnavailableSnapshot('HARDWARE', hw, 'Backend not connected', { backend: 'DOWN', stream: 'DOWN', bms: 'DOWN' });
    const rules = evaluateRules(none, hw, { nowMs: T0 });
    expect(rules.some((r) => r.state === 'PASS')).toBe(false);
    expect(state(rules, 'PI_LINK')).toBe('WARNING');
    expect(rules.filter((r) => r.id !== 'PI_LINK').every((r) => r.state === 'NOT_EVALUATED')).toBe(true);
    expect(overallRuleState(rules)).toBe('WARNING');
  });
});
