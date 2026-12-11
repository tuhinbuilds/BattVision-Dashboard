/**
 * LifeRing: state of health as a precision dial.
 *   - the scale runs 50 → 100 % (labelled at both ends); below 80 % is end of life,
 *     drawn hatched in ember, with a flare notch at the 80 % line;
 *   - the arc fills to the SoH: solid when measured, half-tone when a model estimates it,
 *     hatched when simulated (the same language as the provenance glyph);
 *   - every past capacity test sits on the inner track at its SoH, the latest one ringed;
 *   - the centre carries the number, where it comes from, and the RUL.
 * With no SoH the dial stays an empty instrument and says why.
 */
import { memo, useId } from 'react';
import { fmt, isValidNumber } from '../lib/format';
import type { CapacityTestRecord } from '../services/capacityTest';
import { ProvenanceGlyph } from '../ui/ProvenanceGlyph';
import { RollingNumber } from '../ui/RollingNumber';
import { EOL_SOH_PCT, rulErrorText, rulEstimateText, sohErrorText, sohEstimateText } from './model';
import type { HealthSummary } from './summary';

const SIZE = 400;
const C = SIZE / 2;
const R = 150; // main track radius
const TRACK = 14;
const START = -150; // degrees from 12 o'clock, clockwise
const SWEEP = 300;
const MIN = 50;
const MAX = 100;

const angleOf = (pct: number) => START + ((Math.max(MIN, Math.min(MAX, pct)) - MIN) / (MAX - MIN)) * SWEEP;
const polar = (deg: number, r: number): [number, number] => {
  const a = ((deg - 90) * Math.PI) / 180;
  return [C + r * Math.cos(a), C + r * Math.sin(a)];
};
function arc(fromDeg: number, toDeg: number, r: number): string {
  const [x0, y0] = polar(fromDeg, r);
  const [x1, y1] = polar(toDeg, r);
  const large = toDeg - fromDeg > 180 ? 1 : 0;
  return `M${x0.toFixed(2)} ${y0.toFixed(2)} A${r} ${r} 0 ${large} 1 ${x1.toFixed(2)} ${y1.toFixed(2)}`;
}
/** Arc length for a stroke-dash fill animation. */
const arcLen = (fromDeg: number, toDeg: number, r: number) => (Math.PI * r * (toDeg - fromDeg)) / 180;

interface Props {
  summary: HealthSummary;
  /** Tests to mark on the dial (only those that set a SoH). */
  tests: CapacityTestRecord[];
}

