/** Health page panels: wear indicators, model card, capacity-test list. */
import { memo, useMemo } from 'react';
import { fmt, formatTimeShort, isValidNumber } from '../lib/format';
import type { CapacityTestRecord } from '../services/capacityTest';
import { LOAD_BANK_NOT_FITTED } from '../config/hardware';
import { useHardwareConfig, useMetaStore } from '../stores/metaStore';
import { useTelemetryStore } from '../stores/telemetryStore';
import { useUiStore } from '../stores/uiStore';
import { measurement, unavailable, type Measurement, type Provenance } from '../types/measurement';
import { EmptyState } from '../ui/EmptyState';
import { Faceplate } from '../ui/Faceplate';
import { ProvenanceGlyph } from '../ui/ProvenanceGlyph';
import { Scope } from '../ui/Scope';
import { calibrationText, type ModelInfo } from './model';
import { duration } from './TestBay';
import type { WearData } from './useWear';

/* ------------------------------------------------------------ wear indicators */

function Row({ label, m, unit, decimals, detail, children }: { label: string; m: Measurement; unit: string; decimals: number; detail: React.ReactNode; children?: React.ReactNode }) {
  const has = isValidNumber(m.value);
  return (
    <div className="o-wear__row">
      <div className="o-wear__label">{label}</div>
      <div className="o-wear__value" data-missing={!has || undefined}>
        <ProvenanceGlyph provenance={m.provenance} stale={m.stale} source={m.source} />
        <b>{has ? (m.value as number).toFixed(decimals) : '—'}</b>
        {has && <small>{unit}</small>}
      </div>
      <div className="o-wear__detail">{detail}</div>
      <div className="o-wear__viz">{children}</div>
    </div>
  );
}

/** Small dot strip: one dot per load step, height = resistance. */
function StepDots({ values }: { values: number[] }) {
  if (values.length < 2) return null;
  const lo = Math.min(...values);
  const hi = Math.max(...values);
  const w = 160;
  const h = 34;
  return (
    <svg className="o-wear__dots" viewBox={`0 0 ${w} ${h}`} aria-hidden="true">
      <line x1="0" x2={w} y1={h - 1} y2={h - 1} />
      {values.map((v, k) => (
        <circle key={k} cx={values.length === 1 ? w / 2 : 4 + (k / (values.length - 1)) * (w - 8)} cy={4 + (1 - (v - lo) / (hi - lo || 1)) * (h - 10)} r={2.6} />
      ))}
    </svg>
  );
}

