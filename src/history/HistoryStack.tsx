/**
 * The History page's dominant element: stacked lanes (voltage, current, temperature,
 * state of charge) on one shared time axis, each with its min-max band around the mean.
 * Drag across any lane to zoom; the crosshair is shared.
 */
import { useMemo, useState } from 'react';
import { isPackProbe } from '../config/hardware';
import { fmt, safeMax, safeMin } from '../lib/format';
import type { BucketSeries, ChannelKey } from '../lib/history';
import { useHardwareConfig } from '../stores/metaStore';
import { useHistoryFilterStore, type HistoryChannel } from '../stores/historyFilterStore';
import { EmptyState } from '../ui/EmptyState';
import { Scope, timeTick, type ScopeSeries } from '../ui/Scope';

interface LaneDef {
  id: HistoryChannel;
  label: string;
  unit: string;
  decimals: number;
}

const LANES: LaneDef[] = [
  { id: 'voltage', label: 'Pack voltage', unit: 'V', decimals: 2 },
  { id: 'current', label: 'Current', unit: 'A', decimals: 2 },
  { id: 'temperature', label: 'Temperature', unit: '°C', decimals: 1 },
  { id: 'soc', label: 'SoC estimate (coulomb counting)', unit: '%', decimals: 1 },
];

const PROBE_STYLE: Record<string, { color: string; dash?: number[] }> = {
  T1: { color: '#ecf1ea' },
  T2: { color: '#a9b4ac' },
  T3: { color: '#ffb547', dash: [5, 4] },
  T4: { color: '#6f7b73', dash: [2, 3] },
};

