/**
 * Physical layout of the pack (units: cm), built from shared/hardware.json "pack_layout":
 * where every cell stands, which nickel strips and straps join them on the top and bottom
 * plates, where the B- / B+ tabs and their leads are, and the path the current takes through
 * the cells. The 3D view, the 2D view and the alerts mini pack all draw from this one model,
 * so another layout (an 8S pack, say) is a JSON change.
 *
 * Axes: x runs along a row (column 1 on the left), z runs from the back row (negative) to
 * the front row (positive, the BMS side), y is up (0 = bottom plate, cell height = top plate).
 *
 * Without a usable layout (an older backend document, or counts that do not match) the
 * groups stand in one straight line with alternating top / bottom busbars: the drawing
 * says so rather than placing groups where they may not be.
 */
import type { HardwareConfig, PackLayout } from '../config/hardware';

export type Plate = 'top' | 'bottom';
export type End = 'left' | 'right';
export type Vec3 = [number, number, number];
export type Vec2 = [number, number];

/** 32700 cell, used when the document gives no size: 3.2 cm diameter, 7.0 cm tall. */
const DEFAULT_DIAMETER_CM = 3.2;
const DEFAULT_HEIGHT_CM = 7.0;
/** Drawing gap between neighbouring cells (cm). */
const CELL_GAP = 0.2;
/** How far a terminal tab sticks out past the last cell, and the lead past that (cm). */
const TAB_OUT = 0.9;
const LEAD_OUT = 1.6;
const LEAD_SPACING = 0.8;
const LEAD_Y = 0.3;
/** BMS board: gap from the nearest row, depth (cm). Drawn as a slab, not to scale. */
const BMS_GAP = 3.2;
const BMS_DEPTH = 1.6;

export interface CellSpot {
  /** Series group index (0 = S1). */
  group: number;
  /** Parallel position inside the group (lane of the current path). */
  lane: number;
  /** Row index, 0 = back. */
  row: number;
  /** Column, 1 = left. */
  column: number;
  x: number;
  z: number;
}

export interface GroupSpot {
  id: string;
  index: number;
  /** Row of the group ('back' / 'front' from the layout; null when it spans rows). */
  row: string | null;
  x: number;
  z: number;
  /** Half extents of the group's footprint (cell edges included). */
  halfX: number;
  halfZ: number;
  /** Plate the current enters / leaves the group's cells at, in the discharge direction (B- -> B+). */
  enter: Plate;
  exit: Plate;
  /** Which side of the pack its label goes on. */
  labelSide: 'back' | 'front';
}

/** A nickel strip or strap from a to b (x, z) on one plate. */
export interface Strip {
  plate: Plate;
  a: Vec2;
  b: Vec2;
  kind: 'strip' | 'strap' | 'tab';
}

export interface TerminalSpot {
  id: string;
  group: number;
  plate: Plate;
  end: End;
  /** The tab's free end (x, y, z). */
  at: Vec3;
  /** The lead from the tab to the BMS (or just out of the pack when the BMS side is unknown). */
  lead: Vec3[];
}

export interface PackGeometry {
  /** True when drawn from pack_layout; false for the straight-line fallback. */
  fromLayout: boolean;
  /** Why the layout was not used (null when it was). */
  fallbackReason: string | null;
  seriesCount: number;
  parallelCount: number;
  rows: number;
  cols: number;
  cellR: number;
  cellH: number;
  pitch: number;
  /** Group-major: cells[k * P + p] is lane p of group k. */
  cells: CellSpot[];
  groups: GroupSpot[];
  strips: Strip[];
  terminals: TerminalSpot[];
  /** Ids in the order the current passes, e.g. B-, S1, S2, S3, S4, B+. */
  seriesPath: string[];
  /** One polyline per parallel lane from the first terminal to the last (discharge direction). */
  lanes: Vec3[][];
  /** y of the strips on each plate, and of the current path just inside them. */
  plateY: Record<Plate, number>;
  pathY: Record<Plate, number>;
  bms: { side: 'back' | 'front'; x0: number; x1: number; z: number; depth: number } | null;
  bounds: { x0: number; x1: number; z0: number; z1: number };
}

/* ------------------------------------------------------------------ plan */

