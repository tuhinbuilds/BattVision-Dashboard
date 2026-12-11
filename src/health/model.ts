/**
 * The SoH / RUL model as the backend reports it (`GET /api/v1/ml/status`), and the one
 * place where the RUL, its uncertainty band and the end-of-life crossing are derived.
 *
 * Audit M-8: the projection line, the band and the EoL crossing must agree. So the RUL
 * is never taken as a separate number when a projection exists: it is read off the
 * projection itself, at the same 80 % line the chart draws.
 */
import { isValidNumber } from '../lib/format';

export type ModelStatus = 'NOT_DEPLOYED' | 'ARTIFACT_MISSING' | 'DEPLOYED' | 'UNKNOWN';

/** One target's error as model_card.json states it (held-out cells, grouped cross-validation). */
export interface TargetError {
  unit: string | null;
  heldOutCells: number | null;
  heldOutMae: number;
  cvMae: number | null;
}

export interface ModelErrors {
  soh: TargetError | null;
  rul: TargetError | null;
}

export const NO_ERRORS: ModelErrors = { soh: null, rul: null };

export interface ModelCard {
  name: string;
  version: string;
  algorithm: string | null;
  datasets: string[];
  target: string | null;
  heldOut: { cells: number | null; mae: number | null; rmse: number | null; r2: number | null; unit: string | null };
  /** Epoch ms, or null. */
  deployedAt: number | null;
  errors: ModelErrors;
}

/** SoH (%) against cycles, with a lower and upper bound at each cycle. */
export interface Projection {
  cycles: number[];
  mean: number[];
  lo: number[];
  hi: number[];
}

/** Stage of history behind an estimate (model 2.0.0): 1-4, 5-19 or 20+ observations. */
export type ModelStage = '1-4' | '5-19' | '20+';

export type PredictionSource = 'PACK_MODEL' | 'REFERENCE_DATASET';

export interface ReferenceDemoPoint {
  cycle: number;
  /** Dataset per-cycle measurements of the reference cell (null on an older backend). */
  capacityAh: number | null;
  irMohm: number | null;
  tavgC: number | null;
  tmaxC: number | null;
  actualSohPct: number;
  predictedSohPct: number;
  calibratedSohPct: number;
  predictedRulCycles: number;
  actualRulCycles: number;
}

export interface ReferenceObservation {
  cycle: number;
  irOhm: number;
  irMohm: number;
  tavgC: number;
  tmaxC: number;
  measuredSohPct: number;
  predictedSohPct: number;
  calibratedSohPct: number;
  predictedRulCycles: number;
  actualRulCycles: number;
  calibrationLabel: boolean;
}

export interface ReferenceCalibrationLabel {
  cycle: number;
  capacityAh: number;
  measuredSohPct: number;
  modelSohPct: number;
  calibratedSohPct: number;
}

export interface ReferenceFeatureVector {
  cycle: number;
  irOhm: number;
  irMohm: number;
  irRel: number;
  irSlope: number;
  tavgC: number;
  tmaxC: number;
  windowLen: number;
  sohEst: number;
  sohEstSlope: number;
}

export interface ReferenceDemo {
  cellId: string;
  dataset: string;
  nominalAh: number;
  cycleLife: number;
  currentCycle: number;
  observationsCount: number;
  actual: { sohPct: number; rulCycles: number; capacityAh: number };
  prediction: {
    sohPct: number;
    sohPctModel: number;
    rulCycles: number;
    modelVersion: string;
    stage: string | null;
    confidence: string | null;
    sohMaeBandPct: number | null;
    rulMaeBandCycles: number | null;
  };
  features: ReferenceFeatureVector | null;
  calibrationLabels: ReferenceCalibrationLabel[];
  observations: ReferenceObservation[];
  timeline: ReferenceDemoPoint[];
  cycleUnit: string | null;
  capacityMeasurementsNote: string | null;
  wear: ReferenceWear | null;
  validation: ReferenceValidation | null;
  /** Metric -> why the reference cannot support it (shown as unavailable, never invented). */
  unavailable: Record<string, string>;
  note: string;
}

