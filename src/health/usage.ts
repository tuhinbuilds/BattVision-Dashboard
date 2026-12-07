/**
 * How this pack has been used, as the Pi integrates it (`GET /api/v1/pack/usage`):
 * equivalent full cycles (discharge Ah / nominal capacity; charging never adds), the DALY's
 * own cycle counter, one cycle observation per equivalent full cycle (the model's inputs) and
 * the measured capacity labels. Nothing here is computed in the browser.
 */
import { useEffect } from 'react';
import { isValidNumber } from '../lib/format';
import { fetchPackUsage } from '../services/backendApiService';
import { useHealthStore } from '../stores/healthStore';
import { useMetaStore } from '../stores/metaStore';

export interface CycleObservation {
  window: number;
  cycle: number;
  efc: number;
  bmsCycles: number | null;
  unmonitored: boolean;
  endedAt: number | null;
  irOhm: number | null;
  irSteps: number;
  tavgC: number | null;
  tmaxC: number | null;
  avgDodPct: number | null;
  /** Mean max − min of the series groups while the pack rested (|I| below the rest current), mV. */
  restImbalanceMv: number | null;
  /** How many resting samples that mean has (0 = the pack never rested in this window). */
  restImbalanceSamples: number;
  modelInput: boolean;
  skipReason: string | null;
}

export type CapacityLabelKind = 'MANUAL_TEST' | 'LOAD_BANK_TEST' | 'AUTO_FULL_TO_CUTOFF';

export interface CapacityLabel {
  kind: CapacityLabelKind;
  at: number;
  capacityAh: number;
  referenceCapacityAh: number;
  sohPct: number | null;
  cycle: number | null;
  endMinCellV: number | null;
  testId: string | null;
  note: string;
}

export interface PackUsage {
  tracking: boolean;
  efc: number | null;
  dischargeAh: number | null;
  bmsCycles: number | null;
  cycleNumber: number | null;
  unmonitored: boolean;
  unmonitoredCycles: number | null;
  monitoringSince: number | null;
  lastSampleAt: number | null;
  window: { next: number; progressEfc: number; loadSteps: number } | null;
  fullCharge: { at: number; ahSince: number } | null;
  observations: { count: number; modelInputs: number; skipped: number; lastAt: number | null; items: CycleObservation[] };
  labels: { count: number; latest: CapacityLabel | null; items: CapacityLabel[] };
  deadBandA: number | null;
  retentionDays: number | null;
  note: string | null;
}

const num = (v: unknown): number | null => (isValidNumber(v) ? v : null);
const ms = (v: unknown): number | null => (typeof v === 'string' && Number.isFinite(Date.parse(v)) ? Date.parse(v) : null);
const obj = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' ? (v as Record<string, unknown>) : {});

export const LABEL_KIND_TEXT: Record<CapacityLabelKind, string> = {
  MANUAL_TEST: 'Manual capacity test',
  LOAD_BANK_TEST: 'Load-bank capacity test',
  AUTO_FULL_TO_CUTOFF: 'Full charge → cut-off (automatic)',
};

function parseLabel(raw: unknown): CapacityLabel | null {
  const r = obj(raw);
  const kind = r.kind === 'MANUAL_TEST' || r.kind === 'LOAD_BANK_TEST' || r.kind === 'AUTO_FULL_TO_CUTOFF' ? r.kind : null;
  const at = ms(r.at);
  const capacityAh = num(r.capacity_ah);
  if (!kind || at === null || capacityAh === null) return null;
  return {
    kind,
    at,
    capacityAh,
    referenceCapacityAh: num(r.reference_capacity_ah) ?? 0,
    sohPct: num(r.soh_pct),
    cycle: num(r.cycle),
    endMinCellV: num(r.end_min_cell_v),
    testId: typeof r.test_id === 'string' ? r.test_id : null,
    note: typeof r.note === 'string' ? r.note : '',
  };
}

