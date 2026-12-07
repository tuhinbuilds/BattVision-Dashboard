/**
 * Which Health view to show: "Live pack" (this battery) or "Lab replay (demo)" (a Severson
 * held-out cell replayed through the models, SIMULATED).
 *
 *   - hardware live (an ESP32 frame within the last 60 s, serial device present) -> Live pack;
 *   - no serial device reported by the backend, or no hardware frame for more than 60 s (also
 *     DEMO mode, which has no hardware) -> Lab replay starts by itself, with a note;
 *   - hardware back -> Live pack again, unless the person chose the replay themselves.
 *
 * The person's choice is kept for this browser session only (sessionStorage), never longer.
 * The two views never share numbers: the live view shows this pack or "—".
 */
import { useEffect, useState } from 'react';
import type { BackendLinkStatus } from '../services/backendApiService';
import type { DataSourceMode } from '../types/telemetry';

export const HARDWARE_LOST_MS = 60_000;
export const VIEW_STORAGE_KEY = 'battvision.healthView';

export type HealthView = 'pack' | 'lab';
/** auto: follow the hardware. pack / lab: the person picked it (session only). */
export type ViewChoice = 'auto' | 'pack' | 'lab';
export type HardwareState = 'live' | 'waiting' | 'lost' | 'no-serial' | 'demo';

export const VIEW_LABEL: Record<HealthView, string> = { pack: 'Live pack', lab: 'Lab replay (demo)' };
export const SHOW_LAB = 'Show lab replay (demo)';
export const BACK_TO_PACK = 'Back to live pack';
export const AUTO_LAB_NOTE = 'Hardware not connected - showing lab replay';
export const DEMO_LAB_NOTE = 'DEMO mode has no hardware - showing lab replay';
export const NO_REPLAY_NOTE = 'Hardware not connected - lab replay unavailable (the backend serves it only with BV_DEMO_REPLAY=1)';
export const PACK_OFFLINE_NOTE = 'Hardware not connected - live pack as last stored on the Pi (you chose this view)';
export const WAITING_NOTE = 'Waiting for hardware frames from the ESP32';
export const FIRST_OBSERVATION_NOTE = 'Waiting for the first cycle observation - needs a load step and 1 equivalent cycle';

export interface HardwareSignal {
  mode: DataSourceMode;
  link: BackendLinkStatus | null;
  /** When HARDWARE mode started (metaStore.sessionStartMs): the 60 s wait counts from here until a first frame. */
  startedAt: number;
}

/** When the backend last received a frame from the ESP32, from its link status; null if never. */
export function lastHardwareFrameMs(link: BackendLinkStatus | null): number | null {
  if (!link || link.lastFrameAgeS === null) return null;
  return link.receivedAt - link.lastFrameAgeS * 1000;
}

export function hardwareState(sig: HardwareSignal, now: number): HardwareState {
  if (sig.mode !== 'HARDWARE') return 'demo';
  const link = sig.link;
  if (link && (link.serialPort === null || link.portOpen === false)) return 'no-serial';
  const last = lastHardwareFrameMs(link);
  if (last !== null && now - last <= HARDWARE_LOST_MS) return 'live';
  return now - (last ?? sig.startedAt) > HARDWARE_LOST_MS ? 'lost' : 'waiting';
}

export interface ViewDecision {
  view: HealthView;
  /** manual: the person's choice; auto: chosen from the hardware state. */
  by: 'manual' | 'auto';
  note: string | null;
}

export function chooseView(state: HardwareState, choice: ViewChoice, replayAvailable: boolean): ViewDecision {
  const off = state === 'lost' || state === 'no-serial' || state === 'demo';
  if (choice === 'lab' && replayAvailable) return { view: 'lab', by: 'manual', note: null };
  if (choice === 'pack') return { view: 'pack', by: 'manual', note: off ? (state === 'demo' ? null : PACK_OFFLINE_NOTE) : state === 'waiting' ? WAITING_NOTE : null };
  if (off && replayAvailable) return { view: 'lab', by: 'auto', note: state === 'demo' ? DEMO_LAB_NOTE : AUTO_LAB_NOTE };
  return { view: 'pack', by: 'auto', note: off ? (state === 'demo' ? null : NO_REPLAY_NOTE) : state === 'waiting' ? WAITING_NOTE : null };
}

/** The choice after the person presses the toggle. Picking the live pack while the hardware is
 *  live simply follows the hardware again; picked while it is away, it holds until it is back. */
export function pick(view: HealthView, state: HardwareState): ViewChoice {
  if (view === 'lab') return 'lab';
  return state === 'live' ? 'auto' : 'pack';
}

/** A held "pack" choice ends when the hardware is live again; a "lab" choice holds all session. */
export function settle(choice: ViewChoice, state: HardwareState): ViewChoice {
  return choice === 'pack' && state === 'live' ? 'auto' : choice;
}

export function readChoice(): ViewChoice {
  try {
    const v = window.sessionStorage.getItem(VIEW_STORAGE_KEY);
    return v === 'lab' || v === 'pack' ? v : 'auto';
  } catch {
    return 'auto';
  }
}

export function writeChoice(choice: ViewChoice): void {
  try {
    if (choice === 'auto') window.sessionStorage.removeItem(VIEW_STORAGE_KEY);
    else window.sessionStorage.setItem(VIEW_STORAGE_KEY, choice);
  } catch {
    // storage blocked: the choice lasts while the page stays open
  }
}

/** The session choice, kept in step with sessionStorage and released when the hardware is back. */
export function useViewChoice(state: HardwareState): [ViewChoice, (view: HealthView) => void] {
  const [choice, setChoice] = useState<ViewChoice>(readChoice);
  const settled = settle(choice, state);
  useEffect(() => {
    if (settled !== choice) {
      setChoice(settled);
      writeChoice(settled);
    }
  }, [settled, choice]);
  const choose = (view: HealthView) => {
    const next = pick(view, state);
    setChoice(next);
    writeChoice(next);
  };
  return [settled, choose];
}
