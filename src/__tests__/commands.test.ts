import { describe, expect, it } from 'vitest';
import { buildCommands, rankCommands } from '../shell/commands';
import { useMetaStore } from '../stores/metaStore';

describe('command palette ranking', () => {
  it('ranks label matches above hint matches', () => {
    useMetaStore.setState({ mode: 'DEMO' });
    const top = rankCommands(buildCommands(() => undefined), 'charge')[0];
    expect(top.label).toBe('CC-CV charge');
    expect(rankCommands(buildCommands(() => undefined), 'live')[0].label).toBe('Live');
    expect(rankCommands(buildCommands(() => undefined), 'overheat')[0].label).toBe('Cell overheating');
  });

  it('marks simulator commands disabled in HARDWARE mode, with a reason', () => {
    useMetaStore.setState({ mode: 'HARDWARE' });
    const scenario = buildCommands(() => undefined).find((c) => c.id === 'scenario-CELL_OVERHEAT')!;
    expect(scenario.disabledReason).toMatch(/DEMO/);
    useMetaStore.setState({ mode: 'DEMO' });
  });
});
