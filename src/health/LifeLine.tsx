/**
 * Life line: capacity (SoH %) against cycles.
 *   - measured capacity tests as points (hollow and hatched when simulated);
 *   - the reference ageing curve, dashed and labelled with what it is (never this pack);
 *   - the 80 % end-of-life line;
 *   - the model's projection with its uncertainty band and the EoL crossing, all read off
 *     the same projection (audit M-8), and drawn only when a model provides one.
 */
import { memo, useMemo, useRef } from 'react';
import { isValidNumber } from '../lib/format';
import { testCycle, type CapacityTestRecord } from '../services/capacityTest';
import { useWidth } from '../ui/hooks';
import { EOL_SOH_PCT, projectionEol, type Projection, type ReferenceCurve, type ReferenceDemo } from './model';

interface Props {
  tests: CapacityTestRecord[];
  reference: ReferenceCurve | null;
  projection: Projection | null;
  /** Optional held-out Severson trace + model curve in hardware presentation mode. */
  referenceDemo?: ReferenceDemo | null;
  /** Current cycle position (for the "now" marker), if known. */
  nowCycle: number | null;
  height?: number;
}

const Y_MIN = 60;
const Y_MAX = 104;
const PAD = { l: 44, r: 18, t: 16, b: 34 };

function niceStep(span: number): number {
  const raw = span / 6;
  const p = 10 ** Math.floor(Math.log10(raw));
  return [1, 2, 2.5, 5, 10].map((m) => m * p).find((s) => s >= raw) ?? raw;
}

