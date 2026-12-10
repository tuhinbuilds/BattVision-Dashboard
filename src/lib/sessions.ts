/**
 * Charge / discharge sessions from the sign of the measured current - the same rules as
 * the backend's /api/v1/cycles, so DEMO and HARDWARE list sessions identically:
 *   |I| > 0.5 A is activity (the 0.3 A electronics draw counts as rest);
 *   a session ends on a sign change, after 30 s of rest, or at a data gap over 60 s;
 *   sessions shorter than 60 s are dropped.
 * When samples carry simulated time (DEMO with time acceleration) Ah, Wh and durations
 * are integrated in simulated time.
 */
import { isValidNumber } from './format';

export const SESSION_CURRENT_THRESHOLD_A = 0.5;
export const SESSION_REST_END_S = 30;
export const SESSION_BREAK_GAP_S = 60;
export const MAX_SAMPLE_GAP_S = 10;

export interface SessionSample {
  t: number; // epoch ms (wall)
  simS: number | null; // simulated seconds, DEMO only
  v: number | null;
  i: number | null;
  cellT: number | null; // hottest cell probe
  heatsinkT: number | null;
}

export interface Session {
  type: 'DISCHARGE' | 'CHARGE';
  startMs: number;
  endMs: number;
  durationS: number;
  ah: number;
  wh: number;
  meanCurrentA: number | null;
  startVoltage: number | null;
  endVoltage: number | null;
  maxCellTempC: number | null;
  maxHeatsinkTempC: number | null;
  /** Durations and Ah are in simulated time (time acceleration was on). */
  simulatedTime: boolean;
}

interface Working extends Omit<Session, 'durationS'> {
  startClock: number;
  endClock: number;
  lastActiveClock: number;
  iSum: number;
  iN: number;
  simulated: boolean;
}

const maxOf = (a: number | null, b: number | null) => (b === null ? a : a === null ? b : Math.max(a, b));

export function detectSessions(samples: SessionSample[], minDurationS = 60): Session[] {
  const out: Session[] = [];
  let cur: Working | null = null;
  let prev: SessionSample | null = null;
  const clock = (s: SessionSample) => (s.simS !== null ? s.simS : s.t / 1000);

  const close = () => {
    if (cur && cur.endClock - cur.startClock >= minDurationS) {
      out.push({
        type: cur.type,
        startMs: cur.startMs,
        endMs: cur.endMs,
        durationS: Math.round((cur.endClock - cur.startClock) * 10) / 10,
        ah: cur.ah,
        wh: cur.wh,
        meanCurrentA: cur.iN ? cur.iSum / cur.iN : null,
        startVoltage: cur.startVoltage,
        endVoltage: cur.endVoltage,
        maxCellTempC: cur.maxCellTempC,
        maxHeatsinkTempC: cur.maxHeatsinkTempC,
        simulatedTime: cur.simulated,
      });
    }
    cur = null;
  };

  for (const s of samples) {
    // a wall-clock gap always breaks a session (link loss, pause)
    if (prev && (s.t - prev.t) / 1000 > SESSION_BREAK_GAP_S) close();
    // canonical current: + = charge, - = discharge
    const kind = isValidNumber(s.i) && s.i > SESSION_CURRENT_THRESHOLD_A ? 'CHARGE' : isValidNumber(s.i) && s.i < -SESSION_CURRENT_THRESHOLD_A ? 'DISCHARGE' : null;
    if (cur && kind && kind !== cur.type) close();
    if (!cur && kind) {
      const c = clock(s);
      cur = {
        type: kind, startMs: s.t, endMs: s.t, ah: 0, wh: 0, meanCurrentA: null, startVoltage: s.v, endVoltage: s.v,
        maxCellTempC: null, maxHeatsinkTempC: null, simulatedTime: false, startClock: c, endClock: c, lastActiveClock: c,
        iSum: 0, iN: 0, simulated: s.simS !== null,
      };
    }
    if (cur) {
      if (prev && isValidNumber(s.i) && isValidNumber(prev.i)) {
        const dt = clock(s) - clock(prev);
        if (dt > 0 && (s.t - prev.t) / 1000 <= MAX_SAMPLE_GAP_S) {
          cur.ah += Math.abs((s.i + prev.i) / 2) * dt / 3600;
          if (isValidNumber(s.v) && isValidNumber(prev.v)) cur.wh += Math.abs((s.v * s.i + prev.v * prev.i) / 2) * dt / 3600;
        }
      }
      if (kind) {
        cur.endMs = s.t;
        cur.endClock = clock(s);
        cur.lastActiveClock = clock(s);
        if (isValidNumber(s.v)) cur.endVoltage = s.v;
        if (isValidNumber(s.i)) {
          cur.iSum += s.i;
          cur.iN += 1;
        }
        cur.maxCellTempC = maxOf(cur.maxCellTempC, s.cellT);
        cur.maxHeatsinkTempC = maxOf(cur.maxHeatsinkTempC, s.heatsinkT);
      } else if (clock(s) - cur.lastActiveClock > SESSION_REST_END_S) {
        close();
      }
    }
    prev = s;
  }
  close();
  return out;
}

/** Parses GET /api/v1/cycles into sessions. */
export function parseCycles(body: unknown): Session[] {
  if (!body || typeof body !== 'object' || !Array.isArray((body as { sessions?: unknown }).sessions)) return [];
  const num = (x: unknown) => (isValidNumber(x) ? x : null);
  return ((body as { sessions: unknown[] }).sessions).flatMap((raw) => {
    if (!raw || typeof raw !== 'object') return [];
    const r = raw as Record<string, unknown>;
    if ((r.type !== 'DISCHARGE' && r.type !== 'CHARGE') || !isValidNumber(r.start_ms) || !isValidNumber(r.end_ms)) return [];
    return [{
      type: r.type,
      startMs: r.start_ms,
      endMs: r.end_ms,
      durationS: num(r.duration_s) ?? (r.end_ms - r.start_ms) / 1000,
      ah: num(r.ah) ?? 0,
      wh: num(r.wh) ?? 0,
      meanCurrentA: num(r.mean_current_a),
      startVoltage: num(r.start_voltage),
      endVoltage: num(r.end_voltage),
      maxCellTempC: num(r.max_cell_temp_c),
      maxHeatsinkTempC: num(r.max_heatsink_temp_c),
      simulatedTime: false,
    } as Session];
  });
}
