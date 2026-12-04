import { BUNDLED_HARDWARE, BUNDLED_HARDWARE_RAW, buildHardwareConfig, type HardwareConfig } from '../config/hardware';
import { createInitialSimState, SimFrame, SimState, stepSimulation } from '../sim/simulationEngine';
import { snapshotFromSimFrame } from '../services/snapshotBuilders';
import type { TelemetrySnapshot } from '../types/measurement';
import type { DemoScenarioId, SimulationProfile } from '../types/telemetry';

/** The hardware as built (shared/hardware.json): DALY over CAN + MPU6050, no load switching. */
export const hw = BUNDLED_HARDWARE;

/**
 * The original design, as a change to the JSON only: every sensor and the load bank fitted,
 * T1 / T2 on the cells, T3 on the load heatsink, T4 ambient. The code for these parts stays in
 * place for a build that fits them; tests of that code run against this config.
 */
export const designHw: HardwareConfig = (() => {
  const raw = structuredClone(BUNDLED_HARDWARE_RAW);
  raw.sensors.forEach((sn) => { sn.fitted = true; });
  raw.load_bank.fitted = true;
  raw.temperature_probes = [
    { id: 'T1', packet_key: 'TEMP-01', role: 'CELL', label: 'Cell, S1 side', nearest_groups: [1, 2], threshold: 'cell_over_temperature_c' },
    { id: 'T2', packet_key: 'TEMP-02', role: 'CELL', label: 'Cell, S4 side', nearest_groups: [3, 4], threshold: 'cell_over_temperature_c' },
    { id: 'T3', packet_key: 'TEMP-03', role: 'LOAD_HEATSINK', label: 'Load heatsink', nearest_groups: [], threshold: 'heatsink_over_temperature_c' },
    { id: 'T4', packet_key: 'TEMP-04', role: 'AMBIENT', label: 'Ambient', nearest_groups: [], threshold: 'cell_over_temperature_c' },
  ] as unknown as typeof raw.temperature_probes;
  return buildHardwareConfig(raw);
})();
export const T0 = Date.UTC(2026, 10, 20, 12, 0, 0);

export interface RunOptions {
  profile: SimulationProfile;
  scenario?: DemoScenarioId;
  steps: number;
  timeAccel?: number;
  state?: SimState;
  startMs?: number;
  /** Hardware to simulate (default: as built). */
  hw?: HardwareConfig;
}

export interface RunResult {
  state: SimState;
  frames: SimFrame[];
  last: SimFrame;
}

/** Runs the simulator at 1 Hz real time. */
export function runSim(o: RunOptions): RunResult {
  const cfg = o.hw ?? hw;
  let state = o.state ?? createInitialSimState(cfg, o.profile);
  const frames: SimFrame[] = [];
  const start = o.startMs ?? T0;
  for (let i = 0; i < o.steps; i++) {
    const r = stepSimulation(
      state,
      { profile: o.profile, scenario: o.scenario ?? 'NORMAL', dtSec: 1, timeAccel: o.timeAccel ?? 1, atMs: start + i * 1000 },
      cfg
    );
    state = r.state;
    frames.push(r.frame);
  }
  return { state, frames, last: frames[frames.length - 1] };
}

export function simSnapshot(frame: SimFrame, profile: SimulationProfile, scenario: DemoScenarioId = 'NORMAL', prevBmsLastFrameAt: number | null = null, cfg: HardwareConfig = hw): TelemetrySnapshot {
  return snapshotFromSimFrame(frame, cfg, {
    profile,
    scenario,
    prevBmsLastFrameAt,
    bmsLinkLostMs: cfg.timeouts.bmsLinkLostMs,
  });
}
