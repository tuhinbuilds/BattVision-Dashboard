/**
 * The System page's dominant element: the signal path, driven by live data.
 * One pulse leaves the sensors for every frame the dashboard receives and travels the path
 * the frame took, stopping at the first broken link. A BMS pulse runs DALY -> ESP32 for every
 * frame that carried DALY data. No frames, no pulses. Reduced motion: no pulses at all.
 */
import { useEffect, useMemo, useRef } from 'react';
import { useTelemetryStore } from '../stores/telemetryStore';
import { isReducedMotion, useWidth } from '../ui/hooks';
import { reach, type NodeId, type PathState, type SignalPath } from './signalPath';

interface Pos {
  x: number;
  y: number;
}

/** Narrowest box that still gives each of the seven cards about 150 px in one row. */
export const SIGNAL_ROW_MIN_WIDTH = 1100;

const ORDER: NodeId[] = ['sensors', 'esp32', 'usb', 'pi', 'db', 'model', 'dashboard'];

function layout(width: number): { vertical: boolean; height: number; card: number; pos: Record<NodeId, Pos>; bypass: (a: Pos, b: Pos) => string } {
  // One row needs about 150 px per card for the titles and status lines to read in full;
  // below that the two-column layout is used (at 1024 px the row gave 115 px cards).
  if (width >= SIGNAL_ROW_MIN_WIDTH) {
    const card = Math.min(150, (width - 24) / 7 - 14);
    const left = card / 2 + 4;
    const step = (width - card - 8) / 6;
    const y = 196;
    const pos = Object.fromEntries(ORDER.map((id, k) => [id, { x: left + step * k, y }])) as Record<NodeId, Pos>;
    pos.daly = { x: pos.esp32.x, y: 62 };
    return {
      vertical: false,
      height: 320,
      card,
      pos,
      bypass: (a, b) => `M${a.x} ${a.y} C${a.x} ${a.y + 110}, ${b.x} ${b.y + 110}, ${b.x} ${b.y}`,
    };
  }
  // Two columns: the chain on the left, the DALY beside the sensors; the DEMO short cut
  // runs down the free right-hand side.
  const card = Math.min(156, (width - 20) / 2);
  const x = card / 2 + 4;
  const step = 128;
  const pos = Object.fromEntries(ORDER.map((id, k) => [id, { x, y: 62 + step * k }])) as Record<NodeId, Pos>;
  pos.daly = { x: width - card / 2 - 4, y: pos.sensors.y };
  const side = width - 18;
  return {
    vertical: true,
    height: 62 + step * 6 + 72,
    card,
    pos,
    bypass: (a, b) => `M${a.x} ${a.y} C${side} ${a.y + 30}, ${side} ${b.y - 30}, ${b.x} ${b.y}`,
  };
}

const ageText = (s: number | null) => (s === null ? 'last seen —' : s < 1 ? 'seen just now' : s < 90 ? `seen ${s.toFixed(s < 10 ? 1 : 0)} s ago` : s < 5400 ? `seen ${Math.round(s / 60)} min ago` : `seen ${Math.round(s / 3600)} h ago`);

