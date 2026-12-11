/**
 * Overview: the pack is the dominant element; the four headline values sit beside it and
 * a supporting row answers "is it healthy, is anything wrong, is everything connected".
 */
import { useShallow } from 'zustand/react/shallow';
import { isPackProbe } from '../config/hardware';
import { fmt, isValidNumber } from '../lib/format';
import { PackStage } from '../pack/PackStage';
import { useAlertSummary } from '../shell/alerts';
import { useAlertStore } from '../stores/alertStore';
import { linkLeds } from '../shell/linkStates';
import { VibrationCell } from '../live/Vibration';
import { useHardwareConfig, useMetaStore } from '../stores/metaStore';
import { useTelemetryStore } from '../stores/telemetryStore';
import { ProvenanceGlyph } from '../ui/ProvenanceGlyph';
import { HeroReadouts } from './HeroReadouts';
import { rulErrorText, rulEstimateText, sohErrorText, sohEstimateText } from '../health/model';
import { useHealthSummary } from '../health/summary';
import type { Measurement } from '../types/measurement';

function HealthCell({ label, valueText, note, m, refTag }: { label: string; valueText: string; note: string; m: Measurement; refTag?: string | null }) {
  return (
    <div className="o-support__cell">
      <span className="o-support__k">
        <ProvenanceGlyph provenance={m.provenance} source={m.source} />
        {label}
        {refTag && <em className="o-refbadge" title={`Reference model fallback on held-out cell ${refTag}; not validated on this pack`}>Ref demo</em>}
      </span>
      <b className="o-support__v" data-missing={!isValidNumber(m.value) || undefined}>{valueText}</b>
      <span className="o-support__n">{note}</span>
    </div>
  );
}

function AlertsCell() {
  const alerts = useAlertSummary();
  const evaluated = useTelemetryStore((s) => s.rules.filter((r) => r.state !== 'NOT_EVALUATED').length);
  const firing = useAlertStore(useShallow((s) => s.alerts.filter((a) => a.state !== 'CLEARED').map((a) => a.name)));
  const tone = alerts.critical ? 'crit' : alerts.open ? 'warn' : evaluated ? 'ok' : 'none';
  return (
    <div className="o-support__cell" data-tone={tone}>
      <span className="o-support__k">Alerts</span>
      <b className="o-support__v">{evaluated || alerts.open ? alerts.open : '—'}</b>
      <span className="o-support__n">
        {alerts.open ? firing.slice(0, 2).join(' · ') + (firing.length > 2 ? ` +${firing.length - 2}` : '') : !evaluated ? 'Rules not evaluated' : 'All within limits'}
      </span>
    </div>
  );
}

function HottestCell() {
  const hw = useHardwareConfig();
  const temps = useTelemetryStore((s) => s.snapshot.temperatures);
  type Hot = { id: string; label: string; value: number; provenance: (typeof temps)[number]['provenance']; source: string };
  const h = hw.probes.reduce<Hot | null>((best, p, k) => {
    const m = temps[k];
    if (!isPackProbe(p) || !m || !isValidNumber(m.value)) return best;
    return !best || m.value > best.value ? { id: p.id, label: p.label, value: m.value, provenance: m.provenance, source: m.source } : best;
  }, null);
  // The pack temperature rule decides the tone: its limits depend on the pack state (tighter while charging).
  const rule = useTelemetryStore((s) => s.rules.find((r) => r.id === 'TEMP_PACK'));
  const limit = (rule?.limitKey && Object.values(hw.thresholds).find((l) => l.key === rule.limitKey && l.direction === 'above')) || hw.thresholds.cellOverTemperatureC;
  // Only probes mapped to a cell group are called cell probes; the DALY's own probes are pack probes.
  const onCells = hw.probes.some((p) => p.role === 'CELL');
  const tone = h === null ? 'none' : rule?.state === 'CRITICAL' ? 'crit' : rule?.state === 'WARNING' ? 'warn' : 'ok';
  return (
    <div className="o-support__cell" data-tone={tone}>
      <span className="o-support__k">{h && <ProvenanceGlyph provenance={h.provenance} source={h.source} />}{onCells ? 'Hottest cell probe' : 'Hottest pack probe'}</span>
      <b className="o-support__v">{fmt(h?.value ?? null, '°C', 1)}</b>
      <span className="o-support__n">{h ? `${h.id} · ${h.label} · limit ${limit.warning}\u00a0°C` : onCells ? 'No cell probe reading' : 'No pack probe reading'}</span>
    </div>
  );
}