export interface ReferenceWear {
  capacityInitialAh: number | null;
  capacityNowAh: number | null;
  capacityBelowNominalPct: number | null;
  capacityChangeSinceFirstPct: number | null;
  irInitialMohm: number | null;
  irNowMohm: number | null;
  irRisePct: number | null;
  irSlopePerCycle: number | null;
  tmaxInitialC: number | null;
  tmaxNowC: number | null;
  sohEstSlopePpPerCycle: number | null;
}

export interface ReferenceValidation {
  checkpoints: number[];
  nLabels: number | null;
  kind: string | null;
  enabled: boolean;
  decision: string | null;
  maeUncorrectedPp: number | null;
  maeLooPp: number | null;
  maeInSamplePp: number | null;
  sohErrorAtCyclePp: number | null;
  rulErrorAtCycleCycles: number | null;
}

export interface ModelInfo {
  status: ModelStatus;
  card: ModelCard | null;
  sohPct: number | null;
  rulCycles: number | null;
  projection: Projection | null;
  note: string;
  /** Stage, its confidence tier and its held-out MAE band, as model_card.json measured them. */
  stage: ModelStage | null;
  confidence: string | null;
  sohBandPct: number | null;
  rulBandCycles: number | null;
  /** Cycle observations of this pack (or reference cell during fallback) the estimate used. */
  observationsUsed: number | null;
  /** The model's own SoH; equals sohPct unless this pack's calibration is ON. */
  sohModelPct: number | null;
  calibrated: boolean;
  calibration: CalibrationInfo | null;
  predictionSource: PredictionSource | null;
  isReferenceFallback: boolean;
  hardwarePresentationMode: boolean;
  referenceDemo: ReferenceDemo | null;
}

/** This pack's calibration of the model SoH against its capacity labels (GET /api/v1/ml/status). */
export interface CalibrationInfo {
  status: 'ON' | 'OFF' | 'NOT_CALIBRATED' | 'STALE';
  note: string;
  version: number | null;
  fittedAt: number | null;
  nLabels: number | null;
  kind: 'offset' | 'offset_scale' | null;
  offsetPp: number | null;
  scale: number | null;
  /** MAE of the uncorrected model on the labels, and of the correction leave-one-label-out. */
  maeBeforePp: number | null;
  maeAfterPp: number | null;
  needsLabels: number;
  labelsAvailable: number | null;
}

export const EOL_SOH_PCT = 80;

export const NO_MODEL: ModelInfo = {
  status: 'UNKNOWN',
  card: null,
  sohPct: null,
  rulCycles: null,
  projection: null,
  note: 'Model status unknown',
  stage: null,
  confidence: null,
  sohBandPct: null,
  rulBandCycles: null,
  observationsUsed: null,
  sohModelPct: null,
  calibrated: false,
  calibration: null,
  predictionSource: null,
  isReferenceFallback: false,
  hardwarePresentationMode: false,
  referenceDemo: null,
};

const STAGE_WORDS: Record<ModelStage, string> = {
  '1-4': 'early estimate',
  '5-19': 'developing estimate',
  '20+': 'full-history estimate',
};

/** "early estimate (3 observations)"; null without a stage. */
export function stageText(m: Pick<ModelInfo, 'stage' | 'observationsUsed'>): string | null {
  if (!m.stage) return null;
  const n = m.observationsUsed;
  return `${STAGE_WORDS[m.stage]}${n !== null ? ` (${n} observation${n === 1 ? '' : 's'})` : ''}`;
}

