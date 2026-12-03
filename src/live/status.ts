/**
 * Pure helpers for the Live page: per-sensor status lines and the current cross-check.
 */
import { measurementSources, sensorFitted, type HardwareConfig } from '../config/hardware';
import { isValidNumber } from '../lib/format';
import type { Measurement, TelemetrySnapshot } from '../types/measurement';

/**
 * INA226 (primary, shunt) and ACS758 (Hall sensor via the ADS1115) should agree. A larger
 * difference usually means a drifted ACS758 zero offset or a wiring fault. Bench value,
 * not part of the alert rules.
 */
export const CURRENT_CROSSCHECK_TOLERANCE_A = 0.3;

export function currentCrossCheck(ina: number | null, acs: number | null): { diff: number | null; disagree: boolean } {
  if (!isValidNumber(ina) || !isValidNumber(acs)) return { diff: null, disagree: false };
  const diff = acs - ina;
  return { diff, disagree: Math.abs(diff) > CURRENT_CROSSCHECK_TOLERANCE_A };
}

/** NOT_FITTED: in the design, but not part of this build (shared/hardware.json), so it has no reading. */
export type SensorState = 'OK' | 'STALE' | 'MISSING' | 'NOT_FITTED';

export interface SensorLine {
  id: string;
  label: string;
  state: SensorState;
  /** Seconds since the last valid reading, or null if there is none. */
  ageS: number | null;
  detail: string;
}

function stateOf(ms: Measurement<unknown>[]): { state: SensorState; at: number | null } {
  const valid = ms.filter((m) => m.value !== null);
  if (!valid.length) return { state: 'MISSING', at: null };
  const at = Math.max(...valid.map((m) => m.at ?? 0)) || null;
  return { state: valid.some((m) => m.stale) ? 'STALE' : 'OK', at };
}

export function sensorLines(s: TelemetrySnapshot, hw: HardwareConfig, nowMs: number): SensorLine[] {
  const age = (at: number | null) => (at === null ? null : Math.max(0, (nowMs - at) / 1000));
  const line = (id: string, label: string, ms: Measurement<unknown>[], missingWhy: string): SensorLine => {
    const { state, at } = stateOf(ms);
    const partial = state !== 'MISSING' && ms.some((m) => m.value === null);
    return {
      id,
      label,
      state,
      ageS: age(at),
      detail: state === 'MISSING' ? missingWhy : partial ? 'some channels missing' : state === 'STALE' ? 'last value held' : 'reporting',
    };
  };
  const reason = s.unavailableReason ?? 'no reading';
  const sources = measurementSources(hw);
  // Only the sensors fitted in this build are listed (the System page lists the rest as not fitted).
  const whenFitted = (configId: string, id: string, label: string, ms: Measurement<unknown>[], missingWhy: string): SensorLine | null =>
    sensorFitted(hw, configId) ? line(id, label, ms, missingWhy) : null;
  const probeSilent = sources.temperatures === 'DS18B20' ? 'not answering on the 1-Wire bus' : 'not reported by the DALY';
  const lines: SensorLine[] = [
    whenFitted('INA226', 'INA226', 'Pack V and I · 0x40', [s.packVoltage, s.packCurrent], reason),
    whenFitted('ADS1115', 'ADS1115', 'Series taps · 0x48', s.groupVoltages, reason),
    whenFitted('ACS758-50B', 'ACS758', 'Current cross-check', [s.acsCurrent], s.acsCurrent.source),
    whenFitted('MPU6050', 'MPU6050', 'Vibration · 0x68', [s.accel.x, s.accel.y, s.accel.z], reason),
    ...hw.probes.map((p, k) => line(p.id, p.label, [s.temperatures[k]], s.temperatures[k]?.value === null && s.provenance !== 'UNAVAILABLE' ? probeSilent : reason)),
  ].filter((l): l is SensorLine => l !== null);
  const bmsValid = s.bms.cellVoltages.some((c) => c.value !== null);
  const bmsAge = age(s.bms.lastFrameAt);
  const dalyBus = hw.sensors.find((sn) => sn.id === 'DALY')?.bus ?? 'UART';
  lines.push({
    id: 'DALY',
    label: `BMS over ${dalyBus}`,
    state: bmsValid ? (s.links.bms === 'UP' && !s.stale ? 'OK' : 'STALE') : 'MISSING',
    ageS: bmsAge,
    detail: bmsValid ? (s.links.bms === 'UP' ? 'frames arriving' : 'frames late') : s.provenance === 'UNAVAILABLE' ? reason : 'BMS link lost: no DALY frames',
  });
  return lines;
}

export function ageText(ageS: number | null): string {
  if (ageS === null) return '—';
  if (ageS < 1) return 'now';
  if (ageS < 90) return `${Math.round(ageS)} s ago`;
  if (ageS < 5400) return `${Math.round(ageS / 60)} min ago`;
  return `${Math.round(ageS / 3600)} h ago`;
}
