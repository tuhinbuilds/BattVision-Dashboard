/**
 * The capacity-test bay (PRD FR-16): a focused overlay that walks through
 *   1 checklist  ->  2 confirmation  ->  3 the discharge, live  ->  4 the result.
 * The test itself runs in the telemetry controller (DEMO: on the simulator at ×20) or on
 * the Pi backend (HARDWARE), which alone decides when it ends: the cut-off, a critical
 * alert, a lost link, or Stop. Closing the bay never stops a test.
 */
import { motion } from 'motion/react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { measurementSources, probeThreshold } from '../config/hardware';
import { fmt, formatTimeShort, isValidNumber, safeMin } from '../lib/format';
import { backendCapacityApi } from '../services/backendApiService';
import { DEMO_TEST_ACCEL, FULL_SOC_PCT, parseBackendCapacityTest, type CapacityTestRecord } from '../services/capacityTest';
import { useCapacityStore } from '../stores/capacityStore';
import { useHardwareConfig, useMetaStore } from '../stores/metaStore';
import { useTelemetryStore } from '../stores/telemetryStore';
import { useUiStore, type CapacityBayStep } from '../stores/uiStore';
import { useFocusTrap, useNow } from '../ui/hooks';
import { ProvenanceGlyph } from '../ui/ProvenanceGlyph';
import { RollingNumber } from '../ui/RollingNumber';
import { VahCurve } from './VahCurve';

const STEPS: { id: CapacityBayStep; label: string }[] = [
  { id: 'checklist', label: 'Checklist' },
  { id: 'confirm', label: 'Confirm' },
  { id: 'live', label: 'Discharge' },
  { id: 'result', label: 'Result' },
];

export function duration(s: number | null): string {
  if (!isValidNumber(s)) return '—';
  const t = Math.max(0, Math.round(s));
  if (t < 60) return `${t} s`;
  if (t < 3600) return `${Math.floor(t / 60)} min ${String(t % 60).padStart(2, '0')} s`;
  return `${Math.floor(t / 3600)} h ${String(Math.round((t % 3600) / 60)).padStart(2, '0')} min`;
}

function Steps({ step }: { step: CapacityBayStep }) {
  const at = STEPS.findIndex((s) => s.id === step);
  return (
    <ol className="o-bay__steps" aria-label={`Step ${at + 1} of ${STEPS.length}: ${STEPS[at].label}`}>
      {STEPS.map((s, k) => (
        <li key={s.id} data-state={k < at ? 'done' : k === at ? 'now' : 'next'}>
          <span>{k + 1}</span>
          {s.label}
        </li>
      ))}
    </ol>
  );
}

/* ------------------------------------------------------------- 1 checklist */

function Check({ checked, onToggle, title, hint, tone, children }: { checked: boolean; onToggle: () => void; title: string; hint: React.ReactNode; tone?: 'ok' | 'warn'; children?: React.ReactNode }) {
  return (
    <div className="o-check" data-checked={checked || undefined} data-tone={tone}>
      <button type="button" role="checkbox" aria-checked={checked} className="o-check__box" onClick={onToggle}>
        <svg viewBox="0 0 20 20" aria-hidden="true"><path d="M4.5 10.5l3.6 3.6 7.4-8" /></svg>
        <span className="o-check__title">{title}</span>
      </button>
      <div className="o-check__hint">{hint}</div>
      {children}
    </div>
  );
}