/** "± 0.6 pp · early estimate (3 observations) · normal confidence · model 2.0.0" for the SoH. */
export function sohEstimateText(m: ModelInfo): string {
  const parts = [
    m.sohBandPct !== null ? `±\u00a0${m.sohBandPct.toFixed(1)} pp` : null,
    stageText(m),
    m.confidence ? `${m.confidence} confidence` : null,
    m.card ? `model ${m.card.version}` : null,
    m.calibrated && m.calibration?.nLabels ? `calibrated on ${m.calibration.nLabels} labels` : null,
  ];
  return parts.filter(Boolean).join(' · ');
}

/** Same for the RUL, with its band in cycles. */
export function rulEstimateText(m: ModelInfo): string {
  const parts = [
    m.rulBandCycles !== null ? `±\u00a0${Math.round(m.rulBandCycles)} cycles` : null,
    stageText(m),
    m.confidence ? `${m.confidence} confidence` : null,
    m.card ? `model ${m.card.version}` : null,
  ];
  return parts.filter(Boolean).join(' · ');
}

/**
 * "calibrated on 3 labels (7 Dec 2026) · error 3.00 → 2.00 pp", or why there is no correction.
 * The errors are the uncorrected model's MAE on the labels and the correction's
 * leave-one-label-out MAE, as the Pi measured them.
 */
export function calibrationText(c: CalibrationInfo | null): string {
  if (!c) return 'not calibrated yet';
  const when = c.fittedAt !== null ? new Date(c.fittedAt).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' }) : null;
  const errors = c.maeBeforePp !== null && c.maeAfterPp !== null ? `error ${c.maeBeforePp.toFixed(2)} → ${c.maeAfterPp.toFixed(2)} pp` : null;
  switch (c.status) {
    case 'ON':
      return [`calibrated on ${c.nLabels} labels${when ? ` (${when})` : ''}`, errors].filter(Boolean).join(' · ');
    case 'OFF':
      return [`not applied: on ${c.nLabels} labels the correction did not beat the model`, errors].filter(Boolean).join(' · ');
    case 'STALE':
      return 'refitting for the deployed model';
    default:
      return `not calibrated yet (needs ${c.needsLabels} capacity labels${c.labelsAvailable !== null ? `, has ${c.labelsAvailable}` : ''})`;
  }
}

export function parseCalibration(v: unknown): CalibrationInfo | null {
  if (!v || typeof v !== 'object') return null;
  const c = v as Record<string, unknown>;
  const status = c.status === 'ON' || c.status === 'OFF' || c.status === 'NOT_CALIBRATED' || c.status === 'STALE' ? c.status : null;
  if (!status) return null;
  const f = c.fit && typeof c.fit === 'object' ? (c.fit as Record<string, unknown>) : {};
  const fitted = str(f.fitted_at);
  const n = (x: unknown) => (isValidNumber(x) ? x : null);
  return {
    status,
    note: str(c.note) ?? '',
    version: n(f.version),
    fittedAt: fitted && Number.isFinite(Date.parse(fitted)) ? Date.parse(fitted) : null,
    nLabels: n(f.n_labels),
    kind: f.kind === 'offset' || f.kind === 'offset_scale' ? f.kind : null,
    offsetPp: n(f.offset_pp),
    scale: n(f.scale),
    maeBeforePp: n(f.mae_uncorrected_pp),
    maeAfterPp: n(f.mae_loo_pp),
    needsLabels: n(c.needs_labels) ?? 2,
    labelsAvailable: n(c.labels_available),
  };
}

const str = (v: unknown): string | null => (typeof v === 'string' && v.trim() ? v.trim() : null);
const num = (v: unknown): number | null => (isValidNumber(v) ? v : null);

/** The backend's `card.errors` ({soh, rul}: held_out_mae, cv_mae, held_out_cells, unit). */
export function parseModelErrors(raw: unknown): ModelErrors {
  if (!raw || typeof raw !== 'object') return NO_ERRORS;
  const one = (v: unknown): TargetError | null => {
    if (!v || typeof v !== 'object') return null;
    const e = v as Record<string, unknown>;
    const heldOutMae = num(e.held_out_mae);
    if (heldOutMae === null) return null;
    return { unit: str(e.unit), heldOutCells: num(e.held_out_cells), heldOutMae, cvMae: num(e.cv_mae) };
  };
  const r = raw as Record<string, unknown>;
  return { soh: one(r.soh), rul: one(r.rul) };
}

