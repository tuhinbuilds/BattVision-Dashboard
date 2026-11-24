import { describe, expect, it } from 'vitest';
import { DASH, fmt, fmtSigned, safeMax, safeMean, safeMin, safePeakAbs, safeSpread } from '../lib/format';
import { updateSessionStats } from '../services/snapshotBuilders';
import { EMPTY_SESSION_STATS, HistoryPoint } from '../types/measurement';

describe('fmt', () => {
  it('formats valid numbers with unit and decimals', () => {
    expect(fmt(13.214, 'V', 2)).toBe('13.21\u00a0V');
    expect(fmt(78.44, '%', 1)).toBe('78.4\u00a0%');
    expect(fmt(5, '', 0)).toBe('5');
    expect(fmtSigned(12, 'mV', 0)).toBe('+12\u00a0mV');
    expect(fmtSigned(-12, 'mV', 0)).toBe('-12\u00a0mV');
  });

  it('uses one precision per unit by default and never lets a unit wrap away', () => {
    expect(fmt(13.2149, 'V')).toBe('13.21\u00a0V');
    expect(fmt(-5.123, 'A')).toBe('-5.12\u00a0A');
    expect(fmt(74.75, 'W')).toBe('74.8\u00a0W');
    expect(fmt(85.34, '°C')).toBe('85.3\u00a0°C');
    expect(fmt(100, '%')).toBe('100.0\u00a0%');
    expect(fmt(17.456, 'Ah')).toBe('17.46\u00a0Ah');
    expect(fmt(1234, 'cycles')).toBe('1234\u00a0cycles');
    expect(fmt(null, 'V')).toBe(DASH);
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
