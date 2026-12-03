/**
 * Vibration from the MPU6050: RMS and peak over the firmware's 1 s window (adc_channels
 * VIB_RMS_G / VIB_PEAK_G, gravity and sensor offset removed), a short sparkline, and the
 * three accelerometer axes. A missing value shows the dash, never 0.
 *   VibrationPanel - the Live page card (2-minute sparkline of RMS and peak)
 *   VibrationCell  - the Overview support-row cell (micro-trace of RMS)
 */
import { useMemo } from 'react';
import { fmt } from '../lib/format';
import { useTelemetryStore } from '../stores/telemetryStore';
import type { HistoryPoint, TelemetrySnapshot } from '../types/measurement';
import { Faceplate } from '../ui/Faceplate';
import { ProvenanceGlyph } from '../ui/ProvenanceGlyph';
import { Readout, Trace } from '../ui/Readout';
import { Scope } from '../ui/Scope';
import { windowed } from './useLiveData';

const RMS_COLOR = '#ecf1ea';
const PEAK_COLOR = '#c9b07a';

/** "X −0.080 · Y −0.010 · Z 1.050 g" (each axis shows the dash when missing). */
function Axes({ s }: { s: TelemetrySnapshot }) {
  return (
    <dl className="o-vibaxes" aria-label="Acceleration, three axes">
      {(['x', 'y', 'z'] as const).map((k) => (
        <div key={k}>
          <dt>{k.toUpperCase()}</dt>
          <dd>{fmt(s.accel[k].value, 'g', 3)}</dd>
        </div>
      ))}
    </dl>
  );
}

export function VibrationPanel({ snapshot, history, endMs }: { snapshot: TelemetrySnapshot; history: HistoryPoint[]; endMs: number }) {
  const win = useMemo(() => windowed(history, endMs, 120_000), [history, endMs]);
  const x = useMemo(() => win.map((p) => p.epochMs), [win]);
  return (
    <Faceplate title="Vibration" meta="MPU6050 · 1 s window, gravity removed · 2 min" className="o-vib">
      <div className="o-vib__nums">
        <Readout label="RMS" m={snapshot.vibrationRmsG} unit="g" decimals={4} size="sm" />
        <Readout label="Peak" m={snapshot.vibrationPeakG} unit="g" decimals={4} size="sm" />
      </div>
      <Scope
        ariaLabel="Vibration RMS and peak, last two minutes"
        x={x}
        series={[
          { label: 'RMS', values: win.map((p) => p.vibrationRms), color: RMS_COLOR, scale: 'g' },
          { label: 'Peak', values: win.map((p) => p.vibrationPeak), color: PEAK_COLOR, scale: 'g', dash: [4, 3] },
        ]}
        xRange={[endMs - 120_000, endMs]}
        xAxis={false}
        height={72}
        syncKey="live"
        emptyReason="No vibration values in this window"
      />
      <p className="o-legend">
        <span><i style={{ background: RMS_COLOR }} />RMS</span>
        <span><i className="o-legend__dash" style={{ color: PEAK_COLOR }} />Peak</span>
      </p>
      <Axes s={snapshot} />
    </Faceplate>
  );
}

/** Overview: the latest RMS, its peak, a micro-trace of RMS and the three axes. */
export function VibrationCell() {
  const s = useTelemetryStore((st) => st.snapshot);
  const history = useTelemetryStore((st) => st.history);
  const trace = useMemo(() => history.slice(-90).map((p) => p.vibrationRms), [history]);
  const rms = s.vibrationRmsG;
  return (
    <div className="o-support__cell o-support__cell--vib">
      <span className="o-support__k"><ProvenanceGlyph provenance={rms.provenance} stale={rms.stale} source={rms.source} />Vibration RMS</span>
      <div className="o-support__vibrow">
        <b className="o-support__v" data-missing={rms.value === null || undefined}>{fmt(rms.value, 'g', 4)}</b>
        {trace.filter((v) => v !== null).length > 1 && <Trace values={trace} />}
      </div>
      <span className="o-support__n">Peak {fmt(s.vibrationPeakG.value, 'g', 4)} · 1 s window</span>
      <Axes s={s} />
    </div>
  );
}
