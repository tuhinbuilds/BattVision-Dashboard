import { describe, expect, it } from 'vitest';
import { hw, T0 } from './helpers';
import { snapshotFromBackendPacket, socAnchorText, socUnavailableReason } from '../services/backendApiService';
import { toHistoryPoint } from '../services/snapshotBuilders';
import { flowOf, currentWords } from '../ui/flow';
import { detectLoadSteps } from '../health/indicators';
import { detectSessions } from '../lib/sessions';
import { EMPTY_RULE_MEMORY, evaluateRules, packStateOf, type RuleResult } from '../rules/ruleEngine';
import {
  CURRENT_CONVENTION,
  chargeComponentA,
  directionOf,
  dischargeComponentA,
  splitTrapezoidAh,
} from '../lib/currentDirection';

/** Canonical current convention 2: + = charge, - = discharge (the DALY's native sign). */
describe('current convention 2 on the dashboard (+ = charge, - = discharge)', () => {
  it('reads canonical packets as sent: negative is discharging, positive is charging, power = V x I', () => {
    const dsg = snapshotFromBackendPacket(
      {
        schema_version: '1.1', device_id: 'bv-esp32s3-can-01', sequence: 1, timestamp: new Date(T0).toISOString(),
        source: 'SERIAL_HARDWARE', pack_voltage: 13.2, pack_current: -2.0, power: -26.4, raw_pack_current: -2.0,
        input_current_convention: CURRENT_CONVENTION, current_sign_inverted: false,
        cell_voltages: [3.3, 3.3, 3.3, 3.3],
        bms: { state: 'DISCHARGE', soc: 78.0, current: -2.0, cell_voltages: [3.3, 3.3, 3.3, 3.3] },
      },
      hw,
      { receivedAt: T0, prevBmsLastFrameAt: null },
    );
    expect(dsg.packCurrent.value).toBe(-2.0);
    expect(dsg.power.value).toBe(-26.4);
    expect(flowOf(dsg.packCurrent)).toBe('discharge');
    expect(currentWords(dsg.packCurrent, { packVoltage: 13.2, chargerVoltage: hw.charger.voltageV, bmsState: 'DISCHARGE' })).toMatch(
      /^Discharging · 2\.00/,
    );

    const chg = snapshotFromBackendPacket(
      {
        schema_version: '1.1', device_id: 'bv-esp32s3-can-01', sequence: 2, timestamp: new Date(T0 + 1000).toISOString(),
        source: 'SERIAL_HARDWARE', pack_voltage: 13.8, pack_current: 3.5, power: 48.3,
        cell_voltages: [3.45, 3.45, 3.45, 3.45],
        bms: { state: 'CHARGE', soc: 81.0, current: 3.5, cell_voltages: [3.45, 3.45, 3.45, 3.45] },
      },
      hw,
      { receivedAt: T0 + 1000, prevBmsLastFrameAt: T0 },
    );
    expect(chg.packCurrent.value).toBe(3.5);
    expect(chg.power.value).toBe(48.3);
    expect(flowOf(chg.packCurrent)).toBe('charge');
    expect(currentWords(chg.packCurrent, { packVoltage: 13.8, chargerVoltage: hw.charger.voltageV, bmsState: 'CHARGE' })).toMatch(/^Charging/);
  });

  it('strict 0.3 A dead band: |I| < 0.3 A is rest, exactly +/-0.3 A is active', () => {
    const m = (v: number) => ({ value: v, provenance: 'MEASURED' as const, source: 'DALY', at: T0, stale: false });
    expect(flowOf(m(0.0))).toBe('rest');
    expect(flowOf(m(0.29))).toBe('rest');
    expect(flowOf(m(-0.29))).toBe('rest');
    expect(flowOf(m(0.3))).toBe('charge');
    expect(flowOf(m(-0.3))).toBe('discharge');
    expect(flowOf(m(-0.31))).toBe('discharge');
    expect(directionOf(0.3, 0.3)).toBe('charge');
    expect(directionOf(-0.3, 0.3)).toBe('discharge');
    expect(packStateOf(0.3, 'IDLE', 0.3)).toBe('CHARGE');
    expect(packStateOf(-0.3, 'IDLE', 0.3)).toBe('DISCHARGE');
    expect(packStateOf(-0.29, 'IDLE', 0.3)).toBe('REST');
  });

  it('+3 A for one hour is 3 Ah charged; -3 A for one hour is 3 Ah discharged (EFC 3 / 18)', () => {
    let chg = 0;
    let dsg = 0;
    for (let k = 0; k < 3600; k++) {
      const [c, d] = splitTrapezoidAh(3, 3, 1);
      chg += c;
      dsg += d;
    }
    expect(chg).toBeCloseTo(3, 9);
    expect(dsg).toBe(0);
    chg = 0;
    dsg = 0;
    for (let k = 0; k < 3600; k++) {
      const [c, d] = splitTrapezoidAh(-3, -3, 1);
      chg += c;
      dsg += d;
    }
    expect(dsg).toBeCloseTo(3, 9);
    expect(chg).toBe(0);
    expect(dsg / hw.pack.capacityAh).toBeCloseTo(0.1666667, 7);
    // a zero crossing splits the step between the two counters
    const [c, d] = splitTrapezoidAh(2, -2, 3600);
    expect(c).toBeCloseTo(0.5, 9);
    expect(d).toBeCloseTo(0.5, 9);
    expect(dischargeComponentA(-4)).toBe(4);
    expect(chargeComponentA(-4)).toBe(0);
    expect(chargeComponentA(4)).toBe(4);
  });

  it('a discharge load step gives a positive resistance (R = dV / dI) and a DISCHARGE session', () => {
    const point = (seq: number, at: number, v: number, i: number) =>
      toHistoryPoint(
        snapshotFromBackendPacket(
          {
            schema_version: '1.1', device_id: 'bv', sequence: seq, timestamp: new Date(at).toISOString(),
            source: 'SERIAL_HARDWARE', pack_voltage: v, pack_current: i, power: v * i,
            cell_voltages: [v / 4, v / 4, v / 4, v / 4],
          },
          hw,
          { receivedAt: at, prevBmsLastFrameAt: null },
        ),
        hw,
        at,
      );
    const steps = detectLoadSteps([point(1, T0, 13.3, 0), point(2, T0 + 1000, 13.1, -10)]);
    expect(steps).toHaveLength(1);
    expect(steps[0].kind).toBe('LOAD_ON');
    expect(steps[0].rOhm).toBeCloseTo(0.02, 5);

    const samples = Array.from({ length: 70 }, (_, k) => ({ t: T0 + k * 1000, simS: null, v: 13.1, i: -2.0, cellT: 28.0, heatsinkT: null }));
    const sessions = detectSessions(samples);
    expect(sessions).toHaveLength(1);
    expect(sessions[0].type).toBe('DISCHARGE');
    expect(sessions[0].ah).toBeGreaterThan(0); // a positive magnitude
  });

  it('DISCHARGE_OVER_CURRENT fires on -I and CHARGE_OVER_CURRENT on +I', () => {
    const basePkt = {
      schema_version: '1.1', device_id: 'bv-esp32s3-can-01', sequence: 1, timestamp: new Date(T0).toISOString(),
      source: 'SERIAL_HARDWARE', pack_voltage: 13.0, cell_voltages: [3.25, 3.25, 3.25, 3.25],
      temperatures: { 'TEMP-01': 28, 'TEMP-02': 28, 'TEMP-03': 28, 'TEMP-04': 28 },
    };
    const judge = (i: number): RuleResult[] => {
      let res: RuleResult[] = [];
      for (let s = 0; s <= 11; s++) {
        const snap = snapshotFromBackendPacket({ ...basePkt, pack_current: i, sequence: s + 1 }, hw, {
          receivedAt: T0 + s * 1000,
          prevBmsLastFrameAt: T0,
        });
        res = evaluateRules(snap, hw, { nowMs: T0 + s * 1000, memory: EMPTY_RULE_MEMORY });
      }
      return res;
    };
    const dsg = judge(-18.5);
    expect(dsg.find((r) => r.id === 'DISCHARGE_OVER_CURRENT')?.state).toBe('CRITICAL');
    expect(dsg.find((r) => r.id === 'CHARGE_OVER_CURRENT')?.state).toBe('PASS');
    const chg = judge(9);
    expect(chg.find((r) => r.id === 'CHARGE_OVER_CURRENT')?.state).toBe('CRITICAL');
    expect(chg.find((r) => r.id === 'DISCHARGE_OVER_CURRENT')?.state).toBe('PASS');
  });
});

