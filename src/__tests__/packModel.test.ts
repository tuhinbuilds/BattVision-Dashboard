import { describe, expect, it } from 'vitest';
import { buildPackView, groupTooltip, heatColor, heatIndex } from '../pack/packModel';
import { evaluateRules } from '../rules/ruleEngine';
import { buildUnavailableSnapshot } from '../services/snapshotBuilders';
import { hw, runSim, simSnapshot, T0 } from './helpers';

const settled = (scenario: Parameters<typeof runSim>[0]['scenario'], profile: Parameters<typeof runSim>[0]['profile'] = 'LOAD_DISCHARGE') => {
  const r = runSim({ profile, scenario, steps: 60 });
  const s = simSnapshot(r.last, profile, scenario ?? 'NORMAL', r.last.atMs);
  return { s, view: buildPackView(s, hw, evaluateRules(s, hw, { nowMs: r.last.atMs })) };
};

describe('pack view model', () => {
  it('maps 4 series groups, each tinted by its nearest cell probe', () => {
    const { view } = settled('NORMAL');
    expect(view.groups.map((g) => g.id)).toEqual(['S1', 'S2', 'S3', 'S4']);
    expect(view.groups.map((g) => g.probe?.id)).toEqual(['T1', 'T1', 'T2', 'T2']);
    expect(view.heatsink?.id).toBe('T3');
    expect(view.ambient?.id).toBe('T4');
    expect(view.flow).toBe('discharge');
    expect(view.magnitude).toBeGreaterThan(0.5);
    expect(view.live).toBe(true);
    expect(view.groups.every((g) => g.alert === 'none')).toBe(true);
  });

  it('charge flips the flow and keeps the magnitude', () => {
    const { view } = settled('NORMAL', 'CC_CV_CHARGE');
    expect(view.flow).toBe('charge');
    expect(view.current).toBeLessThan(0);
  });

  it('cell overheating pulses T1 and the groups next to it, not the others', () => {
    const { view } = settled('CELL_OVERHEAT');
    const t1 = view.probes.find((p) => p.id === 'T1')!;
    expect(t1.alert).toBe('warning');
    expect(t1.heat!).toBeGreaterThan(1);
    expect(view.groups[0].alertNames.length).toBeGreaterThan(0);
    expect(view.groups[2].alertNames).toEqual([]);
  });

  it('cell imbalance pulses S3 and reports its deviation in mV', () => {
    const { view } = settled('CELL_IMBALANCE');
    expect(view.groups[2].alert).toBe('warning');
    expect(view.groups[2].deviationMv!).toBeLessThan(-40);
    expect(groupTooltip(view.groups[2])).toMatch(/S3 · 3\.\d{3} V · -\d+ mV vs mean · .*interpolated from T2/);
  });

  it('heatsink hot pulses the heatsink, never a cell', () => {
    const { view } = settled('HEATSINK_HOT');
    expect(view.heatsink?.alert).toBe('warning');
    expect(view.groups.every((g) => g.alert === 'none' && g.alertNames.length === 0)).toBe(true);
  });

  it('probe disconnected: S3/S4 temperature is unknown, not guessed', () => {
    const { view } = settled('PROBE_DISCONNECTED');
    expect(view.groups[2].probe?.value).toBeNull();
    expect(view.groups[2].probe?.heat).toBeNull();
    expect(groupTooltip(view.groups[2])).toMatch(/temperature unknown: T2 has no reading/);
    expect(heatColor(null)).toBe('#3a4440');
  });

  it('no data: dark and still', () => {
    const s = buildUnavailableSnapshot('HARDWARE', hw, 'Backend not connected', { backend: 'DOWN', stream: 'DOWN', bms: 'DOWN' });
    const view = buildPackView(s, hw, evaluateRules(s, hw, { nowMs: T0 }));
    expect(view.live).toBe(false);
    expect(view.flow).toBe('none');
    expect(view.magnitude).toBe(0);
    expect(view.soc).toBeNull();
    expect(view.groups.every((g) => g.voltage.value === null && g.deviationMv === null)).toBe(true);
    expect(view.reason).toBe('Backend not connected');
  });

  it('heat index: 0 cool, 1 at warning, 2 at critical', () => {
    expect(heatIndex(20, 45, 55)).toBe(0);
    expect(heatIndex(45, 45, 55)).toBe(1);
    expect(heatIndex(55, 45, 55)).toBe(2);
    expect(heatIndex(null, 45, 55)).toBeNull();
  });
});