interface Plan {
  rows: number;
  cols: number;
  rowIds: (string | null)[];
  /** Cells of each group in lane order. */
  groups: { id: string; cells: { row: number; col: number }[] }[];
  /** links[k] joins group k and k + 1. */
  links: Plate[];
  first: { id: string; plate: Plate; end: End };
  last: { id: string; plate: Plate; end: End };
  bmsSide: 'back' | 'front' | null;
}

const other = (p: Plate): Plate => (p === 'top' ? 'bottom' : 'top');

/** What is wrong with a layout for this pack, or null when it can be drawn as it is. */
export function layoutProblem(layout: PackLayout | null, S: number, P: number): string | null {
  if (!layout) return 'No pack layout in the hardware document';
  const ids = Array.from({ length: S }, (_, k) => `S${k + 1}`);
  if (layout.groups.length !== S) return `Layout has ${layout.groups.length} groups, the pack has ${S}`;
  const rowIds = layout.rowOrder.map((r) => r.id);
  const seen = new Set<string>();
  for (const id of ids) {
    const g = layout.groups.find((x) => x.id === id);
    if (!g) return `Layout has no group ${id}`;
    if (g.columns.length !== P) return `${id} has ${g.columns.length} cells, the pack has ${P} in parallel`;
    if (!rowIds.includes(g.row)) return `${id} is in an unknown row`;
    for (const c of g.columns) {
      if (!Number.isInteger(c) || c < 1 || c > layout.cellsPerRow) return `${id} has a cell outside the row`;
      const key = `${g.row}-${c}`;
      if (seen.has(key)) return `Two groups share cell ${key}`;
      seen.add(key);
    }
  }
  const path = layout.seriesPath;
  if (path.length !== S + 2 || path.slice(1, -1).join() !== ids.join()) return 'Series path does not run S1 to Sn in order';
  for (const end of [path[0], path[path.length - 1]]) {
    if (!layout.terminals.some((t) => t.id === end)) return `No terminal ${end}`;
  }
  const t0 = layout.terminals.find((t) => t.id === path[0])!;
  const tn = layout.terminals.find((t) => t.id === path[path.length - 1])!;
  if (t0.group !== ids[0] || tn.group !== ids[S - 1]) return 'Terminals are not on the first and last groups';
  const plates: Plate[] = [t0.plate];
  for (let k = 0; k < S - 1; k++) {
    const l = layout.links.find((x) => (x.from === ids[k] && x.to === ids[k + 1]) || (x.from === ids[k + 1] && x.to === ids[k]));
    if (!l) return `No link between ${ids[k]} and ${ids[k + 1]}`;
    plates.push(l.plate);
  }
  plates.push(tn.plate);
  // current has to cross every group from one plate to the other
  for (let k = 0; k < S; k++) {
    if (plates[k] === plates[k + 1]) return `${ids[k]} is entered and left on the same plate`;
  }
  return null;
}

function planFromLayout(layout: PackLayout, S: number): Plan {
  const rowIds = layout.rowOrder.map((r) => r.id);
  const ids = Array.from({ length: S }, (_, k) => `S${k + 1}`);
  const groups = ids.map((id) => {
    const g = layout.groups.find((x) => x.id === id)!;
    const row = rowIds.indexOf(g.row);
    return { id, cells: [...g.columns].sort((a, b) => a - b).map((col) => ({ row, col })) };
  });
  const links = ids.slice(0, -1).map((id, k) => layout.links.find((l) => (l.from === id && l.to === ids[k + 1]) || (l.from === ids[k + 1] && l.to === id))!.plate);
  const path = layout.seriesPath;
  const t0 = layout.terminals.find((t) => t.id === path[0])!;
  const tn = layout.terminals.find((t) => t.id === path[path.length - 1])!;
  return {
    rows: layout.rows,
    cols: layout.cellsPerRow,
    rowIds,
    groups,
    links,
    first: { id: t0.id, plate: t0.plate, end: t0.end },
    last: { id: tn.id, plate: tn.plate, end: tn.end },
    bmsSide: layout.bmsSide,
  };
}