export const LifeLine = memo(function LifeLine({ tests, reference, projection, referenceDemo = null, nowCycle, height = 300 }: Props) {
  const ref = useRef<HTMLDivElement>(null);
  const width = useWidth(ref, 640);
  const points = useMemo(
    () =>
      tests
        .filter((t) => t.status === 'COMPLETED' && isValidNumber(t.sohPct) && isValidNumber(testCycle(t)))
        .map((t) => ({ t, x: testCycle(t) as number, y: t.sohPct as number })),
    [tests]
  );
  const eol = projection ? projectionEol(projection) : null;
  const demoPts = referenceDemo?.timeline ?? [];

  const xMax = Math.max(
    100,
    reference ? reference.points[reference.points.length - 1][0] : 0,
    projection ? projection.cycles[projection.cycles.length - 1] : 0,
    demoPts.length ? demoPts[demoPts.length - 1].cycle : 0,
    ...points.map((p) => p.x * 1.25),
    nowCycle !== null ? nowCycle * 1.25 : 0
  );
  const w = Math.max(240, width);
  const iw = w - PAD.l - PAD.r;
  const ih = height - PAD.t - PAD.b;
  const sx = (c: number) => PAD.l + (c / xMax) * iw;
  const sy = (p: number) => PAD.t + (1 - (Math.max(Y_MIN, Math.min(Y_MAX, p)) - Y_MIN) / (Y_MAX - Y_MIN)) * ih;
  const line = (xs: number[], ys: number[]) => xs.map((x, k) => `${k ? 'L' : 'M'}${sx(x).toFixed(1)} ${sy(ys[k]).toFixed(1)}`).join('');
  const step = niceStep(xMax);
  const xTicks: number[] = [];
  for (let c = 0; c <= xMax + 1e-9; c += step) xTicks.push(c);

  const refPath = reference ? line(reference.points.map((p) => p[0]), reference.points.map((p) => p[1])) : null;
  const demoActualPath = demoPts.length >= 2 ? line(demoPts.map((p) => p.cycle), demoPts.map((p) => p.actualSohPct)) : null;
  const demoPredPath = demoPts.length >= 2 ? line(demoPts.map((p) => p.cycle), demoPts.map((p) => p.calibratedSohPct)) : null;
  const band = projection
    ? `${line(projection.cycles, projection.hi)}L${[...projection.cycles].reverse().map((c, k) => `${sx(c).toFixed(1)} ${sy(projection.lo[projection.lo.length - 1 - k]).toFixed(1)}`).join('L')}Z`
    : null;
  const projPath = projection ? line(projection.cycles, projection.mean) : null;
  const ariaParts = [
    points.length ? `${points.length} capacity test${points.length === 1 ? '' : 's'}, latest ${points[points.length - 1].y.toFixed(1)} %` : 'no capacity tests',
    reference ? reference.label : null,
    eol?.atCycle ? `end of life projected at cycle ${Math.round(eol.atCycle)}` : 'no projection',
  ].filter(Boolean);

  return (
    <div className="o-lifeline" ref={ref}>
      <svg width={w} height={height} role="img" aria-label={`Capacity against cycles: ${ariaParts.join('; ')}`}>
        <defs>
          <filter id="o-band-soft" x="-5%" y="-20%" width="110%" height="140%">
            <feGaussianBlur stdDeviation="2.2" />
          </filter>
          <pattern id="o-pt-hatch" width="4" height="4" patternUnits="userSpaceOnUse" patternTransform="rotate(45)">
            <rect width="1.4" height="4" fill="#b6e35a" />
          </pattern>
        </defs>
        {/* grid */}
        {[60, 70, 80, 90, 100].map((p) => (
          <g key={p}>
            <line x1={PAD.l} x2={w - PAD.r} y1={sy(p)} y2={sy(p)} className="o-lifeline__grid" />
            <text x={PAD.l - 8} y={sy(p)} className="o-lifeline__ytick" textAnchor="end" dominantBaseline="middle">{p}</text>
          </g>
        ))}
        {xTicks.map((c) => (
          <text key={c} x={sx(c)} y={height - PAD.b + 18} className="o-lifeline__xtick" textAnchor="middle">{Math.round(c)}</text>
        ))}
        <text x={w - PAD.r} y={height - 4} className="o-lifeline__axis" textAnchor="end">cycles</text>
        <text x={4} y={PAD.t - 4} className="o-lifeline__axis">SoH %</text>

        {/* end of life */}
        <line x1={PAD.l} x2={w - PAD.r} y1={sy(EOL_SOH_PCT)} y2={sy(EOL_SOH_PCT)} className="o-lifeline__eol" />
        <text x={PAD.l + 6} y={sy(EOL_SOH_PCT) - 6} className="o-lifeline__eol-label">end of life 80 %</text>

        {/* reference (dashed, never this pack) */}
        {refPath && <path d={refPath} className="o-lifeline__ref" data-status={reference?.status} />}

        {/* hardware presentation reference demo trajectory (when pack history unavailable) */}
        {demoActualPath && <path d={demoActualPath} className="o-lifeline__refdemo-act" />}
        {demoPredPath && <path d={demoPredPath} className="o-lifeline__proj" />}
        {referenceDemo?.calibrationLabels.map((lbl) => (
          <g key={`ref-lbl-${lbl.cycle}`} className="o-lifeline__refdemo-pt">
            <circle cx={sx(lbl.cycle)} cy={sy(lbl.measuredSohPct)} r={4} />
            <title>{`Reference calibration label cycle ${lbl.cycle}: measured ${lbl.measuredSohPct.toFixed(1)} %, calibrated model ${lbl.calibratedSohPct.toFixed(1)} %`}</title>
          </g>
        ))}
        {referenceDemo && (
          <g className="o-lifeline__refdemo-now">
            <line x1={sx(referenceDemo.currentCycle)} x2={sx(referenceDemo.currentCycle)} y1={PAD.t} y2={height - PAD.b} />
            <text x={sx(referenceDemo.currentCycle) + 4} y={PAD.t + 10}>ref c.{referenceDemo.currentCycle}</text>
          </g>
        )}

        {/* the model: band, line and EoL crossing, all from one projection */}
        {band && <path d={band} className="o-lifeline__band" filter="url(#o-band-soft)" />}
        {projPath && <path d={projPath} className="o-lifeline__proj" />}
        {eol && isValidNumber(eol.atCycle) && (
          <g className="o-lifeline__cross">
            {isValidNumber(eol.earliest) && isValidNumber(eol.latest) && (
              <line x1={sx(eol.earliest)} x2={sx(eol.latest)} y1={sy(EOL_SOH_PCT)} y2={sy(EOL_SOH_PCT)} className="o-lifeline__cross-band" />
            )}
            <line x1={sx(eol.atCycle)} x2={sx(eol.atCycle)} y1={sy(EOL_SOH_PCT)} y2={height - PAD.b} className="o-lifeline__cross-drop" />
            <circle cx={sx(eol.atCycle)} cy={sy(EOL_SOH_PCT)} r={4.5} />
          </g>
        )}

        {/* now */}
        {nowCycle !== null && (
          <g className="o-lifeline__now">
            <line x1={sx(nowCycle)} x2={sx(nowCycle)} y1={PAD.t} y2={height - PAD.b} />
            <text x={sx(nowCycle) + 4} y={height - PAD.b - 6}>now</text>
          </g>
        )}

        {/* measured (or simulated) capacity tests */}
        {points.map(({ t, x, y }, k) => (
          <g key={t.testId} className="o-lifeline__pt" data-sim={t.provenance === 'SIMULATED' || undefined}>
            <circle cx={sx(x)} cy={sy(y)} r={5.5} fill={t.provenance === 'SIMULATED' ? 'url(#o-pt-hatch)' : undefined} />
            {k === points.length - 1 && (
              <text x={sx(x) + 10} y={sy(y) - 8} className="o-lifeline__pt-label">{y.toFixed(1)} %</text>
            )}
            <title>{`${t.testId}: ${y.toFixed(1)} % at cycle ${x.toFixed(1)}`}</title>
          </g>
        ))}
        {!points.length && !referenceDemo && (
          <text x={PAD.l + iw / 2} y={sy(72)} textAnchor="middle" className="o-lifeline__empty">No capacity test on this chart yet</text>
        )}
      </svg>
    </div>
  );
});
