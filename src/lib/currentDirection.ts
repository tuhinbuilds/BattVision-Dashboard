/**
 * The one current-direction convention of BattVision (convention 2), shared by every page:
 *
 *   + = charge, - = discharge  (POSITIVE_CHARGE_NEGATIVE_DISCHARGE)
 *
 * This is the DALY's native sign. The Pi normalizes every packet to it at ingestion
 * (backend/app/telemetry/polarity.py) and stores, aggregates and broadcasts only canonical
 * values, so the dashboard never flips a sign: it only reads it. power = V * I, so charging power
 * is positive and discharging power negative. Ah / Wh counters are positive magnitudes.
 *
 * Dead band (usage_tracking.current_dead_band_a, 0.3 A): strict, |I| < band is rest, exactly
 * +/-band is active (charging at +0.3 A, discharging at -0.3 A).
 */
import { isValidNumber } from './format';

export const CURRENT_CONVENTION = 'POSITIVE_CHARGE_NEGATIVE_DISCHARGE' as const;
export const CURRENT_CONVENTION_VERSION = 2;
export const CURRENT_CONVENTION_TEXT = '+ = charge, − = discharge';

export type CurrentDirection = 'charge' | 'discharge' | 'rest';

/** Direction of a canonical current against the dead band (strict: exactly ±band is active). */
export function directionOf(currentA: number, deadBandA: number): CurrentDirection {
  if (currentA >= deadBandA) return 'charge';
  if (currentA <= -deadBandA) return 'discharge';
  return 'rest';
}

export const isCharging = (currentA: number, deadBandA: number): boolean => currentA >= deadBandA;
export const isDischarging = (currentA: number, deadBandA: number): boolean => currentA <= -deadBandA;

/** Discharge current as a positive magnitude (0 while charging). */
export const dischargeComponentA = (currentA: number): number => Math.max(0, -currentA);
/** Charge current as a positive magnitude (0 while discharging). */
export const chargeComponentA = (currentA: number): number => Math.max(0, currentA);

/**
 * Charge moved between two samples as positive magnitudes [chargeAh, dischargeAh], trapezoid
 * split at a zero crossing (mirrors split_trapezoid in the backend).
 */
export function splitTrapezoidAh(i0: number, i1: number, dtS: number): [number, number] {
  if (!isValidNumber(i0) || !isValidNumber(i1) || !(dtS > 0)) return [0, 0];
  const h = dtS / 3600;
  if (i0 >= 0 && i1 >= 0) return [((i0 + i1) / 2) * h, 0];
  if (i0 <= 0 && i1 <= 0) return [0, (-(i0 + i1) / 2) * h];
  const f = Math.abs(i0) / (Math.abs(i0) + Math.abs(i1)); // fraction of dt before the crossing
  const a0 = (Math.abs(i0) / 2) * h * f;
  const a1 = (Math.abs(i1) / 2) * h * (1 - f);
  return i0 > 0 ? [a0, a1] : [a1, a0];
}
