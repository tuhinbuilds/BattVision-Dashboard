import { useEffect, useReducer, useRef } from 'react';
import { useUnitsPerPixel } from '../ui/hooks';
import { measurement } from '../types/measurement';
import { Faceplate } from '../ui/Faceplate';
import { PrintHeader, printReport } from '../ui/PrintHeader';
import { replayLabel, type Replay, type ReplayFrame } from './DatasetReplay';
import { LifeRing } from './LifeRing';
import { EOL_SOH_PCT, NO_MODEL, parseModelErrors } from './model';
import { INITIAL_REPLAY, REPLAY_SPEEDS, replayInterval, replayPlayback } from './replayPlayback';

const LEFT = 49;
const RIGHT = 470;
const TOP = 22;
const BOTTOM = 155;

function ReplayChart({ frames, index, metric, source }: {
  frames: ReplayFrame[];
  index: number;
  metric: 'soh_pct' | 'rul_cycles';
  source: string;
}) {
  const svgRef = useRef<SVGSVGElement>(null);
  // The chart scales with its card (500 units wide); --u keeps its text at 12 px on screen,
  // rather than ~7 px on a phone and ~22 px on a 2560 px screen.
  const unitsPerPx = useUnitsPerPixel(svgRef, 500, 192, { allowBelowOne: true });
  const isSoh = metric === 'soh_pct';
  const title = isSoh ? 'Capacity over life' : 'Remaining useful life';
  const first = frames[0].cycle;
  const last = frames[frames.length - 1].cycle;
  const range = Math.max(1, last - first);
  const values = frames.flatMap((f) => [f.actual[metric], f.prediction[metric]]);
  const low = isSoh ? 10 * Math.floor(Math.min(70, ...values) / 10) : 0;
  const peak = Math.max(...values);
  const high = isSoh ? Math.max(100, 10 * Math.ceil(peak / 10)) : 100 * Math.max(1, Math.ceil(peak / 100));
  const x = (cycle: number) => LEFT + (cycle - first) / range * (RIGHT - LEFT);
  const y = (value: number) => BOTTOM - (value - low) / (high - low) * (BOTTOM - TOP);
  const visible = frames.slice(0, index + 1);
  const current = frames[index];
  const points = (series: 'actual' | 'prediction') =>
    visible.map((f) => `${x(f.cycle).toFixed(2)},${y(f[series][metric]).toFixed(2)}`).join(' ');
  const ticks = isSoh
    ? Array.from({ length: (high - low) / 10 + 1 }, (_, index) => low + index * 10)
    : [low, (low + high) / 2, high];
  return (
    <figure className="o-replay-chart">
      <figcaption><strong>{title} · SIMULATED</strong><small>{source}</small></figcaption>
      <svg ref={svgRef} style={{ '--u': unitsPerPx } as React.CSSProperties} viewBox="0 0 500 192" role="img" aria-label={`${source}. ${title}, actual and predicted through cycle ${current.cycle}`}>
        <text x={LEFT} y={12}>{isSoh ? 'SoH (%)' : 'RUL (cycles)'}</text>
        {ticks.map((value) => (
          <g key={value}>
            <line className="o-replay-gridline" x1={LEFT} x2={RIGHT} y1={y(value)} y2={y(value)} />
            <text x={LEFT - 8} y={y(value)} textAnchor="end" dominantBaseline="middle">{value}</text>
          </g>
        ))}
        {isSoh && (
          <g>
            <line className="o-replay-eol" x1={LEFT} x2={RIGHT} y1={y(EOL_SOH_PCT)} y2={y(EOL_SOH_PCT)} />
            <text x={RIGHT} y={y(EOL_SOH_PCT) - 4} textAnchor="end">80% end of life</text>
          </g>
        )}
        <polyline className="o-replay-actual" points={points('actual')} />
        <polyline className="o-replay-predicted" points={points('prediction')} />
        <circle className="o-replay-actual" cx={x(current.cycle)} cy={y(current.actual[metric])} r={3} />
        <circle className="o-replay-predicted" cx={x(current.cycle)} cy={y(current.prediction[metric])} r={3} />
        <text x={LEFT} y={175}>{first}</text>
        <text x={RIGHT} y={175} textAnchor="end">{last}</text>
        <text x={(LEFT + RIGHT) / 2} y={184} textAnchor="middle">Cycle</text>
      </svg>
      <div className="o-replay-legend"><span>Actual</span><span>Predicted</span></div>
    </figure>
  );
}

