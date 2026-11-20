import { BUNDLED_HARDWARE } from '../config/hardware';
import { createInitialSimState, SimFrame, SimState, stepSimulation } from '../sim/simulationEngine';
import { snapshotFromSimFrame } from '../services/snapshotBuilders';
import type { TelemetrySnapshot } from '../types/measurement';
import type { DemoScenarioId, SimulationProfile } from '../types/telemetry';

export const hw = BUNDLED_HARDWARE;
export const T0 = Date.UTC(2026, 10, 20, 12, 0, 0);

export interface RunOptions {
  profile: SimulationProfile;
  scenario?: DemoScenarioId;
  steps: number;
  timeAccel?: number;
  state?: SimState;
  startMs?: number;
}

export interface RunResult {
  state: SimState;
  frames: SimFrame[];
  last: SimFrame;
}

/** Runs the simulator at 1 Hz real time. */
export function runSim(o: RunOptions): RunResult {
  let state = o.state ?? createInitialSimState(hw, o.profile);
  const frames: SimFrame[] = [];
  const start = o.startMs ?? T0;
  for (let i = 0; i < o.steps; i++) {
    const r = stepSimulation(
      state,
      { profile: o.profile, scenario: o.scenario ?? 'NORMAL', dtSec: 1, timeAccel: o.timeAccel ?? 1, atMs: start + i * 1000 },
      hw
    );
    state = r.state;
    frames.push(r.frame);
  }
  return { state, frames, last: frames[frames.length - 1] };
}

export function simSnapshot(frame: SimFrame, profile: SimulationProfile, scenario: DemoScenarioId = 'NORMAL', prevBmsLastFrameAt: number | null = null): TelemetrySnapshot {
  return snapshotFromSimFrame(frame, hw, {
    profile,
    scenario,
    prevBmsLastFrameAt,
    bmsLinkLostMs: hw.timeouts.bmsLinkLostMs,
  });
}
