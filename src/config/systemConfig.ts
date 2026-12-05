/**
 * App-level configuration: identity, simulator profiles and demo scenarios.
 * Everything about the physical hardware (pack, sensors, thresholds) lives in
 * ./hardware.ts, which wraps shared/hardware.json.
 */
import {
  DemoScenarioId,
  SimulationProfile,
  TimeAcceleration,
} from '../types/telemetry';
import { BUNDLED_HARDWARE } from './hardware';

export interface SimulationProfileMeta {
  id: SimulationProfile;
  label: string;
  shortLabel: string;
  description: string;
}

const hw = BUNDLED_HARDWARE;
/** How the build's pack probes are called: "Cell probe" on a cell, "BMS probe" for the DALY's own. */
const probeWord = hw.probes.some((p) => p.role === 'CELL') ? 'Cell probe' : 'BMS probe';
const hasHeatsinkProbe = hw.probes.some((p) => p.role === 'LOAD_HEATSINK');

export const SIMULATION_PROFILES: Record<SimulationProfile, SimulationProfileMeta> = {
  REST: {
    id: 'REST',
    label: 'Rest',
    shortLabel: 'REST',
    description: 'Pack disconnected from load and charger (0\u00a0A). Voltage settles to open circuit.',
  },
  BENCH_IDLE: {
    id: 'BENCH_IDLE',
    label: 'Bench idle',
    shortLabel: 'IDLE',
    description: `Electronics only, about ${hw.loadBank.idleCurrentA}\u00a0A.${hw.loadBank.fitted ? ' Load bank off.' : ''}`,
  },
  // This build cannot switch its load bank, so DEMO calls the discharge an external load (a
  // simulated resistive load of the same value); with load switching fitted it is the load bank.
  LOAD_DISCHARGE: hw.loadBank.fitted
    ? {
        id: 'LOAD_DISCHARGE',
        label: 'Load-bank discharge',
        shortLabel: 'DISCHARGE',
        description: `Load bank on: I = V / ${hw.loadBank.resistanceOhm}\u00a0Ω + idle, about ${hw.loadBank.nominalCurrentA.toFixed(1)}\u00a0A. Stops at the ${hw.pack.cutoffVoltageV.toFixed(1)}\u00a0V cut-off.`,
      }
    : {
        id: 'LOAD_DISCHARGE',
        label: 'Discharge',
        shortLabel: 'DISCHARGE',
        description: `A simulated external load of ${hw.loadBank.resistanceOhm}\u00a0Ω on the pack, about ${hw.loadBank.nominalCurrentA.toFixed(1)}\u00a0A. The BMS opens its discharge switch at the ${hw.pack.cutoffVoltageV.toFixed(1)}\u00a0V cut-off.`,
      },
  CC_CV_CHARGE: {
    id: 'CC_CV_CHARGE',
    label: 'CC-CV charge',
    shortLabel: 'CHARGE',
    description: `${hw.charger.currentA}\u00a0A constant current up to ${hw.charger.voltageV}\u00a0V, then the current tapers to ${hw.charger.taperStopCurrentA}\u00a0A and charging stops.`,
  },
};

export const SIMULATION_PROFILE_ORDER: SimulationProfile[] = [
  'REST',
  'BENCH_IDLE',
  'LOAD_DISCHARGE',
  'CC_CV_CHARGE',
];

export const TIME_ACCELERATION_OPTIONS: TimeAcceleration[] = [1, 10, 60, 240];

export interface DemoScenarioMeta {
  id: DemoScenarioId;
  label: string;
  shortLabel: string;
  severityTag: 'NOMINAL' | 'WARNING' | 'CRITICAL';
  description: string;
}

export const DEMO_SCENARIOS: Record<DemoScenarioId, DemoScenarioMeta> = {
  NORMAL: {
    id: 'NORMAL',
    label: 'Normal',
    shortLabel: 'NORMAL',
    severityTag: 'NOMINAL',
    description: 'No injected fault. Values follow the selected load profile.',
  },
  CELL_OVERHEAT: {
    id: 'CELL_OVERHEAT',
    label: 'Cell overheating',
    shortLabel: 'CELL HOT',
    severityTag: 'WARNING',
    description: `${probeWord} T1 rises to about 48\u00a0°C, above the ${hw.thresholds.cellOverTemperatureC.warning}\u00a0°C warning.`,
  },
  PROBE_DISCONNECTED: {
    id: 'PROBE_DISCONNECTED',
    label: 'Probe disconnected',
    shortLabel: 'PROBE LOST',
    severityTag: 'WARNING',
    description: `${probeWord} T2 stops reporting: its value becomes unavailable.`,
  },
  CELL_IMBALANCE: {
    id: 'CELL_IMBALANCE',
    label: 'Cell imbalance',
    shortLabel: 'IMBALANCE',
    severityTag: 'WARNING',
    description: `Series group 3 sits 70\u00a0mV low: a warning at rest (from ${hw.thresholds.cellImbalanceMv.warning}\u00a0mV), a watch note under load (from ${hw.thresholds.cellImbalanceLoadMv.info}\u00a0mV).`,
  },
  HEATSINK_HOT: {
    id: 'HEATSINK_HOT',
    label: 'Heatsink hot',
    shortLabel: 'HEATSINK',
    severityTag: 'WARNING',
    description: `Load-bank heatsink probe T3 rises to about 75\u00a0°C, above its ${hw.thresholds.heatsinkOverTemperatureC.warning}\u00a0°C warning.`,
  },
  BMS_LINK_LOST: {
    id: 'BMS_LINK_LOST',
    label: 'BMS link lost',
    shortLabel: 'BMS LINK',
    severityTag: 'WARNING',
    description: hw.sensors.some((sn) => sn.id === 'INA226' && sn.fitted)
      ? 'No DALY frames arrive: BMS cell voltages and BMS SoC become unavailable.'
      : 'No DALY frames arrive: in this build that is every pack value (voltage, current, cells, SOC, probes); vibration keeps reporting.',
  },
  PI_LINK_LOST: {
    id: 'PI_LINK_LOST',
    label: 'Pi link lost',
    shortLabel: 'PI LINK',
    severityTag: 'CRITICAL',
    description: 'Frames from the ESP32 stop arriving: values go stale, then unavailable.',
  },
};

/** Scenarios offered in the UI. "Heatsink hot" needs a probe on the load heatsink in the build. */
export const DEMO_SCENARIO_ORDER: DemoScenarioId[] = (
  ['NORMAL', 'CELL_OVERHEAT', 'PROBE_DISCONNECTED', 'CELL_IMBALANCE', 'HEATSINK_HOT', 'BMS_LINK_LOST', 'PI_LINK_LOST'] as DemoScenarioId[]
).filter((id) => id !== 'HEATSINK_HOT' || hasHeatsinkProbe);

