import { describe, expect, it } from 'vitest';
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

describe('current words', () => {
  const m = (value: number | null): Measurement => ({ value, provenance: 'MEASURED', source: 'x', at: 1, stale: false });
  const opts = { loadOn: true, packVoltage: 13.0, chargerVoltage: 14.6 };
  it('describes discharge, CC and CV charge, and rest', () => {
    expect(currentWords(m(5.12), opts)).toBe('Discharging into load bank · 5.12\u00a0A');
    expect(currentWords(m(-5.0), { ...opts, packVoltage: 13.9 })).toBe('Charging · CC 5.00\u00a0A');
    expect(currentWords(m(-1.2), { ...opts, packVoltage: 14.6 })).toBe('Charging · CV taper 1.20\u00a0A');
    expect(currentWords(m(-1.2), { ...opts, simPhase: 'CHARGE_CC' })).toBe('Charging · CC 1.20\u00a0A');
    expect(currentWords(m(0), opts)).toBe('Resting');
    expect(currentWords(m(null), opts)).toBe('No current reading');
  });
});
