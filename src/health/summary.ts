/**
 * The one SoH / RUL decision, shared by the Overview and the Health page:
 *   HARDWARE  1. OUR pack's model estimate (from its cycle observations, from the first one),
 *                with its stage, confidence tier and MAE band;
 *             2. otherwise the latest measured capacity (a capacity label: manual or load-bank
 *                test, or full charge -> cut-off), else the latest measured capacity test;
 *             3. otherwise unavailable with the reason.
 *             A measured capacity is always shown separately as well (`measured`).
 *   DEMO      the latest simulated capacity test, labelled simulated (no model in DEMO).
 * RUL only ever comes from a model; when the model gives a projection, the RUL is read off it.
 */
import { useEffect, useMemo } from 'react';
import { formatTimeShort, isValidNumber } from '../lib/format';
import { fetchMlStatus } from '../services/backendApiService';
import type { CapacityTestRecord } from '../services/capacityTest';
import { useCapacityStore } from '../stores/capacityStore';
import { useHealthStore } from '../stores/healthStore';
import { BUNDLED_HARDWARE } from '../config/hardware';
import { useMetaStore } from '../stores/metaStore';
import { measurement, unavailable, type Measurement } from '../types/measurement';
import { NO_ERRORS, NO_MODEL, parseMlStatus, projectionEol, type EolEstimate, type ModelErrors, type ModelInfo } from './model';
import { LABEL_KIND_TEXT, usePackUsage, type PackUsage } from './usage';

const MODEL_REFRESH_MS = 60_000;

