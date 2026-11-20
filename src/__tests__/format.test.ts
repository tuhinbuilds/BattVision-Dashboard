import { describe, expect, it } from 'vitest';
import { DASH, fmt, fmtSigned, safeMax, safeMean, safeMin, safePeakAbs, safeSpread } from '../lib/format';
import { updateSessionStats } from '../services/snapshotBuilders';
import { EMPTY_SESSION_STATS, HistoryPoint } from '../types/measurement';

describe('fmt', () => {
  it('formats valid numbers with unit and decimals', () => {
    expect(fmt(13.214, 'V', 2)).toBe('13.21 V');
    expect(fmt(78.44, '%', 1)).toBe('78.4%');
    expect(fmt(5, '', 0)).toBe('5');
    expect(fmtSigned(12, 'mV', 0)).toBe('+12 mV');
    expect(fmtSigned(-12, 'mV', 0)).toBe('-12 mV');
  });

  it('renders an em dash for null, undefined, NaN and both infinities', () => {
    for (const bad of [null, undefined, NaN, Infinity, -Infinity]) {
      expect(fmt(bad, 'A', 2)).toBe(DASH);
      expect(fmtSigned(bad, 'A', 2)).toBe(DASH);
    }
  });
});

describe('null-safe statistics', () => {
  it('returns null for empty or all-missing input', () => {
    expect(safeMin([])).toBeNull();
    expect(safeMax([])).toBeNull();
    expect(safeMean([])).toBeNull();
    expect(safePeakAbs([])).toBeNull();
    expect(safeSpread([null, undefined, NaN])).toBeNull();
  });

  it('uses valid values only', () => {
    expect(safeMean([10, null, 20, NaN])).toBe(15);
    expect(safeMax([null, -3, 7])).toBe(7);
    expect(safePeakAbs([2, -9, null])).toBe(9);
  });

  it('the peak of an empty history renders an em dash, never -Infinity', () => {
    const emptyHistory: HistoryPoint[] = [];
    expect(fmt(safePeakAbs(emptyHistory.map((p) => p.packCurrent)), 'A', 1)).toBe(DASH);
    expect(fmt(safeMax(emptyHistory.map((p) => p.packVoltage)), 'V', 2)).toBe(DASH);
    expect(fmt(EMPTY_SESSION_STATS.peakCurrentAbs, 'A', 1)).toBe(DASH);
  });

  it('session stats ignore points with missing values', () => {
    const point = (v: number | null, i: number | null): HistoryPoint =>
      ({ packVoltage: v, packCurrent: i, power: v !== null && i !== null ? v * i : null } as HistoryPoint);
    let stats = updateSessionStats(EMPTY_SESSION_STATS, point(null, null));
    expect(stats).toEqual(EMPTY_SESSION_STATS);
    stats = updateSessionStats(stats, point(13, -5));
    stats = updateSessionStats(stats, point(12.5, 4));
    expect(stats.minVoltage).toBe(12.5);
    expect(stats.maxVoltage).toBe(13);
    expect(stats.peakCurrentAbs).toBe(5);
    expect(stats.peakPowerAbs).toBe(65);
  });
});
