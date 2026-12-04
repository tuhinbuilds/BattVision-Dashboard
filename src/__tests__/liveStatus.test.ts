import { describe, expect, it } from 'vitest';
import { ageText, currentCrossCheck, sensorLines } from '../live/status';
import { buildUnavailableSnapshot, markSnapshotStale } from '../services/snapshotBuilders';
import { designHw, hw, runSim, simSnapshot, T0 } from './helpers';

const snap = (scenario: Parameters<typeof runSim>[0]['scenario']) => {
  const r = runSim({ profile: 'LOAD_DISCHARGE', scenario, steps: 30 });
  return simSnapshot(r.last, 'LOAD_DISCHARGE', scenario ?? 'NORMAL', scenario === 'BMS_LINK_LOST' ? T0 : r.last.atMs);
};

describe('current cross-check', () => {
  it('flags a disagreement over 0.3 A, not below, and never with a missing input', () => {
    expect(currentCrossCheck(5.1, 5.16)).toEqual({ diff: expect.closeTo(0.06, 6), disagree: false });
    expect(currentCrossCheck(5.1, 5.45).disagree).toBe(true);
    expect(currentCrossCheck(-5, -5.31).disagree).toBe(true);
    expect(currentCrossCheck(5.1, null)).toEqual({ diff: null, disagree: false });
  });
});

describe('sensor status lines', () => {
  it('as built: only the fitted sensors are listed, each OK with an age', () => {
    const s = snap('NORMAL');
    const lines = sensorLines(s, hw, (s.at ?? 0) + 400);
    // only the fitted sensors (the System page lists the others as not fitted)
    expect(lines.map((l) => l.id)).toEqual(['MPU6050', 'T1', 'T2', 'T3', 'T4', 'DALY']);
    const byId = Object.fromEntries(lines.map((l) => [l.id, l]));
    for (const id of ['MPU6050', 'T1', 'T2', 'T3', 'T4', 'DALY']) expect(byId[id].state).toBe('OK');
    expect(byId.T1.label).toBe('BMS probe T1 (location not mapped)');
    expect(byId.DALY.label).toMatch(/^BMS over CAN/);
    expect(ageText(byId.MPU6050.ageS)).toBe('now');
  });

  it('with every sensor fitted (design config) all nine lines are OK', () => {
    const r = runSim({ profile: 'LOAD_DISCHARGE', steps: 30, hw: designHw });
    const s = simSnapshot(r.last, 'LOAD_DISCHARGE', 'NORMAL', r.last.atMs, designHw);
    const lines = sensorLines(s, designHw, (s.at ?? 0) + 400);
    expect(lines.every((l) => l.state === 'OK')).toBe(true);
    expect(lines.find((l) => l.id === 'DALY')!.label).toBe('BMS over CAN');
  });

  it('probe disconnected: only T2 is missing', () => {
    const lines = sensorLines(snap('PROBE_DISCONNECTED'), hw, T0 + 60_000);
    const t2 = lines.find((l) => l.id === 'T2')!;
    expect(t2.state).toBe('MISSING');
    expect(t2.detail).toMatch(/not reported by the DALY/);
    expect(lines.filter((l) => l.state === 'MISSING').map((l) => l.id)).toEqual(['T2']);
  });

  it('BMS link lost: DALY missing with the reason', () => {
    const daly = sensorLines(snap('BMS_LINK_LOST'), hw, T0 + 60_000).find((l) => l.id === 'DALY')!;
    expect(daly.state).toBe('MISSING');
    expect(daly.detail).toMatch(/BMS link lost/);
  });

  it('stale stream marks sensors STALE; no data marks them MISSING with the reason', () => {
    const stale = markSnapshotStale(snap('NORMAL'));
    expect(sensorLines(stale, hw, T0).find((l) => l.id === 'MPU6050')!.state).toBe('STALE');
    const none = buildUnavailableSnapshot('HARDWARE', hw, 'Backend not connected', { backend: 'DOWN', stream: 'DOWN', bms: 'DOWN' });
    const lines = sensorLines(none, hw, T0);
    const fitted = lines;
    expect(fitted.map((l) => l.id)).toEqual(['MPU6050', 'T1', 'T2', 'T3', 'T4', 'DALY']);
    expect(fitted.every((l) => l.state === 'MISSING' && l.ageS === null)).toBe(true);
    expect(fitted[0].detail).toBe('Backend not connected');
  });

  it('age text', () => {
    expect(ageText(null)).toBe('—');
    expect(ageText(12.4)).toBe('12 s ago');
    expect(ageText(600)).toBe('10 min ago');
  });
});
