import { describe, expect, it } from 'vitest';
import referenceRaw from '../data/reference_ageing.json';
import { detectLoadSteps, parseCycleSummary, parseLoadSteps, summariseSteps } from '../health/indicators';
import { crossing, NO_MODEL, parseMlStatus, parseReference, projectionEol, type Projection } from '../health/model';
import { summarise } from '../health/summary';
import type { CapacityTestRecord } from '../services/capacityTest';
import type { HistoryPoint } from '../types/measurement';

const point = (t: number, v: number, i: number, simTimeS: number | null = null): HistoryPoint =>
  ({ epochMs: t, packVoltage: v, packCurrent: i, provenance: 'MEASURED', simTimeS } as unknown as HistoryPoint);

const test = (over: Partial<CapacityTestRecord>): CapacityTestRecord => ({
  testId: 'CAP-1',
  status: 'COMPLETED',
  startedAt: 1_000,
  endedAt: 9_000,
  stopReason: 'Cut-off reached',
  startVoltage: 13.6,
  endVoltage: 10,
  minCellVoltage: 2.5,
  ahIntegrated: 17.55,
  whIntegrated: 225,
  durationS: 8000,
  meanTempC: 29,
  sampleCount: 8000,
  referenceCapacityAh: 18,
  sohPct: 97.5,
  provenance: 'MEASURED',
  loadCommanded: true,
  timeAcceleration: null,
  curve: [],
  cyclesAtStart: 3.2,
  bmsCyclesAtStart: 4,
  startSocPct: null,
  ...over,
});

describe('model status and the projection (audit M-8)', () => {
  it('reports nothing until the backend reports a model, and never takes outputs from an undeployed one', () => {
    expect(parseMlStatus(null)).toEqual(NO_MODEL);
    const none = parseMlStatus({ status: 'MODEL_NOT_DEPLOYED', card: null, soh_pct: 91, rul_cycles: 500, note: 'x' });
    expect(none.status).toBe('NOT_DEPLOYED');
    expect(none.sohPct).toBeNull();
    expect(none.rulCycles).toBeNull();
    const missing = parseMlStatus({ status: 'MODEL_ARTIFACT_MISSING', card: { name: 'M', version: '1', held_out: { mae: 2 } }, soh_pct: 91 });
    expect(missing.card?.heldOut.mae).toBe(2);
    expect(missing.sohPct).toBeNull();
  });

  it('reads the card and a valid projection from a deployed model', () => {
    const m = parseMlStatus({
      status: 'DEPLOYED',
      card: { name: 'BV', version: '1.0', algorithm: 'GBR', training_datasets: ['Severson 2019', ' '], held_out: { cells: 12, mae: 1.9, rmse: 2.6, r2: 0.94 }, deployed_at: '2026-12-01T10:00:00Z' },
      soh_pct: 97,
      projection: { cycles: [10, 400, 800], mean: [97, 88, 79], lo: [96, 86, 75], hi: [98, 90, 83] },
    });
    expect(m.card).toMatchObject({ name: 'BV', datasets: ['Severson 2019'], heldOut: { cells: 12, r2: 0.94 } });
    expect(m.card?.deployedAt).toBe(Date.parse('2026-12-01T10:00:00Z'));
    expect(m.projection?.cycles).toEqual([10, 400, 800]);
    // a band that does not contain its mean is refused
    expect(parseMlStatus({ status: 'DEPLOYED', projection: { cycles: [0, 1], mean: [90, 80], lo: [91, 79], hi: [92, 81] } }).projection).toBeNull();
  });

  it('derives the EoL crossing and RUL from the projection itself, so line, band and number agree', () => {
    const p: Projection = { cycles: [100, 300, 500, 700, 900], mean: [96, 92, 87, 82, 76], lo: [95, 90, 84, 78, 70], hi: [97, 94, 90, 86, 82] };
    const eol = projectionEol(p);
    expect(eol.atCycle).toBeCloseTo(700 + (2 / 6) * 200, 6); // mean crosses 80 between 700 and 900
    expect(eol.earliest).toBeCloseTo(500 + (4 / 6) * 200, 6); // lower bound crosses first
    expect(eol.latest).toBeNull(); // upper bound stays above 80 within the projection
    expect(eol.rul).toBeCloseTo((eol.atCycle as number) - 100, 6);
    expect(eol.rulLo).toBeCloseTo((eol.earliest as number) - 100, 6);
    // the band brackets the mean crossing
    expect(eol.earliest as number).toBeLessThanOrEqual(eol.atCycle as number);
    expect(crossing([0, 10], [79, 70], 80)).toBe(0);
    expect(crossing([0, 10], [95, 90], 80)).toBeNull();
  });
});

describe('reference ageing curve', () => {
  it('ships the Severson capacity curve under 50 kB with dataset provenance', () => {
    expect(JSON.stringify(referenceRaw).length).toBeLessThan(50_000);
    const ref = parseReference(referenceRaw);
    expect(ref?.status).toBe('DATASET');
    expect(ref?.label).toMatch(/Severson/);
    expect(ref?.label).toMatch(/not this pack/);
    expect(parseReference({ status: 'DATASET', dataset: 'Severson 2019', cell: 'b1c3', points: [[0, 100], [10, 99]] })?.label).toBe('Reference: Severson 2019, cell b1c3 · not this pack');
    // DATASET without naming the dataset is not trusted
    expect(parseReference({ status: 'DATASET', points: [[0, 100], [10, 99]] })?.status).toBe('ILLUSTRATIVE');
  });
});

