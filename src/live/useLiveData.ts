/** What the Live page shows: the live stream, or the copy frozen by "Pause display". */
import { useTelemetryStore } from '../stores/telemetryStore';
import { useLiveViewStore } from '../stores/liveViewStore';
import type { HistoryPoint, TelemetrySnapshot } from '../types/measurement';

export interface LiveData {
  snapshot: TelemetrySnapshot;
  history: HistoryPoint[];
  frozenAt: number | null;
  /** Right edge of every window: the newest sample shown, or "now" when there is none. */
  endMs: number;
}

export function useLiveData(): LiveData {
  const liveSnapshot = useTelemetryStore((s) => s.snapshot);
  const liveHistory = useTelemetryStore((s) => s.history);
  const frozen = useLiveViewStore((s) => s.frozen);
  const snapshot = frozen?.snapshot ?? liveSnapshot;
  const history = frozen?.history ?? liveHistory;
  const last = history.length ? history[history.length - 1].epochMs : null;
  return { snapshot, history, frozenAt: frozen?.at ?? null, endMs: frozen?.at ?? last ?? Date.now() };
}

/** Points inside [endMs - windowMs, endMs]. */
export function windowed(history: HistoryPoint[], endMs: number, windowMs: number): HistoryPoint[] {
  const from = endMs - windowMs;
  let i = history.length;
  while (i > 0 && history[i - 1].epochMs >= from) i--;
  return history.slice(i).filter((p) => p.epochMs <= endMs);
}
