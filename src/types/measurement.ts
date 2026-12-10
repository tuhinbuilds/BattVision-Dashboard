/**
 * Honest data layer: every value the dashboard shows is a Measurement that says where
 * it came from. Missing is null, never 0.
 */
import type { DataSourceMode, DemoScenarioId, SimulationProfile } from './telemetry';

export type Provenance = 'MEASURED' | 'ESTIMATED' | 'SIMULATED' | 'UNAVAILABLE';

export interface Measurement<T = number> {
  /** null means "no value". A null value always has provenance UNAVAILABLE. */
  value: T | null;
  provenance: Provenance;
  /** Where the value comes from, e.g. "INA226 · 0x40 · 1 Hz", or why it is missing. */
  source: string;
  /** Epoch ms of the sample, or null when there is none. */
  at: number | null;
  /** True when the value is the last one received but the stream has gone quiet. */
  stale: boolean;
}

export function measurement<T>(
  value: T | null | undefined,
  provenance: Exclude<Provenance, 'UNAVAILABLE'>,
  source: string,
  at: number | null
): Measurement<T> {
  if (value === null || value === undefined || (typeof value === 'number' && !Number.isFinite(value))) {
    return { value: null, provenance: 'UNAVAILABLE', source, at: null, stale: false };
  }
  return { value, provenance, source, at, stale: false };
}

export function unavailable<T = number>(source: string): Measurement<T> {
  return { value: null, provenance: 'UNAVAILABLE', source, at: null, stale: false };
}

/** Link states shown by the status displays. NOT_APPLICABLE = that link is not in use in this mode. */
export type LinkStatus = 'UP' | 'STALE' | 'DOWN' | 'NOT_APPLICABLE';

export interface LinkStates {
  /** HTTP reachability of the Raspberry Pi backend (HARDWARE mode only). */
  backend: LinkStatus;
  /** Telemetry frames: ESP32 -> Pi -> dashboard, or the simulator in DEMO mode. */
  stream: LinkStatus;
  /** DALY BMS frames. */
  bms: LinkStatus;
}

export interface Vec3Measurement {
  x: Measurement;
  y: Measurement;
  z: Measurement;
}

export interface ProbeMeasurement extends Measurement {
  /** "T1" .. "T4" */
  probeId: string;
}

export interface BmsSnapshot {
  /** One DALY cell (series-group) voltage per series group. */
  cellVoltages: Measurement[];
  soc: Measurement;
  chargeMosOn: Measurement<boolean>;
  dischargeMosOn: Measurement<boolean>;
  cycleCount: Measurement;
  /** The DALY's own charge state: IDLE, CHARGE or DISCHARGE (firmware 1.2 field). */
  state: Measurement<BmsState>;
  /** Protection flags the DALY reports in this frame ([] = none); null = no DALY frame. */
  protectionFlags: string[] | null;
  /** The DALY's fault code, when it reports one. */
  faultCode: number | null;
  /** Dashboard clock (epoch ms) when the last valid DALY frame arrived, or null if none yet. */
  lastFrameAt: number | null;
}

export type BmsState = 'IDLE' | 'CHARGE' | 'DISCHARGE';

/** What the simulator is doing (DEMO mode only). */
export type SimPhase =
  | 'REST'
  | 'IDLE'
  | 'DISCHARGE'
  | 'DISCHARGE_CUTOFF'
  | 'CHARGE_CC'
  | 'CHARGE_CV'
  | 'CHARGE_COMPLETE';

export interface TelemetrySnapshot {
  mode: DataSourceMode;
  /** Sample time from the frame (epoch ms), or null when there is no frame. */
  at: number | null;
  /** Dashboard clock when this frame arrived; drives the stale and link-lost timers. */
  receivedAt: number | null;
  sequence: number | null;
  deviceId: string | null;
  /** True when no frame has arrived for longer than the stale window. */
  stale: boolean;
  /** Provenance of the stream as a whole (what the electrical values carry). */
  provenance: Provenance;
  /** One-line reason shown when values are unavailable, otherwise null. */
  unavailableReason: string | null;

  packVoltage: Measurement;
  /** Canonical: positive = charge, negative = discharge (src/lib/currentDirection.ts). */
  packCurrent: Measurement;
  power: Measurement;
  /**
   * The backend's coulomb-counting SoC (HARDWARE) or the simulator's (DEMO): an estimate.
   * The DALY's own SoC, shown as "BMS SOC", is `bms.soc`.
   */
  soc: Measurement;

  /** Series-group voltages: the ADS1115 taps when fitted, otherwise the DALY cell voltages. */
  groupVoltages: Measurement[];
  /** Max - min of the group voltages (falls back to the DALY cell voltages). */
  imbalanceMv: Measurement;
  /** ACS758 cross-check current. */
  acsCurrent: Measurement;

  /** One entry per probe in hardware-config order (T1..T4). */
  temperatures: ProbeMeasurement[];

  accel: Vec3Measurement;
  gyro: Vec3Measurement;
  /** Vibration RMS over the firmware's last 1 s window (gravity and offset removed), in g. */
  vibrationRmsG: Measurement;
  /** Vibration peak over the same window, in g. */
  vibrationPeakG: Measurement;

  loadOn: Measurement<boolean>;
  bms: BmsSnapshot;
  /** The packet's sensor_status (e.g. BMS_CAN: "OK", INA226: "NOT_FITTED"); {} when there is none. */
  sensorStatus: Record<string, string>;

  /** Null until a model is deployed. Never invented. */
  soh: Measurement;
  rulCycles: Measurement;

  links: LinkStates;

  /** Simulator context, present only when the values are simulated by the dashboard. */
  sim: { profile: SimulationProfile; scenario: DemoScenarioId; phase: SimPhase; simTimeSec: number } | null;
}

/** One row of the in-memory history ring buffer. Nulls stay null. */
export interface HistoryPoint {
  epochMs: number;
  timeLabel: string;
  provenance: Provenance;
  /** Simulated seconds (DEMO only): integrate in simulated time when time is accelerated. */
  simTimeS: number | null;
  packVoltage: number | null;
  packCurrent: number | null;
  power: number | null;
  /** Coulomb-counting estimate (see TelemetrySnapshot.soc). */
  stateOfCharge: number | null;
  /** The DALY's own SoC. */
  bmsSoc: number | null;
  /** Mean of the cell probes (role CELL) that have a value. */
  temperature: number | null;
  /** Per-probe temperatures in hardware-config order. */
  temps: (number | null)[];
  groupVoltages: (number | null)[];
  cellDeltaMv: number | null;
  vibrationRms: number | null;
  vibrationPeak: number | null;
  accXG: number | null;
  accYG: number | null;
  accZG: number | null;
  gyroXDps: number | null;
  gyroYDps: number | null;
  gyroZDps: number | null;
  /** Legacy per-probe fields (same numbers as `temps`); removed with the old pages. */
  temp1: number | null;
  temp2: number | null;
  temp3: number | null;
  temp4: number | null;
}

export interface SessionStats {
  minVoltage: number | null;
  maxVoltage: number | null;
  peakCurrentAbs: number | null;
  peakPowerAbs: number | null;
}

export const EMPTY_SESSION_STATS: SessionStats = {
  minVoltage: null,
  maxVoltage: null,
  peakCurrentAbs: null,
  peakPowerAbs: null,
};
