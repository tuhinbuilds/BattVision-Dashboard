/**
 * Health: an honest view of battery health that never invents numbers.
 * Dominant element: the Life panel, the LifeRing (SoH) beside the life line (capacity
 * against cycles, with the reference curve and, once a model exists, its projection).
 */
import { AnimatePresence } from 'motion/react';
import { useMemo } from 'react';
import referenceRaw from '../data/reference_ageing.json';
import { useDatasetReplay } from '../health/DatasetReplay';
import { DatasetReplayHealth } from '../health/DatasetReplayHealth';
import { LifeLine } from '../health/LifeLine';
import { LifeRing } from '../health/LifeRing';
import { parseReference } from '../health/model';
import { ModelCardPanel, TestList, WearPanel } from '../health/Panels';
import { sohTests, useHealthSummary } from '../health/summary';
import { TestBay } from '../health/TestBay';
import { useWear } from '../health/useWear';
import { isValidNumber } from '../lib/format';
import { useCapacityStore } from '../stores/capacityStore';
import { LOAD_BANK_NOT_FITTED } from '../config/hardware';
import { useHardwareConfig, useMetaStore } from '../stores/metaStore';
import { useTelemetryStore } from '../stores/telemetryStore';
import { useUiStore } from '../stores/uiStore';
import { PrintHeader, printReport } from '../ui/PrintHeader';

const REFERENCE = parseReference(referenceRaw);

export default function HealthRoute() {
  const replay = useDatasetReplay();
  return replay
    ? <DatasetReplayHealth key={`${replay.source}-${replay.card?.version}`} replay={replay} />
    : <LiveHealthRoute />;
}

function LiveHealthRoute() {
  const mode = useMetaStore((s) => s.mode);
  const reachable = useMetaStore((s) => !!s.backendHealth?.reachable);
  const summary = useHealthSummary();
  const wear = useWear();
  const current = useCapacityStore((s) => s.current);
  const history = useCapacityStore((s) => s.history);
  const handlers = useCapacityStore((s) => s.handlers);
  const bay = useUiStore((s) => s.capacityBay);
  const openBay = useUiStore((s) => s.openCapacityBay);
  const bmsCycles = useTelemetryStore((s) => s.snapshot.bms.cycleCount.value);

  const running = current?.status === 'RUNNING' ? current : null;
  const ringTests = useMemo(() => sohTests(history, mode), [history, mode]);
  const lineTests = useMemo(() => [...ringTests].sort((a, b) => a.startedAt - b.startedAt), [ringTests]);
  const nowCycle = wear.cycles?.equivalentFullCycles ?? (isValidNumber(bmsCycles) ? bmsCycles : null);
  const hw = useHardwareConfig();
  // A capacity test needs a controlled discharge: without load switching in the build it
  // cannot run, in DEMO either (DEMO simulates this build). Past tests stay listed below.
  const noLoadBank = !hw.loadBank.fitted;
  const canStart = !noLoadBank && (mode === 'DEMO' || reachable);
  const model = summary.model;

  const line =
    mode === 'DEMO'
      ? noLoadBank
        ? 'Simulated pack. SoH needs a capacity test, which this build cannot run (no load switching); RUL needs a model. Both stay empty.'
        : 'Simulated pack. SoH appears only after a simulated capacity test; RUL needs a model, so it stays empty.'
      : reachable
      ? noLoadBank
        ? 'SoH is estimated once a model is deployed; this build cannot run capacity tests. RUL appears only with a model.'
        : 'SoH is measured by capacity tests, or estimated once a model is deployed. RUL appears only with a model.'
      : 'Backend not connected: capacity tests, the model and the wear history live on the Raspberry Pi.';

  return (
    <div className="o-health2">
      <PrintHeader title="Health report" />
      <header className="o-health2__head">
        <div>
          <h1 className="o-pagehead__title">Health</h1>
          <p className="o-pagehead__line">{line}</p>
        </div>
        <div className="o-health2__actions">
          <button type="button" className="o-btn" onClick={printReport}>Print report</button>
          {running ? (
            <button type="button" className="o-btn o-btn--primary" data-bay-opener onClick={() => openBay('live')}>
              Watch the test · {running.ahIntegrated.toFixed(2)} Ah
            </button>
          ) : (
            <button
              type="button"
              className="o-btn o-btn--primary"
              data-bay-opener
              onClick={() => openBay('checklist')}
              disabled={!canStart || !handlers}
              aria-describedby={noLoadBank ? 'o-noload' : undefined}
              title={noLoadBank ? LOAD_BANK_NOT_FITTED : canStart ? undefined : 'Needs the backend: the Pi runs the test'}
            >
              Start capacity test
            </button>
          )}
        </div>
        {noLoadBank && !running && (
          <p className="o-health2__noload" id="o-noload" role="note">{LOAD_BANK_NOT_FITTED}</p>
        )}
      </header>

      <section className="o-life" aria-label="State of health and capacity over life">
        {running && !bay && (
          <button type="button" className="o-life__running" onClick={() => openBay('live')}>
            <span className="o-life__pulse" aria-hidden="true" />
            Capacity test running · {running.ahIntegrated.toFixed(2)} Ah of {running.referenceCapacityAh} Ah · watch
            <i style={{ width: `${Math.min(100, (running.ahIntegrated / running.referenceCapacityAh) * 100)}%` }} aria-hidden="true" />
          </button>
        )}
        <div className="o-life__ring">
          <LifeRing summary={summary} tests={ringTests} />
        </div>
        <div className="o-life__line">
          <div className="o-life__linehead">
            <h2 className="o-face__title">Capacity over life</h2>
            <span className="o-face__meta">SoH against cycles · {lineTests.length ? `${lineTests.length} test${lineTests.length === 1 ? '' : 's'}` : 'no tests yet'}</span>
          </div>
          <LifeLine tests={lineTests} reference={REFERENCE} projection={model.projection} nowCycle={nowCycle} />
          <ul className="o-life__legend">
            <li><i className="o-key o-key--pt" />{mode === 'DEMO' ? 'Capacity test (simulated)' : 'Capacity test (measured)'}</li>
            {REFERENCE && <li data-status={REFERENCE.status}><i className="o-key o-key--ref" />{REFERENCE.label}</li>}
            <li data-off={!model.projection || undefined}>
              <i className="o-key o-key--band" />
              {model.projection ? `Projection by ${model.card ? `${model.card.name} ${model.card.version}` : 'the model'} with its uncertainty band` : 'Projection and band: appear once a model provides them'}
            </li>
            <li><i className="o-key o-key--eol" />End of life at 80 %</li>
          </ul>
        </div>
      </section>

      <WearPanel wear={wear} />

      <div className="o-health2__grid">
        <TestList tests={history} running={running} />
        <ModelCardPanel model={model} />
      </div>

      <AnimatePresence>{bay && <TestBay key="bay" />}</AnimatePresence>
    </div>
  );
}
