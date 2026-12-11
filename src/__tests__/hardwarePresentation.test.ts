import { describe, expect, it } from 'vitest';
import { NO_MODEL, parseMlStatus } from '../health/model';
import { summarise } from '../health/summary';
import { buildSignalPath } from '../system/signalPath';
import { buildUnavailableSnapshot } from '../services/snapshotBuilders';
import { hw, T0 } from './helpers';

const SAMPLE_REF_RESPONSE = {
  deployed: true,
  status: 'DEPLOYED',
  card: {
    name: 'BattVision SoH/RUL',
    version: '2.0.0',
    algorithm: 'Random Forest / GBR',
    training_datasets: ['Severson et al. 2019'],
    target: 'SoH & RUL',
    held_out: { cells: 25, mae: 1.29, rmse: 1.9, r2: 0.81, unit: '%' },
    deployed_at: '2026-12-07T00:00:00Z',
    errors: {
      soh: { unit: '%', held_out_cells: 25, held_out_mae: 1.29, cv_mae: 1.21 },
      rul: { unit: 'cycles', held_out_cells: 25, held_out_mae: 242, cv_mae: 220 },
    },
  },
  soh_pct: 95.12,
  soh_pct_model: 95.81,
  calibrated: true,
  rul_cycles: 433,
  stage: '20+',
  confidence: 'normal',
  soh_mae_band_pct: 1.29,
  rul_mae_band_cycles: 242,
  observations_used: 250,
  prediction_source: 'REFERENCE_DATASET',
  is_reference_fallback: true,
  hardware_presentation_mode: true,
  calibration: {
    status: 'ON',
    note: 'Reference demo calibration on 3 labels',
    needs_labels: 2,
    labels_available: 3,
    fit: {
      version: 1,
      fitted_at: '2026-12-07T00:00:00Z',
      kind: 'offset',
      offset_pp: -0.6826,
      scale: 1,
      n_labels: 3,
      mae_uncorrected_pp: 1.14,
      mae_loo_pp: 0.81,
    },
  },
  reference_demo: {
    cell_id: '2018-04-12_c41',
    dataset: 'Severson et al. 2019 (held-out test cell)',
    nominal_ah: 1.1,
    cycle_life: 786,
    current_cycle: 250,
    observations_count: 250,
    actual: { soh_pct: 95.41, rul_cycles: 536, capacity_ah: 1.0495 },
    prediction: {
      soh_pct: 95.12,
      soh_pct_model: 95.81,
      rul_cycles: 433,
      model_version: '2.0.0',
      stage: '20+',
      confidence: 'normal',
      soh_mae_band_pct: 1.29,
      rul_mae_band_cycles: 242,
    },
    features: {
      cycle: 250,
      ir_ohm: 0.0183,
      ir_mohm: 18.3,
      ir_rel: 1.001,
      ir_slope: 0.0001,
      tavg_c: 34.5,
      tmax_c: 38.0,
      window_len: 20,
      soh_est: 95.12,
      soh_est_slope: -0.02,
    },
    calibration_labels: [
      { cycle: 50, capacity_ah: 1.055, measured_soh_pct: 95.89, model_soh_pct: 97.68, calibrated_soh_pct: 97.0 },
    ],
    observations: [
      {
        cycle: 250,
        ir_ohm: 0.0183,
        ir_mohm: 18.3,
        tavg_c: 34.5,
        tmax_c: 38.0,
        measured_soh_pct: 95.41,
        predicted_soh_pct: 95.81,
        calibrated_soh_pct: 95.12,
        predicted_rul_cycles: 433,
        actual_rul_cycles: 536,
        calibration_label: true,
      },
    ],
    timeline: [
      { cycle: 1, actual_soh_pct: 95.4, predicted_soh_pct: 97.6, calibrated_soh_pct: 96.9, predicted_rul_cycles: 660, actual_rul_cycles: 785 },
      { cycle: 250, actual_soh_pct: 95.41, predicted_soh_pct: 95.81, calibrated_soh_pct: 95.12, predicted_rul_cycles: 433, actual_rul_cycles: 536 },
    ],
    note: 'Reference prediction only',
  },
};

