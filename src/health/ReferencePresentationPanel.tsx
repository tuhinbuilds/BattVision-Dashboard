/**
 * Isolated reference-dataset presentation panel for HealthRoute in HARDWARE mode
 * when BV_HARDWARE_PRESENTATION=1 is active and real pack cycle observations are
 * not yet eligible. Uses real model predictions and in-memory calibration on the
 * held-out Severson trace; zero records are written to the pack database.
 */
import { memo, useRef } from 'react';
import { isValidNumber } from '../lib/format';
import { Faceplate } from '../ui/Faceplate';
import { useUnitsPerPixel } from '../ui/hooks';
import { EOL_SOH_PCT, calibrationText, type ModelInfo, type ReferenceDemo, type ReferenceDemoPoint } from './model';

const LEFT = 49;
const RIGHT = 470;
const TOP = 22;
const BOTTOM = 155;

function ReferenceChart({
  points,
  currentCycle,
  metric,
  cellId,
}: {
  points: ReferenceDemoPoint[];
  currentCycle: number;
  metric: 'soh' | 'rul';
  cellId: string;
}) {
  const svgRef = useRef<SVGSVGElement>(null);
  const unitsPerPx = useUnitsPerPixel(svgRef, 500, 192, { allowBelowOne: true });
  if (points.length < 2) return null;

  const isSoh = metric === 'soh';
  const title = isSoh ? 'Reference SoH · actual vs model calibrated' : 'Reference RUL · actual vs model predicted';
  const first = points[0].cycle;
  const last = points[points.length - 1].cycle;
  const range = Math.max(1, last - first);
  const actualVal = (p: ReferenceDemoPoint) => (isSoh ? p.actualSohPct : p.actualRulCycles);
  const predVal = (p: ReferenceDemoPoint) => (isSoh ? p.calibratedSohPct : p.predictedRulCycles);

  const values = points.flatMap((p) => [actualVal(p), predVal(p)]);
  const low = isSoh ? 10 * Math.floor(Math.min(75, ...values) / 10) : 0;
  const peak = Math.max(...values);
  const high = isSoh ? Math.max(100, 10 * Math.ceil(peak / 10)) : 100 * Math.max(1, Math.ceil(peak / 100));
  const x = (c: number) => LEFT + ((c - first) / range) * (RIGHT - LEFT);
  const y = (v: number) => BOTTOM - ((v - low) / (high - low)) * (BOTTOM - TOP);

  const poly = (fn: (p: ReferenceDemoPoint) => number) =>
    points.map((p) => `${x(p.cycle).toFixed(2)},${y(fn(p)).toFixed(2)}`).join(' ');
  const ticks = isSoh
    ? Array.from({ length: Math.round((high - low) / 10) + 1 }, (_, i) => low + i * 10)
    : [low, Math.round((low + high) / 2), high];
  const current =
    points.find((p) => p.cycle === currentCycle) ??
    points.reduce((best, p) => (Math.abs(p.cycle - currentCycle) < Math.abs(best.cycle - currentCycle) ? p : best), points[0]);

  return (
    <figure className="o-replay-chart">
      <figcaption>
        <strong>{title}</strong>
        <small>Held-out cell {cellId}</small>
      </figcaption>
      <svg
        ref={svgRef}
        style={{ '--u': unitsPerPx } as React.CSSProperties}
        viewBox="0 0 500 192"
        role="img"
        aria-label={`${title} for held-out cell ${cellId}`}
      >
        <text x={LEFT} y={12}>{isSoh ? 'SoH (%)' : 'RUL (cycles)'}</text>
        {ticks.map((val) => (
          <g key={val}>
            <line className="o-replay-gridline" x1={LEFT} x2={RIGHT} y1={y(val)} y2={y(val)} />
            <text x={LEFT - 8} y={y(val)} textAnchor="end" dominantBaseline="middle">{val}</text>
          </g>
        ))}
        {isSoh && (
          <g>
            <line className="o-replay-eol" x1={LEFT} x2={RIGHT} y1={y(EOL_SOH_PCT)} y2={y(EOL_SOH_PCT)} />
            <text x={RIGHT} y={y(EOL_SOH_PCT) - 4} textAnchor="end">80% end of life</text>
          </g>
        )}
        <line
          className="o-refchart__marker"
          x1={x(current.cycle)}
          x2={x(current.cycle)}
          y1={TOP}
          y2={BOTTOM}
        />
        <polyline className="o-replay-actual" points={poly(actualVal)} />
        <polyline className="o-replay-predicted" points={poly(predVal)} />
        <circle className="o-replay-actual" cx={x(current.cycle)} cy={y(actualVal(current))} r={3.5} />
        <circle className="o-replay-predicted" cx={x(current.cycle)} cy={y(predVal(current))} r={3.5} />
        <text x={LEFT} y={175}>{first}</text>
        <text x={x(current.cycle)} y={175} textAnchor="middle">c.{current.cycle}</text>
        <text x={RIGHT} y={175} textAnchor="end">{last}</text>
        <text x={(LEFT + RIGHT) / 2} y={186} textAnchor="middle">Cycle</text>
      </svg>
      <div className="o-replay-legend">
        <span>Measured reference ({cellId})</span>
        <span>Deployed model {isSoh ? '(calibrated SoH)' : '(RUL)'}</span>
      </div>
    </figure>
  );
}

