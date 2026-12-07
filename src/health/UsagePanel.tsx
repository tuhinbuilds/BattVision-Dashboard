/**
 * How this pack has been used, as the Pi counts it: equivalent full cycles, the DALY's own
 * counter, the cycle observations the model reads (with the reason when one is skipped) and
 * the measured capacity labels. Every value comes from GET /api/v1/pack/usage.
 */
import { fmt, formatTimeShort, isValidNumber } from '../lib/format';
import { useHardwareConfig, useMetaStore } from '../stores/metaStore';
import { useTelemetryStore } from '../stores/telemetryStore';
import { measurement, unavailable, type Measurement } from '../types/measurement';
import { Faceplate } from '../ui/Faceplate';
import { ProvenanceGlyph } from '../ui/ProvenanceGlyph';
import { LABEL_KIND_TEXT, type PackUsage } from './usage';

/** Resting imbalance per cycle observation, against the at-rest watch and warning levels. */
function RestImbalanceTrend({ items, watchMv, warnMv }: { items: { cycle: number; mv: number }[]; watchMv: number | null; warnMv: number | null }) {
  const W = 240;
  const H = 56;
  const pad = 4;
  const top = Math.max(...items.map((p) => p.mv), warnMv ?? 0, 1) * 1.15;
  const x = (k: number) => (items.length === 1 ? W / 2 : pad + (k * (W - 2 * pad)) / (items.length - 1));
  const y = (mv: number) => H - pad - (mv / top) * (H - 2 * pad);
  const line = (mv: number | null, cls: string) =>
    mv === null ? null : <line className={cls} x1={0} x2={W} y1={y(mv)} y2={y(mv)} />;
  return (
    <svg className="o-usage__trend" viewBox={`0 0 ${W} ${H}`} role="img"
      aria-label={`Resting imbalance per cycle: ${items.map((p) => `cycle ${p.cycle.toFixed(0)} ${p.mv.toFixed(0)} mV`).join(', ')}`}>
      {line(watchMv, 'o-usage__trend-watch')}
      {line(warnMv, 'o-usage__trend-warn')}
      <polyline points={items.map((p, k) => `${x(k)},${y(p.mv)}`).join(' ')} />
      {items.map((p, k) => <circle key={k} cx={x(k)} cy={y(p.mv)} r={2.5} />)}
    </svg>
  );
}

const when = (ms: number | null) =>
  ms === null ? '—' : `${new Date(ms).toLocaleDateString(undefined, { day: 'numeric', month: 'short' })} ${formatTimeShort(ms)}`;

function Row({ label, m, unit, decimals, detail }: { label: string; m: Measurement; unit: string; decimals: number; detail: React.ReactNode }) {
  const has = isValidNumber(m.value);
  return (
    <div className="o-wear__row o-usage__row">
      <div className="o-wear__label">{label}</div>
      <div className="o-wear__value" data-missing={!has || undefined}>
        <ProvenanceGlyph provenance={m.provenance} stale={m.stale} source={m.source} />
        <b>{has ? (m.value as number).toFixed(decimals) : '—'}</b>
        {has && unit && <small>{unit}</small>}
      </div>
      <div className="o-wear__detail">{detail}</div>
    </div>
  );
}

