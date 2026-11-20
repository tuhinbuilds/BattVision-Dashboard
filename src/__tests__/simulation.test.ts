import { describe, expect, it } from 'vitest';
import { evaluateRules } from '../rules/ruleEngine';
import { meanCellTemperature, toHistoryPoint } from '../services/snapshotBuilders';
import { createInitialSimState } from '../sim/simulationEngine';
import { hw, runSim, simSnapshot } from './helpers';

const sum = (xs: number[]): number => xs.reduce((a, b) => a + b, 0);
const ruleState = (rules: ReturnType<typeof evaluateRules>, id: string): string =>
  rules.find((r) => r.id === id)?.state ?? 'MISSING';

describe('simulator profiles (4S2P)', () => {
  it('is deterministic: same state and inputs give the same frames', () => {
    const a = runSim({ profile: 'LOAD_DISCHARGE', steps: 120 });
    const b = runSim({ profile: 'LOAD_DISCHARGE', steps: 120 });
    expect(a.frames).toEqual(b.frames);
    expect(a.state).toEqual(b.state);
  });

  it('produces one voltage per series group and one temperature per probe', () => {
    const { last } = runSim({ profile: 'BENCH_IDLE', steps: 5 });
    expect(last.groupVoltages).toHaveLength(hw.pack.seriesCount);
    expect(last.bms?.cellVoltages).toHaveLength(hw.pack.seriesCount);
    expect(last.temps).toHaveLength(hw.probes.length);
    expect(Math.abs(sum(last.groupVoltages) - last.packVoltage)).toBeLessThan(0.01);
  });

  it('Rest draws exactly 0 A', () => {
    const { frames } = runSim({ profile: 'REST', steps: 30 });
    expect(frames.every((f) => f.packCurrent === 0 && f.phase === 'REST' && !f.loadOn)).toBe(true);
  });

  it('Bench idle draws about 0.3 A (electronics only)', () => {
    const { last } = runSim({ profile: 'BENCH_IDLE', steps: 30 });
    expect(last.packCurrent).toBeGreaterThan(0.27);
    expect(last.packCurrent).toBeLessThan(0.33);
    expect(last.loadOn).toBe(false);
  });

  it('Load-bank discharge follows I = V / 2.5 Ω + idle', () => {
    const { last } = runSim({ profile: 'LOAD_DISCHARGE', steps: 30 });
    const expected = last.packVoltage / hw.loadBank.resistanceOhm + hw.loadBank.idleCurrentA;
    expect(last.loadOn).toBe(true);
    expect(Math.abs(last.packCurrent - expected)).toBeLessThan(0.05);
    expect(last.packCurrent).toBeGreaterThan(4.8);
    expect(last.packCurrent).toBeLessThan(5.8);
    expect(last.packVoltage).toBeGreaterThan(12);
    expect(last.packVoltage).toBeLessThan(13.4);
  });

  it('never reaches the old 29.8 A "high acceleration" profile', () => {
    const { frames } = runSim({ profile: 'LOAD_DISCHARGE', steps: 300, timeAccel: 60 });
    expect(Math.max(...frames.map((f) => Math.abs(f.packCurrent)))).toBeLessThan(hw.thresholds.dischargeOverCurrentA.warning);
  });

  it('CC-CV charge: -5 A up to 14.6 V, taper to 0.25 A, then stop at 100 %', () => {
    const { frames, last } = runSim({ profile: 'CC_CV_CHARGE', steps: 1500, timeAccel: 60 });
    const phases = [...new Set(frames.map((f) => f.phase))];
    expect(phases).toEqual(['CHARGE_CC', 'CHARGE_CV', 'CHARGE_COMPLETE']);

    const cc = frames.filter((f) => f.phase === 'CHARGE_CC');
    expect(cc.every((f) => Math.abs(f.packCurrent + hw.charger.currentA) < 0.03)).toBe(true);

    const cv = frames.filter((f) => f.phase === 'CHARGE_CV');
    expect(cv.every((f) => Math.abs(f.packVoltage - hw.charger.voltageV) < 0.002)).toBe(true);
    expect(cv.every((f) => f.packCurrent < 0 && Math.abs(f.packCurrent) <= hw.charger.currentA + 0.03)).toBe(true);
    // the taper only ever goes down
    const mags = cv.map((f) => Math.abs(f.packCurrent));
    expect(mags[mags.length - 1]).toBeLessThan(mags[0]);
    expect(mags[mags.length - 1]).toBeLessThan(0.6);

    expect(last.phase).toBe('CHARGE_COMPLETE');
    expect(last.packCurrent).toBe(0);
    expect(last.socPct).toBe(100);
    expect(Math.max(...frames.map((f) => f.packVoltage))).toBeLessThanOrEqual(hw.charger.voltageV + 0.001);
  });

  it('a complete normal charge never raises a cell over-voltage alert', () => {
    const { frames } = runSim({ profile: 'CC_CV_CHARGE', steps: 1500, timeAccel: 60 });
    expect(Math.max(...frames.flatMap((f) => f.groupVoltages))).toBeLessThanOrEqual(3.65);
    for (const f of frames) {
      const rules = evaluateRules(simSnapshot(f, 'CC_CV_CHARGE'), hw, { nowMs: f.atMs });
      expect(ruleState(rules, 'CELL_OVER_VOLTAGE')).toBe('PASS');
      expect(ruleState(rules, 'CHARGE_OVER_CURRENT')).toBe('PASS');
    }
  });

  it('discharge stops at the cut-off instead of going below it', () => {
    const { frames, last } = runSim({ profile: 'LOAD_DISCHARGE', steps: 3000, timeAccel: 60 });
    expect(last.phase).toBe('DISCHARGE_CUTOFF');
    expect(last.packCurrent).toBe(0);
    expect(last.bms?.dischargeMosOn).toBe(false);
    expect(frames.some((f) => f.phase === 'DISCHARGE')).toBe(true);
  });

  it('T3 heats with load-bank power and stays cool without it', () => {
    const cold = createInitialSimState(hw, 'REST');
    const rest = runSim({ profile: 'REST', steps: 600, timeAccel: 10, state: cold });
    const load = runSim({ profile: 'LOAD_DISCHARGE', steps: 600, timeAccel: 10, state: cold });
    const t3 = hw.probes.findIndex((p) => p.role === 'LOAD_HEATSINK');
    const t4 = hw.probes.findIndex((p) => p.role === 'AMBIENT');
    expect((load.last.temps[t3] as number) - (rest.last.temps[t3] as number)).toBeGreaterThan(15);
    expect(Math.abs((rest.last.temps[t3] as number) - (rest.last.temps[t4] as number))).toBeLessThan(1);
    // normal load-bank heating stays below the heatsink warning
    expect(load.last.temps[t3] as number).toBeLessThan(hw.thresholds.heatsinkOverTemperatureC.warning);
  });

  it('MPU6050 vibration is small and Z sits at about 1 g', () => {
    const { frames } = runSim({ profile: 'LOAD_DISCHARGE', steps: 60 });
    expect(frames.every((f) => f.vibrationRmsG < 0.02)).toBe(true);
    expect(frames.every((f) => Math.abs(f.accel.z - 1) < 0.02)).toBe(true);
  });

  it('time acceleration scales simulated time, not the sample rate', () => {
    const x1 = runSim({ profile: 'LOAD_DISCHARGE', steps: 60, timeAccel: 1 });
    const x60 = runSim({ profile: 'LOAD_DISCHARGE', steps: 60, timeAccel: 60 });
    const drop1 = 78 - x1.last.socPct;
    const drop60 = 78 - x60.last.socPct;
    expect(drop60 / drop1).toBeGreaterThan(50);
    expect(drop60 / drop1).toBeLessThan(70);
  });
});