export function SignalPathView({ path }: { path: SignalPath }) {
  const box = useRef<HTMLDivElement>(null);
  const width = useWidth(box, 1200);
  const L = useMemo(() => layout(width), [width]);
  const demo = path.chain.length < ORDER.length;
  const last = reach(path);

  // the route a frame takes, up to the first broken link
  const route = useMemo(() => {
    const reached = path.chain.slice(0, last + 1);
    if (demo && reached.includes('dashboard')) {
      const a = L.pos.sensors;
      const e = L.pos.esp32;
      return `M${a.x} ${a.y} L${e.x} ${e.y} ${L.bypass(e, L.pos.dashboard).slice(1).replace(/^[\d.]+ [\d.]+ /, '')}`;
    }
    return reached.map((id, k) => `${k ? 'L' : 'M'}${L.pos[id].x} ${L.pos[id].y}`).join(' ');
  }, [path.chain, last, demo, L]);
  const bmsRoute = `M${L.pos.daly.x} ${L.pos.daly.y} L${L.pos.esp32.x} ${L.pos.esp32.y}`;
  const bmsUp = path.bmsLink.state === 'ok' || path.bmsLink.state === 'sim';

  const routeRef = useRef<SVGPathElement>(null);
  const bmsRef = useRef<SVGPathElement>(null);
  const layer = useRef<SVGGElement>(null);

  useEffect(() => {
    type Pulse = { born: number; el: SVGCircleElement; along: SVGPathElement; len: number; dur: number };
    let pulses: Pulse[] = [];
    let raf = 0;
    const tick = (t: number) => {
      pulses = pulses.filter((p) => {
        const f = (t - p.born) / p.dur;
        if (f >= 1) {
          p.el.remove();
          return false;
        }
        const pt = p.along.getPointAtLength(f * p.len);
        p.el.setAttribute('cx', pt.x.toFixed(1));
        p.el.setAttribute('cy', pt.y.toFixed(1));
        p.el.style.opacity = String(f < 0.08 ? f / 0.08 : f > 0.9 ? (1 - f) / 0.1 : 1);
        return true;
      });
      raf = pulses.length ? requestAnimationFrame(tick) : 0;
    };
    const spawn = (along: SVGPathElement | null, cls: string, dur: number) => {
      if (!along || !layer.current) return;
      const len = along.getTotalLength();
      if (!(len > 1)) return;
      const el = document.createElementNS('http://www.w3.org/2000/svg', 'circle');
      el.setAttribute('r', '4.5');
      el.setAttribute('class', cls);
      layer.current.appendChild(el);
      pulses.push({ born: performance.now(), el, along, len, dur });
      if (!raf) raf = requestAnimationFrame(tick);
    };
    let seen = useTelemetryStore.getState().sampleCount;
    const off = useTelemetryStore.subscribe((s) => {
      if (s.sampleCount === seen) return;
      seen = s.sampleCount;
      if (isReducedMotion() || document.hidden) return;
      spawn(routeRef.current, 'o-sig__pulse', 1500);
      if (s.snapshot.links.bms === 'UP') spawn(bmsRef.current, 'o-sig__pulse o-sig__pulse--bms', 600);
    });
    return () => {
      off();
      cancelAnimationFrame(raf);
      pulses.forEach((p) => p.el.remove());
    };
  }, []);

  const linkPath = (from: NodeId, to: NodeId) => {
    const a = L.pos[from];
    const b = L.pos[to];
    return demo && from === 'esp32' && to === 'dashboard' ? L.bypass(a, b) : `M${a.x} ${a.y} L${b.x} ${b.y}`;
  };

  return (
    <div className="o-sig" ref={box} data-vertical={L.vertical || undefined} style={{ height: L.height }}>
      <svg className="o-sig__svg" width={width} height={L.height} aria-hidden="true">
        {[...path.links, path.bmsLink].map((l) => (
          <path key={`${l.from}-${l.to}`} d={linkPath(l.from, l.to)} className="o-sig__link" data-state={l.state} />
        ))}
        <path ref={routeRef} d={route} className="o-sig__route" />
        <path ref={bmsRef} d={bmsUp ? bmsRoute : 'M0 0'} className="o-sig__route" />
        <g ref={layer} />
      </svg>
      {(Object.keys(path.nodes) as NodeId[]).map((id) => {
        const n = path.nodes[id];
        const p = L.pos[id];
        return (
          <div
            key={id}
            className="o-node"
            data-state={n.state}
            style={{ left: p.x, top: p.y, width: L.card }}
            role="group"
            aria-label={`${n.title}: ${stateWord(n.state)}, ${n.status}, ${n.metric}, ${ageText(n.ageS)}`}
          >
            <span className="o-node__title"><i className="o-node__led" aria-hidden="true" />{n.title}</span>
            <span className="o-node__status">{n.status}</span>
            <span className="o-node__metric">{n.metric}</span>
            <span className="o-node__age">{ageText(n.ageS)}</span>
          </div>
        );
      })}
    </div>
  );
}

export function stateWord(s: PathState): string {
  return { ok: 'working', stale: 'late or partial', down: 'broken', off: 'not in the path', sim: 'simulated', unknown: 'unknown' }[s];
}
