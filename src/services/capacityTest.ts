/**
 * Capacity tests (PRD FR-16).
 *
 * HARDWARE: the Pi backend runs the test (it switches the load bank over the serial bridge,
 * integrates Ah from the measured current and alone decides COMPLETED). The dashboard only
 * starts / stops it and shows the backend's record.
 *
 * DEMO: `DemoCapacityRun` runs the same flow on the simulator: "load on" = the load-bank
 * discharge profile, Ah integrated in simulated time from the simulated current, and the
 * same stop rules as the backend:
 *   COMPLETED  pack <= cut-off (10.0 V) or lowest group <= cell cut-off (2.5 V)
 *   ABORTED    any CRITICAL rule except under-voltage, Pi link lost, or operator stop.
 * Under-voltage is excluded because its critical level (2.60 V) lies above the 2.5 V cut-off.
 */
import { isPackProbe, type HardwareConfig } from '../config/hardware';
import { splitTrapezoidAh } from '../lib/currentDirection';
import { isValidNumber, safeMean, safeMin } from '../lib/format';
import type { RuleResult } from '../rules/ruleEngine';
import type { Provenance, TelemetrySnapshot } from '../types/measurement';

export type CapacityTestStatus = 'RUNNING' | 'COMPLETED' | 'ABORTED';

export interface CapacityCurvePoint {
  ah: number;
  v: number;
}

export interface CapacityTestRecord {
  testId: string;
  status: CapacityTestStatus;
  /** Epoch ms (dashboard clock in DEMO, backend clock in HARDWARE). */
  startedAt: number;
  endedAt: number | null;
  stopReason: string | null;
  startVoltage: number | null;
  endVoltage: number | null;
  minCellVoltage: number | null;
  ahIntegrated: number;
  whIntegrated: number;
  /** Simulated seconds in DEMO, real seconds in HARDWARE. */
  durationS: number;
  meanTempC: number | null;
  sampleCount: number;
  referenceCapacityAh: number;
  /** Only for COMPLETED tests: measured Ah / reference. */
  sohPct: number | null;
  provenance: Provenance;
  loadCommanded: boolean;
  timeAcceleration: number | null;
  curve: CapacityCurvePoint[];
  /** Where the pack was in its life at the start: equivalent full cycles (backend). */
  cyclesAtStart: number | null;
  /** The DALY's own cycle counter at the start. */
  bmsCyclesAtStart: number | null;
  /** SoC estimate when the test started (a capacity test must start full). */
  startSocPct: number | null;
}

/** Time acceleration used for a DEMO capacity test (≈ 7 min for a full discharge). */
export const DEMO_TEST_ACCEL = 20;
/** Below this SoC a capacity test does not measure the full capacity. */
export const FULL_SOC_PCT = 98;

/** Rules whose CRITICAL level does not abort a test: the end of a discharge test is meant to take
 * the cells, the pack and the BMS SOC low (same set as the backend). */
export const NON_ABORTING_RULES = new Set(['CELL_UNDER_VOLTAGE', 'PACK_UNDER_VOLTAGE', 'BMS_SOC']);
const MAX_CURVE_POINTS = 4000;
/** Frames further apart than this (wall clock) are not integrated. */
const MAX_FRAME_GAP_MS = 10_000;

export class CapacityTestRefused extends Error {}

export function blockingCriticals(rules: RuleResult[]): string[] {
  return rules.filter((r) => r.state === 'CRITICAL' && !NON_ABORTING_RULES.has(r.id)).map((r) => r.id);
}

export class DemoCapacityRun {
  private record: CapacityTestRecord;
  private lastAt: number | null = null;
  private lastSimS: number | null = null;
  private lastI: number | null = null;
  private lastV: number | null = null;
  private startSimS: number | null = null;
  private tempSum = 0;
  private tempN = 0;