/** One dataset series of the reference cell against cycle, with optional measurement markers. */
function ReferenceSeriesChart({
  title,
  unit,
  points,
  markers,
  currentCycle,
  cellId,
  legend,
  decimals,
}: {
  title: string;
  unit: string;
  points: { cycle: number; value: number }[];
  markers?: { cycle: number; value: number }[];
  currentCycle: number;
  cellId: string;
  legend: string;
  decimals: number;
}) {
  const svgRef = useRef<SVGSVGElement>(null);
  const unitsPerPx = useUnitsPerPixel(svgRef, 500, 192, { allowBelowOne: true });
  if (points.length < 2) return null;
  const first = points[0].cycle;
  const last = points[points.length - 1].cycle;
  const range = Math.max(1, last - first);
  const values = [...points, ...(markers ?? [])].map((p) => p.value);
  const lo = Math.min(...values);
  const hi = Math.max(...values);
  const pad = Math.max((hi - lo) * 0.15, Math.abs(hi) * 0.01, 10 ** -decimals);
  const low = lo - pad;
  const high = hi + pad;
  const x = (c: number) => LEFT + ((c - first) / range) * (RIGHT - LEFT);
  const y = (v: number) => BOTTOM - ((v - low) / (high - low)) * (BOTTOM - TOP);
  const ticks = [low, (low + high) / 2, high];
  return (
    <figure className="o-replay-chart">
      <figcaption>
        <strong>{title}</strong>
        <small>Held-out cell {cellId} · dataset measurement</small>
      </figcaption>
      <svg ref={svgRef} style={{ '--u': unitsPerPx } as React.CSSProperties} viewBox="0 0 500 192" role="img" aria-label={`${title} for held-out cell ${cellId}`}>
        <text x={LEFT} y={12}>{unit}</text>
        {ticks.map((val) => (
          <g key={val}>
            <line className="o-replay-gridline" x1={LEFT} x2={RIGHT} y1={y(val)} y2={y(val)} />
            <text x={LEFT - 8} y={y(val)} textAnchor="end" dominantBaseline="middle">{val.toFixed(decimals)}</text>
          </g>
        ))}
        <line className="o-refchart__marker" x1={x(currentCycle)} x2={x(currentCycle)} y1={TOP} y2={BOTTOM} />
        <polyline className="o-replay-actual" points={points.map((p) => `${x(p.cycle).toFixed(2)},${y(p.value).toFixed(2)}`).join(' ')} />
        {(markers ?? []).map((m) => (
          <circle key={m.cycle} className="o-replay-predicted" cx={x(m.cycle)} cy={y(m.value)} r={4} />
        ))}
        <text x={LEFT} y={175}>{first}</text>
        <text x={x(currentCycle)} y={175} textAnchor="middle">c.{currentCycle}</text>
        <text x={RIGHT} y={175} textAnchor="end">{last}</text>
        <text x={(LEFT + RIGHT) / 2} y={186} textAnchor="middle">Reference cycle</text>
      </svg>
      <div className="o-replay-legend">
        <span>Measured reference ({cellId})</span>
        {markers && markers.length > 0 && <span>{legend}</span>}
      </div>
    </figure>
  );
}

