/**
 * CSV export. Every value column has its own provenance column; missing values are empty
 * cells, never 0. Times are written in UTC and in the browser's local zone (named in the
 * header), so a spreadsheet and a person both read them correctly.
 */
import type { HardwareConfig } from '../config/hardware';
import type { HistoryPoint } from '../types/measurement';
import { CHANNELS, valueProvenance, type BucketSeries, type ChannelKey } from './history';

function cell(v: unknown): string {
  if (v === null || v === undefined) return '';
  if (typeof v === 'number') return Number.isFinite(v) ? String(v) : '';
  const s = String(v);
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

export function toCsv(header: string[], rows: unknown[][]): string {
  return [header, ...rows].map((r) => r.map(cell).join(',')).join('\n') + '\n';
}

export const LOCAL_ZONE = (() => {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'local';
  } catch {
    return 'local';
  }
})();

function localStamp(ms: number): string {
  const d = new Date(ms);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

/** Raw samples (Live page). One provenance column per value. */
export function historyPointsToCsv(points: HistoryPoint[], hw: HardwareConfig): string {
  const cols: { name: string; get: (p: HistoryPoint) => number | null; estimated?: boolean }[] = [
    { name: 'pack_voltage_v', get: (p) => p.packVoltage },
    { name: 'pack_current_a', get: (p) => p.packCurrent },
    { name: 'power_w', get: (p) => p.power },
    { name: 'soc_pct', get: (p) => p.stateOfCharge, estimated: true },
    ...Array.from({ length: hw.pack.seriesCount }, (_, i) => ({ name: `g${i + 1}_v`, get: (p: HistoryPoint) => p.groupVoltages[i] ?? null })),
    { name: 'imbalance_mv', get: (p) => p.cellDeltaMv },
    ...hw.probes.map((pr, k) => ({ name: `${pr.id.toLowerCase()}_c`, get: (p: HistoryPoint) => p.temps[k] ?? null })),
    { name: 'vibration_rms_g', get: (p) => p.vibrationRms },
  ];
  const header = ['time_utc', `time_local (${LOCAL_ZONE})`, ...cols.flatMap((c) => [c.name, `${c.name}_provenance`])];
  const rows = points.map((p) => [
    new Date(p.epochMs).toISOString(),
    localStamp(p.epochMs),
    ...cols.flatMap((c) => {
      const v = c.get(p);
      const prov = v === null || !Number.isFinite(v) ? 'UNAVAILABLE' : c.estimated && p.provenance === 'MEASURED' ? 'ESTIMATED' : p.provenance;
      return [v, prov];
    }),
  ]);
  return toCsv(header, rows);
}

const CHANNEL_UNITS: Record<ChannelKey, string> = {
  pack_voltage: 'v', pack_current: 'a', power: 'w', state_of_charge: 'pct', T1: 'c', T2: 'c', T3: 'c', T4: 'c', imbalance_mv: 'mv',
};

/** Bucketed history (History page): mean / min / max per channel plus its provenance. */
export function bucketsToCsv(series: BucketSeries, fromMs: number, toMs: number): string {
  const header = [
    'bucket_start_utc', `bucket_start_local (${LOCAL_ZONE})`, 'bucket_s', 'samples',
    ...CHANNELS.flatMap((k) => {
      const base = k === 'imbalance_mv' ? 'imbalance_mv' : `${k.toLowerCase()}_${CHANNEL_UNITS[k]}`;
      return [`${base}_mean`, `${base}_min`, `${base}_max`, `${base}_provenance`];
    }),
  ];
  const rows = series.buckets
    .filter((b) => b.t + series.bucketMs > fromMs && b.t < toMs)
    .map((b) => [
      new Date(b.t).toISOString(),
      localStamp(b.t),
      series.bucketMs / 1000,
      b.count,
      ...CHANNELS.flatMap((k) => {
        const s = b.values[k];
        return [s.mean, s.min, s.max, valueProvenance(b.provenance, k, s.mean)];
      }),
    ]);
  return toCsv(header, rows);
}

/** Reliable download: the anchor is attached, clicked, and the URL revoked a tick later. */
export function downloadText(filename: string, text: string, mime = 'text/csv;charset=utf-8'): void {
  const url = URL.createObjectURL(new Blob([text], { type: mime }));
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.rel = 'noopener';
  document.body.appendChild(a);
  a.click();
  setTimeout(() => {
    a.remove();
    URL.revokeObjectURL(url);
  }, 1000);
}

export function exportFilename(hw: HardwareConfig, fromMs: number, toMs: number, tag?: string): string {
  const p = (n: number) => String(n).padStart(2, '0');
  const stamp = (ms: number) => {
    const d = new Date(ms);
    return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}`;
  };
  return `${hw.pack.id}_${tag ? `${tag}_` : ''}${stamp(fromMs)}_to_${stamp(toMs)}.csv`;
}