  constructor(
    private readonly hw: HardwareConfig,
    snapshot: TelemetrySnapshot,
    rules: RuleResult[],
    nowMs: number,
    referenceCapacityAh: number = hw.pack.capacityAh,
    timeAcceleration: number | null = null
  ) {
    if (snapshot.mode !== 'DEMO' || !snapshot.sim) {
      throw new CapacityTestRefused('The dashboard runs capacity tests itself only in DEMO mode.');
    }
    if (snapshot.provenance === 'UNAVAILABLE' || snapshot.stale) {
      throw new CapacityTestRefused('No live telemetry: the test needs a working link.');
    }
    const blocking = blockingCriticals(rules);
    if (blocking.length) {
      throw new CapacityTestRefused(`Critical alert active (${blocking.join(', ')}): clear it first.`);
    }
    this.record = {
      testId: `CAP-SIM-${new Date(nowMs).toISOString().replace(/[-:]/g, '').slice(0, 15)}`,
      status: 'RUNNING',
      startedAt: nowMs,
      endedAt: null,
      stopReason: null,
      startVoltage: snapshot.packVoltage.value,
      endVoltage: snapshot.packVoltage.value,
      minCellVoltage: null,
      ahIntegrated: 0,
      whIntegrated: 0,
      durationS: 0,
      meanTempC: null,
      sampleCount: 0,
      referenceCapacityAh,
      sohPct: null,
      provenance: 'SIMULATED',
      loadCommanded: true,
      timeAcceleration,
      curve: [],
      cyclesAtStart: null,
      bmsCyclesAtStart: snapshot.bms.cycleCount.value,
      startSocPct: snapshot.soc.value,
    };
  }

  get current(): CapacityTestRecord {
    return { ...this.record, curve: this.record.curve };
  }

  get running(): boolean {
    return this.record.status === 'RUNNING';
  }

  /** Feeds one simulator snapshot. Returns the record (status changes when the test ends). */
  onSnapshot(s: TelemetrySnapshot, rules: RuleResult[]): CapacityTestRecord {
    if (!this.running) return this.current;
    if (s.provenance === 'UNAVAILABLE' || !s.sim || s.at === null) return this.current;
    const r = this.record;
    const simS = s.sim.simTimeSec;
    const i = s.packCurrent.value;
    const v = s.packVoltage.value;
    if (this.startSimS === null) this.startSimS = simS;

    if (
      this.lastAt !== null &&
      this.lastSimS !== null &&
      s.at - this.lastAt <= MAX_FRAME_GAP_MS &&
      isValidNumber(i) &&
      isValidNumber(this.lastI)
    ) {
      const dt = simS - this.lastSimS;
      if (dt > 0) {
        // canonical current (+ = charge): only the discharge part counts, as a positive magnitude
        r.ahIntegrated += splitTrapezoidAh(this.lastI, i, dt)[1];
        if (isValidNumber(v) && isValidNumber(this.lastV)) {
          r.whIntegrated += splitTrapezoidAh(this.lastV * this.lastI, v * i, dt)[1];
        }
      }
    }
    this.lastAt = s.at;
    this.lastSimS = simS;
    if (isValidNumber(i)) this.lastI = i;
    if (isValidNumber(v)) {
      this.lastV = v;
      r.endVoltage = v;
      if (r.startVoltage === null) r.startVoltage = v;
      if (r.curve.length < MAX_CURVE_POINTS) r.curve.push({ ah: r.ahIntegrated, v });
    }
    r.durationS = simS - this.startSimS;
    r.sampleCount += 1;

    const groups = s.groupVoltages.map((g) => g.value);
    const lowest = groups.every(isValidNumber) ? safeMin(groups) : null;
    if (lowest !== null) r.minCellVoltage = r.minCellVoltage === null ? lowest : Math.min(r.minCellVoltage, lowest);
    const cellTemps = this.hw.probes.map((p, k) => (isPackProbe(p) ? s.temperatures[k]?.value ?? null : null));
    const meanCell = safeMean(cellTemps);
    if (meanCell !== null) {
      this.tempSum += meanCell;
      this.tempN += 1;
      r.meanTempC = this.tempSum / this.tempN;
    }

    const blocking = blockingCriticals(rules);
    if (blocking.length) return this.finish('ABORTED', `Critical alert: ${blocking.join(', ')}`, s.at);
    const packCut = this.hw.pack.cutoffVoltageV;
    const cellCut = this.hw.pack.cellCutoffVoltageV;
    if (isValidNumber(v) && v <= packCut) {
      return this.finish('COMPLETED', `Cut-off reached (pack ${v.toFixed(2)} V <= ${packCut.toFixed(1)} V)`, s.at);
    }
    if (lowest !== null && lowest <= cellCut) {
      return this.finish('COMPLETED', `Cut-off reached (lowest cell ${lowest.toFixed(3)} V <= ${cellCut.toFixed(2)} V)`, s.at);
    }
    if (s.sim.phase === 'DISCHARGE_CUTOFF') {
      return this.finish('COMPLETED', 'Cut-off reached (the BMS opened the discharge path)', s.at);
    }
    return this.current;
  }