export function WearPanel({ wear }: { wear: WearData }) {
  const hw = useHardwareConfig();
  const bmsCycles = useTelemetryStore((s) => s.snapshot.bms.cycleCount);
  const sum = wear.stepSummary;
  const derived: Provenance = wear.source === 'session' || sum.simulated ? 'SIMULATED' : 'ESTIMATED';
  const why = wear.reason ?? 'No load step seen yet (it appears when a load switches on or off).';
  const S = hw.pack.seriesCount;
  const r = isValidNumber(sum.medianPackMOhm)
    ? measurement(sum.medianPackMOhm, derived, `Median of the last ${Math.min(10, sum.count)} load step(s): R = −ΔV/ΔI`, sum.latestAt)
    : unavailable(why);
  const sag = isValidNumber(sum.sagV)
    ? measurement(sum.sagV, derived, `Latest load-on step at ${fmt(sum.sagAtA, 'A', 2)}`, sum.latestAt)
    : unavailable(sum.count ? 'No load-on step yet' : why);
  const lastStep = wear.steps[wear.steps.length - 1];

  const imb = wear.imbalance;
  const imbX = useMemo(() => (imb ? imb.buckets.map((b) => b.t + imb.bucketMs / 2) : []), [imb]);
  const imbMax = imb?.buckets.length ? imb.buckets[imb.buckets.length - 1].values.imbalance_mv.max : null;
  const imbM = isValidNumber(imbMax)
    ? measurement(imbMax, wear.source === 'session' ? 'SIMULATED' : 'MEASURED', wear.source === 'session' ? 'Group-voltage spread, this session' : 'Group-voltage spread, latest 6 h bucket', imb?.toMs ?? null)
    : unavailable(wear.reason ?? 'No imbalance readings in range');

  const efc = wear.cycles?.equivalentFullCycles ?? null;
  const efcM = isValidNumber(efc)
    ? measurement(efc, 'ESTIMATED', `Lifetime discharge ${fmt(wear.cycles?.lifetimeDischargeAh ?? null, 'Ah', 2)} ÷ ${hw.pack.capacityAh}\u00a0Ah`, Date.now())
    : unavailable(wear.source === 'session' ? 'Kept by the Pi backend; DEMO has only this session' : wear.reason ?? 'Backend did not report cycles');

  return (
    <Faceplate
      title="Wear indicators"
      meta={wear.source === 'session' ? 'From this session (simulated)' : wear.source === 'backend' ? 'From the Pi: load steps 7 d, imbalance and cycles 30 d' : 'Needs the backend'}
      className="o-wear"
    >
      <Row
        label="Internal resistance"
        m={r}
        unit="mΩ"
        decimals={0}
        detail={
          isValidNumber(sum.medianPackMOhm) ? (
            <>
              Whole pack, ≈ {fmt(sum.medianPackMOhm / S, 'mΩ', 1)} per series group. {sum.count} step{sum.count === 1 ? '' : 's'}
              {lastStep ? `, latest ${formatTimeShort(lastStep.t)}: ΔV ${Math.abs(lastStep.deltaV).toFixed(3)}\u00a0V over ΔI ${Math.abs(lastStep.deltaI).toFixed(2)}\u00a0A` : ''}. A 1-sample step, so it includes the first second of polarisation.
            </>
          ) : (
            <>R = −ΔV/ΔI when a load switches on or off (|ΔI| ≥ 2 A between two samples). {why}</>
          )
        }
      >
        <StepDots values={wear.steps.slice(-24).map((s) => s.rOhm * 1000)} />
      </Row>
      <Row
        label="Voltage sag under load"
        m={sag}
        unit="V"
        decimals={3}
        detail={
          isValidNumber(sum.sagV) ? (
            <>Drop when the load comes on, at {fmt(sum.sagAtA, 'A', 2)}. It grows as the cells age.</>
          ) : (
            <>The drop when the load comes on. {sum.count ? 'Only load-off steps so far; the sag is read at a load-on step.' : why}</>
          )
        }
      />
      <Row
        label="Cell imbalance"
        m={imbM}
        unit="mV"
        decimals={0}
        detail={<>Max − min of the {S} group voltages{wear.source === 'backend' ? ', per 6 h over 30 days' : wear.source === 'session' ? ', per 30 s this session' : ''}. Warning above 50 mV, critical above 100 mV.</>}
      >
        {imb && imb.buckets.length > 1 ? (
          <Scope
            ariaLabel="Cell imbalance trend"
            x={imbX}
            series={[
              { label: 'max', values: imb.buckets.map((b) => b.values.imbalance_mv.max), color: '#ffb547', scale: 'mv' },
              { label: 'mean', values: imb.buckets.map((b) => b.values.imbalance_mv.mean), color: '#a9b4ac', scale: 'mv' },
            ]}
            limits={[
              { value: hw.thresholds.cellImbalanceMv.warning, tone: 'warn', label: '', scale: 'mv' },
              { value: hw.thresholds.cellImbalanceMv.critical, tone: 'crit', label: '', scale: 'mv' },
            ]}
            ranges={{ mv: [0, Math.max(110, ...imb.buckets.map((b) => b.values.imbalance_mv.max ?? 0))] }}
            height={64}
            xAxis={false}
            emptyReason="No readings"
          />
        ) : null}
      </Row>
      {wear.source !== 'backend' && <Row
        label="Cycles"
        m={efcM}
        unit="EFC"
        decimals={1}
        detail={
          <>
            Equivalent full cycles from the stored throughput
            {wear.cycles && isValidNumber(wear.cycles.dischargeSessions) ? `; ${wear.cycles.dischargeSessions} discharge session${wear.cycles.dischargeSessions === 1 ? '' : 's'} in 30 days` : ''}
            {wear.source === 'session' && isValidNumber(wear.sessionDischarges) ? `; ${wear.sessionDischarges} discharge session${wear.sessionDischarges === 1 ? '' : 's'} in this session` : ''}.
            <span className="o-wear__daly">
              <ProvenanceGlyph provenance={bmsCycles.provenance} stale={bmsCycles.stale} source={bmsCycles.source} />
              DALY counter <b>{isValidNumber(bmsCycles.value) ? bmsCycles.value : '—'}</b>
              {isValidNumber(bmsCycles.value) ? ' (its own count, not the same rule)' : wear.source === 'none' ? '' : ` · ${bmsCycles.source}`}
            </span>
          </>
        }
      />}
    </Faceplate>
  );
}