export function HistoryStack({ series, visible, emptyReason }: { series: BucketSeries | null; visible: [number, number]; emptyReason: string }) {
  const hw = useHardwareConfig();
  const channels = useHistoryFilterStore((s) => s.channels);
  const setZoom = useHistoryFilterStore((s) => s.setZoom);
  const [cursor, setCursor] = useState<number | null>(null);
  const buckets = series?.buckets ?? [];
  const x = useMemo(() => buckets.map((b) => b.t + (series ? series.bucketMs / 2 : 0)), [buckets, series]);
  const pick = (k: ChannelKey, f: 'min' | 'mean' | 'max') => buckets.map((b) => b.values[k][f]);
  const cellProbes = hw.probes.filter(isPackProbe).map((p) => p.id as ChannelKey);
  const heatsinkProbe = hw.probes.find((p) => p.role === 'LOAD_HEATSINK');

  const lanesSeries = useMemo(() => {
    const out: Record<HistoryChannel, ScopeSeries[]> = {
      voltage: [
        { label: 'V min', values: pick('pack_voltage', 'min'), color: 'var(--fg-0)', scale: 'v', band: 'low', bandOf: 'v' },
        { label: 'V max', values: pick('pack_voltage', 'max'), color: 'var(--fg-0)', scale: 'v', band: 'high', bandOf: 'v' },
        { label: 'V', values: pick('pack_voltage', 'mean'), color: 'var(--fg-0)', scale: 'v' },
      ],
      current: [
        { label: 'I min', values: pick('pack_current', 'min'), color: '#a9b4ac', scale: 'a', band: 'low', bandOf: 'a' },
        { label: 'I max', values: pick('pack_current', 'max'), color: '#a9b4ac', scale: 'a', band: 'high', bandOf: 'a' },
        { label: 'I', values: pick('pack_current', 'mean'), color: 'direction', scale: 'a' },
      ],
      temperature: [
        { label: 'cells min', values: buckets.map((b) => safeMin(cellProbes.map((k) => b.values[k].min))), color: '#ecf1ea', scale: 't', band: 'low', bandOf: 't' },
        { label: 'cells max', values: buckets.map((b) => safeMax(cellProbes.map((k) => b.values[k].max))), color: '#ecf1ea', scale: 't', band: 'high', bandOf: 't' },
        ...hw.probes.map((p) => ({ label: p.id, values: pick(p.id as ChannelKey, 'mean'), color: PROBE_STYLE[p.id]?.color ?? '#a9b4ac', dash: PROBE_STYLE[p.id]?.dash, scale: 't' })),
      ],
      soc: [
        { label: 'SoC min', values: pick('state_of_charge', 'min'), color: '#d3e4a6', scale: 's', band: 'low', bandOf: 's' },
        { label: 'SoC max', values: pick('state_of_charge', 'max'), color: '#d3e4a6', scale: 's', band: 'high', bandOf: 's' },
        { label: 'SoC est.', values: pick('state_of_charge', 'mean'), color: '#d3e4a6', scale: 's' },
      ],
    };
    return out;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [buckets, hw]);

  const atCursor = cursor !== null && series ? buckets.find((b) => cursor >= b.t && cursor < b.t + series.bucketMs) ?? null : null;
  const shown = LANES.filter((l) => channels.includes(l.id));

  const summary = (id: HistoryChannel): string => {
    const key: ChannelKey = id === 'voltage' ? 'pack_voltage' : id === 'current' ? 'pack_current' : id === 'soc' ? 'state_of_charge' : 'T1';
    const lane = LANES.find((l) => l.id === id)!;
    if (id === 'temperature') {
      if (atCursor) return hw.probes.map((p) => `${p.id} ${fmt(atCursor.values[p.id as ChannelKey].mean, '', 1)}`).join(' · ') + ' °C';
      const hot = safeMax(buckets.map((b) => safeMax(cellProbes.map((k) => b.values[k].max))));
      // A heatsink figure only when the build has a heatsink probe.
      if (!heatsinkProbe) return `pack probes max ${fmt(hot, '°C', 1)}`;
      const hs = safeMax(buckets.map((b) => b.values[heatsinkProbe.id as ChannelKey]?.max ?? null));
      return `cells max ${fmt(hot, '°C', 1)} · heatsink max ${fmt(hs, '°C', 1)}`;
    }
    if (atCursor) {
      const s = atCursor.values[key];
      return `${fmt(s.mean, lane.unit, lane.decimals)} · ${fmt(s.min, '', lane.decimals)}–${fmt(s.max, lane.unit, lane.decimals)}`;
    }
    const lo = safeMin(buckets.map((b) => b.values[key].min));
    const hi = safeMax(buckets.map((b) => b.values[key].max));
    // "12.95 to 12.95 V" says nothing: show up to two more decimals until the ends differ.
    let d = lane.decimals;
    while (d < lane.decimals + 2 && lo !== null && hi !== null && lo !== hi && fmt(lo, '', d) === fmt(hi, '', d)) d += 1;
    if (lo !== null && fmt(lo, '', d) === fmt(hi, '', d)) return `steady at ${fmt(hi, lane.unit, lane.decimals)}`;
    return `range ${fmt(lo, '', d)} to ${fmt(hi, lane.unit, d)}`;
  };

  // No data at all: one honest reason, not one per lane.
  if (!buckets.length) {
    return (
      <div className="o-stack o-stack--empty">
        <EmptyState reason={emptyReason} />
      </div>
    );
  }

  return (
    <div className="o-stack">
      <p className="o-stack__cursor" aria-live="off">
        {atCursor ? `${timeTick(atCursor.t / 1000, 0)} · ${new Date(atCursor.t).toLocaleDateString()} · ${atCursor.count} sample${atCursor.count === 1 ? '' : 's'}` : 'Drag across a lane to zoom · hover for values'}
      </p>
      {shown.map((lane, k) => (
        <div className="o-stack__lane" key={lane.id} data-lane={lane.id}>
          <div className="o-stack__head">
            <span className="o-stack__label">{lane.label}</span>
            <span className="o-stack__value">{summary(lane.id)}</span>
          </div>
          <Scope
            ariaLabel={`${lane.label}, mean with min to max band`}
            x={x}
            series={lanesSeries[lane.id]}
            xRange={visible}
            xAxis={k === shown.length - 1}
            height={lane.id === 'temperature' ? 150 : 118}
            syncKey="history"
            onSelectRange={(a, b) => {
              if (b - a >= 5_000) setZoom([a, b]);
            }}
            onCursor={setCursor}
            emptyReason={emptyReason}
          />
        </div>
      ))}
      {shown.some((l) => l.id === 'temperature') && (
        <p className="o-legend">
          {hw.probes.map((p) => (
            <span key={p.id}>
              <i className={PROBE_STYLE[p.id]?.dash ? 'o-legend__dash' : undefined} style={PROBE_STYLE[p.id]?.dash ? { color: PROBE_STYLE[p.id]?.color } : { background: PROBE_STYLE[p.id]?.color ?? '#a9b4ac' }} />
              {p.id} {p.label}
            </span>
          ))}
          <span><i className="o-legend__band" />cell probes min–max</span>
        </p>
      )}
    </div>
  );
}