/** No usable layout: the groups in one line, their parallel cells across the rows, busbars alternating. */
function straightPlan(S: number, P: number): Plan {
  const links = Array.from({ length: Math.max(0, S - 1) }, (_, k): Plate => (k % 2 === 0 ? 'top' : 'bottom'));
  const firstPlate = links.length ? other(links[0]) : 'bottom';
  const lastPlate = links.length ? other(links[links.length - 1]) : 'top';
  return {
    rows: P,
    cols: S,
    rowIds: Array.from({ length: P }, () => null),
    groups: Array.from({ length: S }, (_, k) => ({ id: `S${k + 1}`, cells: Array.from({ length: P }, (_, p) => ({ row: p, col: k + 1 })) })),
    links,
    first: { id: 'B-', plate: firstPlate, end: 'left' },
    last: { id: 'B+', plate: lastPlate, end: 'right' },
    bmsSide: null,
  };
}

/* -------------------------------------------------------------- geometry */

/** Joins collinear, overlapping strips along a row so a full-length strip is one piece. */
function mergeStrips(strips: Strip[]): Strip[] {
  const out: Strip[] = [];
  const along = new Map<string, Strip[]>();
  for (const s of strips) {
    const sameZ = Math.abs(s.a[1] - s.b[1]) < 1e-6;
    const sameX = Math.abs(s.a[0] - s.b[0]) < 1e-6;
    if (s.kind !== 'strip' || (!sameZ && !sameX)) {
      out.push(s);
      continue;
    }
    const key = sameZ ? `${s.plate}|z|${s.a[1].toFixed(3)}` : `${s.plate}|x|${s.a[0].toFixed(3)}`;
    along.set(key, [...(along.get(key) ?? []), s]);
  }
  for (const [key, list] of along) {
    const byZ = key.includes('|z|');
    const iv = list
      .map((s) => (byZ ? [Math.min(s.a[0], s.b[0]), Math.max(s.a[0], s.b[0])] : [Math.min(s.a[1], s.b[1]), Math.max(s.a[1], s.b[1])]))
      .sort((p, q) => p[0] - q[0]);
    const merged: number[][] = [];
    for (const [lo, hi] of iv) {
      const last = merged[merged.length - 1];
      if (last && lo <= last[1] + 1e-6) last[1] = Math.max(last[1], hi);
      else merged.push([lo, hi]);
    }
    const s0 = list[0];
    for (const [lo, hi] of merged) {
      out.unshift(
        byZ
          ? { plate: s0.plate, a: [lo, s0.a[1]], b: [hi, s0.a[1]], kind: 'strip' }
          : { plate: s0.plate, a: [s0.a[0], lo], b: [s0.a[0], hi], kind: 'strip' }
      );
    }
  }
  return out;
}