const fmt = (v: number | null | undefined, d: number, unit = '') => (isValidNumber(v) ? `${(v as number).toFixed(d)}${unit}` : '—');
const signed = (v: number | null | undefined, d: number, unit = '') =>
  isValidNumber(v) ? `${(v as number) >= 0 ? '+' : ''}${(v as number).toFixed(d)}${unit}` : '—';

const UNAVAILABLE_LABEL: Record<string, string> = {
  voltage_sag: 'Voltage sag',
  group_imbalance: 'Group imbalance',
  load_step_resistance: 'Load-step resistance',
};

export const ReferencePresentationPanel = memo(function ReferencePresentationPanel({
  model,
  refDemo,
}: {
  model: ModelInfo;
  refDemo: ReferenceDemo;
}) {
  const f = refDemo.features;
  const cal = model.calibration;
  const w = refDemo.wear;
  const v = refDemo.validation;
  const capacityPts = refDemo.timeline.flatMap((p) => (isValidNumber(p.capacityAh) ? [{ cycle: p.cycle, value: p.capacityAh as number }] : []));
  const irPts = refDemo.timeline.flatMap((p) => (isValidNumber(p.irMohm) ? [{ cycle: p.cycle, value: p.irMohm as number }] : []));
  return (
    <section className="o-refdemo" aria-label="Reference lifecycle and calibration demonstration">
      <div className="o-refdemo__banner" role="note">
        <span className="o-refbadge">REFERENCE DEMO</span>
        <p>
          <strong>{refDemo.dataset} · cell {refDemo.cellId}</strong> (evaluated at cycle {refDemo.currentCycle} of {refDemo.cycleLife}).
          {' '}These graphs, feature vectors, and calibration metrics run the deployed {refDemo.prediction.modelVersion} scikit-learn models on held-out Severson data while the physical pack stays in HARDWARE mode. Nothing here is written to the pack database.
          {refDemo.cycleUnit ? <> Cycles here are {refDemo.cycleUnit}.</> : null}
        </p>
      </div>

      <div className="o-refdemo__charts">
        <Faceplate title="Reference lifecycle trends" meta={`SoH & RUL · held-out ${refDemo.cellId}`} className="o-refdemo__card">
          <div className="o-refdemo__dual">
            <ReferenceChart points={refDemo.timeline} currentCycle={refDemo.currentCycle} metric="soh" cellId={refDemo.cellId} />
            <ReferenceChart points={refDemo.timeline} currentCycle={refDemo.currentCycle} metric="rul" cellId={refDemo.cellId} />
          </div>
        </Faceplate>
        <Faceplate title="Reference capacity and resistance over life" meta={`Dataset measurements · held-out ${refDemo.cellId}`} className="o-refdemo__card">
          <div className="o-refdemo__dual">
            <ReferenceSeriesChart
              title="Reference capacity over life"
              unit="Capacity (Ah)"
              points={capacityPts}
              markers={refDemo.calibrationLabels.map((l) => ({ cycle: l.cycle, value: l.capacityAh }))}
              currentCycle={refDemo.currentCycle}
              cellId={refDemo.cellId}
              legend="Paired capacity checks (calibration)"
              decimals={3}
            />
            <ReferenceSeriesChart
              title="Reference internal resistance trend"
              unit="IR (mΩ)"
              points={irPts}
              currentCycle={refDemo.currentCycle}
              cellId={refDemo.cellId}
              legend=""
              decimals={2}
            />
          </div>
        </Faceplate>
      </div>

      {refDemo.calibrationLabels.length > 0 && (
        <Faceplate
          title="Reference capacity measurements"
          meta={`${refDemo.calibrationLabels.length} paired checks · nominal ${refDemo.nominalAh} Ah · read-only`}
        >
          <table className="o-usage__table">
            <caption>{refDemo.capacityMeasurementsNote ?? 'Capacities measured in the reference dataset; never stored as pack capacity tests.'}</caption>
            <thead>
              <tr>
                <th>Cycle</th>
                <th>Measured capacity</th>
                <th>Capacity SoH</th>
                <th>Model SoH</th>
                <th>Calibrated SoH</th>
                <th>Model − measured</th>
              </tr>
            </thead>
            <tbody>
              {refDemo.calibrationLabels.map((l) => (
                <tr key={l.cycle}>
                  <td>{l.cycle}</td>
                  <td>{l.capacityAh.toFixed(4)} Ah</td>
                  <td>{l.measuredSohPct.toFixed(2)} %</td>
                  <td>{l.modelSohPct.toFixed(2)} %</td>
                  <td>{l.calibratedSohPct.toFixed(2)} %</td>
                  <td>{signed(l.modelSohPct - l.measuredSohPct, 2, ' pp')}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </Faceplate>
      )}

      <div className="o-refdemo__meta">
        <Faceplate
          title="Reference ML feature vector"
          meta={`Cycle ${refDemo.currentCycle} · stage ${refDemo.prediction.stage ?? '—'} · ${refDemo.prediction.confidence ?? '—'} confidence`}
        >
          {f && (
            <dl className="o-model__rows">
              <div><dt>Cycle</dt><dd>{f.cycle}</dd></div>
              <div><dt>Internal resistance</dt><dd>{f.irMohm.toFixed(2)} mΩ ({f.irRel.toFixed(4)}× baseline)</dd></div>
              <div><dt>IR slope</dt><dd>{f.irSlope.toFixed(6)} / cycle</dd></div>
              <div><dt>Probe T avg / max</dt><dd>{f.tavgC.toFixed(1)} / {f.tmaxC.toFixed(1)} °C</dd></div>
              <div><dt>History window</dt><dd>{f.windowLen} observations</dd></div>
              <div><dt>SoH est / slope</dt><dd>{f.sohEst.toFixed(2)} % · {f.sohEstSlope.toFixed(4)} pp/cyc</dd></div>
              <div><dt>Raw model SoH</dt><dd>{refDemo.prediction.sohPctModel.toFixed(2)} %</dd></div>
              <div><dt>Calibrated model SoH</dt><dd>{refDemo.prediction.sohPct.toFixed(2)} % (actual {refDemo.actual.sohPct.toFixed(2)} %)</dd></div>
              <div><dt>Model RUL</dt><dd>{Math.round(refDemo.prediction.rulCycles)} cycles (actual {refDemo.actual.rulCycles})</dd></div>
            </dl>
          )}
        </Faceplate>

        <Faceplate
          title="Reference calibration verification"
          meta={cal ? `${cal.status} · in-memory demo` : 'Demo'}
        >
          <dl className="o-model__rows">
            <div><dt>Calibration status</dt><dd>{calibrationText(cal)}</dd></div>
            <div><dt>Method</dt><dd>{cal?.kind ?? 'offset'}{isValidNumber(cal?.offsetPp) ? ` (${(cal?.offsetPp as number) >= 0 ? '+' : ''}${(cal?.offsetPp as number).toFixed(3)} pp)` : ''}</dd></div>
            <div><dt>Leave-one-out MAE</dt><dd>{isValidNumber(cal?.maeBeforePp) && isValidNumber(cal?.maeAfterPp) ? `${(cal?.maeBeforePp as number).toFixed(2)} → ${(cal?.maeAfterPp as number).toFixed(2)} pp` : '—'}</dd></div>
            <div><dt>Reference checkpoints</dt><dd>{refDemo.calibrationLabels.map((l) => `c.${l.cycle}: ${l.measuredSohPct.toFixed(1)}%`).join(' · ') || '—'}</dd></div>
            <div><dt>Physical pack status</dt><dd>Not calibrated yet (physical pack unmodified)</dd></div>
          </dl>
          <p className="o-note">{refDemo.note}</p>
        </Faceplate>

        <Faceplate title="Reference wear indicators" meta={`Cycle ${refDemo.currentCycle} vs cycle 1 · dataset measurements`}>
          <dl className="o-model__rows">
            <div><dt>Capacity</dt><dd>{fmt(w?.capacityNowAh, 4, ' Ah')} ({fmt(w?.capacityBelowNominalPct, 2, ' %')} below nominal · {signed(w?.capacityChangeSinceFirstPct, 2, ' %')} since cycle 1)</dd></div>
            <div><dt>Internal resistance</dt><dd>{fmt(w?.irInitialMohm, 2)} → {fmt(w?.irNowMohm, 2, ' mΩ')} ({signed(w?.irRisePct, 2, ' %')})</dd></div>
            <div><dt>Peak temperature</dt><dd>{fmt(w?.tmaxInitialC, 1)} → {fmt(w?.tmaxNowC, 1, ' °C')}</dd></div>
            <div><dt>SoH trend (model input)</dt><dd>{signed(w?.sohEstSlopePpPerCycle, 4, ' pp/cycle')}</dd></div>
            <div><dt>Prediction error here</dt><dd>SoH {signed(v?.sohErrorAtCyclePp, 2, ' pp')} · RUL {signed(v?.rulErrorAtCycleCycles, 0, ' cycles')}</dd></div>
            <div><dt>Calibration validation</dt><dd>{v?.decision ?? '—'}</dd></div>
            {Object.entries(refDemo.unavailable).map(([k, why]) => (
              <div key={k}><dt>{UNAVAILABLE_LABEL[k] ?? k}</dt><dd data-missing title={why}>Unavailable: {why}</dd></div>
            ))}
          </dl>
        </Faceplate>
      </div>

      {refDemo.observations.length > 0 && (
        <Faceplate
          title="Completed reference cycle observations"
          meta={`Held-out ${refDemo.cellId} · ${refDemo.observationsCount} cycles evaluated · read-only demo`}
        >
          <table className="o-usage__table">
            <caption>Reference observations used for presentation inference (never stored in the physical pack database)</caption>
            <thead>
              <tr>
                <th>Cycle</th>
                <th>IR (mΩ)</th>
                <th>T avg / max</th>
                <th>Measured SoH</th>
                <th>Model SoH</th>
                <th>Calibrated SoH</th>
                <th>Pred / Actual RUL</th>
                <th>Role</th>
              </tr>
            </thead>
            <tbody>
              {refDemo.observations.map((o) => (
                <tr key={o.cycle}>
                  <td>{o.cycle}</td>
                  <td>{o.irMohm.toFixed(2)} mΩ</td>
                  <td>{o.tavgC.toFixed(1)} / {o.tmaxC.toFixed(1)} °C</td>
                  <td>{o.measuredSohPct.toFixed(2)} %</td>
                  <td>{o.predictedSohPct.toFixed(2)} %</td>
                  <td>{o.calibratedSohPct.toFixed(2)} %</td>
                  <td>{Math.round(o.predictedRulCycles)} / {o.actualRulCycles}</td>
                  <td>{o.calibrationLabel ? 'model + cal. label' : 'model input'}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </Faceplate>
      )}
    </section>
  );
});
