import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { needsTimeline, readReplayStatus, type Replay } from '../health/DatasetReplay';
import { DatasetReplayHealth } from '../health/DatasetReplayHealth';
import { parseModelErrors, rulErrorText, sohErrorText } from '../health/model';
import { INITIAL_REPLAY, replayInterval, replayPlayback } from '../health/replayPlayback';

describe('Health dataset replay', () => {
  it('loops at the selected speed, pauses on seek and restarts at the beginning', () => {
    expect([replayInterval(1), replayInterval(5), replayInterval(20)]).toEqual([2000, 400, 100]);
    expect(INITIAL_REPLAY.speed).toBe(20);
    const paused = replayPlayback(INITIAL_REPLAY, { type: 'seek', index: 2 });
    expect(paused).toMatchObject({ index: 2, playing: false });
    expect(replayPlayback(paused, { type: 'tick', count: 3 })).toBe(paused);
    const resumed = replayPlayback(paused, { type: 'toggle' });
    const slower = replayPlayback(resumed, { type: 'speed', speed: 5 });
    expect(replayPlayback(slower, { type: 'tick', count: 3 })).toMatchObject({ index: 0, playing: true, speed: 5 });
    expect(replayPlayback(paused, { type: 'restart' })).toMatchObject({ index: 0, playing: true });
  });

  it('renders simulated gauge values, both charts, controls and holdout scores', () => {
    const scores = { cells: 25, unit: 'cycles', mae: 42, rmse: 55, r2: .73 };
    const html = renderToStaticMarkup(React.createElement(DatasetReplayHealth, {
      replay: {
        enabled: true,
        provenance: 'SIMULATED',
        source: 'Severson dataset replay, cell b1',
        frames: [{ cycle: 20, actual: { soh_pct: 98, rul_cycles: 199 }, prediction: { soh_pct: 95, rul_cycles: 176, model_version: '1.1.0' } }],
        card: {
          name: 'BattVision', version: '1.1.0', algorithm: 'Random Forest', trained_on: '2026-11-26', targets: { soh: scores, rul: scores },
          errors: {
            soh: { unit: 'percentage points', held_out_cells: 25, held_out_mae: 1.18, cv_mae: 1.2 },
            rul: { unit: 'cycles', held_out_cells: 25, held_out_mae: 155.5, cv_mae: 104.4 },
          },
        },
      },
    }));
    for (const expected of [
      'SIMULATED · Severson replay, cell b1', 'data-basis="REPLAY"', 'State of health 95.0 percent',
      'predicted cycles', '176', 'Capacity over life', 'Remaining useful life', '80% end of life',
      'Pause', 'Restart', 'Jump to cycle', '20×', 'Random Forest', '2026-11-26', '42.00', '55.00', '0.730',
      'held-out MAE ≈1.2 pp', 'indicative · held-out MAE ≈156 cycles (cross-validated ≈104)', 'RUL, indicative', '104.40',
    ]) expect(html).toContain(expected);
    expect(html).toMatch(/aria-pressed="true">20×<\/button>/);
    expect(html).toMatch(/aria-pressed="false">1×<\/button>/);
    expect(html).toContain('Speed · 20×');
    expect(html).toContain('>70</text>');
    expect(html).toContain('>100</text>');
    expect(html).not.toContain('>110</text>');
    expect(html).not.toContain('Model not deployed');
  });

  it('checks the replay status once and polls only while the backend says it is on', () => {
    expect(readReplayStatus(null)).toEqual({ kind: 'unreachable' }); // no backend, or Vercel's HTML
    expect(readReplayStatus({ enabled: false })).toEqual({ kind: 'off' });
    expect(readReplayStatus({ enabled: true, provenance: 'MEASURED' })).toEqual({ kind: 'unreachable' });
    const on = readReplayStatus({ enabled: true, provenance: 'SIMULATED', source: 'Severson dataset replay, cell b1', cycle: 20 });
    expect(on).toEqual({ kind: 'on', source: 'Severson dataset replay, cell b1', error: null });
    const loaded = { enabled: true, provenance: 'SIMULATED', source: 'Severson dataset replay, cell b1', frames: [] } as Replay;
    expect(needsTimeline(on, null)).toBe(true);
    expect(needsTimeline(on, loaded)).toBe(false); // same replay: no second timeline download
    expect(needsTimeline({ kind: 'on', source: 'Severson dataset replay, cell b9', error: null }, loaded)).toBe(true);
    expect(needsTimeline({ kind: 'off' }, loaded)).toBe(false);
  });

  it('labels model RUL as indicative with the card errors, and SoH with its MAE', () => {
    const errors = parseModelErrors({ soh: { held_out_mae: 1.179, cv_mae: 1.196, held_out_cells: 25 }, rul: { held_out_mae: 155.54, cv_mae: 104.42 } });
    expect(sohErrorText(errors.soh)).toBe('held-out MAE ≈1.2 pp');
    expect(rulErrorText(errors.rul)).toBe('indicative · held-out MAE ≈156 cycles (cross-validated ≈104)');
    expect(rulErrorText(null)).toBe('indicative · error not stated by the model card');
    expect(parseModelErrors({ rul: { cv_mae: 3 } })).toEqual({ soh: null, rul: null }); // no held-out figure, no claim
  });
});
