/**
 * Scope: the one chart primitive (uPlot), styled as an instrument trace.
 *
 * - hairline grid, mono axes, local-time x axis that adapts to the span;
 * - optional fixed time window (`xRange`) so stacked scopes line up exactly;
 * - min-max bands (`band: 'low' | 'high'` series, filled between);
 * - current traces coloured by direction (`color: 'direction'`: olivine above 0 A for
 *   discharge, ion cyan below for charge);
 * - warning / critical limit lines;
 * - a crosshair synchronised across scopes with the same `syncKey` (matched by time);
 * - brush-to-zoom (`onSelectRange`) and a cursor callback (`onCursor`);
 * - gaps where data is missing, and decimation to at most one point per pixel column
 *   (band edges keep their true min / max).
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import uPlot from 'uplot';
import 'uplot/dist/uPlot.min.css';
import { downsampleMinMax } from '../lib/downsample';
import { EmptyState } from './EmptyState';

export interface ScopeSeries {
  label: string;
  values: (number | null)[];
  /** CSS colour, a token like "var(--flow)", or 'direction' (sign-coloured current). */
  color: string;
  unit?: string;
  /** Scale key; series with different units should use different scales. */
  scale?: string;
  width?: number;
  dash?: number[];
  /** Band edge: drawn as a filled area between the 'low' and 'high' series of the same `bandOf`. */
  band?: 'low' | 'high';
  bandOf?: string;
}

export interface ScopeLimit {
  value: number;
  tone: 'warn' | 'crit';
  label: string;
  scale?: string;
}

interface ScopeProps {
  /** Epoch milliseconds, one per sample. */
  x: number[];
  series: ScopeSeries[];
  height?: number;
  limits?: ScopeLimit[];
  /** Cursor sync group: scopes with the same key share the crosshair (matched by time). */
  syncKey?: string;
  /** Fixed y range per scale, e.g. { v: [10, 15] }. */
  ranges?: Record<string, [number, number]>;
  /** Fixed time window in epoch ms; otherwise the data's own extent. */
  xRange?: [number, number] | null;
  /** Draw the time axis (stacked lanes show it only on the last one). */
  xAxis?: boolean;
  /** Y axis label formatter; by default the decimals follow the tick step, so labels never repeat. */
  yFormat?: (v: number, decimals: number) => string;
  /** Brush-to-zoom: called with the selected time range (epoch ms). */
  onSelectRange?: (fromMs: number, toMs: number) => void;
  /** Cursor position in epoch ms, or null when the pointer leaves. */
  onCursor?: (ms: number | null) => void;
  emptyReason?: string;
  ariaLabel: string;
}

const AXIS_FONT = '12px "Geist Mono Variable", ui-monospace, monospace';
const OLIVINE = '#b6e35a';
const ION = '#4fd8e8';

function cssColor(value: string, el: Element): string {
  const m = value.match(/^var\((--[^)]+)\)$/);
  if (!m) return value;
  return getComputedStyle(el).getPropertyValue(m[1]).trim() || '#8a968e';
}

function withAlpha(hex: string, alpha: number): string {
  const h = hex.replace('#', '');
  if (h.length !== 6) return hex;
  const n = parseInt(h, 16);
  return `rgba(${(n >> 16) & 255},${(n >> 8) & 255},${n & 255},${alpha})`;
}

const pad = (n: number) => String(n).padStart(2, '0');
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** Local-time tick labels; the page names the zone. */
/** Decimals needed to tell adjacent ticks apart (0..4). */
export function tickDecimals(ticks: number[]): number {
  if (ticks.length < 2) return ticks.length && Number.isInteger(ticks[0]) ? 0 : 1;
  const step = Math.abs(ticks[1] - ticks[0]);
  if (!(step > 0)) return 1;
  return Math.max(0, Math.min(4, Math.ceil(-Math.log10(step) - 1e-9)));
}

/**
 * y range for an auto scale. uPlot widens a flat series by orders of magnitude (12.9 V became
 * 0-20 V); readings at the DALY's 0.1 V / 0.1 A steps are often flat, so a flat series gets a
 * small band around its value instead. Anything else keeps uPlot's own padded range.
 */
export function autoRange(_u: uPlot | null, min: number | null, max: number | null): [number, number] {
  if (min === null || max === null || !Number.isFinite(min) || !Number.isFinite(max)) return [0, 1];
  if (max - min < 1e-9) {
    const d = Math.max(Math.abs(min) * 0.01, 0.05);
    return [min - d, max + d];
  }
  return uPlot.rangeNum(min, max, 0.1, true) as [number, number];
}

