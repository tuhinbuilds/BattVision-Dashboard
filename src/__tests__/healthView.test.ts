import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  AUTO_LAB_NOTE, BACK_TO_PACK, chooseView, DEMO_LAB_NOTE, FIRST_OBSERVATION_NOTE, HARDWARE_LOST_MS, hardwareState,
  NO_REPLAY_NOTE, PACK_OFFLINE_NOTE, pick, readChoice, settle, SHOW_LAB, VIEW_LABEL, VIEW_STORAGE_KEY, WAITING_NOTE,
  writeChoice, type HardwareState, type ViewChoice,
} from '../health/healthView';
import { HealthViewBar } from '../health/HealthViewBar';
import type { BackendLinkStatus } from '../services/backendApiService';

const T0 = 1_800_000_000_000;

function link(ageS: number | null, at = T0, extra: Partial<BackendLinkStatus> = {}): BackendLinkStatus {
  return {
    esp32Link: ageS === null ? 'NO_DATA' : ageS < 10 ? 'CONNECTED' : 'DISCONNECTED', transport: 'SERIAL',
    lastFrameAgeS: ageS, framesPerS: 1, badFrames: 0, piLinkLost: ageS === null || ageS >= 10,
    serialPort: '/dev/ttyACM0', portOpen: true, receivedAt: at, ...extra,
  };
}

const hw = (l: BackendLinkStatus | null, startedAt = T0 - 5_000) => ({ mode: 'HARDWARE' as const, link: l, startedAt });

describe('hardware state', () => {
  it('is live while a frame arrived within the last 60 s', () => {
    expect(hardwareState(hw(link(1)), T0)).toBe('live');
    expect(hardwareState(hw(link(1)), T0 + HARDWARE_LOST_MS - 1000)).toBe('live'); // frame 60 s old
    expect(hardwareState(hw(link(30)), T0)).toBe('live');
  });

  it('is lost when the last frame is more than 60 s old, even if the link report itself is old', () => {
    expect(hardwareState(hw(link(61)), T0)).toBe('lost');
    expect(hardwareState(hw(link(1)), T0 + HARDWARE_LOST_MS + 2000)).toBe('lost'); // backend went quiet too
  });

  it('waits 60 s from the start of HARDWARE mode for a first frame, then counts as lost', () => {
    expect(hardwareState(hw(null, T0), T0 + 10_000)).toBe('waiting');
    expect(hardwareState(hw(link(null), T0), T0 + 59_000)).toBe('waiting');
    expect(hardwareState(hw(link(null), T0), T0 + 61_000)).toBe('lost');
  });

  it('switches at once when the backend reports no serial device', () => {
    expect(hardwareState(hw(link(null, T0, { serialPort: null, transport: 'HTTP' }), T0), T0 + 1000)).toBe('no-serial');
    expect(hardwareState(hw(link(5, T0, { portOpen: false }), T0), T0 + 1000)).toBe('no-serial');
  });

  it('is demo in DEMO mode (no hardware there)', () => {
    expect(hardwareState({ mode: 'DEMO', link: link(1), startedAt: T0 }, T0)).toBe('demo');
  });
});

describe('which view', () => {
  it('live hardware shows the live pack', () => {
    expect(chooseView('live', 'auto', true)).toEqual({ view: 'pack', by: 'auto', note: null });
    expect(chooseView('waiting', 'auto', true)).toEqual({ view: 'pack', by: 'auto', note: WAITING_NOTE });
  });

  it('lost hardware or no serial device starts the lab replay, with the note', () => {
    for (const state of ['lost', 'no-serial'] as HardwareState[]) {
      expect(chooseView(state, 'auto', true)).toEqual({ view: 'lab', by: 'auto', note: AUTO_LAB_NOTE });
    }
    expect(AUTO_LAB_NOTE).toBe('Hardware not connected - showing lab replay');
    expect(chooseView('demo', 'auto', true)).toEqual({ view: 'lab', by: 'auto', note: DEMO_LAB_NOTE });
  });

  it('never shows a lab view without replay data: the live pack stays, saying why', () => {
    expect(chooseView('lost', 'auto', false)).toEqual({ view: 'pack', by: 'auto', note: NO_REPLAY_NOTE });
    expect(chooseView('lost', 'lab', false).view).toBe('pack');
    expect(chooseView('demo', 'auto', false)).toEqual({ view: 'pack', by: 'auto', note: null });
  });

  it('returns to the live pack when the hardware comes back, unless the person chose the replay', () => {
    // automatic: lost -> lab, back -> pack
    let choice: ViewChoice = 'auto';
    expect(chooseView('lost', choice, true).view).toBe('lab');
    choice = settle(choice, 'live');
    expect(chooseView('live', choice, true).view).toBe('pack');
    // chosen by the person: stays on the replay with live hardware, for the whole session
    choice = pick('lab', 'live');
    expect(choice).toBe('lab');
    choice = settle(choice, 'live');
    expect(chooseView('live', choice, true)).toEqual({ view: 'lab', by: 'manual', note: null });
    // "Back to live pack" while the hardware is live: follow the hardware again
    choice = pick('pack', 'live');
    expect(choice).toBe('auto');
    expect(chooseView('lost', choice, true).view).toBe('lab');
  });

  it('"Back to live pack" while the hardware is away holds until the hardware is live again', () => {
    let choice = pick('pack', 'lost');
    expect(choice).toBe('pack');
    expect(chooseView('lost', choice, true)).toEqual({ view: 'pack', by: 'manual', note: PACK_OFFLINE_NOTE });
    choice = settle(choice, 'lost');
    expect(choice).toBe('pack');
    choice = settle(choice, 'live');
    expect(choice).toBe('auto');
    expect(chooseView('lost', choice, true).view).toBe('lab'); // a later loss switches again
  });
});