function parseObservation(raw: unknown): CycleObservation | null {
  const r = obj(raw);
  const window = num(r.window);
  const cycle = num(r.cycle);
  if (window === null || cycle === null) return null;
  return {
    window,
    cycle,
    efc: num(r.efc) ?? window,
    bmsCycles: num(r.bms_cycles),
    unmonitored: r.cycles_while_unmonitored === true,
    endedAt: ms(r.ended_at),
    irOhm: num(r.ir_ohm),
    irSteps: num(r.ir_steps) ?? 0,
    tavgC: num(r.tavg_c),
    tmaxC: num(r.tmax_c),
    avgDodPct: num(r.avg_dod_pct),
    restImbalanceMv: num(r.rest_imbalance_mv),
    restImbalanceSamples: num(r.rest_imbalance_samples) ?? 0,
    modelInput: r.model_input === true,
    skipReason: typeof r.skip_reason === 'string' ? r.skip_reason : null,
  };
}

/** `GET /api/v1/pack/usage` body -> PackUsage; null for an unknown shape. */
export function parsePackUsage(body: unknown): PackUsage | null {
  if (!body || typeof body !== 'object') return null;
  const b = body as Record<string, unknown>;
  if (typeof b.tracking !== 'boolean') return null;
  const obs = obj(b.observations);
  const labels = obj(b.labels);
  const win = obj(b.window);
  const full = obj(b.full_charge);
  const rules = obj(b.rules);
  const fullAt = ms(full.at);
  return {
    tracking: b.tracking,
    efc: num(b.efc),
    dischargeAh: num(b.discharge_ah),
    bmsCycles: num(b.bms_cycles),
    cycleNumber: num(b.cycle_number),
    unmonitored: b.cycles_while_unmonitored === true,
    unmonitoredCycles: num(b.unmonitored_cycles),
    monitoringSince: ms(b.monitoring_since),
    lastSampleAt: ms(b.last_sample_at),
    window: num(win.next) !== null ? { next: num(win.next) as number, progressEfc: num(win.progress_efc) ?? 0, loadSteps: num(win.load_steps) ?? 0 } : null,
    fullCharge: fullAt !== null ? { at: fullAt, ahSince: num(full.ah_since) ?? 0 } : null,
    observations: {
      count: num(obs.count) ?? 0,
      modelInputs: num(obs.model_inputs) ?? 0,
      skipped: num(obs.skipped) ?? 0,
      lastAt: ms(obs.last_at),
      items: Array.isArray(obs.items) ? obs.items.map(parseObservation).filter((o): o is CycleObservation => o !== null) : [],
    },
    labels: {
      count: num(labels.count) ?? 0,
      latest: parseLabel(labels.latest),
      items: Array.isArray(labels.items) ? labels.items.map(parseLabel).filter((l): l is CapacityLabel => l !== null) : [],
    },
    deadBandA: num(rules.current_dead_band_a),
    retentionDays: num(rules.raw_retention_days),
    note: typeof b.note === 'string' ? b.note : null,
  };
}

const USAGE_REFRESH_MS = 60_000;

/**
 * The pack's usage while a page that shows it is mounted. Only HARDWARE mode with the backend
 * has it; DEMO and offline give null (the reason is shown by the caller).
 */
export function usePackUsage(): PackUsage | null {
  const mode = useMetaStore((s) => s.mode);
  const reachable = useMetaStore((s) => !!s.backendHealth?.reachable);
  const usage = useHealthStore((s) => s.usage);
  const live = mode === 'HARDWARE' && reachable;
  useEffect(() => {
    if (!live) {
      useHealthStore.getState().setUsage(null);
      return;
    }
    let cancelled = false;
    const load = () =>
      void fetchPackUsage().then((body) => {
        if (!cancelled) useHealthStore.getState().setUsage(parsePackUsage(body));
      });
    load();
    const timer = setInterval(load, USAGE_REFRESH_MS);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [live]);
  return live ? usage : null;
}
