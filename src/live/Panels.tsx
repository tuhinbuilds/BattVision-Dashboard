/** Supporting Live panels: cells, temperatures, current sources, vibration, sensors. */
import { useMemo } from 'react';
import { gaugeRanges, probeThreshold } from '../config/hardware';
import { fmt, fmtSigned, isValidNumber, safeMean } from '../lib/format';
import { useHardwareConfig } from '../stores/metaStore';
import type { HistoryPoint, TelemetrySnapshot } from '../types/measurement';
import { Faceplate } from '../ui/Faceplate';
import { LinearMeter } from '../ui/Gauges';
import { useNow } from '../ui/hooks';
import { ProvenanceGlyph } from '../ui/ProvenanceGlyph';
import { Readout } from '../ui/Readout';
import { Scope } from '../ui/Scope';
import { ageText, currentCrossCheck, CURRENT_CROSSCHECK_TOLERANCE_A, sensorLines } from './status';
import { windowed } from './useLiveData';

interface P {
  snapshot: TelemetrySnapshot;
  history: HistoryPoint[];
  endMs: number;
}

export function CellsPanel({ snapshot }: P) {
  const hw = useHardwareConfig();
  const ranges = gaugeRanges(hw);
  const g = snapshot.groupVoltages;
  const volts = g.map((m) => m.value);
  const mean = volts.every(isValidNumber) ? safeMean(volts) : null;
  const bmsLost = snapshot.provenance !== 'UNAVAILABLE' && snapshot.bms.cellVoltages.every((c) => c.value === null);
  const devMax = 100; // mV at the bar ends (the critical imbalance level)
  return (
    <Faceplate title="Cells" meta={`${hw.pack.seriesCount} series groups · ADS1115 taps next to DALY`} className="o-cells">
      <div className="o-cells__table" role="table" aria-label="Series group voltages">
        <div className="o-cells__row o-cells__row--head" role="row">
          <span role="columnheader">Group</span>
          <span role="columnheader">ADS1115 tap</span>
          <span role="columnheader">DALY</span>
          <span role="columnheader">vs mean</span>
        </div>
        {g.map((m, k) => {
          const bms = snapshot.bms.cellVoltages[k];
          const dev = mean !== null && isValidNumber(m.value) ? Math.round((m.value - mean) * 1000) : null;
          const frac = dev === null ? 0 : Math.max(-1, Math.min(1, dev / devMax));
          return (
            <div className="o-cells__row" role="row" key={k}>
              <span className="o-cells__id" role="cell">S{k + 1}</span>
              <span className="o-cells__v" role="cell"><ProvenanceGlyph provenance={m.provenance} stale={m.stale} source={m.source} />{fmt(m.value, 'V', 3)}</span>
              <span className="o-cells__v" role="cell"><ProvenanceGlyph provenance={bms?.provenance ?? 'UNAVAILABLE'} stale={bms?.stale} source={bms?.source} />{fmt(bms?.value ?? null, 'V', 3)}</span>
              <span className="o-cells__dev" role="cell">
                <span className="o-devbar" aria-hidden="true">
                  <i style={{ left: frac < 0 ? `${50 + frac * 50}%` : '50%', width: `${Math.abs(frac) * 50}%` }} data-sign={dev === null ? undefined : dev < 0 ? 'neg' : 'pos'} />
                </span>
                <b>{fmtSigned(dev, 'mV', 0)}</b>
              </span>
            </div>
          );
        })}
      </div>
      {bmsLost && <p className="o-note o-note--warn">DALY: BMS link lost, no frames. The tap voltages still come from the ADS1115.</p>}
      <div className="o-cells__imb">
        <span className="o-label">Imbalance (max − min) · {fmt(snapshot.imbalanceMv.value, 'mV', 0)}</span>
        <LinearMeter value={snapshot.imbalanceMv.value} range={ranges.imbalanceMv} label="Imbalance" unit="mV" />
      </div>
    </Faceplate>
  );
}

