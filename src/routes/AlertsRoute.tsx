/**
 * Alerts: what is wrong now, where it is on the pack, what happened before, and the rules.
 * Dominant element: the open alerts beside a plan view of the bench that lights their source.
 */
import { memo, useMemo, useState } from 'react';
import { adviceFor, bmsTripText, CATEGORY_LABEL, categoryOf, limitsFor, type AlertCategory } from '../alerts/catalog';
import type { AlertInstance } from '../alerts/lifecycle';
import { MiniPack, sourceKey } from '../alerts/MiniPack';
import type { HardwareConfig } from '../config/hardware';
import { fmt, formatTimeShort, isValidNumber } from '../lib/format';
import { useAlertSummary } from '../shell/alerts';
import { useAlertStore } from '../stores/alertStore';
import { useHardwareConfig, useMetaStore } from '../stores/metaStore';
import { useTelemetryStore } from '../stores/telemetryStore';
import { infoNotes, type RuleResult } from '../rules/ruleEngine';
import { useUiStore, type AlertFilter } from '../stores/uiStore';
import { EmptyState } from '../ui/EmptyState';
import { Faceplate } from '../ui/Faceplate';
import { useNow } from '../ui/hooks';
import { ProvenanceGlyph } from '../ui/ProvenanceGlyph';
import { Segmented } from '../ui/Segmented';

const RANGE_MS: Record<AlertFilter['range'], number> = { '1h': 3_600_000, '24h': 86_400_000, '7d': 7 * 86_400_000, all: Infinity };

