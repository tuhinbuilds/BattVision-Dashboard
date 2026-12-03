/** Supporting Live panels: cells, temperatures, current sources, vibration, sensors. */
import { useMemo } from 'react';
import { gaugeRanges, measurementSources, probeThreshold } from '../config/hardware';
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
  const taps = measurementSources(hw).groups === 'ADS1115';
  return (
    <Faceplate title="Cells" meta={`${hw.pack.seriesCount} series groups · ${taps ? 'ADS1115 taps next to DALY' : 'DALY cell voltages'}`} className="o-cells">
      <div className="o-cells__table" role="table" aria-label="Series group voltages">
        <div className="o-cells__row o-cells__row--head" role="row" data-single={!taps || undefined}>
          <span role="columnheader">Group</span>
          {taps && <span role="columnheader">ADS1115 tap</span>}
          <span role="columnheader">DALY</span>
          <span role="columnheader">vs mean</span>
        </div>
        {g.map((m, k) => {
          const bms = snapshot.bms.cellVoltages[k];
          const dev = mean !== null && isValidNumber(m.value) ? Math.round((m.value - mean) * 1000) : null;
          const frac = dev === null ? 0 : Math.max(-1, Math.min(1, dev / devMax));
          return (
            <div className="o-cells__row" role="row" key={k} data-single={!taps || undefined}>
              <span className="o-cells__id" role="cell">S{k + 1}</span>
              {taps && <span className="o-cells__v" role="cell"><ProvenanceGlyph provenance={m.provenance} stale={m.stale} source={m.source} />{fmt(m.value, 'V', 3)}</span>}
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
      {bmsLost && <p className="o-note o-note--warn">DALY: BMS link lost, no frames.{taps ? ' The tap voltages still come from the ADS1115.' : ''}</p>}
      <div className="o-cells__imb">
        <span className="o-label">Imbalance (max − min) · {fmt(snapshot.imbalanceMv.value, 'mV', 0)}</span>
        <LinearMeter value={snapshot.imbalanceMv.value} range={ranges.imbalanceMv} label="Imbalance" unit="mV" />
      </div>
    </Faceplate>
  );
}

const PROBE_COLORS = ['#ecf1ea', '#a9b4ac', '#c9b07a', '#7fb7c4'];

/**
 * The probes in one compact row (two by two on a phone) and one 10-minute trace of all of
 * them. As built they are the DALY's NTC probes, whose place in the pack is not mapped: they
 * are named after the probe, never after a cell. The hottest is marked.
 */
export function TemperaturesPanel({ snapshot, history, endMs }: P) {
  const hw = useHardwareConfig();
  const win = useMemo(() => windowed(history, endMs, 600_000), [history, endMs]);
  const x = useMemo(() => win.map((p) => p.epochMs), [win]);
  const source = measurementSources(hw).temperatures === 'DS18B20' ? 'DS18B20' : 'DALY NTC probes';
  const values = hw.probes.map((_, k) => snapshot.temperatures[k]?.value ?? null);
  const hottest = values.reduce<number>((best, v, k) => (isValidNumber(v) && (best < 0 || v > (values[best] as number)) ? k : best), -1);
  const lim = hw.probes[0] ? probeThreshold(hw, hw.probes[0]) : null;
  const shared = hw.probes.every((p) => p.threshold === hw.probes[0]?.threshold);
  return (
    <Faceplate
      title="Temperatures"
      meta={`${source}${lim && shared ? ` · warn ${lim.warning} · crit ${lim.critical} °C` : ''} · 10 min`}
      className="o-temps2"
    >
      <ul className="o-probes" aria-label="Temperature probes">
        {hw.probes.map((p, k) => {
          const m = snapshot.temperatures[k] ?? { value: null, provenance: 'UNAVAILABLE' as const, source: 'No probe', at: null, stale: false };
          const pl = probeThreshold(hw, p);
          const v = m.value;
          const tone = !isValidNumber(v) ? undefined : v > pl.critical ? 'crit' : v > pl.warning ? 'warn' : undefined;
          return (
            <li key={p.id} className="o-probe" data-tone={tone} data-hot={k === hottest || undefined}>
              <span className="o-probe__label">
                <ProvenanceGlyph provenance={m.provenance} stale={m.stale} source={m.source} />
                {p.label}
              </span>
              <b className="o-probe__v" data-missing={v === null || undefined}>{fmt(v, '°C', 1)}</b>
              {k === hottest && <small className="o-probe__hot">hottest</small>}
              {!shared && <small className="o-probe__lim">warn {pl.warning} · crit {pl.critical} °C</small>}
            </li>
          );
        })}
      </ul>
      <Scope
        ariaLabel="Probe temperatures, last 10 minutes"
        x={x}
        series={hw.probes.map((p, k) => ({ label: p.id, values: win.map((h) => h.temps[k] ?? null), color: PROBE_COLORS[k % PROBE_COLORS.length], scale: 't' }))}
        limits={lim && shared ? [
          { value: lim.warning, tone: 'warn', label: '', scale: 't' },
          { value: lim.critical, tone: 'crit', label: '', scale: 't' },
        ] : []}
        xRange={[endMs - 600_000, endMs]}
        xAxis={false}
        height={72}
        syncKey="live"
        emptyReason="No readings"
      />
      <p className="o-legend">
        {hw.probes.map((p, k) => (
          <span key={p.id}><i style={{ background: PROBE_COLORS[k % PROBE_COLORS.length] }} />{p.id}</span>
        ))}
      </p>
    </Faceplate>
  );
}

/** The current cross-check. Shown only when a second current source is fitted. */
export function CurrentSourcesPanel({ snapshot }: P) {
  const ina = snapshot.packCurrent;
  const acs = snapshot.acsCurrent;
  const { diff, disagree } = currentCrossCheck(ina.value, acs.value);
  const hw = useHardwareConfig();
  const sources = measurementSources(hw);
  if (!sources.currentCrossCheck) return null;
  const meta = `${sources.pack === 'INA226' ? 'INA226 shunt' : sources.pack} is primary · ACS758 Hall cross-checks it`;
  return (
    <Faceplate title="Current sources" meta={meta} className="o-currents">
      <div className="o-currents__grid">
        <Readout label={sources.pack} m={ina} unit="A" decimals={2} size="sm" />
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

export { VibrationPanel } from './Vibration';

export function SensorsPanel({ snapshot, frozenAt }: P & { frozenAt: number | null }) {
  const hw = useHardwareConfig();
  const now = useNow();
  const lines = sensorLines(snapshot, hw, frozenAt ?? now);
  return (
    <Faceplate title="Sensors" meta={frozenAt ? 'as of the pause' : 'last valid reading'} className="o-sensors">
      <ul className="o-sensors__list" data-offline={snapshot.provenance === 'UNAVAILABLE' || undefined}>
        {lines.map((l) => (
          <li key={l.id} data-state={l.state}>
            <span className="o-sensors__state">{l.state === 'OK' ? 'OK' : l.state === 'STALE' ? 'stale' : l.state === 'NOT_FITTED' ? 'n/a' : 'missing'}</span>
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
