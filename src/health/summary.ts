/**
 * The one SoH / RUL decision, shared by the Overview and the Health page:
 *   1. the latest MEASURED capacity test that reached the cut-off from full
 *      (in DEMO: the latest simulated one, labelled simulated);
 *   2. otherwise the deployed model's estimate (ESTIMATED);
 *   3. otherwise unavailable with the reason.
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

export interface HealthSummary {
  soh: Measurement;
  rul: Measurement;
  basis: SohBasis;
  /** The capacity test behind the SoH, when basis is TEST. */
  test: CapacityTestRecord | null;
  /** RUL band and EoL crossing from the model's projection, when there is one. */
  eol: EolEstimate | null;
  model: ModelInfo;
  /** The model's stated errors, shown wherever a model SoH or RUL is shown. */
  errors: ModelErrors;
}

/** Tests that may set the SoH in this mode: completed, with a SoH, and of the right kind. */
export function sohTests(history: CapacityTestRecord[], mode: 'DEMO' | 'HARDWARE'): CapacityTestRecord[] {
  return history.filter((t) => t.status === 'COMPLETED' && isValidNumber(t.sohPct) && (mode === 'DEMO' ? t.provenance === 'SIMULATED' : t.provenance === 'MEASURED'));
}

export function summarise(history: CapacityTestRecord[], mode: 'DEMO' | 'HARDWARE', model: ModelInfo): HealthSummary {
  const latest = sohTests(history, mode).sort((a, b) => (b.endedAt ?? b.startedAt) - (a.endedAt ?? a.startedAt))[0] ?? null;
  const eol = model.projection ? projectionEol(model.projection) : null;
  const modelName = model.card ? `${model.card.name} ${model.card.version}` : 'the model';
  const rulValue = eol ? eol.rul : model.rulCycles;
  const rul: Measurement =
    isValidNumber(rulValue)
      ? measurement(rulValue, 'ESTIMATED', `Projected by ${modelName} to SoH 80 %`, Date.now())
      : unavailable(model.status === 'DEPLOYED' ? `${modelName} gives no RUL yet` : model.status === 'UNKNOWN' ? 'Model status unknown' : 'Model not deployed');
  if (latest && isValidNumber(latest.sohPct)) {
    const when = latest.endedAt ?? latest.startedAt;
    const date = new Date(when).toLocaleDateString(undefined, { day: 'numeric', month: 'short' });
    return {
      soh: measurement(latest.sohPct, latest.provenance === 'SIMULATED' ? 'SIMULATED' : 'MEASURED', `Capacity test ${latest.testId} · ${date} ${formatTimeShort(when)} · ${latest.ahIntegrated.toFixed(2)} Ah of ${latest.referenceCapacityAh} Ah`, when),
      rul,
      basis: 'TEST',
      test: latest,
      eol,
      model,
      errors: model.card?.errors ?? NO_ERRORS,
    };
  }
  if (isValidNumber(model.sohPct)) {
    return { soh: measurement(model.sohPct, 'ESTIMATED', `Estimated by ${modelName}`, Date.now()), rul, basis: 'MODEL', test: null, eol, model, errors: model.card?.errors ?? NO_ERRORS };
  }
  const why =
    model.status === 'UNKNOWN' ? 'No backend: tests and model unknown'
      : model.status === 'DEPLOYED' ? `${modelName} gives no SoH yet · no capacity test yet`
        : 'Model not deployed · no capacity test yet';
  return { soh: unavailable(why), rul, basis: 'NONE', test: null, eol, model, errors: model.card?.errors ?? NO_ERRORS };
}

export function useHealthSummary(): HealthSummary {
  const mode = useMetaStore((s) => s.mode);
  const history = useCapacityStore((s) => s.history);
  const model = useModelInfo();
  return useMemo(() => summarise(history, mode, model), [history, mode, model]);
}
