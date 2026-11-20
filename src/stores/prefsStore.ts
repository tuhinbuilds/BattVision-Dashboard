/** Slow store: user preferences, persisted in localStorage. */
import { create } from 'zustand';
import { persist } from 'zustand/middleware';
import { safeJsonStorage } from './storage';

/** 'system' follows the OS setting; 'reduce' and 'full' override it. */
export type MotionPreference = 'system' | 'reduce' | 'full';
/** 'auto' picks 3D and falls back to 2D on slow devices or no WebGL. */
export type PackRenderer = 'auto' | '3d' | '2d';

export interface UserPreferences {
  bootAnimationEnabled: boolean;
  motion: MotionPreference;
  packRenderer: PackRenderer;
  /** Set once when 'auto' measured this device as too slow for 3D (remembered). */
  packAutoFallback: boolean;
  /** Off by default: a short synthesised tone for new alerts. */
  alertSound: boolean;
  /** Kiosk mode cycles Overview -> Live -> Health every 20 s. */
  kioskCycle: boolean;
}

export function defaultPreferences(): UserPreferences {
  return {
    bootAnimationEnabled: true,
    motion: 'system',
    packRenderer: 'auto',
    packAutoFallback: false,
    alertSound: false,
    kioskCycle: false,
  };
}

export interface PrefsState {
  prefs: UserPreferences;
  updatePrefs: (patch: Partial<UserPreferences>) => void;
  resetPrefs: () => void;
}

export const PREFS_STORAGE_KEY = 'battvision.preferences.v3';

export const usePrefsStore = create<PrefsState>()(
  persist(
    (set) => ({
      prefs: defaultPreferences(),
      updatePrefs: (patch) => set((s) => ({ prefs: { ...s.prefs, ...patch } })),
      resetPrefs: () => set({ prefs: defaultPreferences() }),
    }),
    {
      name: PREFS_STORAGE_KEY,
      storage: safeJsonStorage<Pick<PrefsState, 'prefs'>>(),
      partialize: (s) => ({ prefs: s.prefs }),
      merge: (persisted, current) => {
        const p = ((persisted ?? {}) as { prefs?: Partial<UserPreferences> }).prefs ?? {};
        const d = current.prefs;
        return {
          ...current,
          prefs: {
            bootAnimationEnabled:
              typeof p.bootAnimationEnabled === 'boolean' ? p.bootAnimationEnabled : d.bootAnimationEnabled,
            motion: p.motion === 'reduce' || p.motion === 'full' ? p.motion : 'system',
            packRenderer: p.packRenderer === '3d' || p.packRenderer === '2d' ? p.packRenderer : 'auto',
            packAutoFallback: p.packAutoFallback === true,
            alertSound: p.alertSound === true,
            kioskCycle: p.kioskCycle === true,
          },
        };
      },
    }
  )
);
