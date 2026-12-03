/**
 * History: look back, and get data out. Dominant element: stacked V / I / temperature /
 * SoC lanes with min-max bands on one time axis. Times are local, with the zone named.
 */
import { useState } from 'react';
import { HistoryStack } from '../history/HistoryStack';
import { Sessions } from '../history/Sessions';
import { useHistoryData } from '../history/useHistoryData';
import { bucketsToCsv, downloadText, exportFilename, LOCAL_ZONE } from '../lib/csv';
import { HISTORY_RANGES, useHistoryFilterStore, type HistoryChannel } from '../stores/historyFilterStore';
import { useHardwareConfig } from '../stores/metaStore';
import { Faceplate } from '../ui/Faceplate';
import { timeTick } from '../ui/Scope';
import { Segmented } from '../ui/Segmented';
import { PrintHeader, printReport } from '../ui/PrintHeader';

const OFFSET = (() => {
  const m = -new Date().getTimezoneOffset();
  const sign = m >= 0 ? '+' : '−';
  const a = Math.abs(m);
  return `UTC${sign}${Math.floor(a / 60)}${a % 60 ? `:${String(a % 60).padStart(2, '0')}` : ''}`;
})();

const CHANNEL_LABELS: { id: HistoryChannel; label: string }[] = [
  { id: 'voltage', label: 'V' },
  { id: 'current', label: 'I' },
  { id: 'temperature', label: 'Temp' },
  { id: 'soc', label: 'SoC est.' },
];

function toLocalInput(ms: number): string {
  const d = new Date(ms);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}`;
}

function CustomRange() {
  const from = useHistoryFilterStore((s) => s.customFrom);
  const to = useHistoryFilterStore((s) => s.customTo);
  const setCustom = useHistoryFilterStore((s) => s.setCustom);
  const [a, setA] = useState(toLocalInput(from ?? Date.now() - 3_600_000));
  const [b, setB] = useState(toLocalInput(to ?? Date.now()));
  const fa = new Date(a).getTime();
  const fb = new Date(b).getTime();
  const valid = Number.isFinite(fa) && Number.isFinite(fb) && fb > fa;
  return (
    <form className="o-custom" onSubmit={(e) => { e.preventDefault(); if (valid) setCustom(fa, fb); }}>
      <label><span className="o-label">From</span><input type="datetime-local" value={a} onChange={(e) => setA(e.target.value)} /></label>
      <label><span className="o-label">To</span><input type="datetime-local" value={b} onChange={(e) => setB(e.target.value)} /></label>
      <button type="submit" className="o-btn" disabled={!valid}>Apply</button>
    </form>
  );
}

export default function HistoryRoute() {
  const hw = useHardwareConfig();
  const range = useHistoryFilterStore((s) => s.range);
  const setRange = useHistoryFilterStore((s) => s.setRange);
  const channels = useHistoryFilterStore((s) => s.channels);
  const toggleChannel = useHistoryFilterStore((s) => s.toggleChannel);
  const zoom = useHistoryFilterStore((s) => s.zoom);
  const setZoom = useHistoryFilterStore((s) => s.setZoom);
  const [showCustom, setShowCustom] = useState(range === 'custom');
  const data = useHistoryData();

  // The Pi also stores rows from the simulated sender: say so when the range holds any.
  const simBuckets = data.series?.buckets.filter((b) => b.provenance === 'SIMULATED' || b.provenance === 'MIXED').length ?? 0;
  const simNote = !data.series || simBuckets === 0 ? '' : simBuckets === data.series.buckets.length ? ' · every row here is simulated' : ' · some rows here are simulated';
  const sourceLine =
    data.kind === 'backend'
      ? `Stored on the Pi · ${data.series ? `${data.series.bucketMs / 1000} s buckets, min–mean–max${simNote}` : 'loading…'}`
      : data.kind === 'session'
      ? 'Simulated: the dashboard keeps the last 30 min of the session in memory'
      : 'Backend not connected';

  const exportVisible = () => {
    if (!data.series) return;
    downloadText(exportFilename(hw, data.visible[0], data.visible[1], 'history'), bucketsToCsv(data.series, data.visible[0], data.visible[1]));
  };
  const hasRows = !!data.series?.buckets.length;

  return (
    <div className="o-history2">
      <PrintHeader title="History report" />
      <header className="o-history2__head">
        <div>
          <h1 className="o-pagehead__title">History</h1>
          <p className="o-pagehead__line">
            Times in {LOCAL_ZONE} ({OFFSET}) · {sourceLine}
          </p>
        </div>
        <div className="o-history2__actions">
          <button type="button" className="o-btn" onClick={printReport} disabled={!hasRows}>Print report</button>
          <button type="button" className="o-btn" onClick={exportVisible} disabled={!hasRows}>Export visible range as CSV</button>
        </div>
      </header>

      <div className="o-history2__controls">
        <Segmented
          label="Range"
          value={showCustom ? 'custom' : range}
          options={HISTORY_RANGES.map((r) => ({ value: r.id, label: r.label }))}
          onChange={(id) => {
            if (id === 'custom') setShowCustom(true);
            else {
              setShowCustom(false);
              setRange(id);
            }
          }}
        />
        <div className="o-seg" role="group" aria-label="Lanes">
          {CHANNEL_LABELS.map((c) => (
            <button key={c.id} type="button" className="o-btn" aria-pressed={channels.includes(c.id)} onClick={() => toggleChannel(c.id)}>{c.label}</button>
          ))}
        </div>
        {zoom && (
          <button type="button" className="o-btn o-history2__zoom" onClick={() => setZoom(null)}>
            Zoomed {timeTick(zoom[0] / 1000, (zoom[1] - zoom[0]) / 1000)} – {timeTick(zoom[1] / 1000, (zoom[1] - zoom[0]) / 1000)} · reset
          </button>
        )}
      </div>
      {showCustom && <CustomRange />}

      <Faceplate
        title="Pack over time"
        meta={`${new Date(data.visible[0]).toLocaleString()} → ${new Date(data.visible[1]).toLocaleString()}`}
        className="o-history2__stack"
      >
        <HistoryStack
          series={data.series}
          visible={data.visible}
          emptyReason={data.status === 'loading' ? 'Loading…' : data.reason ?? 'No data in this range.'}
        />
      </Faceplate>

      <Faceplate
        title="Sessions"
        meta={
          data.kind === 'backend'
            ? 'From /api/v1/cycles · click to zoom'
            : data.kind === 'session'
            ? 'Detected in the browser with the backend rules (|I| > 0.5 A for 1 min) · click to zoom'
            : 'Read from /api/v1/cycles once the backend is connected'
        }
        className="o-history2__sessions"
      >
        <Sessions sessions={data.sessions} series={data.series} reason={data.kind === 'none' ? 'No sessions to show without the backend.' : null} />
      </Faceplate>
    </div>
  );
}
