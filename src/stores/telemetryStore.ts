/**
 * Fast store: the latest telemetry snapshot, the history ring buffer, session statistics
 * and the current rule results. Updated about once per second. Components should select
 * only the fields they display, so a tick re-renders only what changed.
 */
import { create } from 'zustand';
import { BUNDLED_HARDWARE } from '../config/hardware';
import { EMPTY_RULE_MEMORY, RuleMemory, RuleResult, runRules, unevaluatedRules } from '../rules/ruleEngine';
import {
  buildUnavailableSnapshot,
  markSnapshotStale,
  toHistoryPoint,
  updateSessionStats,
} from '../services/snapshotBuilders';
import {
  EMPTY_SESSION_STATS,
  HistoryPoint,
  LinkStates,
  SessionStats,
  TelemetrySnapshot,
} from '../types/measurement';
import type { DataSourceMode } from '../types/telemetry';
import { getHardwareConfig } from './metaStore';

/** 30 minutes at 1 Hz. */
export const HISTORY_LIMIT = 1800;

export interface TelemetryState {
  snapshot: TelemetrySnapshot;
  history: HistoryPoint[];
  stats: SessionStats;
  sampleCount: number;
  rules: RuleResult[];
  /** DEMO: what the rules remember (levels shown, pending raises, temperature and vibration history). */
  ruleMemory: RuleMemory;
  /** HARDWARE: the backend's latest rule results (the backend is the authority there). */
  backendRules: RuleResult[] | null;
  /** Frame time of the first live frame since the stream (re)started; null before one arrives. */
  firstLiveFrameAt: number | null;

  /** A new live frame (simulator tick or backend packet). */
  ingestFrame: (snapshot: TelemetrySnapshot, nowMs: number) => void;
  /** No frame within the stale window: keep the last values, flagged stale. */
  markStale: (nowMs: number) => void;
  /** No data at all: every value becomes null / UNAVAILABLE. */
  setUnavailable: (mode: DataSourceMode, reason: string, links: LinkStates, nowMs: number) => void;
  /** Stored history from the backend. Never replaces or reorders live data. */
  mergeHistory: (points: HistoryPoint[]) => void;
  /** Marks the start of a new stream (socket opened, simulator started). */
  beginStream: () => void;
  /** Re-evaluates the time-based rules (link ages) without a new frame. */
  refreshRules: (nowMs: number) => void;
  /** Clears history and statistics and starts from the given snapshot. */
  resetSession: (snapshot: TelemetrySnapshot, nowMs: number) => void;
  /** HARDWARE: rule results from the backend (null = none, e.g. the socket closed). */
  setBackendRules: (rules: RuleResult[] | null) => void;
}

interface RulesOut {
  rules: RuleResult[];
  ruleMemory: RuleMemory;
}

/**
 * One place decides where the rule results come from:
 *   DEMO      this dashboard's engine on the simulated snapshot, with debounce and hysteresis
 *             (memory); newSample = false re-judges the last frame (link ages, debounce timers)
 *   HARDWARE  the backend's results, also while no frame arrives; with none (socket closed),
 *             every rule is NOT_EVALUATED with the reason
 */
function rulesFor(
  snapshot: TelemetrySnapshot,
  memory: RuleMemory,
  backendRules: RuleResult[] | null,
  nowMs: number,
  framesSeen = 1,
  newSample = false
): RulesOut {
  const hw = getHardwareConfig();
  // Before the first frame there is nothing to judge (not even a lost link): start-up must
  // not raise and clear alerts.
  if (snapshot.mode === 'DEMO' && framesSeen === 0) {
    return { rules: unevaluatedRules(hw, snapshot.unavailableReason ?? 'Waiting for the first frame.'), ruleMemory: memory };
  }
  if (snapshot.mode === 'DEMO') {
    const { results, memory: next } = runRules(snapshot, hw, { nowMs, memory, newSample });
    return { rules: results, ruleMemory: next };
  }
  // The backend's results stand even when no frame is arriving: then they are exactly what
  // the operator needs (the Pi link rule firing). They are dropped when the socket closes.
  if (backendRules) return { rules: backendRules, ruleMemory: memory };
  return { rules: unevaluatedRules(hw, snapshot.unavailableReason ?? 'No rule results from the backend yet.'), ruleMemory: memory };
}

