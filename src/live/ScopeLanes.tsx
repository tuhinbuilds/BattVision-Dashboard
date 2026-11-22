/**
 * The Live page's dominant element: one lane per selected quantity, stacked on a shared
 * time window with a synchronised crosshair. Each lane carries its value in large type
 * (readable from across the bench): the value under the cursor, or the latest one.
 */
import { useMemo, useState } from 'react';
import { gaugeRanges } from '../config/hardware';
import { fmt, formatTimeShort, isValidNumber } from '../lib/format';
import { useHardwareConfig } from '../stores/metaStore';
import { LIVE_TRACES, LIVE_WINDOWS, useLiveViewStore, type LiveTrace } from '../stores/liveViewStore';
import type { HistoryPoint, Measurement, TelemetrySnapshot } from '../types/measurement';
import { currentWords } from '../ui/flow';
import { ProvenanceGlyph } from '../ui/ProvenanceGlyph';
import { Scope, type ScopeLimit } from '../ui/Scope';
import { Segmented } from '../ui/Segmented';
import { windowed } from './useLiveData';

interface TraceDef {
  id: LiveTrace;
  label: string;
  short: string;
  unit: string;
  decimals: number;
  color: string;
  swatch: string;
  get: (p: HistoryPoint) => number | null;
  m: (s: TelemetrySnapshot) => Measurement;
}

const TRACES: Record<LiveTrace, TraceDef> = {
  v: { id: 'v', label: 'Pack voltage', short: 'V', unit: 'V', decimals: 2, color: 'var(--fg-0)', swatch: 'var(--fg-0)', get: (p) => p.packVoltage, m: (s) => s.packVoltage },
  i: { id: 'i', label: 'Current', short: 'I', unit: 'A', decimals: 2, color: 'direction', swatch: 'linear-gradient(180deg, var(--olivine) 50%, var(--ion) 50%)', get: (p) => p.packCurrent, m: (s) => s.packCurrent },
  p: { id: 'p', label: 'Power', short: 'P', unit: 'W', decimals: 1, color: '#a9b4ac', swatch: '#a9b4ac', get: (p) => p.power, m: (s) => s.power },
  soc: { id: 'soc', label: 'State of charge', short: 'SoC', unit: '%', decimals: 1, color: '#d3e4a6', swatch: '#d3e4a6', get: (p) => p.stateOfCharge, m: (s) => s.soc },
};

function nearest(points: HistoryPoint[], ms: number): HistoryPoint | null {
  if (!points.length) return null;
  let best = points[0];
  for (const p of points) if (Math.abs(p.epochMs - ms) < Math.abs(best.epochMs - ms)) best = p;
  return Math.abs(best.epochMs - ms) < 5000 ? best : null;
}

export function ScopeLanes({ snapshot, history, endMs, height }: { snapshot: TelemetrySnapshot; history: HistoryPoint[]; endMs: number; height: number }) {
  const hw = useHardwareConfig();
  const ranges = gaugeRanges(hw);
  const traces = useLiveViewStore((s) => s.traces);
  const windowS = useLiveViewStore((s) => s.windowS);
  const toggleTrace = useLiveViewStore((s) => s.toggleTrace);
  const setWindow = useLiveViewStore((s) => s.setWindow);
  const [cursor, setCursor] = useState<number | null>(null);

  const win = useMemo(() => windowed(history, endMs, windowS * 1000), [history, endMs, windowS]);
  const x = useMemo(() => win.map((p) => p.epochMs), [win]);
  const xRange: [number, number] = [endMs - windowS * 1000, endMs];
  const atCursor = cursor !== null ? nearest(win, cursor) : null;
  const t = hw.thresholds;

  const limitsFor = (id: LiveTrace): ScopeLimit[] => {
    if (id === 'i')
      return [
        { value: t.dischargeOverCurrentA.warning, tone: 'warn', label: `${t.dischargeOverCurrentA.warning} A discharge` },
        { value: -t.chargeOverCurrentA.warning, tone: 'warn', label: `${t.chargeOverCurrentA.warning} A charge` },
      ];
    if (id === 'v')
      return [
        { value: ranges.packVoltage.warning ?? 0, tone: 'warn', label: `${ranges.packVoltage.warning} V` },
        { value: hw.pack.cutoffVoltageV, tone: 'crit', label: `${hw.pack.cutoffVoltageV} V cut-off` },
      ];
    return [];
  };

  return (
    <div className="o-lanes">
      <div className="o-lanes__bar">
        <div className="o-seg" role="group" aria-label="Traces">
          {LIVE_TRACES.map((id) => (
            <button key={id} type="button" className="o-btn o-btn--trace" aria-pressed={traces.includes(id)} onClick={() => toggleTrace(id)}>
              <i style={{ background: TRACES[id].swatch }} aria-hidden="true" />
              {TRACES[id].short}
            </button>
          ))}
        </div>
        <Segmented label="Time window" value={windowS} options={LIVE_WINDOWS.map((w) => ({ value: w.s, label: w.label }))} onChange={setWindow} />
      </div>
      {traces.map((id, k) => {
        const def = TRACES[id];
        const m = def.m(snapshot);
        const value = atCursor ? def.get(atCursor) : m.value;
        const display = id === 'i' || id === 'p' ? (isValidNumber(value) ? Math.abs(value) : null) : value;
        return (
          <div className="o-lane" key={id} data-trace={id}>
            <div className="o-lane__head">
              <span className="o-lane__label">
                <ProvenanceGlyph provenance={m.provenance} stale={m.stale} source={m.source} />
                {def.label}
              </span>
              <span className="o-lane__value" data-missing={!isValidNumber(display) || undefined} data-sign={id === 'i' && isValidNumber(value) ? (value > 0.5 ? 'dsg' : value < -0.5 ? 'chg' : 'rest') : undefined}>
                {fmt(display, '', def.decimals)}
                <small>{isValidNumber(display) ? def.unit : ''}</small>
              </span>
              <span className="o-lane__meta">
                {atCursor
                  ? `at ${formatTimeShort(atCursor.epochMs)}`
                  : m.value === null
                  ? ''
                  : id === 'i'
                  ? currentWords(m, { loadOn: snapshot.loadOn.value, packVoltage: snapshot.packVoltage.value, chargerVoltage: hw.charger.voltageV, simPhase: snapshot.sim?.phase ?? null })
                  : 'latest'}
              </span>
            </div>
            <Scope
              ariaLabel={`${def.label} over the last ${windowS} seconds`}
              x={x}
              series={[{ label: def.label, values: win.map(def.get), color: def.color, scale: id }]}
              limits={limitsFor(id).map((l) => ({ ...l, scale: id }))}
              xRange={xRange}
              xAxis={k === traces.length - 1}
              height={height}
              syncKey="live"
              onCursor={setCursor}
              emptyReason={snapshot.provenance === 'UNAVAILABLE' ? 'No samples in this window' : 'Collecting samples…'}
            />
          </div>
        );
      })}
    </div>
  );
}
