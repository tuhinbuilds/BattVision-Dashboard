/**
 * Slow store: capacity tests. In DEMO the dashboard runs them on the simulator; in
 * HARDWARE the backend runs them and this store mirrors its records.
 * The start / stop actions are provided by the telemetry controller, which owns the
 * simulator and the backend connection.
 */
import { create } from 'zustand';
import type { CapacityTestRecord } from '../services/capacityTest';

const HISTORY_LIMIT = 50;

export interface CapacityHandlers {
  start: (notes?: string) => Promise<void>;
  stop: () => Promise<void>;
  /** DEMO only: fill the simulated pack (returns false when not possible). */
  primeFull: () => boolean;
}

export interface CapacityState {
  /** The running test, or the one that just ended. */
  current: CapacityTestRecord | null;
  /** Finished tests, newest first. */
  history: CapacityTestRecord[];
  error: string | null;
  handlers: CapacityHandlers | null;

  setCurrent: (record: CapacityTestRecord | null) => void;
  /** Records a finished test (replaces an entry with the same id). */
  addFinished: (record: CapacityTestRecord) => void;
  setHistory: (records: CapacityTestRecord[]) => void;
  setError: (error: string | null) => void;
  setHandlers: (handlers: CapacityHandlers | null) => void;
  start: (notes?: string) => Promise<void>;
  stop: () => Promise<void>;
  primeFull: () => boolean;
}

export const useCapacityStore = create<CapacityState>()((set, get) => ({
  current: null,
  history: [],
  error: null,
  handlers: null,

  setCurrent: (current) => set({ current }),
  addFinished: (record) =>
    set((s) => ({
      current: record,
      history: [record, ...s.history.filter((r) => r.testId !== record.testId)].slice(0, HISTORY_LIMIT),
    })),
  setHistory: (history) => set({ history: history.filter((r) => r.status !== 'RUNNING').slice(0, HISTORY_LIMIT) }),
  setError: (error) => set({ error }),
  setHandlers: (handlers) => set({ handlers }),
  start: async (notes) => {
    const h = get().handlers;
    if (!h) {
      set({ error: 'Telemetry is not running.' });
      return;
    }
    set({ error: null });
    await h.start(notes);
  },
  stop: async () => {
    const h = get().handlers;
    if (h) await h.stop();
  },
  primeFull: () => get().handlers?.primeFull() ?? false,
}));
