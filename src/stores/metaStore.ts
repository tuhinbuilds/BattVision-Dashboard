/**
 * Slow store: mode, simulator controls, link/backend status and the active hardware
 * config. Changes a few times per session, never per telemetry tick.
 * The data-source mode is persisted in localStorage.
 */
import { create } from 'zustand';
import { persist } from 'zustand/middleware';
import { BUNDLED_HARDWARE, HardwareConfig } from '../config/hardware';
import type {
  BackendHealthSnapshot,
  BackendLinkStatus,
  BackendStatusMessage,
  TimeSyncResult,
} from '../services/backendApiService';
import type { SocketStatus } from '../services/telemetrySocket';
import type {
  DataSourceMode,
  DemoScenarioId,
  SimulationProfile,
  TimeAcceleration,
} from '../types/telemetry';
import { safeJsonStorage } from './storage';

export interface MetaState {
  mode: DataSourceMode;
  profile: SimulationProfile;
  scenario: DemoScenarioId;
  timeAccel: TimeAcceleration;
  sampleRateMs: number;
  isPaused: boolean;
  /** Backend copy when connected, bundled copy otherwise (same shared JSON either way). */
  hardware: HardwareConfig;
  backendHealth: BackendHealthSnapshot | null;
  backendStatus: BackendStatusMessage | null;
  socketStatus: SocketStatus;
  /** ESP32 -> Pi link health reported by the backend (HARDWARE mode). */
  backendLink: BackendLinkStatus | null;
  /** Result of the last POST /api/v1/time/sync (the Pi has no RTC). */
  timeSync: TimeSyncResult | null;
  /** Milliseconds until the next reconnect attempt, when one is scheduled. */
  reconnectInMs: number | null;
  sessionStartMs: number;
  /** Bumped to make the controller restart the simulator with a fresh session. */
  demoRestartNonce: number;

  setMode: (mode: DataSourceMode) => void;
  setProfile: (profile: SimulationProfile) => void;
  setScenario: (scenario: DemoScenarioId) => void;
  setTimeAccel: (factor: TimeAcceleration) => void;
  setSampleRateMs: (ms: number) => void;
  setPaused: (paused: boolean) => void;
  setHardware: (hardware: HardwareConfig) => void;
  setBackendHealth: (health: BackendHealthSnapshot | null) => void;
  setBackendStatus: (status: BackendStatusMessage | null) => void;
  setSocketStatus: (status: SocketStatus, reconnectInMs: number | null) => void;
  setBackendLink: (link: BackendLinkStatus | null) => void;
  setTimeSync: (sync: TimeSyncResult | null) => void;
  setSessionStartMs: (ms: number) => void;
  restartDemoSession: () => void;
}

type PersistedMeta = Pick<MetaState, 'mode' | 'timeAccel' | 'sampleRateMs'>;

export const META_STORAGE_KEY = 'battvision.meta.v2';

/** First-visit mode. The Pi bundle is built with VITE_DEFAULT_MODE=HARDWARE (deploy/build_bundle.sh);
 *  the Vercel demo and dev builds start in DEMO. A mode the visitor picked is persisted and wins. */
export const DEFAULT_MODE: DataSourceMode = import.meta.env.VITE_DEFAULT_MODE === 'HARDWARE' ? 'HARDWARE' : 'DEMO';

export const useMetaStore = create<MetaState>()(
  persist(
    (set) => ({
      mode: DEFAULT_MODE,
      profile: 'LOAD_DISCHARGE',
      scenario: 'NORMAL',
      timeAccel: 1,
      sampleRateMs: 1000,
      isPaused: false,
      hardware: BUNDLED_HARDWARE,
      backendHealth: null,
      backendStatus: null,
      socketStatus: 'IDLE',
      reconnectInMs: null,
      backendLink: null,
      timeSync: null,
      sessionStartMs: Date.now(),
      demoRestartNonce: 0,

      setMode: (mode) => set({ mode }),
      setProfile: (profile) => set({ profile }),
      setScenario: (scenario) => set({ scenario }),
      setTimeAccel: (timeAccel) => set({ timeAccel }),
      setSampleRateMs: (sampleRateMs) => set({ sampleRateMs }),
      setPaused: (isPaused) => set({ isPaused }),
      setHardware: (hardware) => set({ hardware }),
      setBackendHealth: (backendHealth) => set({ backendHealth }),
      setBackendStatus: (backendStatus) => set({ backendStatus }),
      setSocketStatus: (socketStatus, reconnectInMs) => set({ socketStatus, reconnectInMs }),
      setBackendLink: (backendLink) => set({ backendLink }),
      setTimeSync: (timeSync) => set({ timeSync }),
      setSessionStartMs: (sessionStartMs) => set({ sessionStartMs }),
      restartDemoSession: () =>
        set((s) => ({ scenario: 'NORMAL', isPaused: false, demoRestartNonce: s.demoRestartNonce + 1 })),
    }),
    {
      name: META_STORAGE_KEY,
      storage: safeJsonStorage<PersistedMeta>(),
      partialize: (s): PersistedMeta => ({
        mode: s.mode,
        timeAccel: s.timeAccel,
        sampleRateMs: s.sampleRateMs,
      }),
      merge: (persisted, current) => {
        const p = (persisted ?? {}) as Partial<PersistedMeta>;
        return {
          ...current,
          mode: p.mode === 'HARDWARE' || p.mode === 'DEMO' ? p.mode : current.mode,
          timeAccel: p.timeAccel === 10 || p.timeAccel === 60 || p.timeAccel === 240 ? p.timeAccel : 1,
          sampleRateMs:
            typeof p.sampleRateMs === 'number' && p.sampleRateMs >= 250 && p.sampleRateMs <= 5000
              ? p.sampleRateMs
              : current.sampleRateMs,
        };
      },
    }
  )
);

/** Non-React access to the active hardware config (services, rules, simulator). */
export function getHardwareConfig(): HardwareConfig {
  return useMetaStore.getState().hardware;
}

/** React access to the active hardware config. */
export function useHardwareConfig(): HardwareConfig {
  return useMetaStore((s) => s.hardware);
}
