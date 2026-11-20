/** History page filters, persisted so the page reopens where it was left. */
import { create } from 'zustand';
import { persist } from 'zustand/middleware';
import { safeJsonStorage } from './storage';

export type HistoryRange = '1h' | '24h' | '7d' | '30d' | 'custom';
export type HistoryChannel = 'voltage' | 'current' | 'temperature' | 'soc';

export interface HistoryFilterState {
  range: HistoryRange;
  /** Epoch ms, used when range is 'custom'. */
  customFrom: number | null;
  customTo: number | null;
  channels: HistoryChannel[];
  /** Brush-to-zoom window (epoch ms); not persisted. */
  zoom: [number, number] | null;
  setZoom: (zoom: [number, number] | null) => void;
  setRange: (range: HistoryRange) => void;
  setCustom: (from: number, to: number) => void;
  toggleChannel: (channel: HistoryChannel) => void;
}

export const HISTORY_RANGES: { id: HistoryRange; label: string; ms: number | null }[] = [
  { id: '1h', label: '1 h', ms: 3_600_000 },
  { id: '24h', label: '24 h', ms: 86_400_000 },
  { id: '7d', label: '7 d', ms: 7 * 86_400_000 },
  { id: '30d', label: '30 d', ms: 30 * 86_400_000 },
  { id: 'custom', label: 'Custom', ms: null },
];
const ALL_CHANNELS: HistoryChannel[] = ['voltage', 'current', 'temperature', 'soc'];

export const useHistoryFilterStore = create<HistoryFilterState>()(
  persist(
    (set) => ({
      range: '1h',
      customFrom: null,
      customTo: null,
      channels: ALL_CHANNELS,
      zoom: null,
      setZoom: (zoom) => set({ zoom }),
      setRange: (range) => set({ range, zoom: null }),
      setCustom: (customFrom, customTo) => set({ range: 'custom', customFrom, customTo, zoom: null }),
      toggleChannel: (channel) =>
        set((s) => {
          const has = s.channels.includes(channel);
          if (has && s.channels.length === 1) return s; // keep at least one
          return {
            channels: has
              ? s.channels.filter((c) => c !== channel)
              : ALL_CHANNELS.filter((c) => c === channel || s.channels.includes(c)),
          };
        }),
    }),
    {
      name: 'battvision.history-filters.v1',
      storage: safeJsonStorage<Pick<HistoryFilterState, 'range' | 'customFrom' | 'customTo' | 'channels'>>(),
      partialize: (s) => ({ range: s.range, customFrom: s.customFrom, customTo: s.customTo, channels: s.channels }),
    }
  )
);
