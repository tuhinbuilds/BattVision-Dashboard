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
import { chooseView, FIRST_OBSERVATION_NOTE, hardwareState, SHOW_LAB, useViewChoice } from '../health/healthView';
import { HealthViewBar } from '../health/HealthViewBar';
import { LifeLine } from '../health/LifeLine';
import { LifeRing } from '../health/LifeRing';
import { parseReference } from '../health/model';
import { ModelCardPanel, TestList, WearPanel } from '../health/Panels';
import { ReferencePresentationPanel } from '../health/ReferencePresentationPanel';
import { sohTests, useHealthSummary } from '../health/summary';
import { TestBay } from '../health/TestBay';
import { useWear } from '../health/useWear';
import { PackUsagePanel } from '../health/UsagePanel';
import { usePackUsage } from '../health/usage';
import { isValidNumber } from '../lib/format';
import { useCapacityStore } from '../stores/capacityStore';
import { LOAD_BANK_NOT_FITTED } from '../config/hardware';
import { useHardwareConfig, useMetaStore } from '../stores/metaStore';
import { useTelemetryStore } from '../stores/telemetryStore';
import { useUiStore } from '../stores/uiStore';
import { useNowEvery } from '../ui/hooks';
import { PrintHeader, printReport } from '../ui/PrintHeader';

const REFERENCE = parseReference(referenceRaw);

/**
 * Two views: "Live pack" (this battery) and "Lab replay (demo)" (a Severson held-out cell,
 * SIMULATED). The hardware state picks one (src/health/healthView.ts); the person can override it
 * for this session. The views never share numbers.
 */
export default function HealthRoute() {
  const replay = useDatasetReplay();
  const mode = useMetaStore((s) => s.mode);
  const link = useMetaStore((s) => s.backendLink);
  const startedAt = useMetaStore((s) => s.sessionStartMs);
  const now = useNowEvery(1000);
  const state = hardwareState({ mode, link, startedAt }, now);
  const [choice, choose] = useViewChoice(state);
  const decision = chooseView(state, choice, !!replay);
  return (
    <>
      <HealthViewBar decision={decision} replayAvailable={!!replay} onPick={choose} />
      {decision.view === 'lab' && replay
        ? <DatasetReplayHealth key={`${replay.source}-${replay.card?.version}`} replay={replay} />
        : <LiveHealthRoute onShowLab={replay ? () => choose('lab') : null} />}
    </>
  );
}

