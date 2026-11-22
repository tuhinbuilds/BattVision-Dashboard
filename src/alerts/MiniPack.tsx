/**
 * Mini pack: a plan view of the bench (4 series groups of 2 cells, the four probes, the
 * DALY, the ESP32 and the load heatsink). Open alerts light their source; unacknowledged
 * ones pulse. Hovering an alert in the list picks it out here.
 */
import type { AlertInstance } from './lifecycle';
import type { HardwareConfig } from '../config/hardware';

type Level = 'warn' | 'crit' | 'ack-warn' | 'ack-crit';

/** Where on the bench an alert lives. */
export function sourceKey(a: Pick<AlertInstance, 'target' | 'ruleId'>): string {
  const { kind, id } = a.target;
  if (kind === 'GROUP') return `g-${id}`;
  if (kind === 'PROBE') return `p-${id}`;
  if (kind === 'LINK') return id === 'DALY' ? 'daly' : 'esp32';
  if (kind === 'SENSOR') {
    const probe = /DS18B20 (T\d)/.exec(id);
    if (probe) return `p-${probe[1]}`;
    const group = /group (S\d)/.exec(id);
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

export function MiniPack({ hw, alerts, focus }: { hw: HardwareConfig; alerts: AlertInstance[]; focus: string | null }) {
  const lv = levels(alerts);
  const S = hw.pack.seriesCount;
  const P = hw.pack.parallelCount;
  const colW = 200 / S;
  const at = (key: string) => ({ 'data-level': lv.get(key), 'data-focus': focus === key || undefined });
  const probe = (id: string) => hw.probes.find((p) => p.id === id);
  const cellProbes = hw.probes.filter((p) => p.role === 'CELL');
  const hs = hw.probes.find((p) => p.role === 'LOAD_HEATSINK');
  const amb = hw.probes.find((p) => p.role === 'AMBIENT');
  const names = Array.from(lv.keys()).join(', ');

  return (
    <svg className="o-mini" viewBox="0 0 360 210" role="img" aria-label={lv.size ? `Alert sources: ${names}` : 'Pack plan view: no alert sources'}>
      {/* pack */}
      <rect x="16" y="26" width="226" height="150" rx="14" className="o-mini__pack" {...at('pack')} />
      <text x="22" y="18" className="o-mini__t">{hw.pack.id}</text>
      {Array.from({ length: S }, (_, g) => {
        const id = `S${g + 1}`;
        const cx = 30 + colW * g + colW / 2;
        return (
          <g key={id} className="o-mini__group" {...at(`g-${id}`)}>
            <rect x={cx - colW / 2 + 6} y="40" width={colW - 12} height="124" rx="10" className="o-mini__halo" />
            <text x={cx} y="56" textAnchor="middle" className="o-mini__t">{id}</text>
            {Array.from({ length: P }, (_, c) => (
              <circle key={c} cx={cx} cy={84 + c * 46} r="17" className="o-mini__cell" />
            ))}
          </g>
        );
      })}
      {/* cell probes on the pack sides */}
      {cellProbes.map((p) => {
        const left = (p.nearestGroups[0] ?? 1) <= S / 2;
        const x = left ? 16 : 242;
        return (
          <g key={p.id} className="o-mini__probe" {...at(`p-${p.id}`)}>
            <circle cx={x} cy="106" r="11" className="o-mini__ring" />
            <circle cx={x} cy="106" r="5" />
            <text x={x} y="190" textAnchor="middle" className="o-mini__t">{p.id}</text>
          </g>
        );
      })}
      {/* DALY, ESP32, load heatsink */}
      <g className="o-mini__box" {...at('daly')}>
        <rect x="258" y="26" width="98" height="40" rx="8" />
        <text x="307" y="51" textAnchor="middle" className="o-mini__t">DALY BMS</text>
      </g>
      <g className="o-mini__box" {...at('esp32')}>
        <rect x="258" y="84" width="98" height="40" rx="8" />
        <text x="307" y="109" textAnchor="middle" className="o-mini__t">ESP32-S3</text>
      </g>
      {hs && (
        <g className="o-mini__box o-mini__box--hs" {...at(`p-${hs.id}`)}>
          <rect x="258" y="142" width="98" height="40" rx="8" />
          {[0, 1, 2, 3, 4].map((k) => (
            <line key={k} x1={279 + k * 14} x2={279 + k * 14} y1="148" y2="158" className="o-mini__fin" />
          ))}
          <text x="307" y="176" textAnchor="middle" className="o-mini__t">{hs.id} heatsink</text>
        </g>
      )}
      <line x1="242" y1="46" x2="258" y2="46" className="o-mini__wire" />
      <line x1="307" y1="66" x2="307" y2="84" className="o-mini__wire" />
      <line x1="242" y1="104" x2="258" y2="104" className="o-mini__wire" />
      {amb && (
        <g className="o-mini__probe" {...at(`p-${amb.id}`)}>
          <circle cx="130" cy="196" r="8" className="o-mini__ring" />
          <circle cx="130" cy="196" r="4" />
          <text x="144" y="200" className="o-mini__t">{amb.id} {probe(amb.id)?.label.toLowerCase()}</text>
        </g>
      )}
    </svg>
  );
}
