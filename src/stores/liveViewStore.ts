/**
 * Live page view state. Trace selection and time window are persisted; "Pause display"
 * freezes a copy of what is on screen while the data keeps being recorded underneath.
 */
import { create } from 'zustand';
import { persist } from 'zustand/middleware';
import type { HistoryPoint, TelemetrySnapshot } from '../types/measurement';
import { safeJsonStorage } from './storage';

export type LiveTrace = 'v' | 'i' | 'p' | 'soc';
export type LiveWindowS = 30 | 120 | 600 | 1800;
export const LIVE_TRACES: LiveTrace[] = ['v', 'i', 'p', 'soc'];
export const LIVE_WINDOWS: { s: LiveWindowS; label: string }[] = [
  { s: 30, label: '30 s' },
  { s: 120, label: '2 min' },
  { s: 600, label: '10 min' },
  { s: 1800, label: '30 min' },
];

export interface FrozenView {
  at: number;
  snapshot: TelemetrySnapshot;
  history: HistoryPoint[];
}

export interface LiveViewState {
  traces: LiveTrace[];
  windowS: LiveWindowS;
  frozen: FrozenView | null;
  toggleTrace: (t: LiveTrace) => void;
  setWindow: (s: LiveWindowS) => void;
  freeze: (view: FrozenView) => void;
  resume: () => void;
}

export const useLiveViewStore = create<LiveViewState>()(
  persist(
    (set) => ({
      traces: ['v', 'i', 'soc'],
      windowS: 120,
      frozen: null,
      toggleTrace: (t) =>
        set((s) => {
          const has = s.traces.includes(t);
          if (has && s.traces.length === 1) return s; // keep one trace
          return { traces: LIVE_TRACES.filter((x) => (x === t ? !has : s.traces.includes(x))) };
        }),
      setWindow: (windowS) => set({ windowS }),
      freeze: (frozen) => set({ frozen }),
      resume: () => set({ frozen: null }),
    }),
    {
      name: 'battvision.live-view.v1',
      storage: safeJsonStorage<Pick<LiveViewState, 'traces' | 'windowS'>>(),
      partialize: (s) => ({ traces: s.traces, windowS: s.windowS }),
    }
  )
);
