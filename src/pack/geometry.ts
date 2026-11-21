/**
 * Shared layout of the physical pack (units: cm). Sized from the hardware config, so an
 * 8S pack later only changes the counts. 32700 cell: 3.2 cm diameter, 7.0 cm tall.
 */
export const CELL_R = 1.6;
export const CELL_H = 7.0;
export const GROUP_PITCH = 3.7;
export const PARALLEL_PITCH = 3.4;

export function groupX(index: number, seriesCount: number): number {
  return (index - (seriesCount - 1) / 2) * GROUP_PITCH;
}

export function cellZ(parallelIndex: number, parallelCount: number): number {
  return (parallelIndex - (parallelCount - 1) / 2) * PARALLEL_PITCH;
}

/** Series busbar k joins group k and k+1; they alternate top / bottom like a real pack. */
export function busbarOnTop(k: number): boolean {
  return k % 2 === 0;
}

/**
 * The current path B- -> S1 -> ... -> Sn -> B+ as a polyline through the cells, for one
 * parallel lane (z). Conventional current inside the pack flows from B- to B+ on
 * discharge and the other way on charge.
 */
export function currentPath(seriesCount: number, laneZ: number): [number, number, number][] {
  const top = CELL_H + 0.15;
  const bottom = -0.15;
  const pts: [number, number, number][] = [];
  const x0 = groupX(0, seriesCount);
  pts.push([x0 - 3.4, bottom, laneZ]);
  for (let k = 0; k < seriesCount; k++) {
    const x = groupX(k, seriesCount);
    // enter at the end opposite the outgoing busbar
    const exitTop = k < seriesCount - 1 ? busbarOnTop(k) : !busbarOnTop(k - 1);
    pts.push([x, exitTop ? bottom : top, laneZ]);
    pts.push([x, exitTop ? top : bottom, laneZ]);
  }
  const xn = groupX(seriesCount - 1, seriesCount);
  const lastY = pts[pts.length - 1][1];
  pts.push([xn + 3.4, lastY, laneZ]);
  return pts;
}

export interface PathSampler {
  length: number;
  at: (t: number) => [number, number, number];
}

export function samplePath(points: [number, number, number][]): PathSampler {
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