  abort(reason: string, nowMs: number): CapacityTestRecord {
    return this.running ? this.finish('ABORTED', reason, nowMs) : this.current;
  }

  private finish(status: CapacityTestStatus, reason: string, atMs: number): CapacityTestRecord {
    const r = this.record;
    r.status = status;
    r.stopReason = reason;
    r.endedAt = atMs;
    const startedFull = r.startSocPct === null || r.startSocPct >= FULL_SOC_PCT;
    r.sohPct = status === 'COMPLETED' && startedFull && r.referenceCapacityAh > 0 ? (r.ahIntegrated / r.referenceCapacityAh) * 100 : null;
    if (status === 'COMPLETED' && !startedFull) {
      r.stopReason = `${reason} · started at ${r.startSocPct?.toFixed(0)} % SoC, so this is not the full capacity and no SoH is taken`;
    }
    return this.current;
  }
}

/** Maps a backend capacity-test summary (snake_case) to the dashboard record. */
export function parseBackendCapacityTest(data: unknown): CapacityTestRecord | null {
  if (!data || typeof data !== 'object') return null;
  const d = data as Record<string, unknown>;
  const num = (v: unknown): number | null => (isValidNumber(v) ? v : null);
  const ms = (v: unknown): number | null => (typeof v === 'string' && Number.isFinite(Date.parse(v)) ? Date.parse(v) : null);
  const status = d.status === 'RUNNING' || d.status === 'COMPLETED' || d.status === 'ABORTED' ? d.status : null;
  const startedAt = ms(d.started_at);
  if (typeof d.test_id !== 'string' || !status || startedAt === null) return null;
  const curve = Array.isArray(d.curve)
    ? (d.curve as unknown[]).flatMap((p) => {
        const pt = p as Record<string, unknown>;
        return isValidNumber(pt?.ah) && isValidNumber(pt?.v) ? [{ ah: pt.ah, v: pt.v }] : [];
      })
    : [];
  return {
    testId: d.test_id,
    status,
    startedAt,
    endedAt: ms(d.ended_at),
    stopReason: typeof d.stop_reason === 'string' ? d.stop_reason : null,
    startVoltage: num(d.start_voltage),
    endVoltage: num(d.end_voltage),
    minCellVoltage: num(d.min_cell_voltage),
    ahIntegrated: num(d.ah_integrated) ?? 0,
    whIntegrated: num(d.wh_integrated) ?? 0,
    durationS: num(d.duration_s) ?? 0,
    meanTempC: num(d.mean_temp_c),
    sampleCount: num(d.sample_count) ?? 0,
    referenceCapacityAh: num(d.reference_capacity_ah) ?? 0,
    sohPct: status === 'COMPLETED' ? num(d.soh_pct) : null,
    provenance: d.data_source === 'SIMULATION' ? 'SIMULATED' : 'MEASURED',
    loadCommanded: d.load_commanded === true,
    timeAcceleration: null,
    curve,
    cyclesAtStart: num(d.cycles_at_start),
    bmsCyclesAtStart: num(d.bms_cycles_at_start),
    startSocPct: num(d.start_soc_pct),
  };
}

/** The cycle coordinate of a test on the capacity trend: equivalent full cycles, else the DALY counter. */
export function testCycle(r: CapacityTestRecord): number | null {
  return r.cyclesAtStart ?? r.bmsCyclesAtStart;
}