/** "held-out MAE ≈1.2 pp" for a model SoH; null when the card states no error. */
export function sohErrorText(e: TargetError | null): string | null {
  return e ? `held-out MAE ≈${e.heldOutMae.toFixed(1)} pp` : null;
}

/** Every model RUL is indicative; the text carries both error figures from the card. */
export function rulErrorText(e: TargetError | null): string {
  if (!e) return 'indicative · error not stated by the model card';
  const cv = e.cvMae !== null ? ` (cross-validated ≈${Math.round(e.cvMae)})` : '';
  return `indicative · held-out MAE ≈${Math.round(e.heldOutMae)} cycles${cv}`;
}

function parseProjection(raw: unknown): Projection | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  const arr = (v: unknown): number[] | null => (Array.isArray(v) && v.every(isValidNumber) ? (v as number[]) : null);
  const cycles = arr(r.cycles);
  const mean = arr(r.mean ?? r.soh_mean);
  const lo = arr(r.lo ?? r.soh_lo);
  const hi = arr(r.hi ?? r.soh_hi);
  if (!cycles || !mean || !lo || !hi) return null;
  const n = cycles.length;
  if (n < 2 || mean.length !== n || lo.length !== n || hi.length !== n) return null;
  for (let k = 1; k < n; k++) if (!(cycles[k] > cycles[k - 1])) return null;
  for (let k = 0; k < n; k++) if (!(lo[k] <= mean[k] && mean[k] <= hi[k])) return null;
  return { cycles, mean, lo, hi };
}