export function timeTick(sec: number, spanSec: number): string {
  const d = new Date(sec * 1000);
  if (spanSec > 2 * 86400) return `${d.getDate()} ${MONTHS[d.getMonth()]}`;
  if (spanSec > 6 * 3600) return `${d.getDate()} ${MONTHS[d.getMonth()]} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
  if (spanSec > 15 * 60) return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

/** Stroke that is olivine above 0 (discharge) and ion cyan below 0 (charge). */
function directionStroke(scaleKey: string) {
  return (u: uPlot): CanvasGradient | string => {
    const top = u.bbox.top;
    const h = u.bbox.height;
    if (!h) return OLIVINE;
    const y0 = u.valToPos(0, scaleKey, true);
    const f = Math.max(0, Math.min(1, (y0 - top) / h));
    const g = u.ctx.createLinearGradient(0, top, 0, top + h);
    g.addColorStop(0, OLIVINE);
    g.addColorStop(f, OLIVINE);
    g.addColorStop(f, ION);
    g.addColorStop(1, ION);
    return g;
  };
}

export function Scope({
  x, series, height = 220, limits = [], syncKey, ranges, xRange = null, xAxis = true, yFormat,
  onSelectRange, onCursor, emptyReason, ariaLabel,
}: ScopeProps) {
  const hostRef = useRef<HTMLDivElement>(null);
  const plotRef = useRef<uPlot | null>(null);
  const [width, setWidth] = useState(0);
  const xRangeRef = useRef<[number, number] | null>(xRange);
  xRangeRef.current = xRange;
  const cbRef = useRef({ onSelectRange, onCursor });
  cbRef.current = { onSelectRange, onCursor };

  useEffect(() => {
    const el = hostRef.current;
    if (!el) return;
    const ro = new ResizeObserver(([entry]) => setWidth(Math.floor(entry.contentRect.width)));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const hasData = x.length > 0 && series.some((s) => s.values.some((v) => v !== null));
  const shape =
    series.map((s) => `${s.label}|${s.scale ?? 'y'}|${s.color}|${s.band ?? ''}|${s.dash ?? ''}`).join(',') +
    `|${limits.map((l) => `${l.value}${l.tone}${l.scale}`).join(',')}|${xAxis}|${!!onSelectRange}|${ranges ? JSON.stringify(ranges) : ''}`;

  // Decimate to <= 1 point per pixel; band edges keep their own extreme.
  const data = useMemo(() => {
    const plotWidth = Math.max(2, width - 96);
    const { x: dx, ys } = downsampleMinMax(x, series.map((s) => s.values), plotWidth, series.map((s) => (s.band === 'low' ? 'min' : s.band === 'high' ? 'max' : 'extreme')));
    return [dx.map((t) => t / 1000), ...ys] as uPlot.AlignedData;
  }, [x, series, width]);

  useEffect(() => {
    const el = hostRef.current;
    if (!el || width < 40 || !hasData) return;
    const grid = { stroke: 'rgba(138,150,142,0.10)', width: 1 };
    const scales: uPlot.Scales = {
      x: {
        time: true,
        range: (_u, min, max) => {
          const r = xRangeRef.current;
          return r ? [r[0] / 1000, r[1] / 1000] : [min, max === min ? min + 1 : max];
        },
      },
    };
    const scaleKeys = Array.from(new Set(series.map((s) => s.scale ?? 'y')));
    scaleKeys.forEach((k) => {
      scales[k] = ranges?.[k] ? { range: ranges[k] } : { auto: true, range: autoRange };
    });
    const axes: uPlot.Axis[] = [
      {
        show: xAxis,
        stroke: '#8a968e',
        font: AXIS_FONT,
        grid,
        ticks: { show: false },
        size: xAxis ? 28 : 0,
        space: 96,
        values: (u, ticks) => {
          const span = (u.scales.x.max ?? 0) - (u.scales.x.min ?? 0);
          return ticks.map((t) => timeTick(t, span));
        },
      },
      ...scaleKeys.map((k, i) => ({
        scale: k,
        side: i === 0 ? 3 : 1,
        stroke: '#8a968e',
        font: AXIS_FONT,
        grid: i === 0 ? grid : { show: false },
        ticks: { show: false },
        size: 52,
        values: (_u: uPlot, ticks: number[]) => {
          const d = tickDecimals(ticks);
          return ticks.map((v) => (yFormat ? yFormat(v, d) : v.toFixed(d)));
        },
      })),
    ];
    const limitPlugin: uPlot.Plugin = {
      hooks: {
        draw: [
          (u) => {
            const ctx = u.ctx;
            limits.forEach((l) => {
              const y = u.valToPos(l.value, l.scale ?? scaleKeys[0], true);
              if (!Number.isFinite(y) || y < u.bbox.top || y > u.bbox.top + u.bbox.height) return;
              ctx.save();
              ctx.strokeStyle = l.tone === 'crit' ? '#ff6a5a' : '#ffb547';
              ctx.globalAlpha = 0.7;
              ctx.setLineDash([4 * devicePixelRatio, 4 * devicePixelRatio]);
              ctx.lineWidth = devicePixelRatio;
              ctx.beginPath();
              ctx.moveTo(u.bbox.left, y);
              ctx.lineTo(u.bbox.left + u.bbox.width, y);
              ctx.stroke();
              ctx.setLineDash([]);
              ctx.globalAlpha = 0.9;
              ctx.fillStyle = ctx.strokeStyle;
              ctx.font = `${11 * devicePixelRatio}px "Geist Mono Variable", monospace`;
              ctx.textAlign = 'right';
              ctx.fillText(l.label, u.bbox.left + u.bbox.width - 4 * devicePixelRatio, y - 4 * devicePixelRatio);
              ctx.restore();
            });
          },
        ],
      },
    };
    const bands: uPlot.Band[] = [];
    series.forEach((s, i) => {
      if (s.band !== 'high') return;
      const lo = series.findIndex((o) => o.band === 'low' && o.bandOf === s.bandOf);
      if (lo >= 0) bands.push({ series: [i + 1, lo + 1], fill: withAlpha(cssColor(series[lo].color === 'direction' ? OLIVINE : series[lo].color, el), 0.16) });
    });
    const opts: uPlot.Options = {
      width,
      height,
      pxAlign: 0,
      legend: { show: false },
      cursor: {
        sync: syncKey ? { key: syncKey, scales: ['x', null] } : undefined,
        points: { size: 6, show: (_u: uPlot, si: number) => !series[si - 1]?.band } as never,
        x: true,
        y: false,
        drag: { x: !!onSelectRange, y: false, setScale: false },
      },
      select: { show: !!onSelectRange, left: 0, top: 0, width: 0, height: 0 },
      scales,
      axes,
      bands,
      series: [
        {},
        ...series.map((s) => {
          const key = s.scale ?? 'y';
          const stroke = s.color === 'direction' ? directionStroke(key) : cssColor(s.color, el);
          return {
            label: s.label,
            scale: key,
            stroke: s.band ? 'transparent' : stroke,
            width: s.band ? 0 : s.width ?? 1.6,
            dash: s.dash,
            spanGaps: false,
            points: { show: false },
          } as uPlot.Series;
        }),
      ],
      hooks: {
        setSelect: [
          (u) => {
            const sel = u.select;
            if (sel.width > 6 && cbRef.current.onSelectRange) {
              const a = u.posToVal(sel.left, 'x') * 1000;
              const b = u.posToVal(sel.left + sel.width, 'x') * 1000;
              cbRef.current.onSelectRange(Math.min(a, b), Math.max(a, b));
            }
            u.setSelect({ left: 0, top: 0, width: 0, height: 0 }, false);
          },
        ],
        setCursor: [
          (u) => {
            const cb = cbRef.current.onCursor;
            if (!cb) return;
            const left = u.cursor.left ?? -1;
            cb(left < 0 ? null : u.posToVal(left, 'x') * 1000);
          },
        ],
      },
      plugins: [limitPlugin],
    };
    const plot = new uPlot(opts, data, el);
    plotRef.current = plot;
    return () => {
      plot.destroy();
      plotRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [shape, width, height, syncKey, hasData]);

  useEffect(() => {
    plotRef.current?.setData(data);
  }, [data, xRange?.[0], xRange?.[1]]); // eslint-disable-line react-hooks/exhaustive-deps

  return (
    <div className="o-scope" role="img" aria-label={ariaLabel} data-brush={onSelectRange ? 'true' : undefined}>
      <div ref={hostRef} className="o-scope__host" style={{ height: hasData ? height : undefined }} />
      {!hasData && <EmptyState reason={emptyReason ?? 'No samples in this window.'} />}
    </div>
  );
}