function Checklist({ onNext }: { onNext: () => void }) {
  const hw = useHardwareConfig();
  const mode = useMetaStore((s) => s.mode);
  const soc = useTelemetryStore((s) => s.snapshot.soc);
  const v = useTelemetryStore((s) => s.snapshot.packVoltage);
  const temps = useTelemetryStore((s) => s.snapshot.temperatures);
  const primeFull = useCapacityStore((s) => s.primeFull);
  const [ticks, setTicks] = useState([false, false, false]);
  const toggle = (k: number) => setTicks((t) => t.map((x, i) => (i === k ? !x : x)));
  const hsIdx = hw.probes.findIndex((p) => p.role === 'LOAD_HEATSINK');
  const hs = hsIdx >= 0 ? temps[hsIdx] : null;
  const hsLim = hsIdx >= 0 ? probeThreshold(hw, hw.probes[hsIdx]) : null;
  const full = isValidNumber(soc.value) && soc.value >= FULL_SOC_PCT;
  const hot = hs && hsLim && isValidNumber(hs.value) && hs.value > hsLim.warning;
  const lb = hw.loadBank;
  // No load switching in this build: on the real pack the test is MANUAL (no LOAD ON).
  const manual = mode === 'HARDWARE' && !lb.fitted;

  return (
    <div className="o-bay__body o-bay__body--check">
      <p className="o-bay__lead">{manual ? 'Manual capacity test: three things on the bench before you connect the load.' : 'Three things on the bench before the load bank switches on.'}</p>
      <Check
        checked={ticks[0]}
        onToggle={() => toggle(0)}
        title="The pack is fully charged"
        tone={full ? 'ok' : 'warn'}
        hint={
          <>
            <ProvenanceGlyph provenance={soc.provenance} source={soc.source} />
            Now {fmt(soc.value, '% SoC', 1)} · {fmt(v.value, 'V', 2)}.{' '}
            {manual
              ? `The Pi measures capacity from the last full charge it detected (≥ ${hw.usage.labelFullPackV} V with the current below ${hw.charger.taperStopCurrentA} A). Without one the Ah are recorded but no capacity is taken.`
              : full ? 'Looks full.' : `A test measures the full capacity only from ${FULL_SOC_PCT} % or more; charge to 14.6 V and let the current taper first.`}
          </>
        }
      >
        {mode === 'DEMO' && !full && (
          <button type="button" className="o-btn o-check__action" onClick={() => primeFull() && setTicks((t) => [true, t[1], t[2]])}>
            Fill the simulated pack
          </button>
        )}
      </Check>
      <Check
        checked={ticks[1]}
        onToggle={() => toggle(1)}
        title={manual ? 'You connect the resistor load' : 'The load bank is connected'}
        hint={
          manual ? (
            <>The Pi sends no LOAD ON in this build. Connect the load on the XT60 load port once the test has started (e.g. {lb.description}: {fmt(lb.resistanceOhm, 'Ω', 1)}, about {fmt(lb.nominalCurrentA, 'A', 1)}), and disconnect it yourself at the end.</>
          ) : (
            <>{lb.description} on the XT60 load port: {fmt(lb.resistanceOhm, 'Ω', 1)} in total, about {fmt(lb.nominalCurrentA, 'A', 1)} and {fmt(lb.nominalPowerW, 'W', 0)} at {hw.pack.nominalVoltageV} V.</>
          )
        }
      />
      <Check
        checked={ticks[2]}
        onToggle={() => toggle(2)}
        title="The heatsink is clear and cool"
        tone={hot ? 'warn' : 'ok'}
        hint={
          hs && hsLim ? (
            <>
              <ProvenanceGlyph provenance={hs.provenance} source={hs.source} />
              {hw.probes[hsIdx].id} {fmt(hs.value, '°C', 1)} now · warning above {hsLim.warning} °C, the test stops above {hsLim.critical} °C. Nothing on or against the fins.
            </>
          ) : (
            'No heatsink probe configured.'
          )
        }
      />
      <div className="o-bay__actions">
        <button type="button" className="o-btn o-btn--primary" disabled={!ticks.every(Boolean)} onClick={onNext}>
          Continue
        </button>
      </div>
    </div>
  );
}

/* ------------------------------------------------------------ 2 confirmation */

