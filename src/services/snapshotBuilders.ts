/**
 * Builds TelemetrySnapshots (every value a Measurement with a provenance) from the three
 * possible sources: the simulator, a backend packet, or nothing at all.
 */
import { HardwareConfig, sensorSource } from '../config/hardware';
import { formatTimeShort, isValidNumber, roundTo, safeMean, safeSpread } from '../lib/format';
import type { SimFrame } from '../sim/simulationEngine';
import {
  BmsSnapshot,
  HistoryPoint,
  LinkStates,
  Measurement,
  measurement,
  ProbeMeasurement,
  Provenance,
  SessionStats,
  TelemetrySnapshot,
  unavailable,
} from '../types/measurement';
import type { DataSourceMode, DemoScenarioId, SimulationProfile } from '../types/telemetry';

const MODEL_NOT_DEPLOYED = 'Model not deployed';

function unavailableBms(hw: HardwareConfig, reason: string, lastFrameAt: number | null): BmsSnapshot {
  return {
    cellVoltages: Array.from({ length: hw.pack.seriesCount }, () => unavailable(reason)),
    soc: unavailable(reason),
    chargeMosOn: unavailable<boolean>(reason),
    dischargeMosOn: unavailable<boolean>(reason),
    cycleCount: unavailable(reason),
    lastFrameAt,
  };
}

/** Imbalance = max - min of the group voltages; falls back to the DALY cell voltages. */
export function deriveImbalanceMv(
  groupVoltages: Measurement[],
  bmsCellVoltages: Measurement[],
  at: number | null
): Measurement {
  const pick = (list: Measurement[]): Measurement | null => {
    if (!list.length || list.some((m) => m.value === null)) return null;
    const spread = safeSpread(list.map((m) => m.value));
    if (spread === null) return null;
    return measurement(Math.round(spread * 1000), list[0].provenance as Exclude<Provenance, 'UNAVAILABLE'>, `max − min of ${list[0].source}`, at);
  };
  return (
    pick(groupVoltages) ??
    pick(bmsCellVoltages) ??
    unavailable('Needs every series-group voltage')
  );
}

/** A snapshot with no values at all: HARDWARE with no backend, a dead socket, or a lost link. */
export function buildUnavailableSnapshot(
  mode: DataSourceMode,
  hw: HardwareConfig,
  reason: string,
  links: LinkStates
): TelemetrySnapshot {
  const na = <T = number>(): Measurement<T> => unavailable<T>(reason);
  return {
    mode,
    at: null,
    receivedAt: null,
    sequence: null,
    deviceId: null,
    stale: false,
    provenance: 'UNAVAILABLE',
    unavailableReason: reason,
    packVoltage: na(),
    packCurrent: na(),
    power: na(),
    soc: na(),
    groupVoltages: Array.from({ length: hw.pack.seriesCount }, () => na()),
    imbalanceMv: na(),
    acsCurrent: na(),
    temperatures: hw.probes.map((p) => ({ ...na(), probeId: p.id })),
    accel: { x: na(), y: na(), z: na() },
    gyro: { x: na(), y: na(), z: na() },
    vibrationRmsG: na(),
    loadOn: na<boolean>(),
    bms: unavailableBms(hw, reason, null),
    soh: na(),
    rulCycles: na(),
    links,
    sim: null,
  };
}

export interface SimSnapshotContext {
  profile: SimulationProfile;
  scenario: DemoScenarioId;
  /** Receive time of the previous DALY frame, carried over while the BMS link is down. */
  prevBmsLastFrameAt: number | null;
  bmsLinkLostMs: number;
}

/** DEMO mode: every value is SIMULATED and its source names the sensor being modelled. */
export function snapshotFromSimFrame(
  frame: SimFrame,
  hw: HardwareConfig,
  ctx: SimSnapshotContext
): TelemetrySnapshot {
  const at = frame.atMs;
  const src = (sensorId: string): string => `Simulator, modelling ${sensorSource(hw, sensorId)}`;
  const sim = <T>(value: T | null, sensorId: string): Measurement<T> =>
    measurement(value, 'SIMULATED', src(sensorId), at);

  const groupVoltages = frame.groupVoltages.map((v) => sim(v, 'ADS1115'));
  const bmsReason = 'BMS link lost: no DALY frames';
  const bms: BmsSnapshot = frame.bms
    ? {
        cellVoltages: frame.bms.cellVoltages.map((v) => sim(v, 'DALY')),
        soc: sim(frame.bms.socPct, 'DALY'),
        chargeMosOn: sim(frame.bms.chargeMosOn, 'DALY'),
        dischargeMosOn: sim(frame.bms.dischargeMosOn, 'DALY'),
        cycleCount: sim(frame.bms.cycleCount, 'DALY'),
        lastFrameAt: at,
      }
    : unavailableBms(hw, bmsReason, ctx.prevBmsLastFrameAt);

  const temperatures: ProbeMeasurement[] = hw.probes.map((p, i) => {
    const value = frame.temps[i] ?? null;
    const m =
      value === null
        ? unavailable(`${p.id} not answering on the 1-Wire bus`)
        : sim(value, 'DS18B20');
    return { ...m, probeId: p.id };
  });

  const bmsAge = bms.lastFrameAt === null ? Infinity : at - bms.lastFrameAt;

  return {
    mode: 'DEMO',
    at,
    receivedAt: at,
    sequence: frame.tick,
    deviceId: 'SIMULATOR',
    stale: false,
    provenance: 'SIMULATED',
    unavailableReason: null,
    packVoltage: sim(frame.packVoltage, 'INA226'),
    packCurrent: sim(frame.packCurrent, 'INA226'),
    power: measurement(frame.power, 'SIMULATED', `Simulator, V × I of ${sensorSource(hw, 'INA226')}`, at),
    soc: measurement(frame.socPct, 'SIMULATED', 'Simulator, coulomb counting', at),
    groupVoltages,
    imbalanceMv: deriveImbalanceMv(groupVoltages, bms.cellVoltages, at),
    acsCurrent: sim(frame.acsCurrent, 'ACS758-50B'),
    temperatures,
    accel: { x: sim(frame.accel.x, 'MPU6050'), y: sim(frame.accel.y, 'MPU6050'), z: sim(frame.accel.z, 'MPU6050') },
    gyro: { x: sim(frame.gyro.x, 'MPU6050'), y: sim(frame.gyro.y, 'MPU6050'), z: sim(frame.gyro.z, 'MPU6050') },
    vibrationRmsG: sim(frame.vibrationRmsG, 'MPU6050'),
    loadOn: measurement(frame.loadOn, 'SIMULATED', 'Simulator, load MOSFET state', at),
    bms,
    soh: unavailable(MODEL_NOT_DEPLOYED),
    rulCycles: unavailable(MODEL_NOT_DEPLOYED),
    links: {
      backend: 'NOT_APPLICABLE',
      stream: 'UP',
      bms: frame.bms ? 'UP' : bmsAge > ctx.bmsLinkLostMs ? 'DOWN' : 'STALE',
    },
    sim: { profile: ctx.profile, scenario: ctx.scenario, phase: frame.phase, simTimeSec: frame.simTimeSec },
  };
}

