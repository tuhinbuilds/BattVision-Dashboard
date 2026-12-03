/**
 * Mini pack: a plan view of the bench from above the top plate, drawn from the same layout
 * model as the pack views (shared/hardware.json "pack_layout"): the cells in their rows,
 * each series group where it physically is, the series path from B- to B+, the BMS along
 * its side with the ESP32 next to it, and any probes the build has. Open alerts light their
 * source; unacknowledged ones pulse. Hovering an alert in the list picks it out here.
 */
import type { AlertInstance } from './lifecycle';
import type { HardwareConfig } from '../config/hardware';
import { geometryFor } from '../pack/geometry';

type Level = 'warn' | 'crit' | 'ack-warn' | 'ack-crit';

/** Where on the bench an alert lives. */
export function sourceKey(a: Pick<AlertInstance, 'target' | 'ruleId'>): string {
  const { kind, id } = a.target;
  if (kind === 'GROUP') return `g-${id}`;
  if (kind === 'PROBE') return `p-${id}`;
  if (kind === 'LINK') return id === 'DALY' ? 'daly' : 'esp32';
  if (kind === 'SENSOR') {
    const probe = /(?:DS18B20|DALY probe) (T\d)/.exec(id);
    if (probe) return `p-${probe[1]}`;
    const group = /(?:group|cell) (S\d)/.exec(id);
    if (group) return `g-${group[1]}`;
    return 'esp32';
  }
  return 'pack';
}

function levels(alerts: AlertInstance[]): Map<string, Level> {
  const rank: Record<Level, number> = { 'ack-warn': 1, warn: 2, 'ack-crit': 3, crit: 4 };
  const out = new Map<string, Level>();
  for (const a of alerts) {
    if (a.state === 'CLEARED') continue;
    const lvl: Level = a.severity === 'CRITICAL' ? (a.state === 'ACTIVE' ? 'crit' : 'ack-crit') : a.state === 'ACTIVE' ? 'warn' : 'ack-warn';
    const key = sourceKey(a);
    const was = out.get(key);
    if (!was || rank[lvl] > rank[was]) out.set(key, lvl);
  }
  return out;
}

const VB = { w: 360, h: 210 };
/** Area the pack plan (with its leads and the BMS) is fitted into. */
const AREA = { x0: 20, x1: 240, y0: 46, y1: 188 };

