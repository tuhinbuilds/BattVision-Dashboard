/**
 * Formatting and null-safe statistics. Every number on screen goes through fmt(), so a
 * missing, NaN or infinite value can only ever render as an em dash.
 */
import type { Measurement, Provenance } from '../types/measurement';

export const DASH = '—';

export type Numeric = number | null | undefined;

export function isValidNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

/**
 * fmt(13.214, 'V', 2) -> "13.21 V"; fmt(null, 'V') -> "—"; fmt(NaN) -> "—"; fmt(-Infinity) -> "—".
 * "%" attaches without a space; every other unit gets one.
 */
export function fmt(value: Numeric, unit = '', decimals = 1): string {
  if (!isValidNumber(value)) return DASH;
  const text = value.toFixed(decimals);
  if (!unit) return text;
  return unit === '%' ? `${text}%` : `${text} ${unit}`;
}

/** Like fmt(), with an explicit sign on positive numbers: "+12 mV". */
export function fmtSigned(value: Numeric, unit = '', decimals = 1): string {
  if (!isValidNumber(value)) return DASH;
  const text = fmt(value, unit, decimals);
  return value > 0 ? `+${text}` : text;
}

/** Formats a Measurement's value. */
export function fmtM(m: Measurement | null | undefined, unit = '', decimals = 1): string {
  return fmt(m ? m.value : null, unit, decimals);
}

/** Integers and counts: fmtInt(null) -> "—". */
export function fmtInt(value: Numeric, unit = ''): string {
  return fmt(value, unit, 0);
}

/** HH:MM:SS in the browser's local time zone, or "—". */
export function formatTimeShort(epochMs: Numeric): string {
  if (!isValidNumber(epochMs)) return DASH;
  return new Date(epochMs).toTimeString().slice(0, 8);
}

/* ---------- null-safe statistics: valid values only, null when there are none ---------- */

export function validNumbers(values: readonly Numeric[]): number[] {
  return values.filter(isValidNumber);
}

export function safeMin(values: readonly Numeric[]): number | null {
  const v = validNumbers(values);
  if (!v.length) return null;
  let m = v[0];
  for (const x of v) if (x < m) m = x;
  return m;
}

export function safeMax(values: readonly Numeric[]): number | null {
  const v = validNumbers(values);
  if (!v.length) return null;
  let m = v[0];
  for (const x of v) if (x > m) m = x;
  return m;
}

export function safeMean(values: readonly Numeric[]): number | null {
  const v = validNumbers(values);
  if (!v.length) return null;
  return v.reduce((a, b) => a + b, 0) / v.length;
}

/** Largest absolute value, or null when there are no valid values. */
export function safePeakAbs(values: readonly Numeric[]): number | null {
  const v = validNumbers(values);
  if (!v.length) return null;
  let m = 0;
  for (const x of v) if (Math.abs(x) > m) m = Math.abs(x);
  return m;
}

/** max - min, or null when fewer than one valid value. */
export function safeSpread(values: readonly Numeric[]): number | null {
  const lo = safeMin(values);
  const hi = safeMax(values);
  return lo === null || hi === null ? null : hi - lo;
}

export function roundTo(value: number, decimals: number): number {
  const f = 10 ** decimals;
  return Math.round(value * f) / f;
}

/* ---------- provenance ---------- */

const PROVENANCE_LABELS: Record<Provenance, string> = {
  MEASURED: 'MEASURED',
  ESTIMATED: 'ESTIMATED',
  SIMULATED: 'SIMULATED',
  UNAVAILABLE: 'UNAVAILABLE',
};

/** The one place a provenance turns into display text. */
export function provenanceLabel(p: Provenance, stale = false): string {
  return stale && p !== 'UNAVAILABLE' ? `${PROVENANCE_LABELS[p]} · STALE` : PROVENANCE_LABELS[p];
}

/** Label for a single measurement, e.g. "SIMULATED" or "MEASURED · STALE". */
export function measurementLabel(m: Measurement<unknown>): string {
  return provenanceLabel(m.provenance, m.stale);
}