describe('System page deployment line', () => {
  const dep = { releaseId: 'r1', codeSchemaVersion: 10, dbSchemaVersion: 10, canonicalConvention: CURRENT_CONVENTION, canonicalConventionVersion: 2 };
  it('flags an outdated Pi release that reports no deployment block', async () => {
    const { deploymentLine } = await import('../system/SensorsPanel');
    expect(deploymentLine(null, true, false)).toMatchObject({ tone: 'warn' });
    expect(deploymentLine(null, true, false).text).toMatch(/outdated release/);
    expect(deploymentLine(dep, true, false)).toEqual({ text: 'Release r1 · code schema v10 · database schema v10', tone: 'ok' });
    expect(deploymentLine({ ...dep, dbSchemaVersion: 9 }, true, false).text).toMatch(/convention mismatch/);
    expect(deploymentLine(dep, false, false).tone).toBe('warn');
    expect(deploymentLine(dep, true, true).tone).toBe('off');
  });
});

describe('SoC anchoring text (convention 2 backend policy)', () => {
  it('explains an invalidated estimate after a long gap', () => {
    expect(socUnavailableReason('INVALIDATED_AFTER_GAP')).toMatch(/long gap/);
    expect(socUnavailableReason(undefined)).toMatch(/not initialised/);
  });
  it('names the anchor and the unmonitored time', () => {
    expect(socAnchorText({ soc_anchor: 'BMS_SEED' })).toMatch(/seeded from the DALY SoC/);
    expect(socAnchorText({ soc_anchor: 'FULL_CHARGE', soc_calibrated: true })).toMatch(/anchored at full charge/);
    expect(socAnchorText({ soc_anchor: 'FULL_CHARGE', soc_calibrated: false, soc_unmonitored_s: 120.4 })).toMatch(/uncalibrated, 120 s without current/);
    expect(socAnchorText({})).toBe('');
  });
});
