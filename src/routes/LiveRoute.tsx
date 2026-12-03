/**
 * Live: everything measured right now, readable from across the bench.
 * Dominant element: the Scope lanes. The four headline values arrive here from the
 * Overview (shared-element ids) as a compact header.
 */
import { CellsPanel, CurrentSourcesPanel, SensorsPanel, TemperaturesPanel, VibrationPanel } from '../live/Panels';
import { ScopeLanes } from '../live/ScopeLanes';
import { useLiveData, windowed } from '../live/useLiveData';
import { downloadText, exportFilename, historyPointsToCsv } from '../lib/csv';
import { formatTimeShort } from '../lib/format';
import { measurementSources } from '../config/hardware';
import { useHardwareConfig, useMetaStore } from '../stores/metaStore';
import { useLiveViewStore } from '../stores/liveViewStore';
import { useTelemetryStore } from '../stores/telemetryStore';
import { useEffect, useState } from 'react';
import { HeroReadouts } from './HeroReadouts';

function useCompact(): boolean {
  const q = '(max-width: 720px)';
  const [m, setM] = useState(() => window.matchMedia?.(q).matches ?? false);
  useEffect(() => {
    const mq = window.matchMedia?.(q);
    if (!mq) return;
    const on = () => setM(mq.matches);
    mq.addEventListener('change', on);
    return () => mq.removeEventListener('change', on);
  }, []);
  return m;
}

/** Export button: shows how many rows are in the window, so it follows the ticks. */
function ExportButton() {
  const hw = useHardwareConfig();
  const data = useLiveData();
  const windowS = useLiveViewStore((s) => s.windowS);
  const pts = windowed(data.history, data.endMs, windowS * 1000);
  return (
    <button
      type="button"
      className="o-btn"
      disabled={pts.length === 0}
      onClick={() => downloadText(exportFilename(hw, pts[0].epochMs, pts[pts.length - 1].epochMs, 'live'), historyPointsToCsv(pts, hw))}
    >
      Export visible CSV{pts.length ? ` · ${pts.length}` : ''}
    </button>
  );
}

/** Everything that changes every tick lives below this line; the page header does not. */
function LiveBody() {
  const data = useLiveData();
  const compact = useCompact();
  // Without a second current source the cross-check panel is not drawn; the cards beside it widen.
  const crossCheck = !!measurementSources(useHardwareConfig()).currentCrossCheck;
  return (
    <>
      <HeroReadouts size="md" withTrace={false} snapshot={data.snapshot} />
      <section className="o-live2__scope" aria-label="Scope">
        <ScopeLanes snapshot={data.snapshot} history={data.history} endMs={data.endMs} height={compact ? 96 : 128} />
      </section>
      <div className="o-live2__grid" data-no-cross={!crossCheck || undefined}>
        <CellsPanel {...data} />
        <TemperaturesPanel {...data} />
        <CurrentSourcesPanel {...data} />
        <VibrationPanel {...data} />
        <SensorsPanel {...data} />
      </div>
    </>
  );
}

export default function LiveRoute() {
  const frozen = useLiveViewStore((s) => s.frozen);
  const freeze = useLiveViewStore((s) => s.freeze);
  const resume = useLiveViewStore((s) => s.resume);
  const mode = useMetaStore((s) => s.mode);
  const reason = useTelemetryStore((s) => s.snapshot.unavailableReason);
  const nothing = useTelemetryStore((s) => s.snapshot.provenance === 'UNAVAILABLE' && !s.history.length);

  // Leaving the page resumes the display (a pause belongs to this view only).
  useEffect(() => () => useLiveViewStore.getState().resume(), []);

  const pause = () => {
    const t = useTelemetryStore.getState();
    const last = t.history.length ? t.history[t.history.length - 1].epochMs : Date.now();
    freeze({ at: last, snapshot: t.snapshot, history: t.history });
  };

  return (
    <div className="o-live2">
      <header className="o-live2__head">
        <div className="o-live2__title">
          <h1 className="o-pagehead__title">Live</h1>
          <p className="o-pagehead__line">
            {reason ?? (mode === 'DEMO' ? 'Simulated stream · values are labelled simulated' : 'Measured by the pack sensors via the ESP32 and the Pi')}
          </p>
        </div>
        <div className="o-live2__actions">
          {frozen ? (
            <button type="button" className="o-btn o-btn--on" onClick={resume}>Resume display</button>
          ) : (
            <button type="button" className="o-btn" onClick={pause} disabled={nothing}>Pause display</button>
          )}
          <ExportButton />
        </div>
      </header>
      {frozen && (
        <p className="o-paused" role="status">
          Display paused at {formatTimeShort(frozen.at)} · data is still being recorded
        </p>
      )}
      <LiveBody />
    </div>
  );
}