export function DatasetReplayHealth({ replay }: { replay: Replay }) {
  const frames = replay.frames ?? [];
  const [{ index, playing, speed }, dispatch] = useReducer(replayPlayback, INITIAL_REPLAY);
  useEffect(() => {
    if (!playing || frames.length < 2) return;
    const timer = setInterval(() => dispatch({ type: 'tick', count: frames.length }), replayInterval(speed));
    return () => clearInterval(timer);
  }, [playing, speed, frames.length]);

  const cursor = Math.min(index, Math.max(0, frames.length - 1));
  const frame = frames[cursor];
  const source = replayLabel(replay);
  const card = replay.card;
  const summary = frame ? {
    soh: measurement(frame.prediction.soh_pct, 'SIMULATED', source, null),
    rul: measurement(frame.prediction.rul_cycles, 'SIMULATED', source, null),
    basis: 'REPLAY' as const, measured: null, test: null, eol: null, model: NO_MODEL,
    errors: parseModelErrors(card?.errors),
  } : null;
  const errors = parseModelErrors(card?.errors);

  return (
    <div className="o-health2">
      <PrintHeader title="Health replay report" />
      <header className="o-health2__head">
        <div>
          <h1 className="o-pagehead__title">Lab replay (demo)</h1>
          <p className="o-pagehead__line">A Severson held-out lab cell replayed through the models, not this pack. Every number and chart here is SIMULATED.</p>
        </div>
        <button type="button" className="o-btn" onClick={printReport}>Print report</button>
      </header>
      <p className="o-replay-banner" role="note"><b>SIMULATED</b> {source.replace(/^SIMULATED · /, '')} · lab data, not this pack</p>
      {!frame || !summary ? <p className="o-note">{replay.error ?? 'Replay data unavailable.'}</p> : (
        <>
          <Faceplate title={`Replay · cycle ${frame.cycle}`} meta={source} className="o-replay-panel">
            <div className="o-replay-controls">
              <button type="button" className="o-btn o-btn--primary" onClick={() => dispatch({ type: 'toggle' })}>{playing ? 'Pause' : 'Play'}</button>
              <button type="button" className="o-btn" onClick={() => dispatch({ type: 'restart' })}>Restart</button>
              <fieldset>
                <legend>Speed · {speed}×</legend>
                {REPLAY_SPEEDS.map((value) => (
                  <button key={value} type="button" className="o-btn" aria-pressed={speed === value} onClick={() => dispatch({ type: 'speed', speed: value })}>{value}×</button>
                ))}
              </fieldset>
              <label className="o-replay-seek">
                Jump to cycle · {frame.cycle}
                <input type="range" min={0} max={frames.length - 1} value={cursor}
                  aria-valuetext={`Cycle ${frame.cycle}`}
                  onChange={(event) => dispatch({ type: 'seek', index: Number(event.currentTarget.value) })} />
              </label>
            </div>
            <table data-sim>
              <caption>SIMULATED · predicted against the cell's measured values</caption>
              <thead><tr><th>Metric</th><th>Predicted</th><th>Actual</th><th>Error</th></tr></thead>
              <tbody>
                <tr><th scope="row">SoH (%)</th><td>{frame.prediction.soh_pct.toFixed(2)}</td><td>{frame.actual.soh_pct.toFixed(2)}</td><td>{(frame.prediction.soh_pct - frame.actual.soh_pct).toFixed(2)} pp</td></tr>
                <tr><th scope="row">RUL (cycles)</th><td>{frame.prediction.rul_cycles.toFixed(0)}</td><td>{frame.actual.rul_cycles.toFixed(0)}</td><td>{(frame.prediction.rul_cycles - frame.actual.rul_cycles).toFixed(0)} cycles</td></tr>
              </tbody>
            </table>
          </Faceplate>
          <section className="o-life" aria-label="Simulated state of health and remaining useful life">
            <div className="o-life__ring"><LifeRing summary={summary} tests={[]} /></div>
            <div className="o-life__line">
              <ReplayChart frames={frames} index={cursor} metric="soh_pct" source={source} />
              <ReplayChart frames={frames} index={cursor} metric="rul_cycles" source={source} />
            </div>
          </section>
        </>
      )}
      {card && (
        <Faceplate title="Model card" meta={source} className="o-replay-panel">
          <dl className="o-model__rows">
            <div><dt>Model</dt><dd>{card.name}</dd></div>
            <div><dt>Version</dt><dd>{card.version}</dd></div>
            <div><dt>Algorithm</dt><dd>{card.algorithm}</dd></div>
            <div><dt>Trained on</dt><dd>{card.trained_on ?? '—'}</dd></div>
          </dl>
          <table>
            <caption>Scores on the 25 held-out lab cells (from the model card)</caption>
            <thead><tr><th>Target</th><th>Held-out cells</th><th>MAE</th><th>RMSE</th><th>R²</th><th>CV MAE</th></tr></thead>
            <tbody>
              {(['soh', 'rul'] as const).map((key) => {
                const scores = card.targets[key];
                const cv = errors[key]?.cvMae ?? null;
                return (
                  <tr key={key}>
                    <th scope="row">{key === 'soh' ? 'SoH' : 'RUL, indicative'} ({scores.unit})</th>
                    <td>{scores.cells}</td><td>{scores.mae.toFixed(2)}</td>
                    <td>{scores.rmse.toFixed(2)}</td><td>{scores.r2.toFixed(3)}</td>
                    <td>{cv !== null ? cv.toFixed(2) : '—'}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </Faceplate>
      )}
    </div>
  );
}