function LiveHealthRoute({ onShowLab }: { onShowLab: (() => void) | null }) {
  const mode = useMetaStore((s) => s.mode);
  const reachable = useMetaStore((s) => !!s.backendHealth?.reachable);
  const summary = useHealthSummary();
  const usage = usePackUsage();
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
  const nowCycle = usage?.cycleNumber ?? wear.cycles?.equivalentFullCycles ?? (isValidNumber(bmsCycles) ? bmsCycles : null);
  const hw = useHardwareConfig();
  // Without load switching the Pi cannot run a load-bank test; on the real pack it runs a
  // MANUAL one instead (no LOAD ON: the operator connects the resistor load). DEMO simulates
  // this build, so it has neither. Past tests stay listed below.
  const noLoadBank = !hw.loadBank.fitted;
  const manual = noLoadBank && mode === 'HARDWARE';
  const model = summary.model;
  const presMode = mode === 'HARDWARE' && model.hardwarePresentationMode;
  const refDemo = mode === 'HARDWARE' && model.isReferenceFallback ? model.referenceDemo : null;
  const canStart = !presMode && (manual ? reachable : !noLoadBank && (mode === 'DEMO' || reachable));

  const line =
    mode === 'DEMO'
      ? noLoadBank
        ? 'Simulated pack. SoH needs a capacity test, which DEMO cannot run without load switching; RUL needs a model. Both stay empty.'
        : 'Simulated pack. SoH appears only after a simulated capacity test; RUL needs a model, so it stays empty.'
      : refDemo
      ? `HARDWARE presentation mode: genuine pack telemetry & EFC below, with deployed SoH/RUL models evaluated on held-out Severson cell ${refDemo.cellId}.`
      : reachable
      ? 'This pack: the model estimates SoH and RUL from the first cycle observation, with its stage and confidence. Measured capacity (manual test or full charge → cut-off) is shown beside it.'
      : 'Backend not connected: the pack’s cycles, observations, labels and the model live on the Raspberry Pi.';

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
              title={
                presMode
                  ? 'Capacity tests are disabled while BV_HARDWARE_PRESENTATION=1 is active'
                  : noLoadBank && !manual
                  ? LOAD_BANK_NOT_FITTED
                  : canStart
                  ? undefined
                  : 'Needs the backend: the Pi runs the test'
              }
            >
              {manual ? 'Start manual capacity test' : 'Start capacity test'}
            </button>
          )}
        </div>
        {noLoadBank && !running && (
          <p className="o-health2__noload" id="o-noload" role="note">
            {presMode
              ? 'Hardware presentation mode active (BV_HARDWARE_PRESENTATION=1): capacity-test actions are paused to protect live telemetry; real pack usage & EFC remain unaffected.'
              : manual
              ? `No load switching in this build: a manual test sends no LOAD ON. Connect the resistor load yourself; the Pi integrates Ah until the lowest group reaches ${hw.usage.manualTestEndCellV} V or the BMS switches discharge off.`
              : LOAD_BANK_NOT_FITTED}
          </p>
        )}
      </header>

      {mode === 'HARDWARE' && usage && usage.observations.modelInputs === 0 && model.sohPct === null && (
        <div className="o-health2__waiting" role="note">
          <p>{FIRST_OBSERVATION_NOTE}. Nothing is estimated for this pack until then.</p>
          {onShowLab && <button type="button" className="o-btn" data-sim onClick={onShowLab}>{SHOW_LAB}</button>}
        </div>
      )}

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
            <span className="o-face__meta">
              {refDemo
                ? `SoH against cycles · Reference demo (${refDemo.cellId} · calibrated on ${refDemo.calibrationLabels.length} checkpoints)`
                : `SoH against cycles · ${lineTests.length ? `${lineTests.length} test${lineTests.length === 1 ? '' : 's'}` : 'no tests yet'}`}
            </span>
          </div>
          <LifeLine tests={lineTests} reference={REFERENCE} projection={model.projection} referenceDemo={refDemo} nowCycle={nowCycle} />
          <ul className="o-life__legend">
            <li><i className="o-key o-key--pt" />{mode === 'DEMO' ? 'Capacity test (simulated)' : 'Capacity test (measured)'}</li>
            {REFERENCE && <li data-status={REFERENCE.status}><i className="o-key o-key--ref" />{REFERENCE.label}</li>}
            {refDemo && (
              <>
                <li><i className="o-key o-key--refactual" />Reference measured SoH ({refDemo.cellId})</li>
                <li><i className="o-key o-key--band" />Calibrated model prediction ({refDemo.cellId})</li>
              </>
            )}
            {!refDemo && (
              <li data-off={!model.projection || undefined}>
                <i className="o-key o-key--band" />
                {model.projection ? `Projection by ${model.card ? `${model.card.name} ${model.card.version}` : 'the model'} with its uncertainty band` : 'Projection and band: appear once a model provides them'}
              </li>
            )}
            <li><i className="o-key o-key--eol" />End of life at 80 %</li>
          </ul>
        </div>
      </section>

      {refDemo && <ReferencePresentationPanel model={model} refDemo={refDemo} />}

      <PackUsagePanel usage={usage} />

      <WearPanel wear={wear} />

      <div className="o-health2__grid">
        <TestList tests={history} running={running} />
        <ModelCardPanel model={model} />
      </div>

      <AnimatePresence>{bay && <TestBay key="bay" />}</AnimatePresence>
    </div>
  );
}