describe('demo scenarios change what they should, consistently', () => {
  const settle = (scenario: Parameters<typeof runSim>[0]['scenario']) => {
    const base = runSim({ profile: 'LOAD_DISCHARGE', steps: 20 });
    const normal = runSim({ profile: 'LOAD_DISCHARGE', steps: 60, state: base.state, startMs: base.last.atMs + 1000 });
    const faulted = runSim({ profile: 'LOAD_DISCHARGE', scenario, steps: 60, state: base.state, startMs: base.last.atMs + 1000 });
    const snapN = simSnapshot(normal.last, 'LOAD_DISCHARGE', 'NORMAL', normal.last.atMs);
    const snapF = simSnapshot(faulted.last, 'LOAD_DISCHARGE', scenario, base.last.atMs);
    return {
      normal: normal.last,
      faulted: faulted.last,
      snapN,
      snapF,
      rulesN: evaluateRules(snapN, hw, { nowMs: normal.last.atMs }),
      rulesF: evaluateRules(snapF, hw, { nowMs: faulted.last.atMs }),
    };
  };

  it('Normal: every rule passes', () => {
    const { rulesN } = settle('NORMAL');
    expect(rulesN.every((r) => r.state === 'PASS')).toBe(true);
  });

  it('Cell overheating: T1 rises to about 48 °C; mean, history and rule follow', () => {
    const { normal, faulted, snapN, snapF, rulesF } = settle('CELL_OVERHEAT');
    expect(faulted.temps[0]).toBeGreaterThan(47);
    expect(faulted.temps[0]).toBeLessThan(49);
    expect(Math.abs((faulted.temps[1] as number) - (normal.temps[1] as number))).toBeLessThan(0.5);
    expect(meanCellTemperature(snapF, hw)!).toBeGreaterThan(meanCellTemperature(snapN, hw)! + 8);
    expect(toHistoryPoint(snapF, hw, faulted.atMs).temp1).toBe(faulted.temps[0]);
    expect(snapF.temperatures[0].value).toBe(faulted.temps[0]);
    expect(ruleState(rulesF, 'TEMP_T1')).toBe('WARNING');
    expect(ruleState(rulesF, 'TEMP_T2')).toBe('PASS');
    expect(ruleState(rulesF, 'TEMP_T3')).toBe('PASS');
  });

  it('Probe disconnected: T2 is null everywhere, never 0 and never the mean', () => {
    const { faulted, snapF, rulesF } = settle('PROBE_DISCONNECTED');
    expect(faulted.temps[1]).toBeNull();
    expect(snapF.temperatures[1].value).toBeNull();
    expect(snapF.temperatures[1].provenance).toBe('UNAVAILABLE');
    const point = toHistoryPoint(snapF, hw, faulted.atMs);
    expect(point.temp2).toBeNull();
    expect(point.temperature).toBe(snapF.temperatures[0].value); // mean of the one remaining cell probe
    expect(snapF.temperatures[1]).toMatchObject({ value: null, provenance: 'UNAVAILABLE' });
    expect(ruleState(rulesF, 'TEMP_T2')).toBe('NOT_EVALUATED');
    expect(ruleState(rulesF, 'SENSOR_FAULT')).toBe('WARNING');
    expect(ruleState(rulesF, 'TEMP_T1')).toBe('PASS');
  });

  it('Cell imbalance: G3 sits 70 mV low; pack voltage, DALY cell, imbalance and rule follow', () => {
    const { normal, faulted, snapF, rulesF } = settle('CELL_IMBALANCE');
    const others = [0, 1, 3].map((i) => faulted.groupVoltages[i]);
    const meanOthers = sum(others) / others.length;
    expect((meanOthers - faulted.groupVoltages[2]) * 1000).toBeGreaterThan(62);
    expect((meanOthers - faulted.groupVoltages[2]) * 1000).toBeLessThan(78);
    expect(normal.packVoltage - faulted.packVoltage).toBeGreaterThan(0.05);
    expect(Math.abs(sum(faulted.groupVoltages) - faulted.packVoltage)).toBeLessThan(0.01);
    expect(Math.abs((faulted.bms!.cellVoltages[2]) - faulted.groupVoltages[2])).toBeLessThan(0.005);
    expect(snapF.imbalanceMv.value!).toBeGreaterThan(hw.thresholds.cellImbalanceMv.warning);
    expect(snapF.imbalanceMv.value!).toBeLessThan(hw.thresholds.cellImbalanceMv.critical);
    const rule = rulesF.find((r) => r.id === 'CELL_IMBALANCE')!;
    expect(rule.state).toBe('WARNING');
    expect(rule.target).toEqual({ kind: 'GROUP', id: 'S3' });
    const groups = snapF.groupVoltages.map((g) => g.value as number);
    const mean = groups.reduce((a, b) => a + b, 0) / groups.length;
    expect((groups[2] - mean) * 1000).toBeLessThan(-45);
  });

  it('Heatsink hot: T3 rises to about 75 °C and uses its own limits', () => {
    const { faulted, rulesF } = settle('HEATSINK_HOT');
    expect(faulted.temps[2]).toBeGreaterThan(73);
    expect(faulted.temps[2]).toBeLessThan(77);
    expect(ruleState(rulesF, 'TEMP_T3')).toBe('WARNING');
    expect(ruleState(rulesF, 'TEMP_T1')).toBe('PASS');
  });

  it('BMS link lost: no DALY frames, BMS values null, electrical values keep flowing', () => {
    const { faulted, snapF, rulesF } = settle('BMS_LINK_LOST');
    expect(faulted.bms).toBeNull();
    expect(snapF.bms.cellVoltages.every((c) => c.value === null && c.provenance === 'UNAVAILABLE')).toBe(true);
    expect(snapF.bms.soc.value).toBeNull();
    expect(snapF.links.bms).toBe('DOWN');
    expect(snapF.packVoltage.value).not.toBeNull();
    expect(snapF.groupVoltages.every((g) => g.value !== null)).toBe(true);
    expect(ruleState(rulesF, 'BMS_LINK')).toBe('WARNING');
    expect(ruleState(rulesF, 'CELL_IMBALANCE')).toBe('PASS'); // still evaluated from the ADS1115 taps
  });

  it('Pi link lost: frames are not delivered to the dashboard', () => {
    const { faulted, normal } = settle('PI_LINK_LOST');
    expect(faulted.delivered).toBe(false);
    expect(normal.delivered).toBe(true);
  });

  it('a scenario ramps out again when it is switched back to Normal', () => {
    const hot = runSim({ profile: 'LOAD_DISCHARGE', scenario: 'CELL_OVERHEAT', steps: 60 });
    const back = runSim({ profile: 'LOAD_DISCHARGE', scenario: 'NORMAL', steps: 60, state: hot.state });
    expect(back.last.temps[0] as number).toBeLessThan(hw.thresholds.cellOverTemperatureC.warning - 5);
  });
});
