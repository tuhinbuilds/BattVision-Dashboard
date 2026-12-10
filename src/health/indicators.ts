/**
 * Wear indicators computed from real samples (or from simulated ones in DEMO, labelled so):
 *   - internal resistance: R = -dV/dI across a load-bank on/off step
 *   - voltage sag: the drop when the load comes on, at the load current
 *   - cycle count: equivalent full cycles from the backend's lifetime throughput
 * The step rules match the backend (`detect_load_steps` in backend/app/services/history.py).
 */
import { isValidNumber } from '../lib/format';
import type { HistoryPoint } from '../types/measurement';

export const LOAD_STEP_MIN_DELTA_A = 2.0;
export const LOAD_STEP_MAX_GAP_MS = 2500;
export const LOAD_STEP_R_RANGE_OHM: [number, number] = [0.005, 1.0];

export interface LoadStep {
  t: number;
  kind: 'LOAD_ON' | 'LOAD_OFF';
  deltaI: number;
  deltaV: number;
  rOhm: number;
  vBefore: number;
  vAfter: number;
  iBefore: number;
  iAfter: number;
  simulated: boolean;
}

/** Load steps in the in-memory history (same rules as the backend). */
export function detectLoadSteps(points: HistoryPoint[]): LoadStep[] {
  const out: LoadStep[] = [];
  for (let k = 1; k < points.length; k++) {
    const a = points[k - 1];
    const b = points[k];
    if (!isValidNumber(a.packVoltage) || !isValidNumber(a.packCurrent) || !isValidNumber(b.packVoltage) || !isValidNumber(b.packCurrent)) continue;
    // DEMO: measure the gap in simulated time, so a x20 sample (20 simulated s of
    // relaxation) is not mistaken for a 1 s step.
    const dt = a.simTimeS !== null && b.simTimeS !== null ? (b.simTimeS - a.simTimeS) * 1000 : b.epochMs - a.epochMs;
    const dI = b.packCurrent - a.packCurrent;
    if (!(dt > 0 && dt <= LOAD_STEP_MAX_GAP_MS) || Math.abs(dI) < LOAD_STEP_MIN_DELTA_A) continue;
    const dV = b.packVoltage - a.packVoltage;
    // canonical current (+ = charge): V = OCV + I * R, so R = dV / dI (a discharge step has dI < 0 and dV < 0)
    const r = dV / dI;
    if (r < LOAD_STEP_R_RANGE_OHM[0] || r > LOAD_STEP_R_RANGE_OHM[1]) continue;
    out.push({
      t: b.epochMs,
      kind: Math.abs(b.packCurrent) > Math.abs(a.packCurrent) ? 'LOAD_ON' : 'LOAD_OFF',
      deltaI: dI,
      deltaV: dV,
      rOhm: r,
      vBefore: a.packVoltage,
      vAfter: b.packVoltage,
      iBefore: a.packCurrent,
      iAfter: b.packCurrent,
      simulated: a.provenance === 'SIMULATED' || b.provenance === 'SIMULATED',
    });
  }
  return out;
}

/** `GET /api/v1/health/load-steps` -> steps (oldest first). */
export function parseLoadSteps(body: unknown): LoadStep[] {
  if (!body || typeof body !== 'object' || !Array.isArray((body as { steps?: unknown }).steps)) return [];
  return ((body as { steps: unknown[] }).steps).flatMap((raw) => {
    const s = raw as Record<string, unknown>;
    const vals = [s.t_ms, s.delta_i_a, s.delta_v_v, s.r_ohm, s.v_before, s.v_after, s.i_before, s.i_after];
    if (!vals.every(isValidNumber)) return [];
    const [t, dI, dV, r, vb, va, ib, ia] = vals as number[];
    return [{ t, kind: s.kind === 'LOAD_OFF' ? 'LOAD_OFF' : 'LOAD_ON', deltaI: dI, deltaV: dV, rOhm: r, vBefore: vb, vAfter: va, iBefore: ib, iAfter: ia, simulated: s.simulated === true }];
  });
}

export interface StepSummary {
  /** Latest estimate, in milliohms for the whole pack. */
  latestPackMOhm: number | null;
  /** Median over the last (up to) 10 steps: steadier than one step. */
  medianPackMOhm: number | null;
  /** Latest load-on step: drop in volts and the load current it was measured at. */
  sagV: number | null;
  sagAtA: number | null;
  count: number;
  latestAt: number | null;
  simulated: boolean;
}

export function summariseSteps(steps: LoadStep[]): StepSummary {
  if (!steps.length) return { latestPackMOhm: null, medianPackMOhm: null, sagV: null, sagAtA: null, count: 0, latestAt: null, simulated: false };
  const recent = steps.slice(-10).map((s) => s.rOhm * 1000).sort((a, b) => a - b);
  const mid = recent.length >> 1;
  const median = recent.length % 2 ? recent[mid] : (recent[mid - 1] + recent[mid]) / 2;
  const last = steps[steps.length - 1];
  const lastOn = [...steps].reverse().find((s) => s.kind === 'LOAD_ON') ?? null;
  return {
    latestPackMOhm: last.rOhm * 1000,
    medianPackMOhm: median,
    sagV: lastOn ? lastOn.vBefore - lastOn.vAfter : null,
    sagAtA: lastOn ? Math.abs(lastOn.iAfter) : null,
    count: steps.length,
    latestAt: last.t,
    simulated: steps.some((s) => s.simulated),
  };
}

/* ------------------------------------------------------------------ cycles */

export interface CycleSummary {
  /** Equivalent full cycles over the pack's recorded life (backend only). */
  equivalentFullCycles: number | null;
  lifetimeDischargeAh: number | null;
  /** Discharge sessions in the requested window. */
  dischargeSessions: number | null;
  windowDays: number;
}

export function parseCycleSummary(body: unknown, windowDays: number): CycleSummary {
  const empty: CycleSummary = { equivalentFullCycles: null, lifetimeDischargeAh: null, dischargeSessions: null, windowDays };
  if (!body || typeof body !== 'object') return empty;
  const b = body as Record<string, unknown>;
  const life = b.lifetime && typeof b.lifetime === 'object' ? (b.lifetime as Record<string, unknown>) : {};
  return {
    equivalentFullCycles: isValidNumber(life.equivalent_full_cycles) ? life.equivalent_full_cycles : null,
    lifetimeDischargeAh: isValidNumber(life.discharge_ah) ? life.discharge_ah : null,
    dischargeSessions: isValidNumber(b.discharge_sessions) ? b.discharge_sessions : null,
    windowDays,
  };
}