function Confirm({ onBack }: { onBack: () => void }) {
  const hw = useHardwareConfig();
  const mode = useMetaStore((s) => s.mode);
  const soc = useTelemetryStore((s) => s.snapshot.soc.value);
  const start = useCapacityStore((s) => s.start);
  const error = useCapacityStore((s) => s.error);
  const setError = useCapacityStore((s) => s.setError);
  const [busy, setBusy] = useState(false);
  const amps = hw.loadBank.nominalCurrentA;
  const hours = ((isValidNumber(soc) ? soc : 100) / 100) * hw.pack.capacityAh / amps;
  useEffect(() => setError(null), [setError]);
  const demo = mode === 'DEMO';
  // HARDWARE without load switching: a MANUAL test (no LOAD ON; the operator connects the load).
  const manual = !demo && !hw.loadBank.fitted;
  return (
    <div className="o-bay__body o-bay__body--confirm">
      <dl className="o-bay__facts">
        <div>
          <dt>What happens</dt>
          <dd>
            {demo
              ? `The simulator switches to the load-bank profile and runs ×${DEMO_TEST_ACCEL}. Ah are integrated from the simulated current.`
              : manual
              ? `No LOAD ON is sent: connect the resistor load now. The Pi integrates Ah from the ${measurementSources(hw).pack} current; the capacity counts from the last full charge it detected.`
              : `The Pi sends LOAD ON to the ESP32. The backend integrates Ah from the ${measurementSources(hw).pack} current until the pack is empty.`}
          </dd>
        </div>
        <div>
          <dt>How long</dt>
          <dd>
            About {duration(hours * 3600)} at {fmt(amps, 'A', 2)}
            {demo ? `, so about ${duration((hours * 3600) / DEMO_TEST_ACCEL)} here` : ''}.
          </dd>
        </div>
        <div>
          <dt>It stops by itself</dt>
          <dd>
            {manual
              ? `When the lowest group reaches ${hw.usage.manualTestEndCellV.toFixed(2)} V or the BMS switches discharge off, on any critical alert (except under-voltage), if the link is lost, or when you press Stop. The Pi cannot switch the load off: disconnect it yourself.`
              : `At the cut-off (${hw.pack.cutoffVoltageV.toFixed(1)} V pack, or ${hw.pack.cellCutoffVoltageV.toFixed(2)} V on any group), on any critical alert (except under-voltage, which sits above the cut-off), if the link is lost, or when you press Stop.`}
          </dd>
        </div>
        <div>
          <dt>Protection</dt>
          <dd>The DALY BMS stays the only protection authority. This test never overrides it.</dd>
        </div>
      </dl>
      {error && <p className="o-note o-note--warn" role="alert">{error}</p>}
      <div className="o-bay__actions">
        <button type="button" className="o-btn" onClick={onBack} disabled={busy}>Back</button>
        <button
          type="button"
          className="o-btn o-btn--primary o-btn--arm"
          disabled={busy}
          onClick={async () => {
            setBusy(true);
            await start(demo ? 'DEMO capacity test' : '');
            setBusy(false);
          }}
        >
          {busy ? 'Starting…' : manual ? 'Start manual capacity test' : 'Start capacity test'}
        </button>
      </div>
    </div>
  );
}

/* ------------------------------------------------------------------- 3 live */

function Live({ record }: { record: CapacityTestRecord }) {
  const hw = useHardwareConfig();
  const snap = useTelemetryStore((s) => s.snapshot);
  const stop = useCapacityStore((s) => s.stop);
  const now = useNow();
  const [stopping, setStopping] = useState(false);
  const accel = record.timeAcceleration ?? 1;
  const i = snap.packCurrent.value;
  const soc = snap.soc.value;
  const remainingAh = isValidNumber(soc) ? (soc / 100) * record.referenceCapacityAh : null;
  // canonical current: discharge is negative; the ETA uses its magnitude
  const etaTestS = isValidNumber(remainingAh) && isValidNumber(i) && i < -0.5 ? (remainingAh / -i) * 3600 : null;
  const etaRealS = etaTestS !== null ? etaTestS / accel : null;
  const lowest = safeMin(snap.groupVoltages.map((g) => g.value));
  const hsIdx = hw.probes.findIndex((p) => p.role === 'LOAD_HEATSINK');
  const hs = hsIdx >= 0 ? snap.temperatures[hsIdx] : null;
  const frac = Math.min(1, record.ahIntegrated / record.referenceCapacityAh);
  const sim = record.provenance === 'SIMULATED';

  return (
    <div className="o-bay__body o-bay__body--live">
      <div className="o-bay__gauge">
        <span className="o-bay__k">Drawn from the pack</span>
        <span className="o-bay__ah">
          <RollingNumber text={record.ahIntegrated.toFixed(2)} />
          <small>Ah</small>
        </span>
        <span className="o-bay__of">of {record.referenceCapacityAh} Ah rated · {fmt(frac * 100, '%', 1)}</span>
        <span className="o-bay__bar" aria-hidden="true"><b style={{ width: `${frac * 100}%` }} /></span>
        <dl className="o-bay__stats">
          <div><dt>Elapsed</dt><dd>{duration(record.durationS)}{sim && accel > 1 ? <small> simulated · {duration((now - record.startedAt) / 1000)} real</small> : null}</dd></div>
          <div><dt>ETA</dt><dd>{etaRealS !== null ? `≈ ${duration(etaRealS)}` : '—'}<small>{etaRealS !== null ? ' from the SoC estimate' : ' needs current and SoC'}</small></dd></div>
          <div><dt>Pack</dt><dd>{fmt(snap.packVoltage.value, 'V', 2)} · {fmt(i, 'A', 2)}</dd></div>
          <div><dt>Lowest group</dt><dd>{fmt(lowest, 'V', 3)}<small> stops at {hw.pack.cellCutoffVoltageV.toFixed(2)} V</small></dd></div>
          <div><dt>Heatsink</dt><dd>{fmt(hs?.value ?? null, '°C', 1)}</dd></div>
          <div><dt>Energy</dt><dd>{fmt(record.whIntegrated, 'Wh', 1)}</dd></div>
        </dl>
      </div>
      <div className="o-bay__curve">
        <VahCurve curve={record.curve} ratedAh={record.referenceCapacityAh} cutoffV={hw.pack.cutoffVoltageV} live simulated={sim} height={340} />
      </div>
      <div className="o-bay__actions o-bay__actions--live">
        <span className="o-bay__auto">Stops by itself at {hw.pack.cutoffVoltageV.toFixed(1)} V or on a critical alert.</span>
        <button
          type="button"
          className="o-btn o-btn--stop"
          disabled={stopping}
          onClick={async () => {
            setStopping(true);
            await stop();
            setStopping(false);
          }}
        >
          {stopping ? 'Stopping…' : 'Stop test'}
        </button>
      </div>
    </div>
  );
}

