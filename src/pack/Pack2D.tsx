/**
 * 2D fallback in the same language as the 3D pack, drawn from the same layout model
 * (geometry.ts, from shared/hardware.json "pack_layout"): a fixed oblique view from the
 * front (BMS side) and above, back row behind, front row in front. Every cell shows the
 * SoC glow level; strips on the bottom plate are drawn under the cells, strips and straps on
 * the top plate over them; the B- / B+ tabs and their leads run to the BMS. The current is
 * drawn as moving dashes along the series path, through every cell (direction = sign,
 * speed = |I|), and alert rings sit around the group they belong to. Used for reduced
 * motion, no WebGL, or slow devices. Under reduced motion the dashes stand still and small
 * arrows show the direction.
 */
import { useId, useMemo, useRef } from 'react';
import { useUnitsPerPixel } from '../ui/hooks';
import { fmt } from '../lib/format';
import { laneDirection, type PackGeometry, type Plate, type Strip, type Vec2, type Vec3 } from './geometry';
import { FLOW_COLOR, groupTooltip, heatColor, type PackView } from './packModel';

interface Pack2DProps {
  view: PackView;
  geo: PackGeometry;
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
/** View from above the front: elevation angle, and a small shear so the rows do not hide each other. */
const ELEV = (36 * Math.PI) / 180;
const SHEAR = 0.32;
const MARGIN = { top: 44, bottom: 14, side: 28 };

type Pt = [number, number];

/** Projection of the pack (cm) into the viewBox, fitted to everything that is drawn. */
function useProjection(geo: PackGeometry) {
  return useMemo(() => {
    const cos = Math.cos(ELEV);
    const sin = Math.sin(ELEV);
    const raw = (x: number, y: number, z: number): Pt => [x + z * SHEAR, -y * cos + z * sin];
    const pts: Pt[] = [];
    for (const c of geo.cells) {
      for (const dz of [-geo.cellR, geo.cellR]) {
        pts.push(raw(c.x - geo.cellR, geo.cellH + 0.3, c.z + dz), raw(c.x + geo.cellR, -0.2, c.z + dz));
      }
    }
    for (const t of geo.terminals) for (const p of t.lead) pts.push(raw(...p));
    if (geo.bms) {
      const b = geo.bms;
      for (const x of [b.x0, b.x1]) for (const z of [b.z - b.depth / 2, b.z + b.depth / 2]) pts.push(raw(x, 0, z), raw(x, 0.4, z));
    }
    const xs = pts.map((p) => p[0]);
    const ys = pts.map((p) => p[1]);
    const [x0, x1, y0, y1] = [Math.min(...xs), Math.max(...xs), Math.min(...ys), Math.max(...ys)];
    // room for the labels: back-row labels above the pack, front-row ones under it (or above the BMS)
    const bottom = MARGIN.bottom + (geo.bms ? 0 : 30);
    const k = Math.min((W - 2 * MARGIN.side - 30) / (x1 - x0), (H - MARGIN.top - bottom) / (y1 - y0));
    const ox = (W - (x1 - x0) * k) / 2 - x0 * k;
    const oy = MARGIN.top - y0 * k;
    const at = (x: number, y: number, z: number): Pt => {
      const [px, py] = raw(x, y, z);
      return [ox + px * k, oy + py * k];
    };
    return { at, k, cos, sin };
  }, [geo]);
}

const pts = (list: Pt[]) => list.map((p) => `${p[0].toFixed(1)},${p[1].toFixed(1)}`).join(' ');

/** A strip's outline on its plate: a band w wide, stretched to cover the cell ends it joins. */
function stripPolygon(s: Strip, y: number, at: (x: number, y: number, z: number) => Pt): string {
  const [ax, az] = s.a;
  const [bx, bz] = s.b;
  const len = Math.hypot(bx - ax, bz - az) || 1;
  const ux = (bx - ax) / len;
  const uz = (bz - az) / len;
  const ext = s.kind === 'strip' ? 0.47 : 0.2;
  const w = (s.kind === 'strap' ? 0.7 : 0.95) / 2;
  const A: Vec2 = [ax - ux * ext, az - uz * ext];
  const B: Vec2 = [bx + ux * ext, bz + uz * ext];
  const corners: Vec2[] = [
    [A[0] - uz * w, A[1] + ux * w],
    [B[0] - uz * w, B[1] + ux * w],
    [B[0] + uz * w, B[1] - ux * w],
    [A[0] + uz * w, A[1] - ux * w],
  ];
  return pts(corners.map(([x, z]) => at(x, y, z)));
}

/** A lane of the current split into runs behind the front row and in front of it, as SVG path data. */
function laneRuns(lane: Vec3[], at: (x: number, y: number, z: number) => Pt, frontZ: number): { back: string; front: string } {
  let back = '';
  let front = '';
  for (let i = 1; i < lane.length; i++) {
    const a = at(...lane[i - 1]);
    const b = at(...lane[i]);
    const isBack = lane[i - 1][2] < frontZ - 1e-6 && lane[i][2] < frontZ - 1e-6 && rowCount(lane) > 1;
    const seg = `M ${a[0].toFixed(1)} ${a[1].toFixed(1)} L ${b[0].toFixed(1)} ${b[1].toFixed(1)} `;
    if (isBack) back += seg;
    else front += seg;
  }
  return { back: join(back), front: join(front) };
}
const rowCount = (lane: Vec3[]) => new Set(lane.map((p) => p[2].toFixed(2))).size;
/** Joins "M a L b M b L c" into "M a L b L c" so dashes and arrows run on through the corners. */
function join(d: string): string {
  return d.replace(/L (\S+ \S+) M \1 /g, 'L $1 ').trim();
}

export function Pack2D({ view, geo, hover, focus, onHover, onFocus, reducedMotion }: Pack2DProps) {
  const uid = useId().replace(/:/g, '');
  const svgRef = useRef<SVGSVGElement>(null);
  const unitsPerPx = useUnitsPerPixel(svgRef, W, H);
  const { at, k, cos, sin } = useProjection(geo);
  const flowCol = view.live ? FLOW_COLOR[view.flow] : FLOW_COLOR.none;
  const socFrac = view.soc === null ? 0 : view.soc / 100;
  const moving = view.live && (view.flow === 'discharge' || view.flow === 'charge');
  const durationS = moving ? Math.max(0.7, 6 / (0.25 + view.magnitude * 3)) : 0;
  const R = geo.cellR;
  const rx = R * k;
  const ry = R * k * sin;
  const hCell = geo.cellH * k * cos;
  const frontZ = Math.max(...geo.cells.map((c) => c.z));
  const rows = [...new Set(geo.cells.map((c) => c.z))].sort((a, b) => a - b);
  const plateStrips = (plate: Plate) => geo.strips.filter((s) => s.plate === plate);
  const runs = useMemo(() => geo.lanes.map((l) => laneRuns(l, at, frontZ)), [geo, at, frontZ]);
  const mid = Math.floor(geo.lanes.length / 2);

  const flowPath = (d: string, lane: number) =>
    d ? (
      <g key={`${lane}-${d.length}`}>
        <path d={d} className="o-pack2d__path" />
        {view.live && (
          <path
            d={d}
            className="o-pack2d__flow"
            stroke={flowCol}
            data-moving={moving && !reducedMotion ? 'true' : undefined}
            data-dir={laneDirection(view.flow) < 0 ? 'rev' : 'fwd'}
            style={{ animationDuration: `${durationS.toFixed(2)}s`, opacity: moving ? 0.5 + view.magnitude * 0.5 : 0.18 }}
            markerMid={moving && reducedMotion && lane === mid ? `url(#arrow${uid})` : undefined}
          />
        )}
      </g>
    ) : null;

  /** One row of cells: shells, SoC glow, caps; grouped so hover / click work per series group. */
  const rowCells = (z: number) => {
    const byGroup = new Map<number, typeof geo.cells>();
    geo.cells.filter((c) => c.z === z).forEach((c) => byGroup.set(c.group, [...(byGroup.get(c.group) ?? []), c]));
    return [...byGroup.entries()].map(([gk, cs]) => {
      const g = view.groups[gk];
      if (!g) return null;
      const emph = focus === null || focus === gk;
      return (
        <g
          key={`${g.id}-${z}`}
          className="o-pack2d__group"
          data-hover={hover === gk || undefined}
          opacity={emph ? 1 : 0.35}
          tabIndex={-1}
          onMouseEnter={() => onHover(gk)}
          onMouseLeave={() => onHover(null)}
          onClick={() => onFocus(focus === gk ? null : gk)}
        >
          <title>{groupTooltip(g)}</title>
          {cs.map((c) => {
            const [bx, by] = at(c.x, 0, c.z);
            const top = by - hCell;
            const innerH = hCell - ry * 0.9;
            const h = Math.max(2, socFrac * innerH);
            return (
              <g key={`${c.group}-${c.lane}`}>
                <path
                  d={`M ${bx - rx} ${top} L ${bx - rx} ${by} A ${rx} ${ry} 0 0 0 ${bx + rx} ${by} L ${bx + rx} ${top} Z`}
                  className="o-pack2d__shell"
                />
                {view.soc !== null && (
                  <rect x={bx - rx * 0.62} y={by - h - ry * 0.2} width={rx * 1.24} height={h} rx={rx * 0.3} fill={`url(#core${uid})`} className="o-pack2d__core" />
                )}
                <ellipse cx={bx} cy={top} rx={rx} ry={ry} fill={heatColor(g.probe?.heat ?? null)} className="o-pack2d__cap" />
              </g>
            );
          })}
        </g>
      );
    });
  };

  const backRows = rows.slice(0, -1);
  const front = rows[rows.length - 1];
  const leadPts = (t: PackGeometry['terminals'][number]) => pts(t.lead.map((p) => at(...p)));
  const bms = geo.bms;

  return (
    <svg ref={svgRef} className="o-pack2d" style={{ '--u': unitsPerPx } as React.CSSProperties} viewBox={`0 0 ${W} ${H}`} role="img" aria-label={`Battery pack, two-dimensional view: current path ${geo.seriesPath.join(', ')}`} data-flow={view.live ? view.flow : 'none'} data-layout={geo.fromLayout ? 'pack_layout' : 'straight'}>
      <defs>
        <linearGradient id={`core${uid}`} x1="0" y1="1" x2="0" y2="0">
          <stop offset="0" stopColor={flowCol} stopOpacity="0.95" />
          <stop offset="1" stopColor={flowCol} stopOpacity="0.55" />
        </linearGradient>
        <radialGradient id={`plinth${uid}`} cx="0.5" cy="0.5" r="0.5">
          <stop offset="0" stopColor="#1a2223" />
          <stop offset="1" stopColor="#07090a" stopOpacity="0" />
        </radialGradient>
        <marker id={`arrow${uid}`} viewBox="0 0 10 10" refX="5" refY="5" markerWidth="6" markerHeight="6" orient="auto">
          {/* the lanes run B- -> B+ (discharge); on charge the arrows point back */}
          <path d={laneDirection(view.flow) < 0 ? 'M10 0 L0 5 L10 10 z' : 'M0 0 L10 5 L0 10 z'} fill={flowCol} />
        </marker>
      </defs>

      <ellipse cx={W / 2} cy={at(0, 0, frontZ)[1] + 8} rx={W * 0.48} ry={60} fill={`url(#plinth${uid})`} />

      {/* BMS board along its side of the pack, and the leads from the tabs */}
      {bms && (
        <g className="o-pack2d__bms">
          <polygon
            points={pts([at(bms.x0, 0.4, bms.z - bms.depth / 2), at(bms.x1, 0.4, bms.z - bms.depth / 2), at(bms.x1, 0.4, bms.z + bms.depth / 2), at(bms.x0, 0.4, bms.z + bms.depth / 2)])}
          />
          <text x={at((bms.x0 + bms.x1) / 2, 0.4, bms.z)[0]} y={at(0, 0.4, bms.z)[1] + 4} textAnchor="middle" className="o-pack2d__term">BMS</text>
        </g>
      )}

      {/* bottom plate: strips under the cells */}
      {plateStrips('bottom').map((s, i) => (
        <polygon key={`b${i}`} points={stripPolygon(s, geo.plateY.bottom, at)} className="o-pack2d__bar" data-plate="bottom" />
      ))}

      {/* back rows, the current behind the front row, then the front row */}
      {backRows.map((z) => rowCells(z))}
      {runs.map((r, lane) => flowPath(r.back, lane))}
      {front !== undefined && rowCells(front)}

      {/* top plate: strips, straps and tabs over the cells */}
      {plateStrips('top').map((s, i) => (
        <polygon key={`t${i}`} points={stripPolygon(s, geo.plateY.top, at)} className="o-pack2d__bar" data-kind={s.kind} />
      ))}
      {geo.terminals.map((t) => (
        <polyline key={`l${t.id}`} points={leadPts(t)} className="o-pack2d__lead" />
      ))}

      {/* the current in front */}
      {runs.map((r, lane) => flowPath(r.front, lane))}

      {/* labels and alert rings, on the physical group */}
      {view.groups.map((g, gk) => {
        const s = geo.groups[gk];
        if (!s) return null;
        const back = s.labelSide === 'back' && rows.length > 1;
        const [lx, ly] = back ? at(s.x, geo.cellH, s.z - s.halfZ) : at(s.x, 0, s.z + s.halfZ);
        const [cx, cy] = at(s.x, geo.cellH / 2, s.z);
        return (
          <g key={`lab${g.id}`}>
            <text x={lx} y={back ? ly - 12 : ly + 26} textAnchor="middle" className="o-pack2d__label">
              <tspan className="o-pack2d__id">{g.id}</tspan>
              <tspan className="o-pack2d__v" dx="8">{fmt(g.voltage.value, 'V', 3)}</tspan>
            </text>
            {g.alert !== 'none' && (
              <ellipse cx={cx} cy={cy} rx={(s.halfX + 0.5) * k} ry={(hCell + 2 * s.halfZ * k * sin) / 2 + 8} className="o-pack2d__pulse" data-level={g.alert} />
            )}
          </g>
        );
      })}
      {geo.terminals.map((t) => {
        const [x, y] = at(...t.at);
        return (
          <text key={`tt${t.id}`} x={x + (t.end === 'right' ? 6 : -6)} y={y - 8} textAnchor={t.end === 'right' ? 'start' : 'end'} className="o-pack2d__term">
            {t.id.replace('-', '−')}
          </text>
        );
      })}
    </svg>
  );
}