function parseReferenceDemo(raw: unknown): ReferenceDemo | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  const cellId = str(r.cell_id);
  const currentCycle = num(r.current_cycle);
  if (!cellId || currentCycle === null) return null;
  const act = r.actual && typeof r.actual === 'object' ? (r.actual as Record<string, unknown>) : {};
  const pred = r.prediction && typeof r.prediction === 'object' ? (r.prediction as Record<string, unknown>) : {};
  const feat = r.features && typeof r.features === 'object' ? (r.features as Record<string, unknown>) : null;
  const timeline: ReferenceDemoPoint[] = Array.isArray(r.timeline)
    ? (r.timeline as unknown[])
        .map((item): ReferenceDemoPoint | null => {
          if (!item || typeof item !== 'object') return null;
          const x = item as Record<string, unknown>;
          const cyc = num(x.cycle);
          const aSoh = num(x.actual_soh_pct);
          const pSoh = num(x.predicted_soh_pct);
          const cSoh = num(x.calibrated_soh_pct) ?? pSoh;
          const pRul = num(x.predicted_rul_cycles);
          const aRul = num(x.actual_rul_cycles);
          if (cyc === null || aSoh === null || pSoh === null || cSoh === null || pRul === null || aRul === null) return null;
          return {
            cycle: cyc,
            capacityAh: num(x.capacity_ah),
            irMohm: num(x.ir_mohm),
            tavgC: num(x.tavg_c),
            tmaxC: num(x.tmax_c),
            actualSohPct: aSoh,
            predictedSohPct: pSoh,
            calibratedSohPct: cSoh,
            predictedRulCycles: pRul,
            actualRulCycles: aRul,
          };
        })
        .filter((pt): pt is ReferenceDemoPoint => pt !== null)
    : [];
  const observations: ReferenceObservation[] = Array.isArray(r.observations)
    ? (r.observations as unknown[])
        .map((item): ReferenceObservation | null => {
          if (!item || typeof item !== 'object') return null;
          const x = item as Record<string, unknown>;
          const cyc = num(x.cycle);
          const irOhm = num(x.ir_ohm);
          const irMohm = num(x.ir_mohm);
          const tavgC = num(x.tavg_c);
          const tmaxC = num(x.tmax_c);
          const mSoh = num(x.measured_soh_pct);
          const pSoh = num(x.predicted_soh_pct);
          const cSoh = num(x.calibrated_soh_pct) ?? pSoh;
          const pRul = num(x.predicted_rul_cycles);
          const aRul = num(x.actual_rul_cycles);
          if (cyc === null || irOhm === null || irMohm === null || tavgC === null || tmaxC === null || mSoh === null || pSoh === null || cSoh === null || pRul === null || aRul === null) return null;
          return {
            cycle: cyc,
            irOhm,
            irMohm,
            tavgC,
            tmaxC,
            measuredSohPct: mSoh,
            predictedSohPct: pSoh,
            calibratedSohPct: cSoh,
            predictedRulCycles: pRul,
            actualRulCycles: aRul,
            calibrationLabel: x.calibration_label === true,
          };
        })
        .filter((obs): obs is ReferenceObservation => obs !== null)
    : [];
  const calibrationLabels: ReferenceCalibrationLabel[] = Array.isArray(r.calibration_labels)
    ? (r.calibration_labels as unknown[])
        .map((item): ReferenceCalibrationLabel | null => {
          if (!item || typeof item !== 'object') return null;
          const x = item as Record<string, unknown>;
          const cyc = num(x.cycle);
          const cap = num(x.capacity_ah);
          const m = num(x.measured_soh_pct);
          const p = num(x.model_soh_pct);
          const c = num(x.calibrated_soh_pct) ?? p;
          if (cyc === null || cap === null || m === null || p === null || c === null) return null;
          return { cycle: cyc, capacityAh: cap, measuredSohPct: m, modelSohPct: p, calibratedSohPct: c };
        })
        .filter((lbl): lbl is ReferenceCalibrationLabel => lbl !== null)
    : [];
  const features: ReferenceFeatureVector | null = feat
    ? {
        cycle: num(feat.cycle) ?? currentCycle,
        irOhm: num(feat.ir_ohm) ?? 0,
        irMohm: num(feat.ir_mohm) ?? 0,
        irRel: num(feat.ir_rel) ?? 1,
        irSlope: num(feat.ir_slope) ?? 0,
        tavgC: num(feat.tavg_c) ?? 0,
        tmaxC: num(feat.tmax_c) ?? 0,
        windowLen: num(feat.window_len) ?? 1,
        sohEst: num(feat.soh_est) ?? num(pred.soh_pct) ?? 100,
        sohEstSlope: num(feat.soh_est_slope) ?? 0,
      }
    : null;
  return {
    cellId,
    dataset: str(r.dataset) ?? 'Severson et al. 2019',
    nominalAh: num(r.nominal_ah) ?? 1.1,
    cycleLife: num(r.cycle_life) ?? 0,
    currentCycle,
    observationsCount: num(r.observations_count) ?? observations.length,
    actual: {
      sohPct: num(act.soh_pct) ?? 0,
      rulCycles: num(act.rul_cycles) ?? 0,
      capacityAh: num(act.capacity_ah) ?? 0,
    },
    prediction: {
      sohPct: num(pred.soh_pct) ?? 0,
      sohPctModel: num(pred.soh_pct_model) ?? num(pred.soh_pct) ?? 0,
      rulCycles: num(pred.rul_cycles) ?? 0,
      modelVersion: str(pred.model_version) ?? '',
      stage: str(pred.stage),
      confidence: str(pred.confidence),
      sohMaeBandPct: num(pred.soh_mae_band_pct),
      rulMaeBandCycles: num(pred.rul_mae_band_cycles),
    },
    features,
    calibrationLabels,
    observations,
    timeline,
    cycleUnit: str(r.cycle_unit),
    capacityMeasurementsNote: str(r.capacity_measurements_note),
    wear: parseReferenceWear(r.wear),
    validation: parseReferenceValidation(r.validation),
    unavailable:
      r.unavailable && typeof r.unavailable === 'object'
        ? Object.fromEntries(Object.entries(r.unavailable as Record<string, unknown>).filter((e): e is [string, string] => typeof e[1] === 'string'))
        : {},
    note: str(r.note) ?? '',
  };
}

