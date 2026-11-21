/** Everything the command palette can do. Disabled commands say why. */
import { DEMO_SCENARIO_ORDER, DEMO_SCENARIOS, SIMULATION_PROFILE_ORDER, SIMULATION_PROFILES, TIME_ACCELERATION_OPTIONS } from '../config/systemConfig';
import { downloadText, exportFilename, historyPointsToCsv } from '../lib/csv';
import { getHardwareConfig, useMetaStore } from '../stores/metaStore';
import { usePrefsStore } from '../stores/prefsStore';
import { useTelemetryStore } from '../stores/telemetryStore';
import { useUiStore } from '../stores/uiStore';
import { ROUTES } from './routes';

export interface Command {
  id: string;
  group: 'Go to' | 'Mode' | 'Scenario' | 'Profile' | 'Simulation' | 'Data' | 'View';
  label: string;
  hint?: string;
  keywords?: string;
  disabledReason?: string;
  active?: boolean;
  run: () => void;
}

export function buildCommands(navigate: (path: string) => void): Command[] {
  const meta = useMetaStore.getState();
  const demo = meta.mode === 'DEMO';
  const demoOnly = demo ? undefined : 'Only in DEMO mode: the simulator is not running';
  const prefs = usePrefsStore.getState().prefs;
  const cmds: Command[] = [];

  for (const r of ROUTES) {
    cmds.push({ id: `go-${r.id}`, group: 'Go to', label: r.label, hint: r.hint, keywords: r.keywords, run: () => navigate(r.path) });
  }
  cmds.push(
    {
      id: 'mode-demo', group: 'Mode', label: 'Switch to DEMO', hint: 'Simulated data, clearly labelled', keywords: 'mode simulator',
      active: demo, disabledReason: demo ? 'Already in DEMO' : undefined, run: () => useMetaStore.getState().setMode('DEMO'),
    },
    {
      id: 'mode-hw', group: 'Mode', label: 'Switch to HARDWARE', hint: 'Only data from the Pi backend; nothing simulated', keywords: 'mode live backend pi',
      active: !demo, disabledReason: demo ? undefined : 'Already in HARDWARE', run: () => useMetaStore.getState().setMode('HARDWARE'),
    }
  );
  for (const id of DEMO_SCENARIO_ORDER) {
    const sc = DEMO_SCENARIOS[id];
    cmds.push({
      id: `scenario-${id}`, group: 'Scenario', label: sc.label, hint: sc.description, keywords: 'scenario fault demo',
      active: demo && meta.scenario === id, disabledReason: demoOnly, run: () => useMetaStore.getState().setScenario(id),
    });
  }
  for (const id of SIMULATION_PROFILE_ORDER) {
    const p = SIMULATION_PROFILES[id];
    cmds.push({
      id: `profile-${id}`, group: 'Profile', label: p.label, hint: p.description, keywords: 'profile load charge discharge rest',
      active: demo && meta.profile === id, disabledReason: demoOnly, run: () => useMetaStore.getState().setProfile(id),
    });
  }
  for (const f of TIME_ACCELERATION_OPTIONS) {
    cmds.push({
      id: `accel-${f}`, group: 'Simulation', label: `Time acceleration ×${f}`, keywords: 'speed fast time accel',
      active: demo && meta.timeAccel === f, disabledReason: demoOnly, run: () => useMetaStore.getState().setTimeAccel(f),
    });
  }
  cmds.push({
    id: 'pause', group: 'Simulation', label: meta.isPaused ? 'Resume simulator' : 'Pause simulator', keywords: 'pause freeze stop',
    disabledReason: demoOnly, run: () => useMetaStore.getState().setPaused(!useMetaStore.getState().isPaused),
  });

  const history = useTelemetryStore.getState().history;
  cmds.push({
    id: 'export', group: 'Data', label: 'Export session history as CSV', keywords: 'download csv export data',
    hint: `${history.length} samples in memory, with a provenance column`,
    disabledReason: history.length ? undefined : 'No samples to export yet',
    run: () => {
      const hw = getHardwareConfig();
      const h = useTelemetryStore.getState().history;
      downloadText(exportFilename(hw, h[0].epochMs, h[h.length - 1].epochMs, "session"), historyPointsToCsv(h, hw));
    },
  });

  cmds.push(
    { id: 'kiosk', group: 'View', label: 'Kiosk mode', hint: 'Full screen, no chrome. Esc to leave', keywords: 'projector fullscreen present', run: () => useUiStore.getState().setKiosk(true) },
    { id: 'boot', group: 'View', label: 'Replay boot sequence', keywords: 'intro start', run: () => useUiStore.getState().replayBoot() },
    {
      id: 'motion', group: 'View',
      label: prefs.motion === 'reduce' ? 'Motion: follow the system setting' : 'Reduce motion',
      keywords: 'animation accessibility calm still',
      run: () => usePrefsStore.getState().updatePrefs({ motion: prefs.motion === 'reduce' ? 'system' : 'reduce' }),
    }
  );
  return cmds;
}

/** 0 = no match; higher is better. Label matches outrank hint / keyword matches. */
export function scoreCommand(c: Command, query: string): number {
  const q = query.trim().toLowerCase();
  if (!q) return 1;
  const label = c.label.toLowerCase();
  const hay = `${c.group} ${c.label} ${c.hint ?? ''} ${c.keywords ?? ''}`.toLowerCase();
  const tokens = q.split(/\s+/);
  if (!tokens.every((tok) => hay.includes(tok))) return 0;
  let score = 1;
  if (label.startsWith(q)) score += 100;
  else if (label.includes(q)) score += 60;
  score += tokens.filter((t) => label.includes(t)).length * 20;
  // whole-word starts beat substrings ("charge" should not prefer "discharge")
  const words = label.split(/[^a-z0-9]+/);
  score += tokens.filter((t) => words.some((w) => w.startsWith(t))).length * 40;
  score += tokens.filter((t) => `${c.group} ${c.keywords ?? ''}`.toLowerCase().includes(t)).length * 5;
  if (c.disabledReason) score -= 30;
  return Math.max(1, score);
}

/** Matching commands, best first (stable within equal scores). */
export function rankCommands(cmds: Command[], query: string): Command[] {
  return cmds
    .map((c, i) => ({ c, i, s: scoreCommand(c, query) }))
    .filter((x) => x.s > 0)
    .sort((a, b) => b.s - a.s || a.i - b.i)
    .map((x) => x.c);
}
