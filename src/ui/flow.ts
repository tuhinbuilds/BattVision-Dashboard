/** Flow direction of the pack current, used for colour (olivine / ion cyan) and motion. */
import { isValidNumber } from '../lib/format';
import type { Measurement } from '../types/measurement';

export type Flow = 'discharge' | 'charge' | 'rest' | 'none';

/** Below this magnitude the pack is treated as resting (the 0.3 A electronics draw is "rest"). */
export const FLOW_DEAD_BAND_A = 0.5;

export function flowOf(current: Measurement | null | undefined): Flow {
  const v = current?.value;
  if (!isValidNumber(v) || current?.stale) return 'none';
  if (v > FLOW_DEAD_BAND_A) return 'discharge';
  if (v < -FLOW_DEAD_BAND_A) return 'charge';
  return 'rest';
}

export function flowWords(current: Measurement | null | undefined, loadOn: boolean | null): string {
  const v = current?.value;
  switch (flowOf(current)) {
    case 'discharge':
      return loadOn === false ? `Discharging · ${Math.abs(v as number).toFixed(1)} A` : `Discharging into load bank · ${(v as number).toFixed(1)} A`;
    case 'charge':
      return `Charging · ${Math.abs(v as number).toFixed(1)} A`;
    case 'rest':
      return 'Resting';
    default:
      return current?.stale ? 'Stream stale' : 'No current reading';
  }
}

/**
 * Words for the current, e.g. "Discharging into load bank · 5.1 A", "Charging · CC 5.0 A",
 * "Charging · CV taper 1.2 A", "Resting". CC/CV comes from the simulator phase in DEMO, or
 * from the pack voltage against the charger setpoint with real data.
 */
export function currentWords(
  current: Measurement | null | undefined,
  opts: { loadOn: boolean | null; packVoltage: number | null; chargerVoltage: number; simPhase?: string | null }
): string {
  const flow = flowOf(current);
  const v = current?.value;
  if (flow === 'charge' && isValidNumber(v)) {
    const cv =
      opts.simPhase != null
        ? opts.simPhase === 'CHARGE_CV'
        : isValidNumber(opts.packVoltage) && opts.packVoltage >= opts.chargerVoltage - 0.05;
    return `Charging · ${cv ? 'CV taper' : 'CC'} ${Math.abs(v).toFixed(1)} A`;
  }
  if (flow === 'rest' && opts.simPhase === 'CHARGE_COMPLETE') return 'Resting · charge complete';
  if (flow === 'rest' && opts.simPhase === 'DISCHARGE_CUTOFF') return 'Resting · discharge cut-off reached';
  return flowWords(current, opts.loadOn);
}