/* ---------------------------------------------------------------- model card */

export const ModelCardPanel = memo(function ModelCardPanel({ model }: { model: ModelInfo }) {
  const card = model.card;
  const mode = useMetaStore((s) => s.mode);
  const h = card?.heldOut;
  const metric = (v: number | null | undefined, d: number, unit = '') => (isValidNumber(v) ? `${v.toFixed(d)}${unit}` : '—');
  const status =
    model.status === 'DEPLOYED'
      ? model.isReferenceFallback
        ? `Deployed · Reference demo (${model.referenceDemo?.cellId ?? 'Severson'})`
        : 'Deployed'
      : model.status === 'ARTIFACT_MISSING'
      ? 'Card found, model file missing'
      : model.status === 'NOT_DEPLOYED'
      ? 'Not deployed'
      : 'Unknown';
  const rows: [string, string][] = [
    ['Model', card ? `${card.name} ${card.version}` : '—'],
    ['Algorithm', card?.algorithm ?? '—'],
    ['Trained on', card?.datasets.length ? card.datasets.join(' · ') : '—'],
    ['Predicts', card?.target ?? '—'],
    ['Held-out cells', isValidNumber(h?.cells) ? String(h?.cells) : '—'],
    ['MAE', metric(h?.mae, 2, h?.unit ? ` ${h.unit}` : '')],
    ['RMSE', metric(h?.rmse, 2, h?.unit ? ` ${h.unit}` : '')],
    ['R²', metric(h?.r2, 3)],
    ['SoH error', card?.errors.soh ? `held-out MAE ${card.errors.soh.heldOutMae.toFixed(2)} pp${card.errors.soh.cvMae !== null ? ` · cross-validated ${card.errors.soh.cvMae.toFixed(2)} pp` : ''}` : '—'],
    ['RUL error', card?.errors.rul ? `indicative · held-out MAE ${Math.round(card.errors.rul.heldOutMae)} cycles${card.errors.rul.cvMae !== null ? ` · cross-validated ${Math.round(card.errors.rul.cvMae)}\u00a0cycles` : ''}` : '—'],
    // In presentation mode the calibration shown is the in-memory reference fit, never the pack's
    model.isReferenceFallback
      ? ['Pack calibration', 'not used by the reference demo (the physical pack calibration is unchanged)']
      : ['Pack calibration', model.calibration ? calibrationText(model.calibration) : '—'],
    ...(model.isReferenceFallback && model.calibration
      ? ([['Reference calibration', `${calibrationText(model.calibration)} · in-memory demo on ${model.referenceDemo?.cellId ?? 'the reference cell'}`]] as [string, string][])
      : []),
    ['Deployed', card?.deployedAt ? new Date(card.deployedAt).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' }) : '—'],
  ];
  return (
    <Faceplate title="Model card" meta={status} className="o-model">
      <dl className="o-model__rows" data-status={model.status}>
        {rows.map(([k, v]) => (
          <div key={k}>
            <dt>{k}</dt>
            <dd data-missing={v === '—' || undefined}>{v}</dd>
          </div>
        ))}
      </dl>
      <p className="o-note">
        {model.note || 'No model reported.'}{' '}
        {mode === 'HARDWARE' && (model.status === 'NOT_DEPLOYED' || model.status === 'ARTIFACT_MISSING') ? 'To deploy: copy model_card.json and the model file into the Pi’s models folder (BV_MODELS_DIR).' : ''}
      </p>
    </Faceplate>
  );
});

/* ----------------------------------------------------------- capacity tests */

export const TestList = memo(function TestList({ tests, running }: { tests: CapacityTestRecord[]; running: CapacityTestRecord | null }) {
  const open = useUiStore((s) => s.openCapacityBay);
  const mode = useMetaStore((s) => s.mode);
  const reachable = useMetaStore((s) => !!s.backendHealth?.reachable);
  const rows = running ? [running, ...tests.filter((t) => t.testId !== running.testId)] : tests;
  const canRun = useHardwareConfig().loadBank.fitted;
  return (
    <Faceplate title="Capacity tests" meta={mode === 'DEMO' ? 'Run on the simulator this session' : 'Stored on the Pi'} className="o-tests">
      {!rows.length ? (
        <EmptyState reason={!canRun ? (mode === 'HARDWARE' ? (reachable ? 'No capacity test stored on the Pi yet. This build has no load switching: start a manual test and connect the resistor load yourself.' : 'Needs the backend: tests are stored on the Pi.') : `No capacity test this session. ${LOAD_BANK_NOT_FITTED}.`) : mode === 'DEMO' ? 'No test yet this session. Start one to measure the simulated pack.' : reachable ? 'No capacity test stored on the Pi yet.' : 'Needs the backend: tests are stored on the Pi.'} />
      ) : (
        <div className="o-tests__list" role="group" aria-label="Capacity tests">
          <div className="o-tests__row o-tests__row--head" aria-hidden="true">
            <span>Test</span>
            <span>Started</span>
            <span>Ah</span>
            <span>SoH</span>
            <span>Duration</span>
            <span>Ended because</span>
          </div>
          {rows.map((t) => (
            <button
              key={t.testId}
              type="button"
              className="o-tests__row"
              data-status={t.status}
              onClick={() => open(t.status === 'RUNNING' ? 'live' : 'result', t.testId)}
              aria-label={`${t.testId}, ${t.status.toLowerCase()}, ${t.ahIntegrated.toFixed(2)} amp hours. Open`}
            >
              <span className="o-tests__status">
                <ProvenanceGlyph provenance={t.provenance} source={t.testId} />
                {t.status === 'RUNNING' ? 'Running' : t.status === 'COMPLETED' ? 'Completed' : 'Stopped'}
              </span>
              <span>{new Date(t.startedAt).toLocaleDateString(undefined, { day: 'numeric', month: 'short' })} {formatTimeShort(t.startedAt)}</span>
              <span className="o-tests__num">{t.ahIntegrated.toFixed(2)}</span>
              <span className="o-tests__num">{isValidNumber(t.sohPct) ? `${t.sohPct.toFixed(1)}\u00a0%` : '—'}</span>
              <span>{duration(t.durationS)}{t.provenance === 'SIMULATED' && (t.timeAcceleration ?? 1) > 1 ? <small> sim</small> : null}</span>
              <span className="o-tests__reason">{t.status === 'RUNNING' ? 'running…' : t.stopReason ?? '—'}</span>
            </button>
          ))}
        </div>
      )}
    </Faceplate>
  );
});