function sameRuleStates(a: RuleResult[], b: RuleResult[]): boolean {
  return a.length === b.length && a.every((r, i) => r.id === b[i].id && r.state === b[i].state && r.pendingLabel === b[i].pendingLabel);
}

function foldStats(points: HistoryPoint[]): SessionStats {
  return points.reduce(updateSessionStats, EMPTY_SESSION_STATS);
}

const INITIAL_LINKS: LinkStates = { backend: 'NOT_APPLICABLE', stream: 'DOWN', bms: 'DOWN' };
const initialSnapshot = buildUnavailableSnapshot('DEMO', BUNDLED_HARDWARE, 'Starting…', INITIAL_LINKS);

export const useTelemetryStore = create<TelemetryState>()((set, get) => ({
  snapshot: initialSnapshot,
  history: [],
  stats: EMPTY_SESSION_STATS,
  sampleCount: 0,
  rules: [],
  ruleMemory: EMPTY_RULE_MEMORY,
  backendRules: null,
  firstLiveFrameAt: null,

  ingestFrame: (snapshot, nowMs) => {
    const hw = getHardwareConfig();
    const point = toHistoryPoint(snapshot, hw, snapshot.at ?? nowMs);
    set((s) => {
      const history =
        s.history.length >= HISTORY_LIMIT
          ? [...s.history.slice(s.history.length - HISTORY_LIMIT + 1), point]
          : [...s.history, point];
      return {
        snapshot,
        history,
        stats: updateSessionStats(s.stats, point),
        sampleCount: s.sampleCount + 1,
        ...rulesFor(snapshot, s.ruleMemory, s.backendRules, nowMs, 1, true),
        firstLiveFrameAt: s.firstLiveFrameAt ?? point.epochMs,
      };
    });
  },

  markStale: (nowMs) => {
    const current = get().snapshot;
    const stale = markSnapshotStale(current);
    if (stale === current) return;
    set((s) => ({ snapshot: stale, ...rulesFor(stale, s.ruleMemory, s.backendRules, nowMs, s.sampleCount) }));
  },

  setUnavailable: (mode, reason, links, nowMs) => {
    const current = get().snapshot;
    if (
      current.provenance === 'UNAVAILABLE' &&
      current.mode === mode &&
      current.unavailableReason === reason &&
      current.links.backend === links.backend &&
      current.links.stream === links.stream &&
      current.links.bms === links.bms
    ) {
      return; // nothing changed: do not re-render anything
    }
    const hw = getHardwareConfig();
    const snapshot = buildUnavailableSnapshot(mode, hw, reason, links);
    set((s) => ({ snapshot, ...rulesFor(snapshot, s.ruleMemory, s.backendRules, nowMs, s.sampleCount) }));
  },

  mergeHistory: (points) => {
    if (!points.length) return;
    set((s) => {
      // A history response that arrives after live frames may only add OLDER points.
      const cutoff = s.firstLiveFrameAt;
      const older = cutoff === null ? points : points.filter((p) => p.epochMs < cutoff);
      if (!older.length) return s;
      const seen = new Set(s.history.map((p) => p.epochMs));
      const merged = [...older.filter((p) => !seen.has(p.epochMs)), ...s.history].sort(
        (a, b) => a.epochMs - b.epochMs
      );
      const history = merged.length > HISTORY_LIMIT ? merged.slice(merged.length - HISTORY_LIMIT) : merged;
      return { history, stats: foldStats(history) };
    });
  },

  beginStream: () => set({ firstLiveFrameAt: null }),

  refreshRules: (nowMs) => {
    const s = get();
    const next = rulesFor(s.snapshot, s.ruleMemory, s.backendRules, nowMs, s.sampleCount);
    set(sameRuleStates(s.rules, next.rules) ? { ruleMemory: next.ruleMemory } : next);
  },

  resetSession: (snapshot, nowMs) =>
    set({
      snapshot,
      history: [],
      stats: EMPTY_SESSION_STATS,
      sampleCount: 0,
      ...rulesFor(snapshot, EMPTY_RULE_MEMORY, null, nowMs, 0),
      backendRules: null,
      firstLiveFrameAt: null,
    }),

  setBackendRules: (backendRules) =>
    set((s) => {
      const { rules, ruleMemory } = rulesFor(s.snapshot, s.ruleMemory, backendRules, Date.now(), s.sampleCount);
      return { backendRules, ruleMemory, rules: sameRuleStates(s.rules, rules) && rules === s.rules ? s.rules : rules };
    }),
}));
