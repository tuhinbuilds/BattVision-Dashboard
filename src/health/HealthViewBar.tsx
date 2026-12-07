/** The switch at the top of Health: which view is on, why, and the one button to change it. */
import { BACK_TO_PACK, SHOW_LAB, VIEW_LABEL, type HealthView, type ViewDecision } from './healthView';

export function HealthViewBar({ decision, replayAvailable, onPick }: {
  decision: ViewDecision;
  replayAvailable: boolean;
  onPick: (view: HealthView) => void;
}) {
  const lab = decision.view === 'lab';
  const how = decision.by === 'manual' ? 'your choice for this session' : 'chosen automatically';
  return (
    <div className="o-healthview" role="region" aria-label="Health view" data-view={decision.view}>
      <p className="o-healthview__active" role="status">
        Showing <b data-sim={lab || undefined}>{VIEW_LABEL[decision.view]}</b> · {how}
      </p>
      {decision.note && <p className="o-healthview__note" role="note">{decision.note}</p>}
      <button
        type="button"
        className={`o-btn ${lab ? 'o-btn--primary' : ''}`}
        data-sim={!lab || undefined}
        aria-pressed={lab}
        disabled={!lab && !replayAvailable}
        title={!lab && !replayAvailable ? 'The lab replay comes from the backend, which serves it only with BV_DEMO_REPLAY=1' : undefined}
        onClick={() => onPick(lab ? 'pack' : 'lab')}
      >
        {lab ? BACK_TO_PACK : SHOW_LAB}
      </button>
    </div>
  );
}
