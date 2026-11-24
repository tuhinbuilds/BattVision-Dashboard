/**
 * 2D fallback in the same language as the 3D pack: a 2.5D elevation (front cell plus its
 * parallel partner behind it), SoC glow level, caps tinted by the nearest cell probe,
 * alternating busbars, the current drawn as moving dashes (direction = sign, speed = |I|),
 * and alert rings at the exact spot. Used for reduced motion, no WebGL, or slow devices.
 * Under reduced motion the dashes stand still and small arrows show the direction.
 */
import { useId, useRef } from 'react';
import { useUnitsPerPixel } from '../ui/hooks';
import { fmt } from '../lib/format';
import { busbarOnTop } from './geometry';
import { FLOW_COLOR, groupTooltip, heatColor, type PackView } from './packModel';

interface Pack2DProps {
  view: PackView;
  seriesCount: number;
  parallelCount: number;
  hover: number | null;
  focus: number | null;
  onHover: (i: number | null) => void;
  onFocus: (i: number | null) => void;
  reducedMotion: boolean;
}

const W = 760;
const H = 400;
const TOP = 92;
const BOTTOM = 292;
const CELL_W = 64;
const BACK_DX = 22;
const BACK_DY = -16;

export function Pack2D({ view, seriesCount: S, parallelCount: P, hover, focus, onHover, onFocus, reducedMotion }: Pack2DProps) {
  const uid = useId().replace(/:/g, '');
  const svgRef = useRef<SVGSVGElement>(null);
  const unitsPerPx = useUnitsPerPixel(svgRef, W, H);
  const pitch = 132;
  const x0 = W / 2 - ((S - 1) * pitch) / 2 - 40;
  const gx = (k: number) => x0 + k * pitch;
  const flowCol = view.live ? FLOW_COLOR[view.flow] : FLOW_COLOR.none;
  const socFrac = view.soc === null ? 0 : view.soc / 100;
  const moving = view.live && (view.flow === 'discharge' || view.flow === 'charge');
  const durationS = moving ? Math.max(0.7, 6 / (0.25 + view.magnitude * 3)) : 0;

  // current path through the pack (B- -> S1 -> ... -> Sn -> B+)
  const top = TOP - 10;
  const bottom = BOTTOM + 10;
  let d = `M ${gx(0) - 70} ${bottom}`;
  for (let k = 0; k < S; k++) {
    const exitTop = k < S - 1 ? busbarOnTop(k) : !busbarOnTop(k - 1);
    d += ` L ${gx(k)} ${exitTop ? bottom : top} L ${gx(k)} ${exitTop ? top : bottom}`;
  }
  const lastTop = !busbarOnTop(S - 2);
  const endY = lastTop ? top : bottom;
  const hsX = gx(S - 1) + 150;
  d += ` L ${hsX - 30} ${endY}`;

  const probePos = (id: string) => {
    const ks = view.groups.filter((g) => g.probe?.id === id).map((g) => g.index);
    if (!ks.length) return null;
    return { x: ks.reduce((a, k) => a + gx(k), 0) / ks.length + BACK_DX / 2, y: TOP - 34 };
  };

  return (
    <svg ref={svgRef} className="o-pack2d" style={{ '--u': unitsPerPx } as React.CSSProperties} viewBox={`0 0 ${W} ${H}`} role="img" aria-label="Battery pack, two-dimensional view" data-flow={view.live ? view.flow : 'none'}>
      <defs>
        <linearGradient id={`core${uid}`} x1="0" y1="1" x2="0" y2="0">
          <stop offset="0" stopColor={flowCol} stopOpacity="0.95" />
          <stop offset="1" stopColor={flowCol} stopOpacity="0.55" />
        </linearGradient>
        <radialGradient id={`plinth${uid}`} cx="0.5" cy="0.5" r="0.5">
          <stop offset="0" stopColor="#1a2223" />
          <stop offset="1" stopColor="#07090a" stopOpacity="0" />
        </radialGradient>
        <marker id={`arrow${uid}`} viewBox="0 0 10 10" refX="5" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse">
          <path d="M0 0 L10 5 L0 10 z" fill={flowCol} />
        </marker>
      </defs>

      <ellipse cx={W / 2 - 20} cy={BOTTOM + 34} rx={W * 0.48} ry={44} fill={`url(#plinth${uid})`} />

      {/* back row first (the parallel partner of each front cell) */}
      {view.groups.map((g, k) =>
        P > 1 ? (
          <g key={`b${g.id}`} opacity={focus === null || focus === k ? 0.55 : 0.2}>
            <rect x={gx(k) - CELL_W / 2 + BACK_DX} y={TOP + BACK_DY} width={CELL_W} height={BOTTOM - TOP} rx={12} className="o-pack2d__shell" />
            <rect x={gx(k) - CELL_W / 2 + BACK_DX} y={TOP + BACK_DY - 6} width={CELL_W} height={10} rx={5} fill={heatColor(g.probe?.heat ?? null)} />
          </g>
        ) : null
      )}

      {/* busbars */}
      {Array.from({ length: S - 1 }, (_, k) => {
        const y = busbarOnTop(k) ? TOP - 12 : BOTTOM + 6;
        return <rect key={k} x={gx(k) - 18} y={y} width={pitch + 36 + BACK_DX} height={7} rx={2} className="o-pack2d__bar" />;
      })}

      {/* front row */}
      {view.groups.map((g, k) => {
        const emph = focus === null || focus === k;
        const innerH = BOTTOM - TOP - 26;
        const h = Math.max(2, socFrac * innerH);
        return (
          <g
            key={g.id}
            className="o-pack2d__group"
            data-hover={hover === k || undefined}
            opacity={emph ? 1 : 0.35}
            tabIndex={-1}
            onMouseEnter={() => onHover(k)}
            onMouseLeave={() => onHover(null)}
            onClick={() => onFocus(focus === k ? null : k)}
          >
            <title>{groupTooltip(g)}</title>
            <rect x={gx(k) - CELL_W / 2} y={TOP} width={CELL_W} height={BOTTOM - TOP} rx={14} className="o-pack2d__shell o-pack2d__shell--front" />
            {view.soc !== null && (
              <rect x={gx(k) - CELL_W / 2 + 12} y={BOTTOM - 13 - h} width={CELL_W - 24} height={h} rx={8} fill={`url(#core${uid})`} className="o-pack2d__core" />
            )}
            <rect x={gx(k) - CELL_W / 2} y={TOP - 7} width={CELL_W} height={12} rx={6} fill={heatColor(g.probe?.heat ?? null)} />
            <text x={gx(k)} y={BOTTOM + 52} textAnchor="middle" className="o-pack2d__id">{g.id}</text>
            <text x={gx(k)} y={BOTTOM + 72} textAnchor="middle" className="o-pack2d__v">{fmt(g.voltage.value, 'V', 3)}</text>
            {g.alert !== 'none' && (
              <circle cx={gx(k) + BACK_DX / 2} cy={(TOP + BOTTOM) / 2} r={CELL_W} className="o-pack2d__pulse" data-level={g.alert} />
            )}
          </g>
        );
      })}

      {/* the current */}
      <path d={d} className="o-pack2d__path" />
      {view.live && (
        <path
          d={d}
          className="o-pack2d__flow"
          stroke={flowCol}
          data-moving={moving && !reducedMotion ? 'true' : undefined}
          data-dir={view.flow === 'charge' ? 'rev' : 'fwd'}
          style={{ animationDuration: `${durationS.toFixed(2)}s`, opacity: moving ? 0.5 + view.magnitude * 0.5 : 0.18 }}
          markerMid={moving && reducedMotion ? `url(#arrow${uid})` : undefined}
        />
      )}

      {/* probes */}
      {view.probes
        .filter((p) => p.role === 'CELL')
        .map((p) => {
          const pos = probePos(p.id);
          if (!pos) return null;
          return (
            <g key={p.id}>
              <circle cx={pos.x} cy={pos.y} r={9} fill={heatColor(p.heat)} className="o-pack2d__probe" />
              <text x={pos.x} y={pos.y - 16} textAnchor="middle" className="o-pack2d__plabel">{`${p.id} ${fmt(p.value, '°C', 1)}`}</text>
              {p.alert !== 'none' && <circle cx={pos.x} cy={pos.y} r={18} className="o-pack2d__pulse" data-level={p.alert} />}
            </g>
          );
        })}

      {/* load-bank heatsink (T3) */}
      {view.heatsink && (
        <g>
          {Array.from({ length: 6 }, (_, i) => (
            <rect key={i} x={hsX - 28 + i * 11} y={endY - 34} width={5} height={58} rx={1.5} fill="#55605b" />
          ))}
          <rect x={hsX - 34} y={endY + 20} width={68} height={8} rx={2} fill={heatColor(view.heatsink.heat)} />
          <text x={hsX + 34} y={endY - 46} textAnchor="end" className="o-pack2d__plabel">{`${view.heatsink.id} ${fmt(view.heatsink.value, '°C', 1)}`}</text>
          {view.heatsink.alert !== 'none' && <circle cx={hsX} cy={endY} r={44} className="o-pack2d__pulse" data-level={view.heatsink.alert} />}
        </g>
      )}
      <text x={gx(0) - 70} y={bottom + 22} className="o-pack2d__term">B−</text>
      <text x={hsX + 34} y={endY + (lastTop ? -58 : 50)} textAnchor="end" className="o-pack2d__term">load bank</text>
    </svg>
  );
}
