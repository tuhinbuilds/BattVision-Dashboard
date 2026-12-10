import { describe, expect, it } from 'vitest';
import { bucketsToCsv, exportFilename, historyPointsToCsv } from '../lib/csv';
import { bucketHistory, chooseBucketS, parseAggregate, valueProvenance } from '../lib/history';
import { detectSessions, parseCycles, type SessionSample } from '../lib/sessions';
import { toHistoryPoint } from '../services/snapshotBuilders';
import type { HistoryPoint } from '../types/measurement';
import { hw, runSim, simSnapshot, T0 } from './helpers';

function point(t: number, over: Partial<HistoryPoint> = {}): HistoryPoint {
  return {
    epochMs: t, timeLabel: '', provenance: 'SIMULATED', simTimeS: null, packVoltage: 13, packCurrent: 5, power: 65,
    stateOfCharge: 80, bmsSoc: 80, temperature: 30, temps: [30, 31, 50, 26], groupVoltages: [3.25, 3.25, 3.25, 3.25], cellDeltaMv: 0,
    vibrationRms: 0.003, vibrationPeak: 0.009, accXG: 0, accYG: 0, accZG: 1, gyroXDps: 0, gyroYDps: 0, gyroZDps: 0, temp1: 30, temp2: 31, temp3: 50, temp4: 26,
    ...over,
  };
}

describe('bucket choice', () => {
  it('keeps at most ~500 buckets and uses readable steps', () => {
    expect(chooseBucketS(3_600_000)).toBe(10);
    expect(chooseBucketS(86_400_000)).toBe(300);
    expect(chooseBucketS(7 * 86_400_000)).toBe(1800);
    expect(chooseBucketS(30 * 86_400_000)).toBe(7200);
    expect(chooseBucketS(60_000)).toBe(1);
  });
});

describe('bucketHistory', () => {
  it('computes min / mean / max over valid values only and keeps gaps', () => {
    const pts = [point(T0, { packVoltage: 13 }), point(T0 + 1000, { packVoltage: 12 }), point(T0 + 2000, { packVoltage: null }), point(T0 + 20_000, { packVoltage: 11 })];
    const b = bucketHistory(pts, hw, T0, T0 + 30_000, 10_000);
    expect(b).toHaveLength(2); // the empty middle bucket is absent (a gap)
    expect(b[0].values.pack_voltage).toEqual({ min: 12, mean: 12.5, max: 13, n: 2 });
    expect(b[0].count).toBe(3);
    expect(b[1].t).toBe(T0 + 20_000);
    expect(b[0].values.T3.max).toBe(50);
  });

  it('marks a bucket MIXED when simulated and measured rows meet', () => {
    const b = bucketHistory([point(T0), point(T0 + 1, { provenance: 'MEASURED' })], hw, T0, T0 + 10, 10);
    expect(b[0].provenance).toBe('MIXED');
    expect(valueProvenance('MEASURED', 'state_of_charge', 80)).toBe('ESTIMATED');
    expect(valueProvenance('MEASURED', 'pack_voltage', null)).toBe('UNAVAILABLE');
  });
});

describe('parseAggregate', () => {
  it('reads the backend shape and derives bucket provenance from the simulated count', () => {
    const series = parseAggregate({
      from_ms: T0, to_ms: T0 + 120_000, bucket_s: 60,
      points: [
        { t_ms: T0, sample_count: 60, simulated_count: 0, pack_voltage: { min: 12.9, mean: 13, max: 13.1, n: 60 } },
        { t_ms: T0 + 60_000, sample_count: 60, simulated_count: 60, pack_voltage: { min: null, mean: null, max: null, n: 0 } },
      ],
    })!;
    expect(series.bucketMs).toBe(60_000);
    expect(series.buckets[0].provenance).toBe('MEASURED');
    expect(series.buckets[1].provenance).toBe('SIMULATED');
    expect(series.buckets[1].values.pack_voltage.mean).toBeNull();
    expect(parseAggregate({ nope: 1 })).toBeNull();
  });
});