describe('hardware presentation reference fallback (frontend)', () => {
  it('parses reference fallback status, summary, and signal path consistently', () => {
    const model = parseMlStatus(SAMPLE_REF_RESPONSE);
    expect(model.isReferenceFallback).toBe(true);
    expect(model.hardwarePresentationMode).toBe(true);
    expect(model.predictionSource).toBe('REFERENCE_DATASET');
    expect(model.sohPct).toBeCloseTo(95.12, 2);
    expect(model.rulCycles).toBe(433);
    expect(model.referenceDemo?.cellId).toBe('2018-04-12_c41');

    const summary = summarise([], 'HARDWARE', model, null);
    expect(summary.isReferenceFallback).toBe(true);
    expect(summary.basis).toBe('MODEL');
    expect(summary.soh.value).toBeCloseTo(95.12, 2);
    expect(summary.soh.source).toContain('Reference demo');
    expect(summary.rul.value).toBe(433);
    expect(summary.rul.source).toContain('Reference demo');
    expect(summary.measured).toBeNull();

    const snapshot = buildUnavailableSnapshot('HARDWARE', hw, 'ok', { backend: 'UP', stream: 'UP', bms: 'UP' });
    const sig = buildSignalPath({
      mode: 'HARDWARE',
      hw,
      snapshot,
      nowMs: T0,
      framesPerS: 1,
      socketStatus: 'OPEN',
      backendHealth: { reachable: true, databaseConnected: true } as never,
      backendLink: null,
      system: null,
      systemAt: null,
      model,
    });
    expect(sig.nodes.model.status).toBe('reference demo (deployed)');
    expect(sig.nodes.model.state).toBe('ok');
  });

  it('defaults presentation flags to false when absent', () => {
    expect(NO_MODEL.isReferenceFallback).toBe(false);
    expect(NO_MODEL.hardwarePresentationMode).toBe(false);
    expect(NO_MODEL.referenceDemo).toBeNull();
  });
});

describe('reference presentation coverage (frontend)', () => {
  const withExtras = {
    ...SAMPLE_REF_RESPONSE,
    reference_demo: {
      ...SAMPLE_REF_RESPONSE.reference_demo,
      cycle_unit: 'Laboratory charge-discharge cycles of the reference cell (not the pack’s equivalent full cycles).',
      timeline: [
        { cycle: 1, actual_soh_pct: 95.4, predicted_soh_pct: 97.6, calibrated_soh_pct: 96.9, predicted_rul_cycles: 660, actual_rul_cycles: 785, capacity_ah: 1.0492, ir_mohm: 18.55, tavg_c: 32.1, tmax_c: 36.5 },
        { cycle: 250, actual_soh_pct: 95.41, predicted_soh_pct: 95.81, calibrated_soh_pct: 95.12, predicted_rul_cycles: 433, actual_rul_cycles: 536, capacity_ah: 1.0495, ir_mohm: 18.31, tavg_c: 33.0, tmax_c: 38.3 },
      ],
      wear: { capacity_now_ah: 1.0495, capacity_below_nominal_pct: 4.59, ir_initial_mohm: 18.55, ir_now_mohm: 18.31, ir_rise_pct: -0.56, tmax_now_c: 38.34 },
      validation: { checkpoints: [50, 150, 250], n_labels: 3, kind: 'offset', enabled: true, decision: 'ON', mae_uncorrected_pp: 1.14, mae_loo_pp: 0.81 },
      unavailable: { voltage_sag: 'Not in the reference trace', bogus: 42 },
    },
  };

  it('parses wear, validation, per-cycle capacity/IR and explicit unavailable reasons', () => {
    const demo = parseMlStatus(withExtras).referenceDemo!;
    expect(demo.cycleUnit).toMatch(/not the pack/);
    expect(demo.timeline.map((p) => p.capacityAh)).toEqual([1.0492, 1.0495]);
    expect(demo.timeline[1].irMohm).toBe(18.31);
    expect(demo.wear?.capacityBelowNominalPct).toBe(4.59);
    expect(demo.wear?.irRisePct).toBe(-0.56);
    expect(demo.validation?.checkpoints).toEqual([50, 150, 250]);
    expect(demo.validation?.maeLooPp).toBe(0.81);
    // Only string reasons survive: a metric is either measured or honestly unavailable.
    expect(demo.unavailable).toEqual({ voltage_sag: 'Not in the reference trace' });
  });

  it('missing reference extras give nulls, never invented values', () => {
    const demo = parseMlStatus(SAMPLE_REF_RESPONSE).referenceDemo!;
    expect(demo.wear).toBeNull();
    expect(demo.validation).toBeNull();
    expect(demo.unavailable).toEqual({});
    expect(demo.timeline[0].capacityAh).toBeNull();
  });

  it('a non-presentation status carries no reference demo even if the body has one', () => {
    const m = parseMlStatus({ ...withExtras, is_reference_fallback: false, prediction_source: 'PACK_MODEL' });
    expect(m.isReferenceFallback).toBe(false);
    expect(m.referenceDemo).toBeNull();
  });
});