describe('wear indicators', () => {
  it('finds load steps (|dI| >= 2 A within 2.5 s) and computes R = -dV/dI and the sag', () => {
    // canonical current: - = discharge
    const pts = [point(0, 13.3, -0.1), point(1000, 13.3, -0.1), point(2000, 13.02, -5.1), point(3000, 13.0, -5.1), point(4000, 13.25, -0.1), point(9000, 12.0, -5.0)];
    const steps = detectLoadSteps(pts);
    expect(steps.map((s) => s.kind)).toEqual(['LOAD_ON', 'LOAD_OFF']); // the last jump is 5 s after its predecessor
    expect(steps[0].rOhm).toBeCloseTo(0.28 / 5, 6);
    const sum = summariseSteps(steps);
    expect(sum.sagV).toBeCloseTo(0.28, 6);
    expect(sum.sagAtA).toBeCloseTo(5.1, 6);
    expect(sum.medianPackMOhm).toBeCloseTo(((0.28 / 5 + 0.25 / 5) / 2) * 1000, 6);
  });

  it('in DEMO measures the gap in simulated time (a x20 sample is not a 1 s step)', () => {
    const pts = [point(0, 13.3, -0.1, 0), point(1000, 12.9, -5.1, 20)];
    expect(detectLoadSteps(pts)).toEqual([]);
    expect(detectLoadSteps([point(0, 13.3, -0.1, 0), point(1000, 13.02, -5.1, 1)])).toHaveLength(1);
  });

  it('parses the backend load steps and cycle summary', () => {
    const steps = parseLoadSteps({ steps: [{ t_ms: 5, kind: 'LOAD_OFF', delta_i_a: -5, delta_v_v: 0.25, r_ohm: 0.05, v_before: 13, v_after: 13.25, i_before: 5.1, i_after: 0.1, simulated: false }, { t_ms: 'x' }] });
    expect(steps).toHaveLength(1);
    expect(steps[0].kind).toBe('LOAD_OFF');
    expect(parseCycleSummary({ discharge_sessions: 4, lifetime: { equivalent_full_cycles: 3.25, discharge_ah: 39 } }, 30)).toEqual({ equivalentFullCycles: 3.25, lifetimeDischargeAh: 39, dischargeSessions: 4, windowDays: 30 });
    expect(summariseSteps([]).latestPackMOhm).toBeNull();
  });
});

describe('the one SoH / RUL decision', () => {
  const model = { ...NO_MODEL, status: 'NOT_DEPLOYED' as const };

  it('is "—" with the reason when there is neither a test nor a model', () => {
    const s = summarise([], 'HARDWARE', model);
    expect(s.soh.value).toBeNull();
    expect(s.soh.source).toMatch(/Model not deployed/);
    expect(s.rul.value).toBeNull();
    expect(summarise([], 'HARDWARE', NO_MODEL).soh.source).toMatch(/No backend/);
  });

  it('takes the latest completed MEASURED test in HARDWARE, never a simulated or aborted one', () => {
    const tests = [
      test({ testId: 'OLD', endedAt: 1_000, sohPct: 99 }),
      test({ testId: 'NEW', endedAt: 5_000, sohPct: 97.5 }),
      test({ testId: 'SIM', endedAt: 9_000, sohPct: 90, provenance: 'SIMULATED' }),
      test({ testId: 'ABT', endedAt: 9_500, status: 'ABORTED', sohPct: null }),
    ];
    const s = summarise(tests, 'HARDWARE', model);
    expect(s.basis).toBe('TEST');
    expect(s.test?.testId).toBe('NEW');
    expect(s.soh).toMatchObject({ value: 97.5, provenance: 'MEASURED' });
    expect(s.rul.value).toBeNull(); // RUL only from a model
  });

  it('in DEMO uses the simulated test, labelled SIMULATED', () => {
    const s = summarise([test({ testId: 'SIM', sohPct: 99.4, provenance: 'SIMULATED' })], 'DEMO', model);
    expect(s.soh).toMatchObject({ value: 99.4, provenance: 'SIMULATED' });
  });

  it('falls back to the model estimate (ESTIMATED), and reads the RUL off its projection', () => {
    const deployed = parseMlStatus({
      status: 'DEPLOYED',
      card: { name: 'BV', version: '1' },
      soh_pct: 96,
      rul_cycles: 9999, // ignored: the projection decides
      projection: { cycles: [0, 1000], mean: [96, 76], lo: [95, 72], hi: [97, 80] },
    });
    const s = summarise([], 'HARDWARE', deployed);
    expect(s.basis).toBe('MODEL');
    expect(s.soh).toMatchObject({ value: 96, provenance: 'ESTIMATED' });
    expect(s.rul.value).toBeCloseTo(800, 6);
    expect(s.eol?.rulLo).toBeCloseTo(((95 - 80) / 23) * 1000, 6);
  });
});