describe('session detection (same rules as the backend)', () => {
  const sample = (t: number, i: number | null, over: Partial<SessionSample> = {}): SessionSample => ({ t: T0 + t * 1000, simS: null, v: 13, i, cellT: 30, heatsinkT: 50, ...over });

  it('finds a discharge then a charge, integrating Ah', () => {
    const s: SessionSample[] = [];
    for (let k = 0; k < 600; k++) s.push(sample(k, -5.2)); // canonical: - = discharge
    for (let k = 600; k < 720; k++) s.push(sample(k, 0));
    for (let k = 720; k < 1020; k++) s.push(sample(k, 5, { cellT: 34 }));
    const out = detectSessions(s);
    expect(out.map((x) => x.type)).toEqual(['DISCHARGE', 'CHARGE']);
    // includes the half-step into the first rest sample, exactly as the backend does
    expect(out[0].ah).toBeCloseTo((5.2 * 599 + 2.6) / 3600, 4);
    expect(out[0].durationS).toBe(599);
    expect(out[1].maxCellTempC).toBe(34);
    expect(out[1].meanCurrentA).toBeCloseTo(5);
  });

  it('electronics draw (0.3 A) is rest, short bursts are dropped, gaps break sessions', () => {
    const s: SessionSample[] = [];
    for (let k = 0; k < 300; k++) s.push(sample(k, -0.3));
    for (let k = 300; k < 330; k++) s.push(sample(k, -5)); // 30 s: too short
    expect(detectSessions(s)).toEqual([]);
    const g: SessionSample[] = [];
    for (let k = 0; k < 100; k++) g.push(sample(k, -5));
    for (let k = 200; k < 300; k++) g.push(sample(k, -5)); // 100 s gap
    expect(detectSessions(g)).toHaveLength(2);
  });

  it('integrates in simulated time when time acceleration was on', () => {
    const r = runSim({ profile: 'LOAD_DISCHARGE', steps: 120, timeAccel: 60 });
    const samples = r.frames.map((f) => {
      const p = toHistoryPoint(simSnapshot(f, 'LOAD_DISCHARGE'), hw, f.atMs);
      return { t: p.epochMs, simS: p.simTimeS, v: p.packVoltage, i: p.packCurrent, cellT: p.temperature, heatsinkT: p.temps[2] };
    });
    const [s] = detectSessions(samples);
    expect(s.simulatedTime).toBe(true);
    expect(s.durationS).toBeGreaterThan(100 * 60); // about 2 simulated hours, not two real minutes
    expect(s.ah).toBeGreaterThan(9);
  });

  it('parses the backend cycles response', () => {
    const out = parseCycles({ sessions: [{ type: 'CHARGE', start_ms: T0, end_ms: T0 + 1000, duration_s: 1, ah: 0.5, wh: 7, mean_current_a: 5 }, { type: 'X' }] });
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({ type: 'CHARGE', ah: 0.5, meanCurrentA: 5 });
  });
});

describe('CSV export', () => {
  it('raw rows: one provenance column per value; missing values are empty, never 0', () => {
    const csv = historyPointsToCsv([point(T0, { packVoltage: null, provenance: 'MEASURED' })], hw);
    const [header, row] = csv.trim().split('\n');
    const h = header.split(',');
    const r = row.split(',');
    expect(h).toContain('pack_voltage_v_provenance');
    expect(h).toContain('t3_c_provenance');
    expect(r[h.indexOf('pack_voltage_v')]).toBe('');
    expect(r[h.indexOf('pack_voltage_v_provenance')]).toBe('UNAVAILABLE');
    expect(r[h.indexOf('soc_pct_provenance')]).toBe('ESTIMATED');
    expect(r[h.indexOf('pack_current_a_provenance')]).toBe('MEASURED');
    expect(h[1]).toMatch(/^time_local \(.+\)$/);
  });

  it('buckets: mean / min / max / provenance per channel, only the visible range', () => {
    const series = { fromMs: T0, toMs: T0 + 30_000, bucketMs: 10_000, origin: 'session' as const, buckets: bucketHistory([point(T0), point(T0 + 25_000)], hw, T0, T0 + 30_000, 10_000) };
    const csv = bucketsToCsv(series, T0, T0 + 15_000).trim().split('\n');
    expect(csv).toHaveLength(2);
    expect(csv[0]).toContain('pack_voltage_v_mean,pack_voltage_v_min,pack_voltage_v_max,pack_voltage_v_provenance');
    expect(csv[1]).toContain('SIMULATED');
  });

  it('file name carries the pack id and the range', () => {
    expect(exportFilename(hw, T0, T0 + 3_600_000, 'history')).toMatch(/^BV-PACK-4S3P_history_\d{8}-\d{4}_to_\d{8}-\d{4}\.csv$/);
  });
});