export function packGeometry(
  layout: PackLayout | null,
  S: number,
  P: number,
  cell: { diameterMm?: number | null; heightMm?: number | null } = {}
): PackGeometry {
  const problem = layoutProblem(layout, S, P);
  const plan = problem === null ? planFromLayout(layout!, S) : straightPlan(S, P);
  const cellR = (cell.diameterMm ? cell.diameterMm / 10 : DEFAULT_DIAMETER_CM) / 2;
  const cellH = cell.heightMm ? cell.heightMm / 10 : DEFAULT_HEIGHT_CM;
  const pitch = cellR * 2 + CELL_GAP;
  const xOf = (col: number) => (col - (plan.cols + 1) / 2) * pitch;
  const zOf = (row: number) => (row - (plan.rows - 1) / 2) * pitch;
  const plateY: Record<Plate, number> = { top: cellH + 0.3, bottom: -0.12 };
  const pathY: Record<Plate, number> = { top: cellH + 0.15, bottom: -0.15 };

  const cells: CellSpot[] = [];
  plan.groups.forEach((g, k) => g.cells.forEach((c, p) => cells.push({ group: k, lane: p, row: c.row, column: c.col, x: xOf(c.col), z: zOf(c.row) })));
  const cellAt = (k: number, p: number) => cells[k * P + p];

  // plates where the current enters / leaves each group (discharge direction)
  const enterOf = (k: number): Plate => (k === 0 ? plan.first.plate : plan.links[k - 1]);
  const exitOf = (k: number): Plate => (k === S - 1 ? plan.last.plate : plan.links[k]);

  const groups: GroupSpot[] = plan.groups.map((g, k) => {
    const cs = cells.slice(k * P, k * P + P);
    const xs = cs.map((c) => c.x);
    const zs = cs.map((c) => c.z);
    const x = (Math.min(...xs) + Math.max(...xs)) / 2;
    const z = (Math.min(...zs) + Math.max(...zs)) / 2;
    const rows = new Set(cs.map((c) => c.row));
    return {
      id: g.id,
      index: k,
      row: rows.size === 1 ? plan.rowIds[cs[0].row] : null,
      x,
      z,
      halfX: (Math.max(...xs) - Math.min(...xs)) / 2 + cellR,
      halfZ: (Math.max(...zs) - Math.min(...zs)) / 2 + cellR,
      enter: enterOf(k),
      exit: exitOf(k),
      labelSide: z < -1e-6 ? 'back' : 'front',
    };
  });

  const strips: Strip[] = [];
  // each group's cells are joined on both plates (that is what makes them parallel)
  groups.forEach((g, k) => {
    const cs = cells.slice(k * P, k * P + P);
    for (const plate of [g.enter, g.exit]) {
      for (let p = 0; p < P - 1; p++) strips.push({ plate, a: [cs[p].x, cs[p].z], b: [cs[p + 1].x, cs[p + 1].z], kind: 'strip' });
    }
  });
  // series links: along the row when both groups share it, otherwise one slanted strap per cell
  const strapEnds = (k: number, p: number): [Vec2, Vec2] => {
    const a = cellAt(k, p);
    const b = cellAt(k + 1, p);
    if (a.row === b.row) return [[a.x, a.z], [b.x, b.z]];
    const q = pitch * 0.25;
    return [[a.x - q, a.z], [b.x + q, b.z]];
  };
  plan.links.forEach((plate, k) => {
    for (let p = 0; p < P; p++) {
      const a = cellAt(k, p);
      const b = cellAt(k + 1, p);
      const [sa, sb] = strapEnds(k, p);
      strips.push({ plate, a: sa, b: sb, kind: a.row === b.row ? 'strip' : 'strap' });
    }
  });

  // terminal tabs at the ends of the rows, leads to the BMS
  const allX = cells.map((c) => c.x);
  const allZ = cells.map((c) => c.z);
  const xMin = Math.min(...allX);
  const xMax = Math.max(...allX);
  const zMin = Math.min(...allZ);
  const zMax = Math.max(...allZ);
  const bms = plan.bmsSide
    ? {
        side: plan.bmsSide,
        x0: xMin - cellR,
        x1: xMax + cellR + TAB_OUT + LEAD_OUT + LEAD_SPACING,
        z: plan.bmsSide === 'front' ? zMax + cellR + BMS_GAP : zMin - cellR - BMS_GAP,
        depth: BMS_DEPTH,
      }
    : null;
  const terminalOf = (t: Plan['first'], k: number, nth: number): TerminalSpot => {
    const g = groups[k];
    const cs = cells.slice(k * P, k * P + P);
    const sign = t.end === 'right' ? 1 : -1;
    const edgeCellX = sign > 0 ? Math.max(...cs.map((c) => c.x)) : Math.min(...cs.map((c) => c.x));
    const tabX = (sign > 0 ? xMax : xMin) + sign * (cellR + TAB_OUT);
    const y = plateY[t.plate];
    strips.push({ plate: t.plate, a: [edgeCellX, g.z], b: [tabX, g.z], kind: 'tab' });
    // leads leaving at the same end are spaced apart so they do not cross
    const out = tabX + sign * (LEAD_OUT + nth * LEAD_SPACING);
    const lead: Vec3[] = [[tabX, y, g.z], [out, y, g.z]];
    if (bms) lead.push([out, LEAD_Y, g.z], [out, LEAD_Y, bms.z]);
    else lead.push([out + sign * 1.2, y, g.z]);
    return { id: t.id, group: k, plate: t.plate, end: t.end, at: [tabX, y, g.z], lead };
  };
  const sameEnd = plan.first.end === plan.last.end;
  // the lead further from the BMS runs on the inside, so the two never cross
  const farFirst = bms ? Math.abs(bms.z - groups[0].z) >= Math.abs(bms.z - groups[S - 1].z) : true;
  const terminals = [
    terminalOf(plan.first, 0, sameEnd && !farFirst ? 1 : 0),
    terminalOf(plan.last, S - 1, sameEnd && farFirst ? 1 : 0),
  ];

  // the current, lane by lane: tab -> along the strip -> through each group's cell -> link -> ... -> tab
  const lanes: Vec3[][] = Array.from({ length: P }, (_, p) => {
    const t0 = terminals[0];
    const pts: Vec3[] = [[t0.at[0], pathY[t0.plate], t0.at[2]]];
    for (let k = 0; k < S; k++) {
      const c = cellAt(k, p);
      const g = groups[k];
      pts.push([c.x, pathY[g.enter], c.z], [c.x, pathY[g.exit], c.z]);
      if (k < S - 1) {
        const [sa, sb] = strapEnds(k, p);
        const y = pathY[g.exit];
        if (sa[0] !== c.x || sa[1] !== c.z) pts.push([sa[0], y, sa[1]]);
        const n = cellAt(k + 1, p);
        if (sb[0] !== n.x || sb[1] !== n.z) pts.push([sb[0], y, sb[1]]);
      }
    }
    const tn = terminals[1];
    pts.push([tn.at[0], pathY[tn.plate], tn.at[2]]);
    return pts;
  });

  const tabXs = terminals.map((t) => t.lead[t.lead.length - 1][0]);
  return {
    fromLayout: problem === null,
    fallbackReason: problem,
    seriesCount: S,
    parallelCount: P,
    rows: plan.rows,
    cols: plan.cols,
    cellR,
    cellH,
    pitch,
    cells,
    groups,
    strips: mergeStrips(strips),
    terminals,
    seriesPath: [plan.first.id, ...plan.groups.map((g) => g.id), plan.last.id],
    lanes,
    plateY,
    pathY,
    bms,
    bounds: {
      x0: Math.min(xMin - cellR, ...tabXs, bms?.x0 ?? Infinity),
      x1: Math.max(xMax + cellR, ...tabXs, bms?.x1 ?? -Infinity),
      z0: Math.min(zMin - cellR, bms ? bms.z - bms.depth / 2 : Infinity),
      z1: Math.max(zMax + cellR, bms ? bms.z + bms.depth / 2 : -Infinity),
    },
  };
}

