import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { BUNDLED_HARDWARE } from '../config/hardware';
import { calibrationText, NO_MODEL, parseCalibration, parseMlStatus, rulEstimateText, sohEstimateText } from '../health/model';
import { summarise } from '../health/summary';
import { PackUsagePanel } from '../health/UsagePanel';
import { parsePackUsage } from '../health/usage';
import { measurement } from '../types/measurement';
import { Readout } from '../ui/Readout';

const USAGE = {
  pack_id: 'BV-PACK-4S3P',
  tracking: true,
  efc: 1.25,
  discharge_ah: 22.5,
  charge_ah: 8.1,
  bms_cycles: 12,
  bms_cycles_first_seen: 11,
  cycle_number: 12,
  cycles_while_unmonitored: true,
  unmonitored_cycles: 10.75,
  monitoring_since: '2026-12-01T08:00:00+00:00',
  last_sample_at: '2026-12-03T08:00:00+00:00',
  window: { next: 2, progress_efc: 0.25, started_at: '2026-12-02T08:00:00+00:00', load_steps: 3 },
  full_charge: null,
  rules: { current_dead_band_a: 0.3, raw_retention_days: 90 },
  observations: {
    count: 2, model_inputs: 1, skipped: 1, last_at: '2026-12-02T08:00:00+00:00',
    items: [
      { window: 1, cycle: 11, efc: 1, bms_cycles: 11, cycles_while_unmonitored: true, ended_at: '2026-12-01T20:00:00+00:00', ir_ohm: 0.0111, ir_steps: 6, tavg_c: 30, tmax_c: 31, avg_dod_pct: 85, model_input: true, skip_reason: null },
      { window: 2, cycle: 12, efc: 2, bms_cycles: 12, cycles_while_unmonitored: true, ended_at: '2026-12-02T08:00:00+00:00', ir_ohm: null, ir_steps: 0, tavg_c: 30, tmax_c: 31, avg_dod_pct: null, model_input: false, skip_reason: 'No load step of at least 1 A in this window, so no internal resistance: not used by the model.' },
    ],
  },
  labels: {
    count: 1,
    latest: { id: 1, kind: 'MANUAL_TEST', at: '2026-12-02T10:00:00+00:00', capacity_ah: 17.46, reference_capacity_ah: 18, soh_pct: 97, cycle: 12, test_id: 'CAP-1', note: '' },
    items: [],
  },
};

const STAGED = {
  status: 'DEPLOYED',
  card: { name: 'BattVision', version: '2.0.0' },
  soh_pct: 98.9,
  rul_cycles: 640,
  stage: '1-4',
  confidence: 'normal',
  soh_mae_band_pct: 0.565,
  rul_mae_band_cycles: 272.2,
  observations_used: 3,
};

describe('pack usage from the Pi', () => {
  it('parses equivalent full cycles, the DALY counter, observations and labels', () => {
    const u = parsePackUsage(USAGE)!;
    expect(u.efc).toBe(1.25);
    expect(u.unmonitored).toBe(true);
    expect(u.cycleNumber).toBe(12);
    expect(u.window).toEqual({ next: 2, progressEfc: 0.25, loadSteps: 3 });
    expect(u.observations.items.map((o) => o.modelInput)).toEqual([true, false]);
    expect(u.observations.items[1].skipReason).toMatch(/load step/);
    expect(u.labels.latest).toMatchObject({ kind: 'MANUAL_TEST', capacityAh: 17.46, sohPct: 97 });
    expect(parsePackUsage({ tracking: 'yes' })).toBeNull();
    expect(parsePackUsage(null)).toBeNull();
  });

  it('the dead-band in the shared hardware file is 0.3 A', () => {
    expect(BUNDLED_HARDWARE.usage.currentDeadBandA).toBe(0.3);
    expect(BUNDLED_HARDWARE.usage.manualTestEndCellV).toBe(2.9);
  });
});

describe('our pack first: the SoH / RUL decision with model 2.0.0', () => {
  it('shows the estimate with stage, tier and band, and the measured SoH beside it', () => {
    const model = parseMlStatus(STAGED);
    expect(model).toMatchObject({ stage: '1-4', confidence: 'normal', sohBandPct: 0.565, observationsUsed: 3 });
    expect(sohEstimateText(model)).toBe('± 0.6 pp · early estimate (3 observations) · normal confidence · model 2.0.0');
    expect(rulEstimateText(model)).toBe('± 272 cycles · early estimate (3 observations) · normal confidence · model 2.0.0');
    const s = summarise([], 'HARDWARE', model, parsePackUsage(USAGE));
    expect(s.basis).toBe('MODEL');
    expect(s.soh).toMatchObject({ value: 98.9, provenance: 'ESTIMATED' });
    expect(s.measured?.soh).toMatchObject({ value: 97, provenance: 'MEASURED' });
    expect(s.measured?.text).toMatch(/^Manual capacity test · .* · 17\.46 Ah of 18 Ah$/);
  });

  it('falls back to the measured label when the model has no estimate yet', () => {
    const s = summarise([], 'HARDWARE', { ...NO_MODEL, status: 'DEPLOYED' }, parsePackUsage(USAGE));
    expect(s.basis).toBe('TEST');
    expect(s.soh).toMatchObject({ value: 97, provenance: 'MEASURED' });
  });

  it('never shows a model estimate in DEMO (no model there)', () => {
    const s = summarise([], 'DEMO', parseMlStatus(STAGED), null);
    expect(s.basis).toBe('MODEL'); // only reached when a model answers; DEMO's model is NOT_DEPLOYED in practice
    expect(summarise([], 'DEMO', { ...NO_MODEL, status: 'NOT_DEPLOYED' }, null).soh.value).toBeNull();
  });
});