export function PackUsagePanel({ usage }: { usage: PackUsage | null }) {
  const hw = useHardwareConfig();
  const mode = useMetaStore((s) => s.mode);
  const reachable = useMetaStore((s) => !!s.backendHealth?.reachable);
  const liveBms = useTelemetryStore((s) => s.snapshot.bms.cycleCount);
  const why =
    mode === 'DEMO'
      ? 'DEMO simulates one session; the Pi keeps the real pack’s cycles, observations and labels.'
      : !reachable
        ? 'Needs the backend: the Pi keeps the pack’s usage in its database.'
        : 'Loading from the Pi…';
  const meta = usage ? `From the Pi · hardware telemetry only · |I| < ${fmt(usage.deadBandA ?? hw.usage.currentDeadBandA, 'A', 1)} counts as 0` : 'Needs the backend';
  if (!usage) {
    return (
      <Faceplate title="Pack usage" meta={meta} className="o-wear o-usage">
        <p className="o-note">{why}</p>
      </Faceplate>
    );
  }
  const obs = usage.observations;
  const efc = isValidNumber(usage.efc)
    ? measurement(usage.efc, 'ESTIMATED', `${fmt(usage.dischargeAh, 'Ah', 2)} discharged ÷ ${hw.pack.capacityAh} Ah`, usage.lastSampleAt)
    : unavailable(usage.note ?? 'No hardware telemetry yet');
  const bmsValue = usage.bmsCycles ?? (isValidNumber(liveBms.value) ? liveBms.value : null);
  const bms = isValidNumber(bmsValue) ? measurement(bmsValue, 'MEASURED', 'DALY cycle counter', usage.lastSampleAt) : unavailable('The DALY has not reported its counter');
  const observed = measurement(obs.count, 'ESTIMATED', `${obs.modelInputs} used by the model`, obs.lastAt);
  const label = usage.labels.latest;
  const labelM = label && isValidNumber(label.sohPct)
    ? measurement(label.sohPct, 'MEASURED', `${LABEL_KIND_TEXT[label.kind]} · ${label.capacityAh.toFixed(2)} Ah`, label.at)
    : unavailable('No measured capacity yet');
  const skipped = obs.items.filter((o) => !o.modelInput).slice(-3);
  const restTrend = obs.items
    .filter((o) => isValidNumber(o.restImbalanceMv))
    .slice(-20)
    .map((o) => ({ cycle: o.cycle, mv: o.restImbalanceMv as number }));
  const lastRest = restTrend.length ? restTrend[restTrend.length - 1] : null;
  const restLimit = hw.thresholds.cellImbalanceMv;
  const restM = lastRest
    ? measurement(lastRest.mv, 'MEASURED', `Mean max − min at rest, cycle ${fmt(lastRest.cycle, '', 1)}`, obs.lastAt)
    : unavailable('No cycle observation with resting data yet');
  const recent = obs.items.slice(-6).reverse();

  return (
    <Faceplate title="Pack usage" meta={meta} className="o-wear o-usage">
      <Row
        label="Equivalent full cycles"
        m={efc}
        unit="EFC"
        decimals={2}
        detail={
          <>
            Discharge Ah ÷ {hw.pack.capacityAh} Ah; charging does not add, partial cycles add up.
            {usage.monitoringSince !== null && <> Counting since {when(usage.monitoringSince)}.</>}
            {usage.window && <> Next observation at {usage.window.next} EFC ({fmt(usage.window.progressEfc, '', 2)} of 1 done, {usage.window.loadSteps} load step{usage.window.loadSteps === 1 ? '' : 's'} so far).</>}
          </>
        }
      />
      <Row
        label="BMS cycles"
        m={bms}
        unit=""
        decimals={0}
        detail={
          usage.unmonitored ? (
            <span className="o-usage__warn">
              Cycles while unmonitored: the DALY has counted {fmt(usage.unmonitoredCycles, 'cycles', 1)} more than the Pi saw, so the pack was used without the Pi recording. The cycle number is the larger value: {fmt(usage.cycleNumber, '', 1)}.
            </span>
          ) : (
            <>The DALY’s own counter (its own rule). Cycle number used by the model: {fmt(usage.cycleNumber, '', 2)}.</>
          )
        }
      />
      <Row
        label="Cycle observations"
        m={observed}
        unit=""
        decimals={0}
        detail={
          <>
            One per equivalent full cycle: internal resistance from the load steps (sum of the {hw.pack.seriesCount} group voltages, |ΔI| ≥ {hw.usage.observationMinLoadStepA} A), BMS probe temperatures while current flows, average depth of discharge.
            {' '}{obs.modelInputs} used by the model{obs.skipped ? `, ${obs.skipped} skipped` : ''}. Last {when(obs.lastAt)}.
            {skipped.map((o) => (
              <span key={o.window} className="o-usage__skip">Cycle {fmt(o.cycle, '', 1)}: {o.skipReason}</span>
            ))}
          </>
        }
      />
      <Row
        label="Resting imbalance"
        m={restM}
        unit="mV"
        decimals={0}
        detail={
          <>
            Mean max − min of the {hw.pack.seriesCount} groups while the pack rests (|I| &lt; {hw.alerts.restCurrentA} A), one value per cycle
            observation. A rising trend means the groups drift apart. At rest the alert rule notes {restLimit.info ?? '—'} mV and warns at {restLimit.warning} mV.
            {restTrend.length > 0 ? (
              <RestImbalanceTrend items={restTrend} watchMv={restLimit.info} warnMv={restLimit.warning} />
            ) : (
              <span className="o-usage__skip">No observation has resting samples yet.</span>
            )}
          </>
        }
      />
      <Row
        label="Measured capacity"
        m={labelM}
        unit="%"
        decimals={1}
        detail={
          label ? (
            <>
              {LABEL_KIND_TEXT[label.kind]} · {when(label.at)} · {label.capacityAh.toFixed(2)} Ah of {label.referenceCapacityAh} Ah
              {usage.labels.count > 1 ? ` · ${usage.labels.count} labels in all` : ''}. Never taken from the BMS SoC.
            </>
          ) : (
            <>
              From a manual capacity test, or automatically after a full charge (≥ {hw.usage.labelFullPackV} V, current below {hw.charger.taperStopCurrentA} A) followed by a discharge to {hw.usage.labelEndCellV} V on the lowest group under load. Never from the BMS SoC.
              {usage.fullCharge && <> Full charge seen {when(usage.fullCharge.at)}; {usage.fullCharge.ahSince.toFixed(2)} Ah used since.</>}
            </>
          )
        }
      />
      {recent.length > 0 && (
        <table className="o-usage__table">
          <caption>Latest cycle observations{recent.some((o) => o.unmonitored) ? ' · * cycle number from the DALY counter' : ''}</caption>
          <thead>
            <tr><th>Cycle</th><th>Closed</th><th>IR</th><th>T avg / max</th><th>Avg DoD</th><th>Rest imbalance</th><th>Model</th></tr>
          </thead>
          <tbody>
            {recent.map((o) => (
              <tr key={o.window} data-skipped={!o.modelInput || undefined}>
                <td>{fmt(o.cycle, '', o.unmonitored ? 1 : 0)}{o.unmonitored ? ' *' : ''}</td>
                <td>{when(o.endedAt)}</td>
                <td>{isValidNumber(o.irOhm) ? `${(o.irOhm * 1000).toFixed(1)} mΩ · ${o.irSteps}` : '—'}</td>
                <td>{fmt(o.tavgC, '', 1)} / {fmt(o.tmaxC, '°C', 1)}</td>
                <td>{fmt(o.avgDodPct, '%', 0)}</td>
                <td>{fmt(o.restImbalanceMv, 'mV', 0)}</td>
                <td>{o.modelInput ? 'used' : 'skipped'}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </Faceplate>
  );
}