/* ----------------------------------------------------------------- 4 result */

function Result({ record, onDone }: { record: CapacityTestRecord; onDone: () => void }) {
  const hw = useHardwareConfig();
  const mode = useMetaStore((s) => s.mode);
  const [curve, setCurve] = useState(record.curve);
  // Past HARDWARE tests: the list carries no curve, the detail endpoint does.
  useEffect(() => {
    setCurve(record.curve);
    if (record.curve.length || mode !== 'HARDWARE') return;
    let cancelled = false;
    void backendCapacityApi.get(record.testId).then((res) => {
      const full = res.ok ? parseBackendCapacityTest(res.data) : null;
      if (!cancelled && full) setCurve(full.curve);
    });
    return () => {
      cancelled = true;
    };
  }, [record, mode]);
  const ok = record.status === 'COMPLETED';
  const sim = record.provenance === 'SIMULATED';
  const soh = record.sohPct;
  return (
    <div className="o-bay__body o-bay__body--result" data-status={record.status}>
      <div className="o-bay__verdict">
        <span className="o-bay__k">
          <ProvenanceGlyph provenance={record.provenance} source={`${record.testId}${sim ? ' · simulated' : ''}`} />
          {ok ? (sim ? 'Simulated capacity' : 'Measured capacity') : sim ? 'Simulated test stopped' : 'Test stopped'}
        </span>
        <motion.span className="o-bay__big" initial={{ opacity: 0, y: 14 }} animate={{ opacity: 1, y: 0 }} transition={{ duration: 0.6, ease: [0.16, 1, 0.3, 1] }}>
          {record.ahIntegrated.toFixed(2)}
          <small>Ah</small>
        </motion.span>
        {ok && isValidNumber(soh) ? (
          <motion.div className="o-bay__soh" initial={{ opacity: 0 }} animate={{ opacity: 1 }} transition={{ delay: 0.35, duration: 0.5 }}>
            <span>State of health</span>
            <b>{soh.toFixed(1)}<small>%</small></b>
            <span className="o-bay__sohbar" aria-hidden="true">
              <i style={{ width: `${Math.max(0, Math.min(100, soh))}%` }} data-sim={sim || undefined} />
              <em style={{ left: '80%' }} />
            </span>
            <small>{record.ahIntegrated.toFixed(2)} Ah ÷ {record.referenceCapacityAh} Ah rated · end of life at 80 %</small>
          </motion.div>
        ) : (
          <p className="o-bay__nosoh">No SoH from this test: {ok ? 'it did not start from a full pack.' : 'it did not reach the cut-off.'}</p>
        )}
        <p className="o-bay__reason">{record.stopReason ?? '—'}</p>
        <dl className="o-bay__stats o-bay__stats--result">
          <div><dt>Energy</dt><dd>{fmt(record.whIntegrated, 'Wh', 1)}</dd></div>
          <div><dt>Duration</dt><dd>{duration(record.durationS)}{sim && (record.timeAcceleration ?? 1) > 1 ? <small> simulated</small> : null}</dd></div>
          <div><dt>Voltage</dt><dd>{fmt(record.startVoltage, '', 2)} → {fmt(record.endVoltage, 'V', 2)}</dd></div>
          <div><dt>Lowest group</dt><dd>{fmt(record.minCellVoltage, 'V', 3)}</dd></div>
          <div><dt>Mean cell temp.</dt><dd>{fmt(record.meanTempC, '°C', 1)}</dd></div>
          <div><dt>Started</dt><dd>{new Date(record.startedAt).toLocaleDateString(undefined, { day: 'numeric', month: 'short' })} {formatTimeShort(record.startedAt)}</dd></div>
        </dl>
      </div>
      <div className="o-bay__curve">
        <VahCurve curve={curve} ratedAh={record.referenceCapacityAh} cutoffV={hw.pack.cutoffVoltageV} simulated={sim} height={340} />
      </div>
      <div className="o-bay__actions">
        <button type="button" className="o-btn o-btn--primary" onClick={onDone}>Done</button>
      </div>
    </div>
  );
}