export const LifeRing = memo(function LifeRing({ summary, tests }: Props) {
  const uid = useId().replace(/:/g, '');
  const { soh, rul, basis, eol, errors, model, measured, isReferenceFallback } = summary;
  // Model 2.0.0 states the stage, its tier and its measured band; an older card only its error.
  const staged = basis === 'MODEL' && model.stage !== null;
  const sohError = staged ? sohEstimateText(model) : basis === 'MODEL' || basis === 'REPLAY' ? sohErrorText(errors.soh) : null;
  const v = soh.value;
  const has = isValidNumber(v);
  const fillTo = has ? angleOf(v) : START;
  const fullLen = arcLen(START, START + SWEEP, R);
  const fillLen = arcLen(START, fillTo, R);
  const eolDeg = angleOf(EOL_SOH_PCT);
  const below = has && v < EOL_SOH_PCT;
  const ticks: { pct: number; major: boolean }[] = [];
  for (let p = MIN; p <= MAX; p += 2) ticks.push({ pct: p, major: p % 10 === 0 });
  const latestId = summary.test?.testId ?? null;

  const refCell = model.referenceDemo?.cellId ?? 'Severson';
  const basisText =
    basis === 'TEST'
      ? soh.provenance === 'SIMULATED'
        ? 'Simulated capacity test'
        : 'Measured by capacity test'
      : basis === 'MODEL'
      ? isReferenceFallback
        ? `Reference demo · ${refCell}${sohError ? ` · ${sohError}` : ''}`
        : `Estimated for this pack${sohError ? ` · ${sohError}` : ''}`
      : basis === 'REPLAY'
      ? `Predicted SoH · ${soh.source}${sohError ? ` · ${sohError}` : ''}`
      : soh.source;
  // Inside the dial only short words fit (its inner circle is ~70 % of the ring's width); the
  // error figures and reasons go in the notes right under it, so nothing runs over the arc.
  const centreBasis =
    basis === 'TEST' ? basisText : basis === 'MODEL' ? (isReferenceFallback ? `Reference demo · ${refCell}` : 'Estimated for this pack') : basis === 'REPLAY' ? 'Predicted SoH · simulated replay' : null;
  const rulValid = isValidNumber(rul.value);
  const notes: string[] = [];
  if (sohError) notes.push(`SoH ${sohError}`);
  if (!centreBasis) notes.push(`SoH: ${soh.source}`);
  if (isReferenceFallback) notes.push(`Reference source: held-out cell ${refCell} · physical pack not yet calibrated`);
  if (basis === 'MODEL' && measured) notes.push(`Measured ${fmt(measured.soh.value, '%', 1)} · ${measured.text}`);
  notes.push(rulValid ? `RUL ${staged ? `indicative · ${rulEstimateText(model)}` : rulErrorText(errors.rul)}` : `RUL: ${rul.source}`);
  const when = summary.test ? new Date(summary.test.endedAt ?? summary.test.startedAt).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' }) : null;

  return (
    <>
    <figure className="o-ring" data-basis={basis} data-p={soh.provenance} data-eol={below || undefined} data-ref={isReferenceFallback || undefined}>
      <svg viewBox={`0 0 ${SIZE} ${SIZE}`} role="img" aria-label={has ? `State of health ${v.toFixed(1)} percent, ${basisText}` : `State of health unavailable: ${basisText}`}>
        <defs>
          <pattern id={`${uid}-hatch`} width="6" height="6" patternUnits="userSpaceOnUse" patternTransform="rotate(45)">
            <rect width="6" height="6" fill="rgba(182,227,90,0.28)" />
            <rect width="2.4" height="6" fill="rgba(182,227,90,0.95)" />
          </pattern>
          <pattern id={`${uid}-eol`} width="5" height="5" patternUnits="userSpaceOnUse" patternTransform="rotate(45)">
            <rect width="1.4" height="5" fill="rgba(255,181,71,0.32)" />
          </pattern>
          <radialGradient id={`${uid}-glow`} cx="50%" cy="50%" r="50%">
            <stop offset="55%" stopColor="rgba(182,227,90,0.10)" />
            <stop offset="100%" stopColor="rgba(182,227,90,0)" />
          </radialGradient>
        </defs>

        {has && <circle cx={C} cy={C} r={R + 30} fill={`url(#${uid}-glow)`} className="o-ring__glow" />}

        {/* ticks and scale */}
        {ticks.map((t) => {
          const d = angleOf(t.pct);
          const [x0, y0] = polar(d, R + TRACK / 2 + 6);
          const [x1, y1] = polar(d, R + TRACK / 2 + (t.major ? 18 : 11));
          return <line key={t.pct} x1={x0} y1={y0} x2={x1} y2={y1} className={t.major ? 'o-ring__tick o-ring__tick--major' : 'o-ring__tick'} />;
        })}
        {[50, 60, 70, 80, 90, 100].map((p) => {
          const [x, y] = polar(angleOf(p), R + TRACK / 2 + 34);
          return (
            <text key={p} x={x} y={y} className="o-ring__scale" textAnchor="middle" dominantBaseline="middle" data-eol={p === EOL_SOH_PCT || undefined}>
              {p === MIN || p === MAX ? `${p}%` : p}
            </text>
          );
        })}

        {/* track: the end-of-life zone hatched in ember, the healthy zone plain */}
        <path d={arc(START, START + SWEEP, R)} className="o-ring__track" strokeWidth={TRACK} />
        <path d={arc(START, eolDeg, R)} stroke={`url(#${uid}-eol)`} strokeWidth={TRACK} fill="none" />

        {/* the SoH */}
        {has && (
          <path
            d={arc(START, START + SWEEP, R)}
            className="o-ring__fill"
            stroke={soh.provenance === 'SIMULATED' ? `url(#${uid}-hatch)` : undefined}
            strokeWidth={TRACK}
            style={{ strokeDasharray: `${fillLen} ${fullLen}` }}
          />
        )}
        {has && (() => {
          const [x, y] = polar(fillTo, R);
          return <circle cx={x} cy={y} r={TRACK / 2 + 3} className="o-ring__head" />;
        })()}

        {/* end of life notch */}
        {(() => {
          const [x0, y0] = polar(eolDeg, R - TRACK / 2 - 8);
          const [x1, y1] = polar(eolDeg, R + TRACK / 2 + 20);
          return <line x1={x0} y1={y0} x2={x1} y2={y1} className="o-ring__eol" />;
        })()}

        {/* past tests on the inner track */}
        {tests.map((t) => {
          if (!isValidNumber(t.sohPct)) return null;
          const [x, y] = polar(angleOf(t.sohPct), R - TRACK / 2 - 12);
          const latest = t.testId === latestId;
          return (
            <g key={t.testId} className="o-ring__test" data-sim={t.provenance === 'SIMULATED' || undefined} data-latest={latest || undefined}>
              {latest && <circle cx={x} cy={y} r={7.5} className="o-ring__test-halo" />}
              <circle cx={x} cy={y} r={3.6} />
              <title>{`${t.testId}: ${t.sohPct.toFixed(1)} %`}</title>
            </g>
          );
        })}
      </svg>

      <figcaption className="o-ring__centre">
        <span className="o-ring__label">
          <ProvenanceGlyph provenance={soh.provenance} stale={soh.stale} source={soh.source} />
          State of health
        </span>
        <span className="o-ring__num" data-missing={!has || undefined}>
          {has ? <RollingNumber text={v.toFixed(1)} /> : '—'}
          {has && <small>%</small>}
        </span>
        {centreBasis && <span className="o-ring__basis">{centreBasis}{when ? ` · ${when}` : ''}</span>}
        <span className="o-ring__rule" aria-hidden="true" />
        <span className="o-ring__rul">
          <ProvenanceGlyph provenance={rul.provenance} source={rul.source} />
          <span>RUL</span>
          <b data-missing={!rulValid || undefined}>{rulValid ? Math.round(rul.value as number).toLocaleString() : '—'}</b>
          <em>
            {rulValid && eol && isValidNumber(eol.rulLo) && isValidNumber(eol.rulHi)
              ? `cycles · ${Math.round(eol.rulLo).toLocaleString()}–${Math.round(eol.rulHi).toLocaleString()}`
              : basis === 'REPLAY' ? 'predicted cycles' : 'cycles to 80\u00a0%'}
          </em>
        </span>
      </figcaption>
    </figure>
    <ul className="o-ring__notes">
      {below && <li className="o-ring__warn">Below the 80&nbsp;% end-of-life line ({fmt(v, '%', 1)})</li>}
      {notes.map((n) => <li key={n}>{n}</li>)}
    </ul>
    </>
  );
});
