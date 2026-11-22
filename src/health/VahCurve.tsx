/**
 * Voltage against Ah drawn out of the pack: the discharge curve of a capacity test.
 * While the test runs, the head of the curve moves as the Ah are integrated (the motion is
 * the measurement). Marked: the cut-off voltage and the rated capacity.
 */
import { useMemo, useRef } from 'react';
import type { CapacityCurvePoint } from '../services/capacityTest';
import { useWidth } from '../ui/hooks';

interface Props {
  curve: CapacityCurvePoint[];
  ratedAh: number;
  cutoffV: number;
  live?: boolean;
  simulated?: boolean;
  height?: number;
}

const PAD = { l: 42, r: 16, t: 14, b: 30 };
const MAX_POINTS = 500;

function thin(curve: CapacityCurvePoint[]): CapacityCurvePoint[] {
  if (curve.length <= MAX_POINTS) return curve;
  const step = (curve.length - 1) / (MAX_POINTS - 1);
  return Array.from({ length: MAX_POINTS }, (_, k) => curve[Math.round(k * step)]);
}

export function VahCurve({ curve, ratedAh, cutoffV, live = false, simulated = false, height = 320 }: Props) {
  const ref = useRef<HTMLDivElement>(null);
  const width = useWidth(ref, 640);
  const pts = useMemo(() => thin(curve), [curve]);
  const last = pts[pts.length - 1] ?? null;
  const vMax = Math.max(14, ...pts.map((p) => p.v));
  const vMin = Math.min(cutoffV - 0.4, ...pts.map((p) => p.v));
  const xMax = Math.max(ratedAh * 1.1, (last?.ah ?? 0) * 1.05);
  const w = Math.max(240, width);
  const iw = w - PAD.l - PAD.r;
  const ih = height - PAD.t - PAD.b;
  const sx = (ah: number) => PAD.l + (ah / xMax) * iw;
  const sy = (v: number) => PAD.t + (1 - (v - vMin) / (vMax - vMin)) * ih;
  const path = pts.map((p, k) => `${k ? 'L' : 'M'}${sx(p.ah).toFixed(1)} ${sy(p.v).toFixed(1)}`).join('');
  const area = last && pts.length > 1 ? `${path}L${sx(last.ah).toFixed(1)} ${(height - PAD.b).toFixed(1)}L${sx(pts[0].ah).toFixed(1)} ${(height - PAD.b).toFixed(1)}Z` : null;
  const yTicks: number[] = [];
  for (let v = Math.ceil(vMin); v <= vMax; v += 1) yTicks.push(v);
  const xTicks: number[] = [];
  for (let a = 0; a <= xMax; a += xMax > 16 ? 4 : 2) xTicks.push(a);

  return (
    <div className="o-vah" ref={ref} data-live={live || undefined} data-sim={simulated || undefined}>
      <svg
        width={w}
        height={height}
        role="img"
        aria-label={last ? `Discharge curve: ${last.ah.toFixed(2)} amp hours drawn, pack at ${last.v.toFixed(2)} volts` : 'Discharge curve: no samples yet'}
      >
        <defs>
          <linearGradient id="o-vah-area" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stopColor="rgba(182,227,90,0.20)" />
            <stop offset="100%" stopColor="rgba(182,227,90,0)" />
          </linearGradient>
        </defs>
        {yTicks.map((v) => (
          <g key={v}>
            <line x1={PAD.l} x2={w - PAD.r} y1={sy(v)} y2={sy(v)} className="o-vah__grid" />
            <text x={PAD.l - 8} y={sy(v)} textAnchor="end" dominantBaseline="middle" className="o-vah__tick">{v}</text>
          </g>
        ))}
        {xTicks.map((a) => (
          <text key={a} x={sx(a)} y={height - PAD.b + 18} textAnchor="middle" className="o-vah__tick">{a}</text>
        ))}
        <text x={w - PAD.r} y={height - 2} textAnchor="end" className="o-vah__axis">Ah</text>
        <text x={4} y={PAD.t - 2} className="o-vah__axis">V</text>

        {/* rated capacity and cut-off */}
        <line x1={sx(ratedAh)} x2={sx(ratedAh)} y1={PAD.t} y2={height - PAD.b} className="o-vah__rated" />
        <text x={sx(ratedAh) - 6} y={PAD.t + 12} textAnchor="end" className="o-vah__mark">rated {ratedAh} Ah</text>
        <line x1={PAD.l} x2={w - PAD.r} y1={sy(cutoffV)} y2={sy(cutoffV)} className="o-vah__cutoff" />
        <text x={w - PAD.r} y={sy(cutoffV) - 6} textAnchor="end" className="o-vah__mark o-vah__mark--cut">cut-off {cutoffV.toFixed(1)} V</text>

        {area && <path d={area} fill="url(#o-vah-area)" />}
        {pts.length > 1 && <path d={path} className="o-vah__line" />}
        {last && (
          <g className="o-vah__head" transform={`translate(${sx(last.ah).toFixed(1)} ${sy(last.v).toFixed(1)})`}>
            {live && <circle key={curve.length} r={11} className="o-vah__halo" />}
            <circle r={4.5} />
          </g>
        )}
        {!last && (
          <text x={PAD.l + 12} y={PAD.t + 22} className="o-vah__empty">Waiting for the first sample…</text>
        )}
      </svg>
    </div>
  );
}