function memoryStorage(): Storage {
  const data = new Map<string, string>();
  return {
    get length() { return data.size; },
    clear: () => data.clear(),
    getItem: (k) => data.get(k) ?? null,
    key: (i) => [...data.keys()][i] ?? null,
    removeItem: (k) => void data.delete(k),
    setItem: (k, v) => void data.set(k, String(v)),
  };
}

describe('the choice lasts for this session only', () => {
  beforeEach(() => vi.stubGlobal('window', { sessionStorage: memoryStorage(), localStorage: memoryStorage() }));
  afterEach(() => vi.unstubAllGlobals());

  it('is kept in sessionStorage (not localStorage), and auto clears it', () => {
    expect(readChoice()).toBe('auto');
    writeChoice('lab');
    expect(window.sessionStorage.getItem(VIEW_STORAGE_KEY)).toBe('lab');
    expect(window.localStorage.getItem(VIEW_STORAGE_KEY)).toBeNull();
    expect(readChoice()).toBe('lab');
    writeChoice('auto');
    expect(window.sessionStorage.getItem(VIEW_STORAGE_KEY)).toBeNull();
    window.sessionStorage.setItem(VIEW_STORAGE_KEY, 'something');
    expect(readChoice()).toBe('auto');
  });
});

describe('labels', () => {
  const bar = (decision: Parameters<typeof HealthViewBar>[0]['decision'], replayAvailable = true) =>
    renderToStaticMarkup(React.createElement(HealthViewBar, { decision, replayAvailable, onPick: () => undefined }));

  it('names both views and the button text', () => {
    expect(VIEW_LABEL).toEqual({ pack: 'Live pack', lab: 'Lab replay (demo)' });
    expect(SHOW_LAB).toBe('Show lab replay (demo)');
    expect(BACK_TO_PACK).toBe('Back to live pack');
    expect(FIRST_OBSERVATION_NOTE).toBe('Waiting for the first cycle observation - needs a load step and 1 equivalent cycle');
  });

  it('shows which view is active, why, and the toggle', () => {
    const auto = bar({ view: 'lab', by: 'auto', note: AUTO_LAB_NOTE });
    expect(auto).toContain('Showing <b data-sim="true">Lab replay (demo)</b> · chosen automatically');
    expect(auto).toContain(AUTO_LAB_NOTE);
    expect(auto).toContain('>Back to live pack</button>');
    const live = bar({ view: 'pack', by: 'manual', note: null });
    expect(live).toContain('Showing <b>Live pack</b> · your choice for this session');
    expect(live).toContain('>Show lab replay (demo)</button>');
    expect(live).not.toContain('disabled');
    expect(bar({ view: 'pack', by: 'auto', note: NO_REPLAY_NOTE }, false)).toMatch(/disabled=""[^>]*>Show lab replay \(demo\)<\/button>/);
  });
});

describe('the lab replay view keeps every number labelled SIMULATED', () => {
  it('has the demo title, the yellow banner, and SIMULATED on the table, both charts and the ring', async () => {
    const { DatasetReplayHealth } = await import('../health/DatasetReplayHealth');
    const scores = { cells: 25, unit: 'cycles', mae: 42, rmse: 55, r2: .73 };
    const html = renderToStaticMarkup(React.createElement(DatasetReplayHealth, {
      replay: {
        enabled: true, provenance: 'SIMULATED', source: 'Severson dataset replay, cell b1',
        frames: [{ cycle: 20, actual: { soh_pct: 98, rul_cycles: 199 }, prediction: { soh_pct: 95, rul_cycles: 176, model_version: '2.0.0' } }],
        card: { name: 'BattVision', version: '2.0.0', algorithm: 'GB', trained_on: '2026-12-07', targets: { soh: scores, rul: scores } },
      },
    }));
    expect(html).toContain('<h1 class="o-pagehead__title">Lab replay (demo)</h1>');
    expect(html).toMatch(/<p class="o-replay-banner" role="note"><b>SIMULATED<\/b> Severson replay, cell b1 · lab data, not this pack<\/p>/);
    expect(html).toContain('<caption>SIMULATED · predicted against the cell&#x27;s measured values</caption>');
    expect(html).toContain('<strong>Capacity over life · SIMULATED</strong>');
    expect(html).toContain('<strong>Remaining useful life · SIMULATED</strong>');
    expect(html).toContain('<figure class="o-ring" data-basis="REPLAY" data-p="SIMULATED">');
  });
});