/** The geometry for a hardware config. */
export function geometryFor(hw: HardwareConfig): PackGeometry {
  return packGeometry(hw.packLayout, hw.pack.seriesCount, hw.pack.parallelCount, {
    diameterMm: hw.pack.cellDiameterMm,
    heightMm: hw.pack.cellHeightMm,
  });
}

/**
 * Which way the current runs along the lanes (they are drawn B- -> B+). Inside the pack,
 * conventional current runs from B- to B+ on discharge and from B+ to B- on charge.
 */
export function laneDirection(flow: 'discharge' | 'charge' | 'rest' | 'none'): 1 | -1 | 0 {
  return flow === 'discharge' ? 1 : flow === 'charge' ? -1 : 0;
}

/* ---------------------------------------------------------------- sampler */

export interface PathSampler {
  length: number;
  at: (t: number) => Vec3;
}

export function samplePath(points: Vec3[]): PathSampler {
  const seg: number[] = [];
  let length = 0;
  for (let i = 1; i < points.length; i++) {
    const [ax, ay, az] = points[i - 1];
    const [bx, by, bz] = points[i];
    const d = Math.hypot(bx - ax, by - ay, bz - az);
    seg.push(d);
    length += d;
  }
  return {
    length,
    at: (t: number) => {
      let dist = (((t % 1) + 1) % 1) * length;
      for (let i = 0; i < seg.length; i++) {
        if (dist <= seg[i] || i === seg.length - 1) {
          const f = seg[i] === 0 ? 0 : Math.min(1, dist / seg[i]);
          const a = points[i];
          const b = points[i + 1];
          return [a[0] + (b[0] - a[0]) * f, a[1] + (b[1] - a[1]) * f, a[2] + (b[2] - a[2]) * f];
        }
        dist -= seg[i];
      }
      return points[points.length - 1];
    },
  };
}
