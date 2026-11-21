import { describe, expect, it } from 'vitest';
import { downsampleMinMax } from '../lib/downsample';

describe('downsampleMinMax', () => {
  it('returns the input untouched when it already fits', () => {
    const x = [1, 2, 3];
    const ys = [[1, null, 3]];
    expect(downsampleMinMax(x, ys, 10)).toEqual({ x, ys });
  });

  it('emits at most one point per pixel and keeps the peaks', () => {
    const n = 10_000;
    const x = Array.from({ length: n }, (_, i) => i);
    const y = x.map((i) => (i === 5_003 ? 99 : i === 7_001 ? -99 : Math.sin(i / 50)));
    const out = downsampleMinMax(x, [y], 300);
    expect(out.x).toHaveLength(300);
    expect(out.ys[0]).toHaveLength(300);
    expect(Math.max(...(out.ys[0] as number[]))).toBe(99);
    expect(Math.min(...(out.ys[0] as number[]))).toBe(-99);
  });

  it('keeps gaps: a bucket with only missing values stays null', () => {
    const x = Array.from({ length: 1000 }, (_, i) => i);
    const y = x.map((i) => (i >= 400 && i < 600 ? null : 1));
    const out = downsampleMinMax(x, [y], 100);
    expect(out.ys[0].slice(41, 59).every((v) => v === null)).toBe(true);
    expect(out.ys[0][0]).toBe(1);
  });
});