/* ------------------------------------------------------------------ the bay */

/** Where focus goes back when the bay closes and its opener was re-rendered (Start ↔ Watch). */
const bayOpener = (): HTMLElement | null => document.querySelector<HTMLElement>('[data-bay-opener]:not([disabled])');

export function TestBay() {
  const bay = useUiStore((s) => s.capacityBay);
  const open = useUiStore((s) => s.openCapacityBay);
  const close = useUiStore((s) => s.closeCapacityBay);
  const current = useCapacityStore((s) => s.current);
  const history = useCapacityStore((s) => s.history);
  const mode = useMetaStore((s) => s.mode);
  const panel = useRef<HTMLDivElement>(null);
  const step = bay?.step ?? 'checklist';
  useFocusTrap(panel, !!bay, bayOpener);

  // The test drives the steps: started -> live, ended -> result.
  useEffect(() => {
    if (!bay) return;
    if ((bay.step === 'confirm' || bay.step === 'checklist') && current?.status === 'RUNNING') open('live');
    else if (bay.step === 'live' && current && current.status !== 'RUNNING') open('result', current.testId);
  }, [bay, current, open]);

  useEffect(() => {
    panel.current?.focus();
  }, [step]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') close();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [close]);

  const resultRecord = useMemo(() => {
    if (bay?.step !== 'result') return null;
    const id = bay.testId ?? current?.testId;
    return [current, ...history].find((r) => r && r.testId === id) ?? null;
  }, [bay, current, history]);

  if (!bay) return null;
  const running = current?.status === 'RUNNING';
  const sim = mode === 'DEMO';

  // Portalled to <body>: the page sits in its own stacking context under the dock.
  return createPortal(
    <motion.div className="o-bay" initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }} transition={{ duration: 0.25 }}>
      <div className="o-bay__scrim" onClick={close} aria-hidden="true" />
      <motion.div
        className="o-bay__panel"
        role="dialog"
        aria-modal="true"
        aria-labelledby="o-bay-title"
        tabIndex={-1}
        ref={panel}
        initial={{ opacity: 0, y: 24, scale: 0.985 }}
        animate={{ opacity: 1, y: 0, scale: 1 }}
        exit={{ opacity: 0, y: 16 }}
        transition={{ duration: 0.42, ease: [0.16, 1, 0.3, 1] }}
        data-step={step}
      >
        <header className="o-bay__head">
          <h2 id="o-bay-title" className="o-bay__title">Capacity test</h2>
          {sim && <span className="o-bay__sim">Simulated · ×{DEMO_TEST_ACCEL}</span>}
          <Steps step={step} />
          <button type="button" className="o-bay__close" onClick={close} aria-label={running ? 'Hide (the test keeps running)' : 'Close'}>
            {running ? 'Hide' : 'Close'}
          </button>
        </header>
        {/* Entry-only step transition: a step change never waits for the old step to leave. */}
        <motion.div key={step} initial={{ opacity: 0, x: 18 }} animate={{ opacity: 1, x: 0 }} transition={{ duration: 0.28, ease: [0.16, 1, 0.3, 1] }}>
            {step === 'checklist' && <Checklist onNext={() => open('confirm')} />}
            {step === 'confirm' && <Confirm onBack={() => open('checklist')} />}
            {step === 'live' && (current ? <Live record={current} /> : <p className="o-bay__lead">No test is running.</p>)}
            {step === 'result' && (resultRecord ? <Result record={resultRecord} onDone={close} /> : <p className="o-bay__lead">That test is no longer available.</p>)}
        </motion.div>
      </motion.div>
    </motion.div>,
    document.body
  );
}
