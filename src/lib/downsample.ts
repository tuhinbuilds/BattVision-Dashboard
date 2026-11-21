/**
 * Extreme-preserving decimation to at most `maxPoints` points (one per pixel column).
 * Each bucket emits one point: whichever of its minimum or maximum lies further from the
 * bucket mean, so spikes and dips survive. A bucket whose values are all missing stays
 * null, so gaps survive decimation.
 */
import { isValidNumber } from './format';

export interface SeriesBundle {
  x: number[];
  ys: (number | null)[][];
}

export type Reduce = 'extreme' | 'min' | 'max';

export function downsampleMinMax(x: number[], ys: (number | null)[][], maxPoints: number, reduce?: Reduce[]): SeriesBundle {
  const n = x.length;
  const target = Math.max(2, Math.floor(maxPoints));
  if (n <= target) return { x, ys };
  const outX: number[] = new Array(target);
  const outYs: (number | null)[][] = ys.map(() => new Array(target));
  for (let b = 0; b < target; b++) {
    const lo0 = Math.floor((b * n) / target);
    const hi0 = Math.max(lo0 + 1, Math.floor(((b + 1) * n) / target));
    outX[b] = x[Math.min(n - 1, Math.floor((lo0 + hi0 - 1) / 2))];
    ys.forEach((series, s) => {
      let lo: number | null = null;
      let hi: number | null = null;
      let sum = 0;
      let count = 0;
      for (let i = lo0; i < hi0; i++) {
        const v = series[i];
        if (!isValidNumber(v)) continue;
        if (lo === null || v < lo) lo = v;
        if (hi === null || v > hi) hi = v;
        sum += v;
        count += 1;
      }
      if (lo === null || hi === null) {
        outYs[s][b] = null;
        return;
      }
      const mode = reduce?.[s] ?? 'extreme';
      if (mode === 'min') outYs[s][b] = lo;
      else if (mode === 'max') outYs[s][b] = hi;
      else {
        const mean = sum / count;
        outYs[s][b] = hi - mean >= mean - lo ? hi : lo;
      }
    });
  }
  return { x: outX, ys: outYs };
}
