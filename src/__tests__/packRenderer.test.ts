import { describe, expect, it } from 'vitest';
import { laneDirection } from '../pack/geometry';
import { choosePackRenderer, meanFrameMs, SLOW_FRAME_MS } from '../pack/renderer';
import { currentWords } from '../ui/flow';
import type { Measurement } from '../types/measurement';

const base = { pref: 'auto' as const, reducedMotion: false, webgl: true, autoFallback: false };

describe('pack renderer choice', () => {
  it('auto uses 3D on a capable device', () => {
    expect(choosePackRenderer(base).mode).toBe('3d');
  });
  it('falls back to 2D for reduced motion, no WebGL, or a remembered slow device', () => {
    expect(choosePackRenderer({ ...base, reducedMotion: true })).toEqual({ mode: '2d', reason: 'Reduced motion' });
    expect(choosePackRenderer({ ...base, webgl: false }).mode).toBe('2d');
    expect(choosePackRenderer({ ...base, autoFallback: true }).reason).toMatch(/too slow/);
  });
  it('an explicit setting wins, except that 3D needs WebGL', () => {
    expect(choosePackRenderer({ ...base, pref: '2d' }).mode).toBe('2d');
    expect(choosePackRenderer({ ...base, pref: '3d', reducedMotion: true, autoFallback: true }).mode).toBe('3d');
    expect(choosePackRenderer({ ...base, pref: '3d', webgl: false }).mode).toBe('2d');
  });
  it('slow-device probe uses the mean frame time', () => {
    expect(meanFrameMs([16, 17, 16])).toBeNull();
    expect(meanFrameMs(Array(30).fill(50))!).toBeGreaterThan(SLOW_FRAME_MS);
    expect(meanFrameMs(Array(30).fill(16.7))!).toBeLessThan(SLOW_FRAME_MS);
  });
});

describe('current direction in the pack views', () => {
  it('runs B- -> B+ along the lanes on discharge, back on charge, and stands still otherwise', () => {
    expect(laneDirection('discharge')).toBe(1);
    expect(laneDirection('charge')).toBe(-1);
    expect(laneDirection('rest')).toBe(0);
    expect(laneDirection('none')).toBe(0);
  });
});

describe('current words', () => {
  const m = (value: number | null): Measurement => ({ value, provenance: 'MEASURED', source: 'x', at: 1, stale: false });
  const opts = { packVoltage: 13.0, chargerVoltage: 14.6 };
  it('says Discharging / Charging / Idle from the current sign, never naming a load', () => {
    // canonical current: + = charge, - = discharge
    expect(currentWords(m(-5.12), opts)).toBe('Discharging · 5.12\u00a0A');
    expect(currentWords(m(5.0), { ...opts, packVoltage: 13.9 })).toBe('Charging · CC 5.00\u00a0A');
    expect(currentWords(m(1.2), { ...opts, packVoltage: 14.6 })).toBe('Charging · CV taper 1.20\u00a0A');
    expect(currentWords(m(1.2), { ...opts, simPhase: 'CHARGE_CC' })).toBe('Charging · CC 1.20\u00a0A');
    expect(currentWords(m(0), opts)).toBe('~0 A idle');
    expect(currentWords(m(-0.2), opts)).toBe('~0 A idle'); // the real packet's -0.20 A is within the dead band
    expect(currentWords(m(0.29), opts)).toBe('~0 A idle'); // usage_tracking.current_dead_band_a = 0.3 A
    expect(currentWords(m(-0.3), opts)).toMatch(/^Discharging · 0\.30\sA$/);
    expect(currentWords(m(0.3), opts)).toMatch(/^Charging/);
    expect(currentWords(m(null), opts)).toBe('No current reading');
    // no current reading: the BMS's own state says which way
    expect(currentWords(m(null), { ...opts, bmsState: 'DISCHARGE' })).toBe('Discharging (BMS state)');
    expect(currentWords(m(null), { ...opts, bmsState: 'CHARGE' })).toBe('Charging (BMS state)');
    expect(currentWords(m(null), { ...opts, bmsState: 'IDLE' })).toBe('Idle (BMS state)');
  });
});