export function TemperaturesPanel({ snapshot, history, endMs }: P) {
  const hw = useHardwareConfig();
  const win = useMemo(() => windowed(history, endMs, 600_000), [history, endMs]);
  const x = useMemo(() => win.map((p) => p.epochMs), [win]);
  return (
    <Faceplate title="Temperatures" meta="DS18B20 · each probe against its own limits · 10 min" className="o-temps2">
      {hw.probes.map((p, k) => {
        const m = snapshot.temperatures[k];
        const lim = probeThreshold(hw, p);
        const v = m?.value ?? null;
        const tone = !isValidNumber(v) ? undefined : v > lim.critical ? 'crit' : v > lim.warning ? 'warn' : undefined;
        return (
          <div className="o-probe" key={p.id} data-tone={tone}>
            <div className="o-probe__id">
              <b>{p.id}</b>
              <span>{p.label}</span>
              <small>warn {lim.warning} · crit {lim.critical} °C</small>
            </div>
            <Readout label="" m={m ?? { value: null, provenance: 'UNAVAILABLE', source: 'No probe', at: null, stale: false }} unit="°C" size="sm" tone={tone} />
            <div className="o-probe__trace">
              <Scope
                ariaLabel={`${p.id} ${p.label}, last 10 minutes`}
                x={x}
                series={[{ label: p.id, values: win.map((h) => h.temps[k] ?? null), color: tone === 'crit' ? '#ff6a5a' : tone === 'warn' ? '#ffb547' : '#a9b4ac', scale: 't' }]}
                limits={[
                  { value: lim.warning, tone: 'warn', label: '', scale: 't' },
                  { value: lim.critical, tone: 'crit', label: '', scale: 't' },
                ]}
                xRange={[endMs - 600_000, endMs]}
                xAxis={false}
                height={64}
                syncKey="live"
                emptyReason={m?.value === null && snapshot.provenance !== 'UNAVAILABLE' ? `${p.id} not answering` : 'No readings'}
              />
            </div>
          </div>
        );
      })}
    </Faceplate>
  );
}

export function CurrentSourcesPanel({ snapshot }: P) {
  const ina = snapshot.packCurrent;
  const acs = snapshot.acsCurrent;
  const { diff, disagree } = currentCrossCheck(ina.value, acs.value);
  return (
    <Faceplate title="Current sources" meta="INA226 shunt is primary · ACS758 Hall cross-checks it" className="o-currents">
      <div className="o-currents__grid">
        <Readout label="INA226" m={ina} unit="A" decimals={2} size="sm" />
        <Readout label="ACS758" m={acs} unit="A" decimals={2} size="sm" />
        <div className="o-currents__diff" data-tone={disagree ? 'warn' : undefined}>
          <span className="o-label">Difference</span>
          <b>{fmtSigned(diff, 'A', 2)}</b>
        </div>
      </div>
      <p className={`o-note${disagree ? ' o-note--warn' : ''}`}>
        {diff === null
          ? 'Needs both readings.'
          : disagree
          ? `Sources disagree by ${Math.abs(diff).toFixed(2)}\u00a0A (tolerance ${CURRENT_CROSSCHECK_TOLERANCE_A}\u00a0A): check the ACS758 zero offset and wiring.`
          : `Within ${CURRENT_CROSSCHECK_TOLERANCE_A}\u00a0A of each other.`}
      </p>
    </Faceplate>
  );
}

export function VibrationPanel({ snapshot, history, endMs }: P) {
  const win = useMemo(() => windowed(history, endMs, 120_000), [history, endMs]);
  const x = useMemo(() => win.map((p) => p.epochMs), [win]);
  return (
    <Faceplate title="Vibration" meta="MPU6050 · 2 min · gravity removed from Z" className="o-vib">
      <Readout label="RMS" m={snapshot.vibrationRmsG} unit="g" decimals={4} size="sm" />
      <Scope
        ariaLabel="Acceleration on three axes, last two minutes"
        x={x}
        series={[
          { label: 'X', values: win.map((p) => p.accXG), color: '#ecf1ea', scale: 'g' },
          { label: 'Y', values: win.map((p) => p.accYG), color: '#8a968e', scale: 'g', dash: [4, 3] },
          { label: 'Z − 1 g', values: win.map((p) => (isValidNumber(p.accZG) ? p.accZG - 1 : null)), color: '#c9b07a', scale: 'g' },
        ]}
        xRange={[endMs - 120_000, endMs]}
        height={96}
        syncKey="live"
        emptyReason="No samples in this window"
      />
      <p className="o-legend">
        <span><i style={{ background: '#ecf1ea' }} />X</span>
        <span><i className="o-legend__dash" style={{ color: '#8a968e' }} />Y</span>
        <span><i style={{ background: '#c9b07a' }} />Z − 1 g</span>
      </p>
    </Faceplate>
  );
}

export function SensorsPanel({ snapshot, frozenAt }: P & { frozenAt: number | null }) {
  const hw = useHardwareConfig();
  const now = useNow();
  const lines = sensorLines(snapshot, hw, frozenAt ?? now);
  return (
    <Faceplate title="Sensors" meta={frozenAt ? 'as of the pause' : 'last valid reading'} className="o-sensors">
      <ul className="o-sensors__list" data-offline={snapshot.provenance === 'UNAVAILABLE' || undefined}>
        {lines.map((l) => (
          <li key={l.id} data-state={l.state}>
            <span className="o-sensors__state">{l.state === 'OK' ? 'OK' : l.state === 'STALE' ? 'stale' : 'missing'}</span>
            <b>{l.id}</b>
            <span className="o-sensors__label">{l.label}</span>
            <span className="o-sensors__age">{ageText(l.ageS)}</span>
            {l.state !== 'OK' && <span className="o-sensors__detail">{l.detail}</span>}
          </li>
        ))}
      </ul>
    </Faceplate>
  );
}
