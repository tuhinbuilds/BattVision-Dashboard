import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from 'react';
import { fetchDatasetReplay, fetchDatasetReplayStatus } from '../services/backendApiService';
import { useMetaStore } from '../stores/metaStore';

type Values = { soh_pct: number; rul_cycles: number };
export type ReplayFrame = { cycle: number; actual: Values; prediction: Values & { model_version: string } };
type Scores = { cells: number; unit: string; mae: number; rmse: number; r2: number };
type Card = { name: string; algorithm: string; version: string; trained_on: string; targets: { soh: Scores; rul: Scores }; errors?: unknown };
export type Replay = {
  enabled: true;
  provenance: 'SIMULATED';
  source?: string;
  frames?: ReplayFrame[];
  card?: Card;
  error?: string;
};

const ReplayContext = createContext<Replay | null>(null);

/** While the replay is on, how often its status is re-checked (to notice it being turned off). */
export const REPLAY_POLL_MS = 10_000;

export type ReplayCheck =
  | { kind: 'unreachable' } // no JSON from a backend (Vercel, backend down): change nothing, stop polling
  | { kind: 'off' } // backend says replay is disabled
  | { kind: 'on'; source: string | null; error: string | null };

/** Reads GET /api/v1/ml/replay. Only an explicit SIMULATED "enabled" turns the replay on. */
export function readReplayStatus(body: unknown): ReplayCheck {
  if (!body || typeof body !== 'object') return { kind: 'unreachable' };
  const b = body as Record<string, unknown>;
  if (b.enabled === true && b.provenance === 'SIMULATED') {
    return {
      kind: 'on',
      source: typeof b.source === 'string' ? b.source : null,
      error: typeof b.error === 'string' ? b.error : null,
    };
  }
  return b.enabled === false ? { kind: 'off' } : { kind: 'unreachable' };
}

/** The full timeline is fetched only when the replay turns on, changes source or had an error. */
export function needsTimeline(check: ReplayCheck, current: Replay | null): boolean {
  if (check.kind !== 'on') return false;
  return !current || !!current.error || !!check.error || (check.source !== null && check.source !== current.source);
}

/**
 * Dataset replay state for the whole app.
 *   - one status check at start (one request; on Vercel it gets HTML back and stops there);
 *   - polling only while the replay is on and the backend answered the last check;
 *   - a fresh check whenever HARDWARE mode sees the backend become reachable again.
 */
export function DatasetReplayProvider({ children }: { children: ReactNode }) {
  const [replay, setReplay] = useState<Replay | null>(null);
  const [polling, setPolling] = useState(false);
  const reachable = useMetaStore((s) => !!s.backendHealth?.reachable);
  const current = useRef<Replay | null>(null);
  current.current = replay;
  const inFlight = useRef(false);
  const pending = useRef(false);
  const mounted = useRef(false);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const check = useCallback(async () => {
    if (inFlight.current) {
      pending.current = true;
      return;
    }
    inFlight.current = true;
    try {
      const status = readReplayStatus(await fetchDatasetReplayStatus());
      if (!mounted.current) return;
      if (status.kind === 'unreachable') {
        setPolling(false);
        return;
      }
      if (status.kind === 'off') {
        setReplay(null);
        setPolling(false);
        return;
      }
      setPolling(true);
      if (!needsTimeline(status, current.current)) return;
      const body = (await fetchDatasetReplay()) as Replay | { enabled: false } | null;
      if (!mounted.current || !body) return;
      const next = body.enabled && body.provenance === 'SIMULATED' ? body : null;
      current.current = next;
      setReplay(next);
    } finally {
      inFlight.current = false;
      if (pending.current && mounted.current) {
        pending.current = false;
        void check();
      } else {
        pending.current = false;
      }
    }
  }, []);

  // At start, and again on every reconnect seen by HARDWARE mode's health probe.
  useEffect(() => {
    void check();
  }, [reachable, check]);

  // Poll only while the replay is on and the backend is answering.
  useEffect(() => {
    if (!polling) return;
    const timer = setInterval(() => void check(), REPLAY_POLL_MS);
    return () => {
      clearInterval(timer);
    };
  }, [polling, check]);

  return <ReplayContext.Provider value={replay}>{children}</ReplayContext.Provider>;
}

export function useDatasetReplay() {
  return useContext(ReplayContext);
}

export function replayLabel(replay: Replay) {
  return `SIMULATED · ${(replay.source ?? 'Severson replay').replace('Severson dataset replay', 'Severson replay')}`;
}

export function DatasetReplayBanner() {
  const replay = useDatasetReplay();
  if (!replay) return null;
  return (
    <aside className="o-replay-banner" aria-label="Dataset replay mode">
      <strong>{replayLabel(replay)}</strong>
      {replay.error && <span> · {replay.error}</span>}
    </aside>
  );
}