export function MiniPack({ hw, alerts, focus }: { hw: HardwareConfig; alerts: AlertInstance[]; focus: string | null }) {
  const lv = levels(alerts);
  const geo = geometryFor(hw);
  const at = (key: string) => ({ 'data-level': lv.get(key), 'data-focus': focus === key || undefined });
  const cellProbes = hw.probes.filter((p) => p.role === 'CELL');
  const hs = hw.probes.find((p) => p.role === 'LOAD_HEATSINK');
  const amb = hw.probes.find((p) => p.role === 'AMBIENT');
  // The DALY's own NTC probes: inside the pack, position not mapped, so they are shown with the BMS.
  const bmsProbes = hw.probes.filter((p) => p.role === 'BMS_NTC');
  const names = Array.from(lv.keys()).join(', ');

  // plan view: x along the rows, z (back -> front) down the page. A schematic: depth is
  // stretched up to 1.5x so the row labels fit between the rows and the BMS.
  const b = geo.bounds;
  const s = Math.min((AREA.x1 - AREA.x0) / (b.x1 - b.x0), (AREA.y1 - AREA.y0) / (b.z1 - b.z0));
  const sz = Math.max(s, Math.min(s * 1.5, (AREA.y1 - AREA.y0) / (b.z1 - b.z0)));
  const ox = AREA.x0 + (AREA.x1 - AREA.x0 - (b.x1 - b.x0) * s) / 2 - b.x0 * s;
  const oy = AREA.y0 + (AREA.y1 - AREA.y0 - (b.z1 - b.z0) * sz) / 2 - b.z0 * sz;
  const px = (x: number) => ox + x * s;
  const py = (z: number) => oy + z * sz;
  const r = geo.cellR * s * 0.88;
  const cx = geo.cells.map((c) => px(c.x));
  const cz = geo.cells.map((c) => py(c.z));
  const pack = { x: Math.min(...cx) - r - 6, y: Math.min(...cz) - r - 22, x1: Math.max(...cx) + r + 6, y1: Math.max(...cz) + r + 22 };
  const bms = geo.bms
    ? { x: px(geo.bms.x0), y: py(geo.bms.z) - 12, w: (geo.bms.x1 - geo.bms.x0) * s, h: 24 }
    : { x: pack.x, y: pack.y1 + 12, w: pack.x1 - pack.x, h: 24 };
  const espY = Math.min(VB.h - 46, Math.max(100, bms.y + bms.h / 2 - 20));
  const mid = Math.floor(geo.lanes.length / 2);
  const path = (geo.lanes[mid] ?? []).map(([x, , z]) => `${px(x).toFixed(1)},${py(z).toFixed(1)}`).join(' ');

  return (
    <svg className="o-mini" viewBox={`0 0 ${VB.w} ${VB.h}`} role="img" aria-label={lv.size ? `Alert sources: ${names}` : `Pack plan view, series path ${geo.seriesPath.join(', ')}: no alert sources`}>
      {/* pack */}
      <rect x={pack.x} y={pack.y} width={pack.x1 - pack.x} height={pack.y1 - pack.y} rx="12" className="o-mini__pack" {...at('pack')} />
      <text x={pack.x + 4} y="18" className="o-mini__t">{hw.pack.id}</text>
      {geo.groups.map((g) => {
        const id = g.id;
        const labelY = g.labelSide === 'back' && geo.rows > 1 ? py(g.z) - g.halfZ * s - 10 : py(g.z) + g.halfZ * s + 20;
        return (
          <g key={id} className="o-mini__group" {...at(`g-${id}`)}>
            <rect x={px(g.x) - g.halfX * s - 4} y={py(g.z) - g.halfZ * s - 4} width={g.halfX * 2 * s + 8} height={g.halfZ * 2 * s + 8} rx="10" className="o-mini__halo" />
            {geo.cells
              .filter((c) => c.group === g.index)
              .map((c) => (
                <circle key={c.lane} cx={px(c.x)} cy={py(c.z)} r={r} className="o-mini__cell" />
              ))}
            <text x={px(g.x)} y={labelY} textAnchor="middle" className="o-mini__t">{id}</text>
          </g>
        );
      })}
      {/* series path (B- -> B+), tabs and leads */}
      <polyline points={path} className="o-mini__path" />
      {geo.terminals.map((t) => (
        <g key={t.id}>
          <polyline points={t.lead.map(([x, , z]) => `${px(x).toFixed(1)},${py(z).toFixed(1)}`).join(' ')} className="o-mini__wire" />
          <text x={px(t.at[0]) + (t.end === 'right' ? -2 : 2)} y={py(t.at[2]) + (t.group === 0 ? -6 : 16)} textAnchor={t.end === 'right' ? 'end' : 'start'} className="o-mini__t">{t.id.replace('-', '\u2212')}</text>
        </g>
      ))}
      {/* cell probes on the pack sides (only in a build that has them) */}
      {cellProbes.map((p) => {
        const left = (p.nearestGroups[0] ?? 1) <= geo.seriesCount / 2;
        const x = left ? pack.x : pack.x1;
        const y = (pack.y + pack.y1) / 2;
        return (
          <g key={p.id} className="o-mini__probe" {...at(`p-${p.id}`)}>
            <circle cx={x} cy={y} r="11" className="o-mini__ring" />
            <circle cx={x} cy={y} r="5" />
            <text x={x} y={y - 16} textAnchor="middle" className="o-mini__t">{p.id}</text>
          </g>
        );
      })}
      {/* DALY along its side of the pack, the ESP32 next to it */}
      <g className="o-mini__box" {...at('daly')}>
        <rect x={bms.x} y={bms.y} width={bms.w} height={bms.h} rx="8" />
        <text x={bms.x + bms.w / 2} y={bms.y + bms.h / 2 + 5} textAnchor="middle" className="o-mini__t">DALY BMS</text>
      </g>
      <g className="o-mini__box" {...at('esp32')}>
        <rect x="258" y={espY} width="98" height="40" rx="8" />
        <text x="307" y={espY + 25} textAnchor="middle" className="o-mini__t">ESP32-S3</text>
      </g>
      <line x1={bms.x + bms.w} y1={bms.y + bms.h / 2} x2="258" y2={bms.y + bms.h / 2} className="o-mini__wire" />
      {bmsProbes.length > 0 && (
        <g>
          {bmsProbes.map((p, k) => {
            const x = 270 + (k * 74) / Math.max(1, bmsProbes.length - 1);
            return (
              <g key={p.id} className="o-mini__probe" {...at(`p-${p.id}`)}>
                <circle cx={x} cy="44" r="9" className="o-mini__ring" />
                <circle cx={x} cy="44" r="4" />
                <text x={x} y="70" textAnchor="middle" className="o-mini__t">{p.id}</text>
              </g>
            );
          })}
          <text x="307" y="88" textAnchor="middle" className="o-mini__t">BMS probes</text>
        </g>
      )}
      {hs && (
        <g className="o-mini__box o-mini__box--hs" {...at(`p-${hs.id}`)}>
          <rect x="258" y={bmsProbes.length ? 96 : 26} width="98" height="40" rx="8" />
          {[0, 1, 2, 3, 4].map((k) => (
            <line key={k} x1={279 + k * 14} x2={279 + k * 14} y1={(bmsProbes.length ? 96 : 26) + 6} y2={(bmsProbes.length ? 96 : 26) + 16} className="o-mini__fin" />
          ))}
          <text x="307" y={(bmsProbes.length ? 96 : 26) + 34} textAnchor="middle" className="o-mini__t">{hs.id} heatsink</text>
        </g>
      )}
      {amb && (
        <g className="o-mini__probe" {...at(`p-${amb.id}`)}>
          <circle cx="270" cy={hs ? 82 : 44} r="8" className="o-mini__ring" />
          <circle cx="270" cy={hs ? 82 : 44} r="4" />
          <text x="284" y={(hs ? 82 : 44) + 4} className="o-mini__t">{amb.id} {amb.label.toLowerCase()}</text>
        </g>
      )}
    </svg>
  );
}