function staleM<T>(m: Measurement<T>): Measurement<T> {
  return m.value === null ? m : { ...m, stale: true };
}

/** Marks every value that still has a reading as stale (last value, stream gone quiet). */
export function markSnapshotStale(s: TelemetrySnapshot): TelemetrySnapshot {
  if (s.stale || s.provenance === 'UNAVAILABLE') return s;
  return {
    ...s,
    stale: true,
    packVoltage: staleM(s.packVoltage),
    packCurrent: staleM(s.packCurrent),
    power: staleM(s.power),
    soc: staleM(s.soc),
    groupVoltages: s.groupVoltages.map(staleM),
    imbalanceMv: staleM(s.imbalanceMv),
    acsCurrent: staleM(s.acsCurrent),
    temperatures: s.temperatures.map((t) => ({ ...staleM(t), probeId: t.probeId })),
    accel: { x: staleM(s.accel.x), y: staleM(s.accel.y), z: staleM(s.accel.z) },
    gyro: { x: staleM(s.gyro.x), y: staleM(s.gyro.y), z: staleM(s.gyro.z) },
    vibrationRmsG: staleM(s.vibrationRmsG),
    loadOn: staleM(s.loadOn),
    bms: {
      ...s.bms,
      cellVoltages: s.bms.cellVoltages.map(staleM),
      soc: staleM(s.bms.soc),
      chargeMosOn: staleM(s.bms.chargeMosOn),
      dischargeMosOn: staleM(s.bms.dischargeMosOn),
      cycleCount: staleM(s.bms.cycleCount),
    },
    links: {
      ...s.links,
      stream: 'STALE',
      bms: s.links.bms === 'UP' ? 'STALE' : s.links.bms,
    },
  };
}

/** Mean of the CELL probes that have a value (heatsink and ambient excluded), or null. */
export function meanCellTemperature(s: TelemetrySnapshot, hw: HardwareConfig): number | null {
  const values = hw.probes
    .map((p, i) => (p.role === 'CELL' ? s.temperatures[i]?.value ?? null : null))
    .filter(isValidNumber);
  const mean = safeMean(values);
  return mean === null ? null : roundTo(mean, 2);
}

export function toHistoryPoint(s: TelemetrySnapshot, hw: HardwareConfig, atMs: number): HistoryPoint {
  const temps = hw.probes.map((_, i) => s.temperatures[i]?.value ?? null);
  return {
    epochMs: atMs,
    timeLabel: formatTimeShort(atMs),
    provenance: s.provenance,
    simTimeS: s.sim?.simTimeSec ?? null,
    packVoltage: s.packVoltage.value,
    packCurrent: s.packCurrent.value,
    power: s.power.value,
    stateOfCharge: s.soc.value,
    temperature: meanCellTemperature(s, hw),
    temps,
    groupVoltages: s.groupVoltages.map((g) => g.value),
    cellDeltaMv: s.imbalanceMv.value,
    vibrationRms: s.vibrationRmsG.value,
    accXG: s.accel.x.value,
    accYG: s.accel.y.value,
    accZG: s.accel.z.value,
    gyroXDps: s.gyro.x.value,
    gyroYDps: s.gyro.y.value,
    gyroZDps: s.gyro.z.value,
    temp1: temps[0] ?? null,
    temp2: temps[1] ?? null,
    temp3: temps[2] ?? null,
    temp4: temps[3] ?? null,
  };
}

/** Session min / max / peaks over valid values only; stays null until one exists. */
export function updateSessionStats(prev: SessionStats, point: HistoryPoint): SessionStats {
  const lower = (a: number | null, b: number | null): number | null =>
    b === null ? a : a === null ? b : Math.min(a, b);
  const higher = (a: number | null, b: number | null): number | null =>
    b === null ? a : a === null ? b : Math.max(a, b);
  const abs = (v: number | null): number | null => (v === null ? null : Math.abs(v));
  return {
    minVoltage: lower(prev.minVoltage, point.packVoltage),
    maxVoltage: higher(prev.maxVoltage, point.packVoltage),
    peakCurrentAbs: higher(prev.peakCurrentAbs, abs(point.packCurrent)),
    peakPowerAbs: higher(prev.peakPowerAbs, abs(point.power)),
  };
}