function ago(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s} s`;
  if (s < 3600) return `${Math.floor(s / 60)} min`;
  if (s < 86_400) return `${Math.floor(s / 3600)} h ${String(Math.floor((s % 3600) / 60)).padStart(2, '0')} min`;
  return `${Math.floor(s / 86_400)} d`;
}

function when(ms: number, now: number): string {
  const d = new Date(ms);
  const today = new Date(now).toDateString() === d.toDateString();
  return today ? formatTimeShort(ms) : `${d.toLocaleDateString(undefined, { day: 'numeric', month: 'short' })} ${formatTimeShort(ms)}`;
}

/** The value against its warning and critical limits (the ones the rule used last). */
function ValueBar({ a, hw }: { a: AlertInstance; hw: HardwareConfig }) {
  const lim = limitsFor(a.limitKey, hw);
  if (!lim || !isValidNumber(a.lastValue)) return null;
  const { limit, unit, decimals } = lim;
  if (limit.warning === null || limit.critical === null) return null;
  const warning = limit.warning;
  const critical = limit.critical;
  const above = limit.direction === 'above';
  const gap = Math.abs(critical - warning) || Math.abs(warning) * 0.1 || 1;
  const lo = Math.min(warning, critical) - gap * 1.5;
  const hi = Math.max(warning, critical) + gap * 0.8;
  const x = (v: number) => `${Math.max(0, Math.min(100, ((v - lo) / (hi - lo)) * 100))}%`;
  const d = decimals > 2 ? 2 : decimals;
  return (
    <div className="o-vbar" aria-label={`${fmt(a.lastValue, unit, decimals)}; warning ${fmt(warning, unit, d)}, critical ${fmt(critical, unit, d)}`}>
      <div className="o-vbar__track">
        <i className="o-vbar__zone o-vbar__zone--warn" style={above ? { left: x(warning), right: `calc(100% - ${x(critical)})` } : { left: x(critical), right: `calc(100% - ${x(warning)})` }} />
        <i className="o-vbar__zone o-vbar__zone--crit" style={above ? { left: x(critical), right: 0 } : { left: 0, right: `calc(100% - ${x(critical)})` }} />
        <b className="o-vbar__dot" style={{ left: x(a.lastValue) }} data-sev={a.severity} />
      </div>
      <div className="o-vbar__scale">
        <span style={{ left: x(warning) }}>{fmt(warning, '', d)}</span>
        <span style={{ left: x(critical) }}>{fmt(critical, unit, d)}</span>
      </div>
    </div>
  );
}

function AlertCard({ a, hw, now, onFocus }: { a: AlertInstance; hw: HardwareConfig; now: number; onFocus: (key: string | null) => void }) {
  const acknowledge = useAlertStore((s) => s.acknowledge);
  const key = sourceKey(a);
  return (
    <article
      className="o-acard"
      data-sev={a.severity}
      data-state={a.state}
      onMouseEnter={() => onFocus(key)}
      onMouseLeave={() => onFocus(null)}
      onFocus={() => onFocus(key)}
      onBlur={() => onFocus(null)}
    >
      <header className="o-acard__head">
        <span className="o-acard__sev">{a.severity === 'CRITICAL' ? 'Critical' : 'Warning'}</span>
        <h3>{a.name}</h3>
        <span className="o-acard__src">{a.target.id}</span>
      </header>
      <div className="o-acard__value">
        <ProvenanceGlyph provenance={a.provenance} source={a.mode === 'DEMO' ? 'Simulated data' : 'Backend rule engine'} />
        <b>{a.lastObserved}</b>
        <span>{a.thresholdLabel}</span>
      </div>
      <ValueBar a={a} hw={hw} />
      {a.bmsTripLabel ? <p className="o-acard__trip">{bmsTripText(a.bmsTripLabel, hw)}</p> : null}
      <p className="o-acard__time">
        Since {when(a.detectedAt, now)} · {ago(now - a.detectedAt)}
        {a.peak === 'CRITICAL' && a.severity === 'WARNING' ? ' · was critical' : ''}
        {a.acknowledgedAt ? ` · acknowledged ${formatTimeShort(a.acknowledgedAt)}` : ''}
      </p>
      <p className="o-acard__check"><span>What to check</span>{adviceFor(a.ruleId, hw)}</p>
      <div className="o-acard__actions">
        {a.state === 'ACTIVE' ? (
          <button type="button" className="o-btn" onClick={() => acknowledge(a.id)}>Acknowledge</button>
        ) : (
          <span className="o-acard__acked">Acknowledged · stays here until it clears</span>
        )}
      </div>
    </article>
  );
}

const TimelineRow = memo(function TimelineRow({ a, hw, now }: { a: AlertInstance; hw: HardwareConfig; now: number }) {
  const [open, setOpen] = useState(false);
  const end = a.clearedAt ?? now;
  return (
    <li className="o-tl__item" data-sev={a.peak} data-state={a.state}>
      <button type="button" className="o-tl__row" aria-expanded={open} onClick={() => setOpen((o) => !o)}>
        <span className="o-tl__time">{when(a.detectedAt, now)}</span>
        <span className="o-tl__dot" aria-hidden="true" />
        <span className="o-tl__name">{a.name}</span>
        <span className="o-tl__src">{a.target.id}</span>
        <span className="o-tl__state">{a.state === 'ACTIVE' ? 'active' : a.state === 'ACKNOWLEDGED' ? 'acknowledged' : 'cleared'}</span>
        <span className="o-tl__dur">{a.clearedAt ? ago(end - a.detectedAt) : `${ago(end - a.detectedAt)}, ongoing`}</span>
      </button>
      {open && (
        <div className="o-tl__detail">
          <dl>
            <div><dt>First seen</dt><dd>{a.firstObserved}</dd></div>
            <div><dt>Worst</dt><dd>{a.peakObserved} (peak level {a.peak.toLowerCase()})</dd></div>
            <div><dt>Last</dt><dd>{a.lastObserved}</dd></div>
            <div><dt>Limits</dt><dd>{a.thresholdLabel}</dd></div>
            <div><dt>BMS trips at</dt><dd>{a.bmsTripLabel ? bmsTripText(a.bmsTripLabel, hw) : '—'}</dd></div>
            <div><dt>Detected</dt><dd>{new Date(a.detectedAt).toLocaleString()}</dd></div>
            <div><dt>Acknowledged</dt><dd>{a.acknowledgedAt ? new Date(a.acknowledgedAt).toLocaleString() : '—'}</dd></div>
            <div><dt>Cleared</dt><dd>{a.clearedAt ? `${new Date(a.clearedAt).toLocaleString()} · ${a.clearReason ?? ''}` : '—'}</dd></div>
            <div><dt>Data</dt><dd><ProvenanceGlyph provenance={a.provenance} /> {a.mode === 'DEMO' ? 'Simulated (DEMO)' : 'Backend (HARDWARE)'}</dd></div>
          </dl>
          <ValueBar a={a} hw={hw} />
          <p className="o-acard__check"><span>What to check</span>{adviceFor(a.ruleId, hw)}</p>
        </div>
      )}
    </li>
  );
});

const STATE_TEXT: Record<RuleResult['state'], string> = {
  PASS: 'pass',
  INFO: 'info',
  WARNING: 'warning',
  CRITICAL: 'critical',
  NOT_EVALUATED: 'not evaluated',
};
const PACK_STATE_TEXT = { CHARGE: 'charging', DISCHARGE: 'discharging', REST: 'at rest' } as const;

/** One rule row; re-renders only when what it shows changes. */
const RuleRow = memo(
  function RuleRow({ r }: { r: RuleResult }) {
    return (
      <div className="o-rulesx__row" role="row" data-state={r.state}>
        <span role="cell" className="o-rulesx__name">{r.name}</span>
        <span role="cell">{r.target.id}</span>
        <span role="cell" className="o-rulesx__obs"><ProvenanceGlyph provenance={r.provenance} source={r.explanation} />{r.observedLabel}</span>
        <span role="cell" className="o-rulesx__thr">{r.thresholdLabel}</span>
        <span role="cell" className="o-rulesx__trip">{r.bmsTripLabel || '—'}</span>
        <span role="cell" className="o-rulesx__state">
          {STATE_TEXT[r.state]}
          {r.pendingLabel ? <small>{r.pendingLabel}</small> : r.packState ? <small>{PACK_STATE_TEXT[r.packState]}</small> : null}
        </span>
      </div>
    );
  },
  (a, b) =>
    a.r.state === b.r.state && a.r.observedLabel === b.r.observedLabel && a.r.provenance === b.r.provenance && a.r.target.id === b.r.target.id &&
    a.r.explanation === b.r.explanation && a.r.thresholdLabel === b.r.thresholdLabel && a.r.pendingLabel === b.r.pendingLabel &&
    a.r.packState === b.r.packState && a.r.bmsTripLabel === b.r.bmsTripLabel
);

/** INFO rules: notes, not alerts (no toast, nothing to acknowledge). */
function InfoNotes({ rules }: { rules: RuleResult[] }) {
  const notes = infoNotes(rules);
  if (!notes.length) return null;
  return (
    <ul className="o-notes" aria-label="Notes">
      {notes.map((r) => (
        <li key={r.id}>
          <b>{r.name}</b>
          <span>{r.explanation}</span>
        </li>
      ))}
    </ul>
  );
}

const SEVERITIES: { id: AlertFilter['severity']; label: string }[] = [
  { id: 'all', label: 'All' },
  { id: 'WARNING', label: 'Warning' },
  { id: 'CRITICAL', label: 'Critical' },
];
const RANGES: { id: AlertFilter['range']; label: string }[] = [
  { id: '1h', label: '1 h' },
  { id: '24h', label: '24 h' },
  { id: '7d', label: '7 d' },
  { id: 'all', label: 'All' },
];

function NowSection() {
  const hw = useHardwareConfig();
  const rules = useTelemetryStore((s) => s.rules);
  const alerts = useAlertStore((s) => s.alerts);
  const now = useNow();
  const summary = useAlertSummary();
  const [focus, setFocus] = useState<string | null>(null);
  const open = useMemo(
    () =>
      alerts
        .filter((a) => a.state !== 'CLEARED')
        .sort((a, b) => (a.severity === b.severity ? (a.state === b.state ? b.detectedAt - a.detectedAt : a.state === 'ACTIVE' ? -1 : 1) : a.severity === 'CRITICAL' ? -1 : 1)),
    [alerts]
  );
  const evaluated = rules.filter((r) => r.state !== 'NOT_EVALUATED').length;
  const passing = rules.filter((r) => r.state === 'PASS' || r.state === 'INFO').length;
  const reason = rules.find((r) => r.state === 'NOT_EVALUATED')?.explanation ?? null;
  return (
    <section className="o-now" aria-label="Open alerts" data-critical={summary.critical || undefined}>
      <div className="o-now__pack">
        <MiniPack hw={hw} alerts={open} focus={focus} />
        <p className="o-now__legend">
          <span data-l="warn">warning</span>
          <span data-l="crit">critical</span>
          <span data-l="ack">acknowledged</span>
        </p>
      </div>
      <div className="o-now__list">
        <InfoNotes rules={rules} />
        {open.length ? (
          open.map((a) => <AlertCard key={a.id} a={a} hw={hw} now={now} onFocus={setFocus} />)
        ) : (
          <div className="o-now__calm">
            <b>{evaluated ? 'All within limits' : 'Rules not evaluated'}</b>
            <span>
              {evaluated ? `${rules.length} rules · ${passing} pass${rules.length - evaluated ? ` · ${rules.length - evaluated} not evaluated` : ''}` : reason ?? 'No data.'}
            </span>
          </div>
        )}
      </div>
    </section>
  );
}

function TimelineSection() {
  const hw = useHardwareConfig();
  const alerts = useAlertStore((s) => s.alerts);
  const filter = useUiStore((s) => s.alertFilter);
  const setFilter = useUiStore((s) => s.setAlertFilter);
  const now = useNow();
  const timeline = useMemo(
    () =>
      alerts
        .filter((a) => (filter.severity === 'all' || a.peak === filter.severity) && (filter.category === 'all' || categoryOf(a.ruleId) === filter.category) && now - a.detectedAt <= RANGE_MS[filter.range])
        .sort((a, b) => b.detectedAt - a.detectedAt),
    [alerts, filter, now]
  );
  return (
    <Faceplate title="Timeline" meta={`${timeline.length} of ${alerts.length} kept on this device`} className="o-tl">
      <div className="o-tl__filters">
        <Segmented label="Severity" value={filter.severity} options={SEVERITIES.map((x) => ({ value: x.id, label: x.label }))} onChange={(severity) => setFilter({ severity })} />
        <Segmented
          label="Source"
          value={filter.category}
          options={[{ value: 'all' as const, label: 'All sources' }, ...(Object.keys(CATEGORY_LABEL) as AlertCategory[]).map((c) => ({ value: c, label: CATEGORY_LABEL[c] }))]}
          onChange={(category) => setFilter({ category })}
        />
        <Segmented label="Time" value={filter.range} options={RANGES.map((r) => ({ value: r.id, label: r.label }))} onChange={(range) => setFilter({ range })} />
      </div>
      {timeline.length ? (
        <ol className="o-tl__list" role="log" aria-label="Alert timeline, newest first">
          {/* a cleared alert's row no longer changes: it gets a fixed clock so it does not re-render */}
          {timeline.map((a) => <TimelineRow key={a.id} a={a} hw={hw} now={a.clearedAt ?? now} />)}
        </ol>
      ) : (
        <EmptyState reason={alerts.length ? 'No alert matches these filters.' : 'No alert yet on this device.'} />
      )}
    </Faceplate>
  );
}

function RulesSection() {
  const hw = useHardwareConfig();
  const rules = useTelemetryStore((s) => s.rules);
  const d = hw.alerts.debounceS;
  const meta =
    `Read-only · limits from shared/hardware.json · a condition must hold ${d.default ?? 5} s ` +
    `(current and temperature ${d.current ?? 10} s) before it raises · it clears only past a safer value`;
  return (
    <Faceplate title="Rules" meta={meta} className="o-rulesx">
      <div className="o-rulesx__table" role="table" aria-label="Alert rules">
        <div className="o-rulesx__row o-rulesx__row--head" role="row">
          <span role="columnheader">Rule</span>
          <span role="columnheader">Looks at</span>
          <span role="columnheader">Now</span>
          <span role="columnheader" className="o-rulesx__thr">Limits</span>
          <span role="columnheader" className="o-rulesx__trip">BMS trips at</span>
          <span role="columnheader">State</span>
        </div>
        {rules.map((r) => <RuleRow key={r.id} r={r} />)}
      </div>
      <p className="o-rulesx__foot">
        BMS trip values: {hw.bmsProtection.source}{hw.bmsProtection.verified ? '' : ' (not yet verified on this pack)'}. The DALY BMS is the only
        protection authority; these rules warn before it trips. MOS temperature: not measured in this build, no rule.
      </p>
    </Faceplate>
  );
}

export default function AlertsRoute() {
  const mode = useMetaStore((s) => s.mode);
  const reachable = useMetaStore((s) => !!s.backendHealth?.reachable);
  const acknowledgeAll = useAlertStore((s) => s.acknowledgeAll);
  // a number, so the page shell does not re-render when an alert's value moves
  const active = useAlertStore((s) => s.alerts.filter((a) => a.state === 'ACTIVE').length);
  const line =
    mode === 'DEMO'
      ? 'The same rules as the Pi, run here on simulated data. Thresholds, debounce and hysteresis from shared/hardware.json.'
      : reachable
      ? 'Results from the Pi’s rule engine, the authority in HARDWARE. Thresholds from shared/hardware.json.'
      : 'Backend not connected: in HARDWARE the Pi evaluates the rules, so none are evaluated now.';
  return (
    <div className="o-alerts2">
      <header className="o-alerts2__head">
        <div>
          <h1 className="o-pagehead__title">Alerts</h1>
          <p className="o-pagehead__line">{line}</p>
        </div>
        <button type="button" className="o-btn" disabled={!active} onClick={() => acknowledgeAll()}>
          Acknowledge all{active ? ` · ${active}` : ''}
        </button>
      </header>
      <NowSection />
      <TimelineSection />
      <RulesSection />
    </div>
  );
}