function parseReferenceWear(raw: unknown): ReferenceWear | null {
  if (!raw || typeof raw !== 'object') return null;
  const w = raw as Record<string, unknown>;
  return {
    capacityInitialAh: num(w.capacity_initial_ah),
    capacityNowAh: num(w.capacity_now_ah),
    capacityBelowNominalPct: num(w.capacity_below_nominal_pct),
    capacityChangeSinceFirstPct: num(w.capacity_change_since_first_pct),
    irInitialMohm: num(w.ir_initial_mohm),
    irNowMohm: num(w.ir_now_mohm),
    irRisePct: num(w.ir_rise_pct),
    irSlopePerCycle: num(w.ir_slope_per_cycle),
    tmaxInitialC: num(w.tmax_initial_c),
    tmaxNowC: num(w.tmax_now_c),
    sohEstSlopePpPerCycle: num(w.soh_est_slope_pp_per_cycle),
  };
}

function parseReferenceValidation(raw: unknown): ReferenceValidation | null {
  if (!raw || typeof raw !== 'object') return null;
  const v = raw as Record<string, unknown>;
  return {
    checkpoints: Array.isArray(v.checkpoints) ? (v.checkpoints as unknown[]).map(num).filter((c): c is number => c !== null) : [],
    nLabels: num(v.n_labels),
    kind: str(v.kind),
    enabled: v.enabled === true,
    decision: str(v.decision),
    maeUncorrectedPp: num(v.mae_uncorrected_pp),
    maeLooPp: num(v.mae_loo_pp),
    maeInSamplePp: num(v.mae_in_sample_pp),
    sohErrorAtCyclePp: num(v.soh_error_at_cycle_pp),
    rulErrorAtCycleCycles: num(v.rul_error_at_cycle_cycles),
  };
}

/** `GET /api/v1/ml/status` body -> ModelInfo. Unknown shapes give NO_MODEL. */
export function parseMlStatus(body: unknown): ModelInfo {
  if (!body || typeof body !== 'object') return NO_MODEL;
  const b = body as Record<string, unknown>;
  const status: ModelStatus =
    b.status === 'DEPLOYED' ? 'DEPLOYED' : b.status === 'MODEL_ARTIFACT_MISSING' ? 'ARTIFACT_MISSING' : b.status === 'MODEL_NOT_DEPLOYED' ? 'NOT_DEPLOYED' : 'UNKNOWN';
  const c = b.card && typeof b.card === 'object' ? (b.card as Record<string, unknown>) : null;
  const held = c?.held_out && typeof c.held_out === 'object' ? (c.held_out as Record<string, unknown>) : {};
  const name = str(c?.name);
  const version = str(c?.version);
  const deployed = str(c?.deployed_at);
  const card: ModelCard | null =
    c && name && version
      ? {
          name,
          version,
          algorithm: str(c.algorithm),
          datasets: Array.isArray(c.training_datasets) ? (c.training_datasets as unknown[]).map(str).filter((d): d is string => d !== null) : [],
          target: str(c.target),
          heldOut: { cells: num(held.cells), mae: num(held.mae), rmse: num(held.rmse), r2: num(held.r2), unit: str(held.unit) },
          deployedAt: deployed && Number.isFinite(Date.parse(deployed)) ? Date.parse(deployed) : null,
          errors: parseModelErrors(c.errors),
        }
      : null;
  // Outputs count only from a deployed model.
  const live = status === 'DEPLOYED';
  const stage = b.stage === '1-4' || b.stage === '5-19' || b.stage === '20+' ? b.stage : null;
  const estimated = live && stage !== null;
  const predictionSource: PredictionSource | null =
    b.prediction_source === 'PACK_MODEL' || b.prediction_source === 'REFERENCE_DATASET' ? b.prediction_source : null;
  const isReferenceFallback = live && b.is_reference_fallback === true;
  return {
    status,
    card,
    sohPct: live ? num(b.soh_pct) : null,
    rulCycles: live ? num(b.rul_cycles) : null,
    projection: live ? parseProjection(b.projection) : null,
    note: str(b.note) ?? '',
    stage: estimated ? stage : null,
    confidence: estimated ? str(b.confidence) : null,
    sohBandPct: estimated ? num(b.soh_mae_band_pct) : null,
    rulBandCycles: estimated ? num(b.rul_mae_band_cycles) : null,
    observationsUsed: live ? num(b.observations_used) : null,
    sohModelPct: live ? num(b.soh_pct_model) ?? num(b.soh_pct) : null,
    calibrated: live && b.calibrated === true,
    calibration: parseCalibration(b.calibration),
    predictionSource: live ? predictionSource : null,
    isReferenceFallback,
    hardwarePresentationMode: b.hardware_presentation_mode === true,
    referenceDemo: isReferenceFallback ? parseReferenceDemo(b.reference_demo) : null,
  };
}

