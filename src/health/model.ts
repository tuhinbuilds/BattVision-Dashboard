/**
 * The SoH / RUL model as the backend reports it (`GET /api/v1/ml/status`), and the one
 * place where the RUL, its uncertainty band and the end-of-life crossing are derived.
 *
 * Audit M-8: the projection line, the band and the EoL crossing must agree. So the RUL
 * is never taken as a separate number when a projection exists: it is read off the
 * projection itself, at the same 80 % line the chart draws.
 */
import { isValidNumber } from '../lib/format';

export type ModelStatus = 'NOT_DEPLOYED' | 'ARTIFACT_MISSING' | 'DEPLOYED' | 'UNKNOWN';

/** One target's error as model_card.json states it (held-out cells, grouped cross-validation). */
export interface TargetError {
  unit: string | null;
  heldOutCells: number | null;
  heldOutMae: number;
  cvMae: number | null;
}

export interface ModelErrors {
  soh: TargetError | null;
  rul: TargetError | null;
}

export const NO_ERRORS: ModelErrors = { soh: null, rul: null };

export interface ModelCard {
  name: string;
  version: string;
  algorithm: string | null;
  datasets: string[];
  target: string | null;
  heldOut: { cells: number | null; mae: number | null; rmse: number | null; r2: number | null; unit: string | null };
  /** Epoch ms, or null. */
  deployedAt: number | null;
  errors: ModelErrors;
}

/** SoH (%) against cycles, with a lower and upper bound at each cycle. */
export interface Projection {
  cycles: number[];
  mean: number[];
  lo: number[];
  hi: number[];
}

export interface ModelInfo {
  status: ModelStatus;
  card: ModelCard | null;
  sohPct: number | null;
  rulCycles: number | null;
  projection: Projection | null;
  note: string;
}

export const EOL_SOH_PCT = 80;

export const NO_MODEL: ModelInfo = {
  status: 'UNKNOWN',
  card: null,
  sohPct: null,
  rulCycles: null,
  projection: null,
  note: 'Model status unknown',
};

const str = (v: unknown): string | null => (typeof v === 'string' && v.trim() ? v.trim() : null);
const num = (v: unknown): number | null => (isValidNumber(v) ? v : null);

/** The backend's `card.errors` ({soh, rul}: held_out_mae, cv_mae, held_out_cells, unit). */
export function parseModelErrors(raw: unknown): ModelErrors {
  if (!raw || typeof raw !== 'object') return NO_ERRORS;
  const one = (v: unknown): TargetError | null => {
    if (!v || typeof v !== 'object') return null;
    const e = v as Record<string, unknown>;
    const heldOutMae = num(e.held_out_mae);
    if (heldOutMae === null) return null;
    return { unit: str(e.unit), heldOutCells: num(e.held_out_cells), heldOutMae, cvMae: num(e.cv_mae) };
  };
  const r = raw as Record<string, unknown>;
  return { soh: one(r.soh), rul: one(r.rul) };
}

/** "held-out MAE ≈1.2 pp" for a model SoH; null when the card states no error. */
export function sohErrorText(e: TargetError | null): string | null {
  return e ? `held-out MAE ≈${e.heldOutMae.toFixed(1)} pp` : null;
}

/** Every model RUL is indicative; the text carries both error figures from the card. */
export function rulErrorText(e: TargetError | null): string {
  if (!e) return 'indicative · error not stated by the model card';
  const cv = e.cvMae !== null ? ` (cross-validated ≈${Math.round(e.cvMae)})` : '';
  return `indicative · held-out MAE ≈${Math.round(e.heldOutMae)} cycles${cv}`;
}

function parseProjection(raw: unknown): Projection | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  const arr = (v: unknown): number[] | null => (Array.isArray(v) && v.every(isValidNumber) ? (v as number[]) : null);
  const cycles = arr(r.cycles);
  const mean = arr(r.mean ?? r.soh_mean);
  const lo = arr(r.lo ?? r.soh_lo);
  const hi = arr(r.hi ?? r.soh_hi);
  if (!cycles || !mean || !lo || !hi) return null;
  const n = cycles.length;
  if (n < 2 || mean.length !== n || lo.length !== n || hi.length !== n) return null;
  for (let k = 1; k < n; k++) if (!(cycles[k] > cycles[k - 1])) return null;
  for (let k = 0; k < n; k++) if (!(lo[k] <= mean[k] && mean[k] <= hi[k])) return null;
  return { cycles, mean, lo, hi };
}

