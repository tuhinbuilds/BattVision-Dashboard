/** Shell UI state: command palette, kiosk, toasts, boot. Not persisted (session only). */
import { create } from 'zustand';

export type ToastTone = 'info' | 'warn' | 'crit';

export interface Toast {
  id: string;
  tone: ToastTone;
  title: string;
  body?: string;
  /** Where it comes from, e.g. "T1 · Cell, S1 side". */
  source?: string;
  /** Stays until dismissed or acknowledged (criticals). */
  sticky: boolean;
  /** Alert instance that raised it, so acknowledging can reach the alert store. */
  alertId?: string;
  createdAt: number;
}

const TOAST_LIMIT = 4;

/** Alerts timeline filters (session only). */
export interface AlertFilter {
  severity: 'all' | 'WARNING' | 'CRITICAL';
  category: 'all' | 'cells' | 'current' | 'temperature' | 'bms' | 'health' | 'links' | 'sensors';
  range: '1h' | '24h' | '7d' | 'all';
}

/** The capacity-test "bay": a focused overlay on the Health page. */
export type CapacityBayStep = 'checklist' | 'confirm' | 'live' | 'result';
export interface CapacityBayState {
  step: CapacityBayStep;
  /** The test shown on the result step (a finished or past test). */
  testId: string | null;
}
let toastSeq = 0;

export interface UiState {
  paletteOpen: boolean;
  /** Pre-filled palette query (e.g. clicking the mode pill opens it on "mode"). */
  paletteQuery: string;
  /** When the palette last closed (guards against the closing keystroke reopening it). */
  paletteClosedAt: number;
  /** Increments on every open so a reopen during the closing animation starts fresh. */
  paletteNonce: number;
  kiosk: boolean;
  bootReplayNonce: number;
  toasts: Toast[];
  /** Pack visual: group under the pointer / focused group (0-based), null when none. */
  packHover: number | null;
  packFocus: number | null;
  capacityBay: CapacityBayState | null;
  alertFilter: AlertFilter;
  setAlertFilter: (patch: Partial<AlertFilter>) => void;
  openCapacityBay: (step: CapacityBayStep, testId?: string | null) => void;
  closeCapacityBay: () => void;
  openPalette: (query?: string) => void;
  closePalette: () => void;
  setKiosk: (on: boolean) => void;
  replayBoot: () => void;
  pushToast: (toast: Omit<Toast, 'id' | 'createdAt'>) => string;
  dismissToast: (id: string) => void;
  dismissAlertToasts: (alertId: string) => void;
  setPackHover: (index: number | null) => void;
  setPackFocus: (index: number | null) => void;
}

export const useUiStore = create<UiState>()((set) => ({
  paletteOpen: false,
  paletteQuery: '',
  paletteClosedAt: 0,
  paletteNonce: 0,
  kiosk: false,
  bootReplayNonce: 0,
  toasts: [],
  packHover: null,
  packFocus: null,
  capacityBay: null,
  alertFilter: { severity: 'all', category: 'all', range: '24h' },
  setAlertFilter: (patch) => set((s) => ({ alertFilter: { ...s.alertFilter, ...patch } })),
  openCapacityBay: (step, testId = null) => set({ capacityBay: { step, testId } }),
  closeCapacityBay: () => set({ capacityBay: null }),
  openPalette: (query = '') => set((s) => ({ paletteOpen: true, paletteQuery: query, paletteNonce: s.paletteNonce + 1 })),
  closePalette: () => set({ paletteOpen: false, paletteQuery: '', paletteClosedAt: Date.now() }),
  setKiosk: (kiosk) => set({ kiosk }),
  replayBoot: () => set((s) => ({ bootReplayNonce: s.bootReplayNonce + 1 })),
  pushToast: (toast) => {
    toastSeq += 1;
    const id = `toast-${toastSeq}`;
    set((s) => {
      // Replace an existing toast for the same alert instead of stacking duplicates.
      const rest = toast.alertId ? s.toasts.filter((t) => t.alertId !== toast.alertId) : s.toasts;
      const next = [{ ...toast, id, createdAt: Date.now() }, ...rest];
      // Never drop a sticky critical to make room.
      const sticky = next.filter((t) => t.sticky);
      const transient = next.filter((t) => !t.sticky).slice(0, Math.max(0, TOAST_LIMIT - sticky.length));
      return { toasts: next.filter((t) => t.sticky || transient.includes(t)) };
    });
    return id;
  },
  dismissToast: (id) => set((s) => ({ toasts: s.toasts.filter((t) => t.id !== id) })),
  dismissAlertToasts: (alertId) => set((s) => ({ toasts: s.toasts.filter((t) => t.alertId !== alertId) })),
  setPackHover: (packHover) => set({ packHover }),
  setPackFocus: (packFocus) => set({ packFocus }),
}));
