/**
 * Where the History page's data comes from:
 *   HARDWARE + backend reachable  -> /api/v1/history/aggregate and /api/v1/cycles
 *   DEMO                          -> the dashboard's in-memory session buffer (simulated)
 *   HARDWARE, no backend          -> nothing, with the reason
 */
import { useEffect, useMemo, useState } from 'react';
import { isPackProbe } from '../config/hardware';
import { safeMax } from '../lib/format';
import { bucketHistory, chooseBucketS, parseAggregate, type BucketSeries } from '../lib/history';
import { detectSessions, parseCycles, type Session } from '../lib/sessions';
import { fetchAggregate, fetchCycles } from '../services/backendApiService';
import { HISTORY_RANGES, useHistoryFilterStore } from '../stores/historyFilterStore';
import { useHardwareConfig, useMetaStore } from '../stores/metaStore';
import { useTelemetryStore } from '../stores/telemetryStore';
import { useNowEvery } from '../ui/hooks';

export type HistorySourceKind = 'backend' | 'session' | 'none';

export interface HistoryData {
  kind: HistorySourceKind;
  status: 'loading' | 'ready' | 'error';
  reason: string | null;
  /** Selected range and the visible (zoomed) part of it. */
  range: [number, number];
  visible: [number, number];
  series: BucketSeries | null;
  sessions: Session[];
}

const MAX_POINTS = 600;

export function useHistoryData(): HistoryData {
  const hw = useHardwareConfig();
  const mode = useMetaStore((s) => s.mode);
  const reachable = useMetaStore((s) => !!s.backendHealth?.reachable);
  const range = useHistoryFilterStore((s) => s.range);
  const customFrom = useHistoryFilterStore((s) => s.customFrom);
  const customTo = useHistoryFilterStore((s) => s.customTo);
  const zoom = useHistoryFilterStore((s) => s.zoom);
  const history = useTelemetryStore((s) => s.history);
  // relative ranges move with time in 30 s steps: no re-render (or re-fetch) every second
  const anchor = useNowEvery(30_000);

  const rangeMs: [number, number] = useMemo(() => {
    if (range === 'custom' && customFrom !== null && customTo !== null && customTo > customFrom) return [customFrom, customTo];
    const span = HISTORY_RANGES.find((r) => r.id === range)?.ms ?? 3_600_000;
    return [anchor - span, anchor];
  }, [range, customFrom, customTo, anchor]);

  const kind: HistorySourceKind = mode === 'DEMO' ? 'session' : reachable ? 'backend' : 'none';

  // A zoom belongs to the data it was made on: switching source clears it.
  useEffect(() => {
    useHistoryFilterStore.getState().setZoom(null);
  }, [kind]);

  // ---------- DEMO: the in-memory buffer, bucketed like the backend
  const session = useMemo(() => {
    if (kind !== 'session') return null;
    const first = history.length ? history[0].epochMs : rangeMs[1];
    // the buffer only reaches back ~30 min: start the axis at the first sample, not days before
    const from = Math.max(rangeMs[0], Math.min(first, rangeMs[1] - 60_000));
    const visible: [number, number] = zoom ?? [from, Math.max(rangeMs[1], history.length ? history[history.length - 1].epochMs : 0)];
    const bucketS = Math.max(1, chooseBucketS(visible[1] - visible[0], MAX_POINTS));
    const bucketMs = bucketS * 1000;
    const start = Math.floor(visible[0] / bucketMs) * bucketMs;
    const series: BucketSeries = { fromMs: start, toMs: visible[1], bucketMs, buckets: bucketHistory(history, hw, start, visible[1] + 1, bucketMs), origin: 'session' };
    const inRange = history.filter((p) => p.epochMs >= from && p.epochMs <= rangeMs[1] + 60_000);
    const cellIdx = hw.probes.map((p, k) => (isPackProbe(p) ? k : -1)).filter((k) => k >= 0);
    const hsIdx = hw.probes.findIndex((p) => p.role === 'LOAD_HEATSINK');
    const sessions = detectSessions(
      inRange.map((p) => ({
        t: p.epochMs,
        simS: p.simTimeS,
        v: p.packVoltage,
        i: p.packCurrent,
        cellT: safeMax(cellIdx.map((k) => p.temps[k] ?? null)),
        heatsinkT: hsIdx >= 0 ? p.temps[hsIdx] ?? null : null,
      }))
    ).reverse();
    return { visible, rangeFrom: from, series, sessions };
  }, [kind, history, hw, rangeMs, zoom]);

  // ---------- HARDWARE: the Pi's database
  const visibleBackend: [number, number] = zoom ?? rangeMs;
  const [remote, setRemote] = useState<{ key: string; status: 'loading' | 'ready' | 'error'; series: BucketSeries | null }>({ key: '', status: 'loading', series: null });
  const [cycles, setCycles] = useState<{ key: string; sessions: Session[] }>({ key: '', sessions: [] });
  const fetchKey = `${visibleBackend[0]}|${visibleBackend[1]}`;
  const cyclesKey = `${rangeMs[0]}|${rangeMs[1]}`;

  useEffect(() => {
    if (kind !== 'backend') return;
    let cancelled = false;
    const bucketS = chooseBucketS(visibleBackend[1] - visibleBackend[0], MAX_POINTS);
    setRemote((r) => ({ ...r, key: fetchKey, status: r.series ? r.status : 'loading' }));
    void fetchAggregate(visibleBackend[0], visibleBackend[1], bucketS).then((body) => {
      if (cancelled) return;
      const series = parseAggregate(body);
      setRemote({ key: fetchKey, status: series ? 'ready' : 'error', series });
    });
    return () => {
      cancelled = true;
    };
  }, [kind, fetchKey]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (kind !== 'backend') return;
    let cancelled = false;
    void fetchCycles(rangeMs[0], rangeMs[1]).then((body) => {
      if (!cancelled) setCycles({ key: cyclesKey, sessions: parseCycles(body).reverse() });
    });
    return () => {
      cancelled = true;
    };
  }, [kind, cyclesKey]); // eslint-disable-line react-hooks/exhaustive-deps

  if (kind === 'session' && session) {
    return {
      kind,
      status: 'ready',
      reason: history.length ? null : 'No samples yet.',
      range: [session.rangeFrom, rangeMs[1]],
      visible: session.visible,
      series: session.series,
      sessions: session.sessions,
    };
  }
  if (kind === 'backend') {
    return {
      kind,
      status: remote.status,
      reason: remote.status === 'error' ? 'The backend did not return history for this range.' : null,
      range: rangeMs,
      visible: visibleBackend,
      series: remote.series,
      sessions: cycles.sessions,
    };
  }
  return {
    kind: 'none',
    status: 'ready',
    reason: 'Stored history lives on the Raspberry Pi. Connect the backend (System page) to see it.',
    range: rangeMs,
    visible: zoom ?? rangeMs,
    series: null,
    sessions: [],
  };
}