/** `GET /api/v1/ml/status` body -> ModelInfo. Unknown shapes give NO_MODEL. */
export function parseMlStatus(body: unknown): ModelInfo {
  if (!body || typeof body !== 'object') return NO_MODEL;
  const b = body as Record<string, unknown>;
  const status: ModelStatus =
    b.status === 'DEPLOYED' ? 'DEPLOYED' : b.status === 'MODEL_ARTIFACT_MISSING' ? 'ARTIFACT_MISSING' : b.status === 'MODEL_NOT_DEPLOYED' ? 'NOT_DEPLOYED' : 'UNKNOWN';
  const c = b.card && typeof b.card === 'object' ? (b.card as Record<string, unknown>) : null;
  const held = c?.held_out && typeof c.held_out === 'object' ? (c.held_out as Record<string, unknown>) : {};
  const name = str(c?.name);
  const version = str(c?.version);
  const deployed = str(c?.deployed_at);
  const card: ModelCard | null =
    c && name && version
      ? {
          name,
          version,
          algorithm: str(c.algorithm),
          datasets: Array.isArray(c.training_datasets) ? (c.training_datasets as unknown[]).map(str).filter((d): d is string => d !== null) : [],
          target: str(c.target),
          heldOut: { cells: num(held.cells), mae: num(held.mae), rmse: num(held.rmse), r2: num(held.r2), unit: str(held.unit) },
          deployedAt: deployed && Number.isFinite(Date.parse(deployed)) ? Date.parse(deployed) : null,
          errors: parseModelErrors(c.errors),
        }
      : null;
  // Outputs count only from a deployed model.
  const live = status === 'DEPLOYED';
  return {
    status,
    card,
    sohPct: live ? num(b.soh_pct) : null,
    rulCycles: live ? num(b.rul_cycles) : null,
    projection: live ? parseProjection(b.projection) : null,
    note: str(b.note) ?? '',
  };
}

/** First cycle at which `values` falls to `level` or below (linear interpolation), or null. */
export function crossing(cycles: number[], values: number[], level: number): number | null {
  if (!cycles.length) return null;
  if (values[0] <= level) return cycles[0];
  for (let k = 1; k < values.length; k++) {
    if (values[k] <= level) {
      const f = (values[k - 1] - level) / (values[k - 1] - values[k]);
      return cycles[k - 1] + f * (cycles[k] - cycles[k - 1]);
    }
  }
  return null;
}

export interface EolEstimate {
  /** Cycle where the mean reaches the EoL line, and where the band edges do (earliest, latest). */
  atCycle: number | null;
  earliest: number | null;
  latest: number | null;
  /** Remaining cycles from the projection's first cycle ("now"). */
  rul: number | null;
  rulLo: number | null;
  rulHi: number | null;
}

/**
 * The EoL crossing and RUL, read off the projection itself, so the number, the band and
 * the line on the chart always agree. The lower SoH bound crosses first (earliest EoL).
 * A crossing beyond the projection's end is null ("beyond the projection").
 */
export function projectionEol(p: Projection, eolPct = EOL_SOH_PCT): EolEstimate {
  const now = p.cycles[0];
  const atCycle = crossing(p.cycles, p.mean, eolPct);
  const earliest = crossing(p.cycles, p.lo, eolPct);
  const latest = crossing(p.cycles, p.hi, eolPct);
  const rel = (c: number | null) => (c === null ? null : Math.max(0, c - now));
  return { atCycle, earliest, latest, rul: rel(atCycle), rulLo: rel(earliest), rulHi: rel(latest) };
}

/* --------------------------------------------------------------- reference curve */

export interface ReferenceCurve {
  status: 'DATASET' | 'ILLUSTRATIVE';
  /** Chart label, always naming what the curve is and that it is not this pack. */
  label: string;
  note: string;
  points: [number, number][];
}

export function parseReference(raw: unknown): ReferenceCurve | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  const points = Array.isArray(r.points)
    ? (r.points as unknown[]).filter((p): p is [number, number] => Array.isArray(p) && p.length === 2 && isValidNumber(p[0]) && isValidNumber(p[1]))
    : [];
  if (points.length < 2) return null;
  const dataset = str(r.dataset);
  const cell = str(r.cell);
  const isDataset = r.status === 'DATASET' && dataset !== null;
  return {
    status: isDataset ? 'DATASET' : 'ILLUSTRATIVE',
    label: isDataset
      ? `Reference: ${dataset}${cell ? `, cell ${cell}` : ''} · not this pack`
      : 'Reference: ILLUSTRATIVE LFP ageing shape · not dataset values, not this pack',
    note: str(r.note) ?? '',
    points,
  };
}