/** First cycle at which `values` falls to `level` or below (linear interpolation), or null. */
export function crossing(cycles: number[], values: number[], level: number): number | null {
  if (!cycles.length) return null;
  if (values[0] <= level) return cycles[0];
  for (let k = 1; k < values.length; k++) {
    if (values[k] <= level) {
      const f = (values[k - 1] - level) / (values[k - 1] - values[k]);
      return cycles[k - 1] + f * (cycles[k] - cycles[k - 1]);
    }
  }
  return null;
}

export interface EolEstimate {
  /** Cycle where the mean reaches the EoL line, and where the band edges do (earliest, latest). */
  atCycle: number | null;
  earliest: number | null;
  latest: number | null;
  /** Remaining cycles from the projection's first cycle ("now"). */
  rul: number | null;
  rulLo: number | null;
  rulHi: number | null;
}

/**
 * The EoL crossing and RUL, read off the projection itself, so the number, the band and
 * the line on the chart always agree. The lower SoH bound crosses first (earliest EoL).
 * A crossing beyond the projection's end is null ("beyond the projection").
 */
export function projectionEol(p: Projection, eolPct = EOL_SOH_PCT): EolEstimate {
  const now = p.cycles[0];
  const atCycle = crossing(p.cycles, p.mean, eolPct);
  const earliest = crossing(p.cycles, p.lo, eolPct);
  const latest = crossing(p.cycles, p.hi, eolPct);
  const rel = (c: number | null) => (c === null ? null : Math.max(0, c - now));
  return { atCycle, earliest, latest, rul: rel(atCycle), rulLo: rel(earliest), rulHi: rel(latest) };
}

/* --------------------------------------------------------------- reference curve */

export interface ReferenceCurve {
  status: 'DATASET' | 'ILLUSTRATIVE';
  /** Chart label, always naming what the curve is and that it is not this pack. */
  label: string;
  note: string;
  points: [number, number][];
}

export function parseReference(raw: unknown): ReferenceCurve | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  const points = Array.isArray(r.points)
    ? (r.points as unknown[]).filter((p): p is [number, number] => Array.isArray(p) && p.length === 2 && isValidNumber(p[0]) && isValidNumber(p[1]))
    : [];
  if (points.length < 2) return null;
  const dataset = str(r.dataset);
  const cell = str(r.cell);
  const isDataset = r.status === 'DATASET' && dataset !== null;
  return {
    status: isDataset ? 'DATASET' : 'ILLUSTRATIVE',
    label: isDataset
      ? `Reference: ${dataset}${cell ? `, cell ${cell}` : ''} · not this pack`
      : 'Reference: ILLUSTRATIVE LFP ageing shape · not dataset values, not this pack',
    note: str(r.note) ?? '',
    points,
  };
}
