/**
 * Wear indicators for the Health page, from wherever the data honestly lives:
 *   DEMO                       the in-memory session (simulated, labelled so)
 *   HARDWARE + backend         the Pi's database (load steps 7 d, imbalance and cycles 30 d)
 *   HARDWARE, no backend       nothing, with the reason
 */
import { useEffect, useMemo, useState } from 'react';
import { bucketHistory, parseAggregate, type BucketSeries } from '../lib/history';
import { detectSessions } from '../lib/sessions';
import { fetchAggregate, fetchCycles, fetchLoadSteps } from '../services/backendApiService';
import { useHardwareConfig, useMetaStore } from '../stores/metaStore';
import { useTelemetryStore } from '../stores/telemetryStore';
import { detectLoadSteps, parseCycleSummary, parseLoadSteps, summariseSteps, type CycleSummary, type LoadStep, type StepSummary } from './indicators';

export type WearSource = 'session' | 'backend' | 'none';

export interface WearData {
  source: WearSource;
  reason: string | null;
  steps: LoadStep[];
  stepSummary: StepSummary;
  imbalance: BucketSeries | null;
  cycles: CycleSummary | null;
  /** DEMO: charge / discharge sessions found in the in-memory buffer. */
  sessionDischarges: number | null;
}

const REFRESH_MS = 60_000;
const DAY = 86_400_000;

export function useWear(): WearData {
  const hw = useHardwareConfig();
  const mode = useMetaStore((s) => s.mode);
  const reachable = useMetaStore((s) => !!s.backendHealth?.reachable);
  const history = useTelemetryStore((s) => s.history);
  const source: WearSource = mode === 'DEMO' ? 'session' : reachable ? 'backend' : 'none';

  // ---- DEMO: recompute from the buffer (1800 points at most; cheap)
  const session = useMemo(() => {
    if (source !== 'session' || !history.length) return null;
    const steps = detectLoadSteps(history);
    const from = history[0].epochMs;
    const to = history[history.length - 1].epochMs;
    const bucketMs = 30_000;
    const start = Math.floor(from / bucketMs) * bucketMs;
    const imbalance: BucketSeries = { fromMs: start, toMs: to, bucketMs, buckets: bucketHistory(history, hw, start, to + 1, bucketMs), origin: 'session' };
    const sessions = detectSessions(
      history.map((p) => ({ t: p.epochMs, simS: p.simTimeS, v: p.packVoltage, i: p.packCurrent, cellT: p.temperature, heatsinkT: null }))
    );
    return { steps, imbalance, discharges: sessions.filter((s) => s.type === 'DISCHARGE').length };
  }, [source, history, hw]);

  // ---- HARDWARE: the Pi's database, refreshed every minute
  const [remote, setRemote] = useState<{ steps: LoadStep[]; imbalance: BucketSeries | null; cycles: CycleSummary | null; loaded: boolean }>({
    steps: [],
    imbalance: null,
    cycles: null,
    loaded: false,
  });
  useEffect(() => {
    if (source !== 'backend') return;
    let cancelled = false;
    const load = async () => {
      const now = Date.now();
      const [steps, agg, cycles] = await Promise.all([
        fetchLoadSteps(now - 7 * DAY, now),
        fetchAggregate(now - 30 * DAY, now, 6 * 3600),
        fetchCycles(now - 30 * DAY, now),
      ]);
      if (cancelled) return;
      setRemote({ steps: parseLoadSteps(steps), imbalance: parseAggregate(agg), cycles: cycles ? parseCycleSummary(cycles, 30) : null, loaded: true });
    };
    void load();
    const timer = setInterval(() => void load(), REFRESH_MS);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [source]);

  if (source === 'session') {
    const steps = session?.steps ?? [];
    return {
      source,
      reason: null,
      steps,
      stepSummary: summariseSteps(steps),
      imbalance: session?.imbalance ?? null,
      cycles: null,
      sessionDischarges: session?.discharges ?? 0,
    };
  }
  if (source === 'backend') {
    return {
      source,
      reason: remote.loaded ? null : 'Loading from the Pi…',
      steps: remote.steps,
      stepSummary: summariseSteps(remote.steps),
      imbalance: remote.imbalance,
      cycles: remote.cycles,
      sessionDischarges: null,
    };
  }
  return {
    source,
    reason: 'Needs the backend.',
    steps: [],
    stepSummary: summariseSteps([]),
    imbalance: null,
    cycles: null,
    sessionDischarges: null,
  };
}
