import { describe, expect, it } from 'vitest';
import { evaluateRules } from '../rules/ruleEngine';
import { CapacityTestRefused, DemoCapacityRun, parseBackendCapacityTest } from '../services/capacityTest';
import { buildUnavailableSnapshot } from '../services/snapshotBuilders';
import { createInitialSimState, stepSimulation } from '../sim/simulationEngine';
import type { DemoScenarioId, SimulationProfile } from '../types/telemetry';
import { hw, simSnapshot, T0 } from './helpers';

/** Drives the simulator at 1 Hz wall time with time acceleration and feeds a capacity run. */
function drive(opts: { accel: number; steps: number; scenarioAt?: { step: number; scenario: DemoScenarioId }; socPct?: number }) {
  const profile: SimulationProfile = 'LOAD_DISCHARGE';
  let state = { ...createInitialSimState(hw, profile), socPct: opts.socPct ?? 100 };
  let scenario: DemoScenarioId = 'NORMAL';
  // The test starts from a snapshot taken before any load has run (as in the app).
  const first = stepSimulation(state, { profile, scenario, dtSec: 0.001, timeAccel: opts.accel, atMs: T0 }, hw);
  state = first.state;
  const firstSnap = simSnapshot(first.frame, profile, scenario, first.frame.atMs);
  const run = new DemoCapacityRun(hw, firstSnap, evaluateRules(firstSnap, hw, { nowMs: T0 }), T0, undefined, opts.accel);
  let record = run.onSnapshot(firstSnap, evaluateRules(firstSnap, hw, { nowMs: T0 }));
  let soc0 = first.frame.socPct;
  for (let k = 1; k < opts.steps && run.running; k++) {
    if (opts.scenarioAt && k === opts.scenarioAt.step) scenario = opts.scenarioAt.scenario;
    const atMs = T0 + k * 1000;
    const r = stepSimulation(state, { profile, scenario, dtSec: 1, timeAccel: opts.accel, atMs }, hw);
    state = r.state;
    const snap = simSnapshot(r.frame, profile, scenario, r.frame.bms ? r.frame.atMs : T0);
    record = run.onSnapshot(snap, evaluateRules(snap, hw, { nowMs: atMs }));
    if (k === 1) soc0 = Math.max(soc0, r.frame.socPct);
  }
  return { run, record, soc0, state };
}

describe('DEMO capacity test on the simulator', () => {
  it('runs a full discharge at x240 and completes at the cut-off with a plausible capacity', () => {
    const { record } = drive({ accel: 240, steps: 400 });
    expect(record.status).toBe('COMPLETED');
    expect(record.stopReason).toMatch(/Cut-off/);
    // full charge to cut-off in this fixture
    expect(record.ahIntegrated).toBeGreaterThan(17);
    expect(record.ahIntegrated).toBeLessThan(19);
    expect(record.whIntegrated / record.ahIntegrated).toBeGreaterThan(12);
    expect(record.whIntegrated / record.ahIntegrated).toBeLessThan(13.5);
    expect(record.sohPct).toBeCloseTo((record.ahIntegrated / 18) * 100, 6);
    expect(record.provenance).toBe('SIMULATED');
    expect(record.durationS).toBeGreaterThan(3 * 3600);
    expect(record.endVoltage!).toBeLessThan(record.startVoltage!);
    expect(record.curve.length).toBeGreaterThan(10);
    expect(record.meanTempC).not.toBeNull();
  });

  it('integrates in simulated time: x1 and x60 give the same Ah per simulated hour', () => {
    const slow = drive({ accel: 1, steps: 600 });
    const fast = drive({ accel: 60, steps: 10 });
    const perHourSlow = slow.record.ahIntegrated / (slow.record.durationS / 3600);
    const perHourFast = fast.record.ahIntegrated / (fast.record.durationS / 3600);
    expect(perHourFast).toBeCloseTo(perHourSlow, 0);
    expect(slow.record.status).toBe('RUNNING');
  });

  it('aborts on a critical alert other than under-voltage', () => {
    const { record } = drive({ accel: 1, steps: 200, scenarioAt: { step: 3, scenario: 'HEATSINK_HOT' } });
    // Heatsink hot (no heatsink probe in this build: nothing heats) is not critical, so the test keeps running
    expect(record.status).toBe('RUNNING');
    const run2 = drive({ accel: 1, steps: 3 }).run;
    const snap = simSnapshot(
      stepSimulation(createInitialSimState(hw, 'LOAD_DISCHARGE'), { profile: 'LOAD_DISCHARGE', scenario: 'NORMAL', dtSec: 1, timeAccel: 1, atMs: T0 + 5000 }, hw).frame,
      'LOAD_DISCHARGE'
    );
    const hot = { ...snap, temperatures: snap.temperatures.map((t, i) => (i === 0 ? { ...t, value: 56 } : t)) };
    const ended = run2.onSnapshot(hot, evaluateRules(hot, hw, { nowMs: T0 + 5000 }));
    expect(ended.status).toBe('ABORTED');
    expect(ended.stopReason).toMatch(/TEMP_PACK/); // the hottest BMS probe at 56 °C
    expect(ended.sohPct).toBeNull();
  });

  it('operator stop and link loss abort; nothing starts without live data', () => {
    const { run } = drive({ accel: 1, steps: 5 });
    const stopped = run.abort('Stopped by operator', T0 + 10_000);
    expect(stopped.status).toBe('ABORTED');
    expect(run.abort('again', T0 + 20_000).stopReason).toBe('Stopped by operator');

    const dead = buildUnavailableSnapshot('DEMO', hw, 'Pi link lost', { backend: 'NOT_APPLICABLE', stream: 'DOWN', bms: 'DOWN' });
    expect(() => new DemoCapacityRun(hw, dead, [], T0)).toThrow(CapacityTestRefused);
  });

  it('parses a backend record; SoH only for COMPLETED, provenance from the data source', () => {
    const rec = parseBackendCapacityTest({
      test_id: 'CAP-1', status: 'COMPLETED', started_at: '2026-11-20T10:00:00+00:00', ended_at: '2026-11-20T12:20:00+00:00',
      stop_reason: 'Cut-off reached', ah_integrated: 17.55, wh_integrated: 223.65, duration_s: 12600,
      reference_capacity_ah: 18, soh_pct: 97.5, data_source: 'SERIAL_HARDWARE', load_commanded: true,
    });
    expect(rec).toMatchObject({ testId: 'CAP-1', status: 'COMPLETED', ahIntegrated: 17.55, sohPct: 97.5, provenance: 'MEASURED' });
    const aborted = parseBackendCapacityTest({ test_id: 'CAP-2', status: 'ABORTED', started_at: '2026-11-20T10:00:00Z', soh_pct: 50, data_source: 'SIMULATION' });
    expect(aborted?.sohPct).toBeNull();
    expect(aborted?.provenance).toBe('SIMULATED');
    expect(parseBackendCapacityTest({ status: 'RUNNING' })).toBeNull();
  });
});
