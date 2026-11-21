/** Small selector hooks so a page re-renders only for the values it shows. */
import { useMemo } from 'react';
import { useShallow } from 'zustand/react/shallow';
import { useTelemetryStore } from '../stores/telemetryStore';
import type { HistoryPoint, Measurement } from '../types/measurement';

export function useM(select: (s: ReturnType<typeof useTelemetryStore.getState>['snapshot']) => Measurement): Measurement {
  return useTelemetryStore(useShallow((s) => select(s.snapshot)));
}

/** Last `n` values of one history field (for micro-traces). */
export function useTrace(field: keyof HistoryPoint, n = 90): (number | null)[] {
  const history = useTelemetryStore((s) => s.history);
  return useMemo(() => history.slice(-n).map((p) => (typeof p[field] === 'number' ? (p[field] as number) : null)), [history, field, n]);
}
