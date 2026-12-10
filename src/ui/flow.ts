/** Flow direction of the pack current, used for colour (olivine / ion cyan) and motion. */
import { BUNDLED_HARDWARE } from '../config/hardware';
import { fmt, isValidNumber } from '../lib/format';
import type { BmsState, Measurement } from '../types/measurement';
import { directionOf } from '../lib/currentDirection';

export type Flow = 'discharge' | 'charge' | 'rest' | 'none';

/**
 * Below this magnitude the pack is idle: usage_tracking.current_dead_band_a in
 * shared/hardware.json (0.3 A), the same band the Pi uses for cycles, sessions and the SoC.
 */
export const FLOW_DEAD_BAND_A = BUNDLED_HARDWARE.usage.currentDeadBandA;

export function flowOf(current: Measurement | null | undefined): Flow {
  const v = current?.value;
  if (!isValidNumber(v) || current?.stale) return 'none';
  return directionOf(v, FLOW_DEAD_BAND_A); // canonical: + = charge, - = discharge
}

/**
 * Words for the current: "Discharging · 5.12 A", "Charging · 1.20 A", "Idle". The direction
 * comes from the sign of the current (+ = charge, - = discharge); with no current reading, from the BMS's
 * own state (IDLE / CHARGE / DISCHARGE). Nothing here names a load: a build without load
 * switching only knows that the pack is discharging.
 */
export function flowWords(current: Measurement | null | undefined, bmsState: BmsState | null = null): string {
  const v = current?.value;
  switch (flowOf(current)) {
    case 'discharge':
      return `Discharging · ${fmt(Math.abs(v as number), 'A')}`;
    case 'charge':
      return `Charging · ${fmt(Math.abs(v as number), 'A')}`;
    case 'rest':
      return '~0 A idle';
    default:
      if (current?.stale) return 'Stream stale';
      if (bmsState === 'DISCHARGE') return 'Discharging (BMS state)';
      if (bmsState === 'CHARGE') return 'Charging (BMS state)';
      if (bmsState === 'IDLE') return 'Idle (BMS state)';
      return 'No current reading';
  }
}

/**
 * flowWords plus the charge stage when charging: "Charging · CC 5.00 A",
 * "Charging · CV taper 1.20 A". CC/CV comes from the simulator phase in DEMO, or from the pack
 * voltage against the charger setpoint with real data.
 */
export function currentWords(
  current: Measurement | null | undefined,
  opts: { bmsState?: BmsState | null; packVoltage: number | null; chargerVoltage: number; simPhase?: string | null }
): string {
  const flow = flowOf(current);
  const v = current?.value;
  if (flow === 'charge' && isValidNumber(v)) {
    const cv =
      opts.simPhase != null
        ? opts.simPhase === 'CHARGE_CV'
        : isValidNumber(opts.packVoltage) && opts.packVoltage >= opts.chargerVoltage - 0.05;
    return `Charging · ${cv ? 'CV taper' : 'CC'} ${fmt(Math.abs(v), 'A')}`;
  }
  if (flow === 'rest' && opts.simPhase === 'CHARGE_COMPLETE') return 'Idle · charge complete';
  if (flow === 'rest' && opts.simPhase === 'DISCHARGE_CUTOFF') return 'Idle · discharge cut-off reached';
  return flowWords(current, opts.bmsState ?? null);
}
