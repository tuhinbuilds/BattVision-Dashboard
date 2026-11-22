/** Charge / discharge sessions; clicking one zooms the charts to it. */
import { fmt, formatTimeShort, isValidNumber } from '../lib/format';
import type { BucketSeries } from '../lib/history';
import type { Session } from '../lib/sessions';
import { useHistoryFilterStore } from '../stores/historyFilterStore';
import { EmptyState } from '../ui/EmptyState';

function duration(s: number): string {
  if (s < 90) return `${Math.round(s)} s`;
  if (s < 5400) return `${Math.round(s / 60)} min`;
  const h = Math.floor(s / 3600);
  return `${h} h ${String(Math.round((s - h * 3600) / 60)).padStart(2, '0')} min`;
}

function Shape({ session, series }: { session: Session; series: BucketSeries | null }) {
  const pts = (series?.buckets ?? []).filter((b) => b.t >= session.startMs - (series?.bucketMs ?? 0) && b.t <= session.endMs).map((b) => b.values.pack_voltage.mean).filter(isValidNumber);
  if (pts.length < 3) return <span className="o-sess__shape o-sess__shape--none" aria-hidden="true" />;
  const lo = Math.min(...pts);
  const hi = Math.max(...pts);
  const d = pts.map((v, i) => `${i ? 'L' : 'M'}${((i / (pts.length - 1)) * 76 + 2).toFixed(1)} ${(20 - ((v - lo) / (hi - lo || 1)) * 16).toFixed(1)}`).join('');
  return (
    <svg className="o-sess__shape" viewBox="0 0 80 22" aria-hidden="true" data-type={session.type}>
      <path d={d} />
    </svg>
  );
}

export function Sessions({ sessions, series, reason }: { sessions: Session[]; series: BucketSeries | null; reason: string | null }) {
  const setZoom = useHistoryFilterStore((s) => s.setZoom);
  if (!sessions.length) return <EmptyState reason={reason ?? 'No charge or discharge session in this range (sessions need |I| > 0.5 A for at least a minute).'} />;
  return (
    <div className="o-sess" role="group" aria-label="Charge and discharge sessions">
      <div className="o-sess__row o-sess__row--head" aria-hidden="true">
        <span>Session</span>
        <span>Voltage</span>
        <span>Start</span>
        <span>Duration</span>
        <span>Ah</span>
        <span>Wh</span>
        <span>Max cell</span>
      </div>
      {sessions.map((s) => {
        const pad = Math.max(30_000, (s.endMs - s.startMs) * 0.08);
        return (
          <button
            key={`${s.type}-${s.startMs}`}
            type="button"
            className="o-sess__row"
            data-type={s.type}
            onClick={() => setZoom([s.startMs - pad, s.endMs + pad])}
            aria-label={`${s.type === 'DISCHARGE' ? 'Discharge' : 'Charge'} from ${new Date(s.startMs).toLocaleString()}, ${duration(s.durationS)}, ${s.ah.toFixed(2)} amp hours. Zoom to this session`}
          >
            <span className="o-sess__type">{s.type === 'DISCHARGE' ? 'Discharge' : 'Charge'}</span>
            <span><Shape session={s} series={series} /></span>
            <span>{new Date(s.startMs).toLocaleDateString(undefined, { day: 'numeric', month: 'short' })} {formatTimeShort(s.startMs)}</span>
            <span>{duration(s.durationS)}{s.simulatedTime ? <small> sim</small> : null}</span>
            <span>{fmt(s.ah, '', 3)}</span>
            <span>{fmt(s.wh, '', 1)}</span>
            <span>{fmt(s.maxCellTempC, '°C', 1)}</span>
          </button>
        );
      })}
    </div>
  );
}