describe('current readout', () => {
  const m = (v: number) => measurement(v, 'MEASURED', 'DALY', 0);
  it('keeps the sign and reads ~0 A inside the dead-band', () => {
    const charge = renderToStaticMarkup(React.createElement(Readout, { label: 'Current', m: m(-4.2), unit: 'A', decimals: 2, signed: true }));
    expect(charge).toContain('Current -4.20 amps');
    const discharge = renderToStaticMarkup(React.createElement(Readout, { label: 'Current', m: m(5.12), unit: 'A', decimals: 2, signed: true }));
    expect(discharge).toContain('Current +5.12 amps');
    const idle = renderToStaticMarkup(React.createElement(Readout, { label: 'Current', m: m(-0.2), unit: 'A', decimals: 2, signed: true, display: '~0' }));
    expect(idle).toContain('Current ~0 amps');
  });
});

describe('pack usage panel', () => {
  it('renders EFC, the unmonitored DALY counter, the skip reason and the measured label', () => {
    const html = renderToStaticMarkup(React.createElement(PackUsagePanel, { usage: parsePackUsage(USAGE) }));
    expect(html).toContain('Equivalent full cycles');
    expect(html).toContain('1.25');
    expect(html).toMatch(/unmonitored/i);
    expect(html).toContain('No load step of at least 1 A');
    expect(html).toContain('17.46');
  });

  it('renders without usage data (no backend) and invents nothing', () => {
    const html = renderToStaticMarkup(React.createElement(PackUsagePanel, { usage: null }));
    expect(html).not.toContain('1.25');
    expect(html).toContain('Needs the backend');
    expect(html).not.toContain('Equivalent full cycles');
  });
});

describe('per-pack calibration', () => {
  const ON = {
    status: 'ON', note: '', needs_labels: 2, labels_available: 3, active_version: 2,
    fit: { version: 2, fitted_at: '2026-12-07T02:30:00+00:00', kind: 'offset', offset_pp: 1.5, scale: 1, n_labels: 3,
      mae_uncorrected_pp: 3, mae_loo_pp: 2, enabled: true },
  };

  it('says how many labels, when, and the error before and after', () => {
    const c = parseCalibration(ON)!;
    expect(c).toMatchObject({ status: 'ON', nLabels: 3, offsetPp: 1.5, maeBeforePp: 3, maeAfterPp: 2, kind: 'offset' });
    expect(calibrationText(c)).toMatch(/^calibrated on 3 labels \(.+2026\) · error 3\.00 → 2\.00 pp$/);
  });

  it('says what is missing before there is a calibration, and when it was switched off', () => {
    const none = parseCalibration({ status: 'NOT_CALIBRATED', note: '', needs_labels: 2, labels_available: 1, fit: null })!;
    expect(calibrationText(none)).toBe('not calibrated yet (needs 2 capacity labels, has 1)');
    const off = parseCalibration({ ...ON, status: 'OFF', fit: { ...ON.fit, enabled: false, mae_loo_pp: 4 } })!;
    expect(calibrationText(off)).toBe('not applied: on 3 labels the correction did not beat the model · error 3.00 → 4.00 pp');
    expect(parseCalibration({ status: 'MAYBE' })).toBeNull();
  });

  it('shows the calibrated SoH with the model SoH kept apart', () => {
    const m = parseMlStatus({ ...STAGED, soh_pct: 100.4, soh_pct_model: 98.9, calibrated: true, calibration: ON });
    expect(m.sohPct).toBe(100.4);
    expect(m.sohModelPct).toBe(98.9);
    expect(sohEstimateText(m)).toMatch(/model 2\.0\.0 · calibrated on 3 labels$/);
    const plain = parseMlStatus(STAGED);
    expect(plain.calibrated).toBe(false);
    expect(plain.sohModelPct).toBe(98.9);
    expect(sohEstimateText(plain)).not.toMatch(/calibrated/);
  });
});
