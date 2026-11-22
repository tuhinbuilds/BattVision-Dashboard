/**
 * Time-bucketed history shared by the History page (stacked charts, CSV) and the Live
 * page: min / mean / max per channel per bucket, with the provenance of each bucket.
 * The backend returns this shape from /api/v1/history/aggregate; in DEMO the same shape
 * is built from the in-memory session buffer, so both paths draw and export identically.
 */
import type { HardwareConfig } from '../config/hardware';
import type { HistoryPoint, Provenance } from '../types/measurement';
import { isValidNumber } from './format';

export type ChannelKey = 'pack_voltage' | 'pack_current' | 'power' | 'state_of_charge' | 'T1' | 'T2' | 'T3' | 'T4' | 'imbalance_mv';
export const CHANNELS: ChannelKey[] = ['pack_voltage', 'pack_current', 'power', 'state_of_charge', 'T1', 'T2', 'T3', 'T4', 'imbalance_mv'];

export interface Stat {
  min: number | null;
  mean: number | null;
  max: number | null;
  n: number;
}

/** 'MIXED' = the bucket holds both simulated and measured rows. */
export type BucketProvenance = Provenance | 'MIXED';

export interface Bucket {
  /** Start of the bucket, epoch ms. */
  t: number;
  count: number;
  provenance: BucketProvenance;
  values: Record<ChannelKey, Stat>;
}

export interface BucketSeries {
  fromMs: number;
  toMs: number;
  bucketMs: number;
  buckets: Bucket[];
  /** Where the data came from: the Pi's database or the dashboard's own session buffer. */
  origin: 'backend' | 'session';
}

const EMPTY_STAT: Stat = { min: null, mean: null, max: null, n: 0 };

/** Bucket sizes (s) that read well on an axis. */
export const BUCKET_STEPS_S = [1, 2, 5, 10, 15, 30, 60, 120, 300, 600, 900, 1800, 3600, 7200, 10800, 21600, 43200, 86400];

/** Smallest "nice" bucket giving at most `maxPoints` buckets over the span. */
export function chooseBucketS(spanMs: number, maxPoints = 500): number {
  const need = spanMs / 1000 / Math.max(1, maxPoints);
  return BUCKET_STEPS_S.find((s) => s >= need) ?? BUCKET_STEPS_S[BUCKET_STEPS_S.length - 1];
}

function channelValue(p: HistoryPoint, key: ChannelKey, hw: HardwareConfig): number | null {
  switch (key) {
    case 'pack_voltage':
      return p.packVoltage;
    case 'pack_current':
      return p.packCurrent;
    case 'power':
      return p.power;
    case 'state_of_charge':
      return p.stateOfCharge;
    case 'imbalance_mv':
      return p.cellDeltaMv;
    default: {
      const k = hw.probes.findIndex((pr) => pr.id === key);
      return k >= 0 ? p.temps[k] ?? null : null;
    }
  }
}

function mergeProvenance(a: BucketProvenance | null, b: Provenance): BucketProvenance {
  if (b === 'UNAVAILABLE') return a ?? 'UNAVAILABLE';
  if (a === null || a === 'UNAVAILABLE') return b;
  if (a === b) return a;
  return 'MIXED';
}

/** Buckets in-memory history points (the DEMO / session path). */
export function bucketHistory(points: HistoryPoint[], hw: HardwareConfig, fromMs: number, toMs: number, bucketMs: number): Bucket[] {
  const acc = new Map<number, { count: number; prov: BucketProvenance | null; sums: Record<string, { min: number; max: number; sum: number; n: number }> }>();
  for (const p of points) {
    if (p.epochMs < fromMs || p.epochMs >= toMs) continue;
    const i = Math.floor((p.epochMs - fromMs) / bucketMs);
    let b = acc.get(i);
    if (!b) {
      b = { count: 0, prov: null, sums: {} };
      acc.set(i, b);
    }
    b.count += 1;
    b.prov = mergeProvenance(b.prov, p.provenance);
    for (const key of CHANNELS) {
      const v = channelValue(p, key, hw);
      if (!isValidNumber(v)) continue;
      const s = b.sums[key];
      if (!s) b.sums[key] = { min: v, max: v, sum: v, n: 1 };
      else {
        if (v < s.min) s.min = v;
        if (v > s.max) s.max = v;
        s.sum += v;
        s.n += 1;
      }
    }
  }
  return Array.from(acc.entries())
    .sort((a, b) => a[0] - b[0])
    .map(([i, b]) => {
      const values = {} as Record<ChannelKey, Stat>;
      for (const key of CHANNELS) {
        const s = b.sums[key];
        values[key] = s ? { min: s.min, mean: s.sum / s.n, max: s.max, n: s.n } : EMPTY_STAT;
      }
      return { t: fromMs + i * bucketMs, count: b.count, provenance: b.prov ?? 'UNAVAILABLE', values };
    });
}

/** Parses GET /api/v1/history/aggregate. Returns null for anything malformed. */
export function parseAggregate(body: unknown): BucketSeries | null {
  if (!body || typeof body !== 'object') return null;
  const d = body as Record<string, unknown>;
  if (!isValidNumber(d.from_ms) || !isValidNumber(d.to_ms) || !isValidNumber(d.bucket_s) || !Array.isArray(d.points)) return null;
  const stat = (v: unknown): Stat => {
    if (!v || typeof v !== 'object') return EMPTY_STAT;
    const s = v as Record<string, unknown>;
    const num = (x: unknown) => (isValidNumber(x) ? x : null);
    return { min: num(s.min), mean: num(s.mean), max: num(s.max), n: isValidNumber(s.n) ? s.n : 0 };
  };
  const buckets: Bucket[] = [];
  for (const raw of d.points as unknown[]) {
    if (!raw || typeof raw !== 'object') continue;
    const pt = raw as Record<string, unknown>;
    if (!isValidNumber(pt.t_ms)) continue;
    const count = isValidNumber(pt.sample_count) ? pt.sample_count : 0;
    const sim = isValidNumber(pt.simulated_count) ? pt.simulated_count : null;
    const provenance: BucketProvenance =
      count === 0 ? 'UNAVAILABLE' : sim === null ? 'MEASURED' : sim === 0 ? 'MEASURED' : sim >= count ? 'SIMULATED' : 'MIXED';
    const values = {} as Record<ChannelKey, Stat>;
    for (const key of CHANNELS) values[key] = stat(pt[key]);
    buckets.push({ t: pt.t_ms, count, provenance, values });
  }
  return { fromMs: d.from_ms, toMs: d.to_ms, bucketMs: d.bucket_s * 1000, buckets, origin: 'backend' };
}

/** Provenance of one value in a bucket: SoC is ESTIMATED when the data is measured. */
export function valueProvenance(bucket: BucketProvenance, key: ChannelKey, value: number | null): string {
  if (!isValidNumber(value)) return 'UNAVAILABLE';
  if (key === 'state_of_charge' && bucket === 'MEASURED') return 'ESTIMATED';
  return bucket === 'MIXED' ? 'SIMULATED+MEASURED' : bucket;
}