function LinksCell() {
  const meta = useMetaStore(useShallow((s) => ({ mode: s.mode, backendHealth: s.backendHealth, backendLink: s.backendLink, backendStatus: s.backendStatus, socketStatus: s.socketStatus })));
  const links = useTelemetryStore(useShallow((s) => s.snapshot.links));
  const leds = linkLeds({ links }, meta);
  return (
    <div className="o-support__cell o-support__cell--links">
      <span className="o-support__k">Links</span>
      <ul className="o-support__links">
        {leds.map((l) => (
          <li key={l.id} className="o-led" data-state={l.state} title={l.detail}>
            <i aria-hidden="true" />
            <span>{l.label}</span>
            <small>{l.detail}</small>
          </li>
        ))}
      </ul>
    </div>
  );
}

export default function OverviewRoute() {
  const hw = useHardwareConfig();
  // Same decision as the Health page: this pack's estimate, else a measured capacity, else empty.
  const { soh, rul, basis, errors, model, measured, isReferenceFallback } = useHealthSummary();
  const refBadge = isReferenceFallback ? (model.referenceDemo?.cellId ?? 'Severson') : null;
  const staged = basis === 'MODEL' && model.stage !== null;
  const measuredText = measured && basis === 'MODEL' ? ` · measured ${fmt(measured.soh.value, '%', 1)}` : '';
  const sohNote = !isValidNumber(soh.value)
    ? soh.source
    : basis === 'TEST'
      ? soh.provenance === 'SIMULATED' ? 'Simulated capacity test' : `Measured · ${measured?.text ?? soh.source}`
      : isReferenceFallback
        ? `Ref cell ${refBadge} · ${sohEstimateText(model)}`
        : staged
          ? `This pack · ${sohEstimateText(model)}${measuredText}`
          : `Model estimate${sohErrorText(errors.soh) ? ` · ${sohErrorText(errors.soh)}` : ''}${measuredText}`;
  const rulNote = isValidNumber(rul.value)
    ? `${isReferenceFallback ? `Ref cell ${refBadge} · ` : ''}to 80\u00a0% SoH · indicative · ${staged ? rulEstimateText(model) : `${rulErrorText(errors.rul)} · ${rul.source}`}`
    : `${rul.source} · cycles to 80\u00a0% SoH`;
  const p = hw.pack;
  return (
    <div className="o-overview">
      <header className="o-overview__head">
        <h1 className="o-pagehead__title">{p.id}</h1>
        <p className="o-pagehead__line">
          {p.chemistry} · {p.cellCount} × {p.cellFormat} · {p.topology} · {p.nominalVoltageV} V · {p.capacityAh} Ah · {p.energyWh} Wh
        </p>
      </header>
      <div className="o-overview__stage">
        <PackStage />
        <HeroReadouts />
      </div>
      <section className="o-support" aria-label="Health, alerts, temperature, vibration and links">
        <HealthCell label="State of health" valueText={fmt(soh.value, '%', 1)} note={sohNote} m={soh} refTag={refBadge} />
        <HealthCell label="Remaining life" valueText={fmt(rul.value, 'cycles', 0)} note={rulNote} m={rul} refTag={refBadge} />
        <AlertsCell />
        <HottestCell />
        <VibrationCell />
        <LinksCell />
      </section>
    </div>
  );
}