/** Keeps the model status fresh while a page that shows it is mounted. */
export function useModelInfo(): ModelInfo {
  const mode = useMetaStore((s) => s.mode);
  const reachable = useMetaStore((s) => !!s.backendHealth?.reachable);
  const model = useHealthStore((s) => s.model);
  const key = mode === 'DEMO' ? 'DEMO' : reachable ? 'HARDWARE' : 'OFFLINE';
  useEffect(() => {
    const store = useHealthStore.getState();
    if (key === 'DEMO') {
      // DEMO simulates the build: without load switching it cannot run a capacity test either.
      const note = BUNDLED_HARDWARE.loadBank.fitted
        ? 'DEMO runs without a model: SoH comes only from a simulated capacity test.'
        : 'DEMO runs without a model, and this build cannot run a capacity test (no load switching), so SoH stays empty.';
      store.setModel({ ...NO_MODEL, status: 'NOT_DEPLOYED', note }, key);
      return;
    }
    if (key === 'OFFLINE') {
      store.setModel({ ...NO_MODEL, note: 'Model status unknown without the backend.' }, key);
      return;
    }
    let cancelled = false;
    const load = () =>
      void fetchMlStatus().then((body) => {
        if (!cancelled) useHealthStore.getState().setModel(body ? parseMlStatus(body) : { ...NO_MODEL, note: 'The backend did not answer /api/v1/ml/status.' }, key);
      });
    if (store.modelFor !== key || Date.now() - store.modelFetchedAt > MODEL_REFRESH_MS) load();
    const timer = setInterval(load, MODEL_REFRESH_MS);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [key]);
  return model;
}

export type SohBasis = 'TEST' | 'MODEL' | 'REPLAY' | 'NONE';

/** A measured SoH of this pack, shown beside the model estimate. */
export interface MeasuredSoh {
  soh: Measurement;
  capacityAh: number;
  /** "Manual capacity test · 3 Dec · 17.62 Ah of 18 Ah" */
  text: string;
}

export interface HealthSummary {
  soh: Measurement;
  /** The latest measured SoH (capacity label or test), or null. */
  measured: MeasuredSoh | null;
  rul: Measurement;
  basis: SohBasis;
  /** The capacity test behind the SoH, when basis is TEST. */
  test: CapacityTestRecord | null;
  /** RUL band and EoL crossing from the model's projection, when there is one. */
  eol: EolEstimate | null;
  model: ModelInfo;
  /** The model's stated errors, shown wherever a model SoH or RUL is shown. */
  errors: ModelErrors;
  /** True when BV_HARDWARE_PRESENTATION=1 provides held-out reference model inference. */
  isReferenceFallback?: boolean;
}

/** Tests that may set the SoH in this mode: completed, with a SoH, and of the right kind. */
export function sohTests(history: CapacityTestRecord[], mode: 'DEMO' | 'HARDWARE'): CapacityTestRecord[] {
  return history.filter((t) => t.status === 'COMPLETED' && isValidNumber(t.sohPct) && (mode === 'DEMO' ? t.provenance === 'SIMULATED' : t.provenance === 'MEASURED'));
}

const shortDate = (ms: number) => new Date(ms).toLocaleDateString(undefined, { day: 'numeric', month: 'short' });

function measuredFrom(usage: PackUsage | null, latest: CapacityTestRecord | null): MeasuredSoh | null {
  const label = usage?.labels.latest ?? null;
  if (label && isValidNumber(label.sohPct)) {
    return {
      soh: measurement(label.sohPct, 'MEASURED', `${LABEL_KIND_TEXT[label.kind]} · ${shortDate(label.at)} ${formatTimeShort(label.at)}`, label.at),
      capacityAh: label.capacityAh,
      text: `${LABEL_KIND_TEXT[label.kind]} · ${shortDate(label.at)} · ${label.capacityAh.toFixed(2)} Ah of ${label.referenceCapacityAh} Ah`,
    };
  }
  if (latest && isValidNumber(latest.sohPct)) {
    const when = latest.endedAt ?? latest.startedAt;
    return {
      soh: measurement(latest.sohPct, latest.provenance === 'SIMULATED' ? 'SIMULATED' : 'MEASURED', `Capacity test ${latest.testId} · ${shortDate(when)} ${formatTimeShort(when)} · ${latest.ahIntegrated.toFixed(2)} Ah of ${latest.referenceCapacityAh} Ah`, when),
      capacityAh: latest.ahIntegrated,
      text: `Capacity test ${latest.testId} · ${shortDate(when)} · ${latest.ahIntegrated.toFixed(2)} Ah of ${latest.referenceCapacityAh} Ah`,
    };
  }
  return null;
}

export function summarise(history: CapacityTestRecord[], mode: 'DEMO' | 'HARDWARE', model: ModelInfo, usage: PackUsage | null = null): HealthSummary {
  const latest = sohTests(history, mode).sort((a, b) => (b.endedAt ?? b.startedAt) - (a.endedAt ?? a.startedAt))[0] ?? null;
  const eol = model.projection ? projectionEol(model.projection) : null;
  const modelName = model.card ? `${model.card.name} ${model.card.version}` : 'the model';
  const rulValue = eol ? eol.rul : model.rulCycles;
  const errors = model.card?.errors ?? NO_ERRORS;
  const isRef = mode === 'HARDWARE' && model.isReferenceFallback;
  const refTag = model.referenceDemo ? `Reference demo · cell ${model.referenceDemo.cellId}` : 'Reference demo · Severson held-out cell';
  const rul: Measurement =
    isValidNumber(rulValue)
      ? measurement(rulValue, 'ESTIMATED', isRef ? `${refTag} · projected by ${modelName} to SoH 80 %` : `Projected by ${modelName} to SoH 80 %`, Date.now())
      : unavailable(model.status === 'DEPLOYED' ? `${modelName} gives no RUL yet` : model.status === 'UNKNOWN' ? 'Model status unknown' : 'Model not deployed');
  const measured = measuredFrom(mode === 'HARDWARE' ? usage : null, latest);
  // Our pack's estimate comes first (HARDWARE); DEMO has no model, so its estimate is never set.
  if (mode === 'HARDWARE' && isValidNumber(model.sohPct)) {
    const src = isRef ? `${refTag} · estimated by ${modelName}` : `Estimated by ${modelName} from this pack's cycle observations`;
    return { soh: measurement(model.sohPct, 'ESTIMATED', src, Date.now()), measured, rul, basis: 'MODEL', test: null, eol, model, errors, isReferenceFallback: isRef };
  }
  if (measured) {
    const test = latest && measured.soh.at === (latest.endedAt ?? latest.startedAt) ? latest : null;
    return { soh: measured.soh, measured, rul, basis: 'TEST', test, eol, model, errors, isReferenceFallback: false };
  }
  if (isValidNumber(model.sohPct)) {
    return { soh: measurement(model.sohPct, 'ESTIMATED', `Estimated by ${modelName}`, Date.now()), measured, rul, basis: 'MODEL', test: null, eol, model, errors, isReferenceFallback: false };
  }
  const why =
    model.status === 'UNKNOWN' ? 'No backend: tests and model unknown'
      : model.status === 'DEPLOYED' ? `${modelName} gives no SoH yet · no measured capacity yet`
        : 'Model not deployed · no measured capacity yet';
  return { soh: unavailable(why), measured, rul, basis: 'NONE', test: null, eol, model, errors, isReferenceFallback: false };
}

export function useHealthSummary(): HealthSummary {
  const mode = useMetaStore((s) => s.mode);
  const history = useCapacityStore((s) => s.history);
  const model = useModelInfo();
  const usage = usePackUsage();
  return useMemo(() => summarise(history, mode, model, usage), [history, mode, model, usage]);
}
