import { beforeEach, describe, expect, it } from 'vitest';
import type { RuleResult } from '../rules/ruleEngine';
import { snapshotFromBackendPacket } from '../services/backendApiService';
import type { CapacityTestRecord } from '../services/capacityTest';
import { summaryText } from '../shell/LiveSummary';
import { useAlertStore } from '../stores/alertStore';
import { useCapacityStore } from '../stores/capacityStore';
import { useHistoryFilterStore } from '../stores/historyFilterStore';
import { useLiveViewStore } from '../stores/liveViewStore';
import { defaultPreferences, usePrefsStore } from '../stores/prefsStore';
import { useTelemetryStore } from '../stores/telemetryStore';
import { useUiStore } from '../stores/uiStore';
import { spokenProvenance } from '../ui/ProvenanceGlyph';
import { hw, runSim, simSnapshot, T0 } from './helpers';

const rule = (id: string, state: RuleResult['state'], observed = 50): RuleResult => ({
  id,
  name: id,
  state,
  target: { kind: 'PROBE', id: 'T1' },
  observed,
  observedLabel: `${observed} °C`,
  thresholdLabel: 'warning > 45 °C',
  provenance: 'SIMULATED',
  explanation: '',
  bmsTripLabel: '',
  limitKey: null,
  packState: null,
  pendingLabel: '',
});

const record = (testId: string, status: CapacityTestRecord['status']): CapacityTestRecord =>
  ({ testId, status, startedAt: T0, endedAt: T0, ahIntegrated: 1, curve: [] }) as unknown as CapacityTestRecord;

describe('preferences store', () => {
  it('keeps only known, valid preferences from storage; sound and kiosk cycle are off by default', () => {
    const merge = (usePrefsStore as unknown as { persist: { getOptions: () => { merge: (p: unknown, c: unknown) => { prefs: unknown } } } }).persist.getOptions().merge;
    const merged = merge(
      { prefs: { motion: 'sideways', packRenderer: '3d', alertSound: 'yes', density: 'compact', bootAnimationEnabled: false } },
      { prefs: defaultPreferences() }
    ).prefs as Record<string, unknown>;
    expect(merged).toEqual({ bootAnimationEnabled: false, motion: 'system', packRenderer: '3d', packAutoFallback: false, alertSound: false, kioskCycle: false });
    expect(defaultPreferences().alertSound).toBe(false);
  });
});

describe('alert store', () => {
  beforeEach(() => useAlertStore.setState({ alerts: [] }));

  it('opens, acknowledges, clears and keeps history; same rules give the same array', () => {
    const s = useAlertStore.getState();
    s.sync([rule('TEMP_T1', 'WARNING')], T0, 'DEMO');
    const first = useAlertStore.getState().alerts;
    expect(first).toHaveLength(1);
    useAlertStore.getState().sync([rule('TEMP_T1', 'WARNING')], T0 + 1000, 'DEMO');
    expect(useAlertStore.getState().alerts).toBe(first);
    useAlertStore.getState().acknowledgeAll(T0 + 2000);
    expect(useAlertStore.getState().alerts[0].state).toBe('ACKNOWLEDGED');
    useAlertStore.getState().sync([rule('TEMP_T1', 'PASS', 30)], T0 + 3000, 'DEMO');
    expect(useAlertStore.getState().alerts[0]).toMatchObject({ state: 'CLEARED', clearedAt: T0 + 3000 });
    useAlertStore.getState().clearHistory();
    expect(useAlertStore.getState().alerts).toHaveLength(0);
  });

  it('closes open alerts when the data source changes, with the reason', () => {
    useAlertStore.getState().sync([rule('TEMP_T1', 'CRITICAL', 60)], T0, 'DEMO');
    useAlertStore.getState().closeOpen('Data source changed to HARDWARE', T0 + 5);
    expect(useAlertStore.getState().alerts[0]).toMatchObject({ state: 'CLEARED', clearReason: 'Data source changed to HARDWARE' });
  });

  it('drops malformed alerts when reading storage', () => {
    const merge = (useAlertStore as unknown as { persist: { getOptions: () => { merge: (p: unknown, c: unknown) => { alerts: unknown[] } } } }).persist.getOptions().merge;
    expect(merge({ alerts: [{ id: 'x' }, null, 'nope'] }, { alerts: [] }).alerts).toEqual([]);
  });
});

describe('view stores', () => {
  it('live view: at least one trace stays on; freeze and resume', () => {
    useLiveViewStore.setState({ traces: ['v'], frozen: null });
    useLiveViewStore.getState().toggleTrace('v');
    expect(useLiveViewStore.getState().traces).toEqual(['v']);
    useLiveViewStore.getState().toggleTrace('i');
    expect(useLiveViewStore.getState().traces).toContain('i');
    useLiveViewStore.getState().freeze({ at: T0, snapshot: useTelemetryStore.getState().snapshot, history: [] });
    expect(useLiveViewStore.getState().frozen?.at).toBe(T0);
    useLiveViewStore.getState().resume();
    expect(useLiveViewStore.getState().frozen).toBeNull();
  });

  it('history filters: a new range drops the zoom', () => {
    useHistoryFilterStore.getState().setZoom([T0, T0 + 60_000]);
    useHistoryFilterStore.getState().setRange('24h');
    expect(useHistoryFilterStore.getState().zoom).toBeNull();
    useHistoryFilterStore.getState().setZoom([T0, T0 + 60_000]);
    useHistoryFilterStore.getState().setCustom(T0, T0 + 3_600_000);
    expect(useHistoryFilterStore.getState()).toMatchObject({ range: 'custom', customFrom: T0, zoom: null });
  });

  it('capacity tests: finished tests replace their running entry; running ones never enter the history', async () => {
    useCapacityStore.setState({ current: null, history: [], handlers: null, error: null });
    await useCapacityStore.getState().start();
    expect(useCapacityStore.getState().error).toMatch(/not running/);
    useCapacityStore.getState().addFinished(record('CAP-1', 'ABORTED'));
    useCapacityStore.getState().addFinished(record('CAP-1', 'COMPLETED'));
    expect(useCapacityStore.getState().history.map((r) => r.status)).toEqual(['COMPLETED']);
    useCapacityStore.getState().setHistory([record('A', 'RUNNING'), record('B', 'COMPLETED')]);
    expect(useCapacityStore.getState().history.map((r) => r.testId)).toEqual(['B']);
  });

  it('toasts: one per alert, never more than four, sticky criticals never pushed out', () => {
    useUiStore.setState({ toasts: [] });
    const ui = useUiStore.getState();
    ui.pushToast({ tone: 'crit', title: 'crit', sticky: true, alertId: 'A' });
    for (let k = 0; k < 6; k++) ui.pushToast({ tone: 'warn', title: `w${k}`, sticky: false });
    ui.pushToast({ tone: 'crit', title: 'crit again', sticky: true, alertId: 'A' });
    const toasts = useUiStore.getState().toasts;
    expect(toasts.length).toBeLessThanOrEqual(4);
    expect(toasts.filter((t) => t.alertId === 'A')).toHaveLength(1);
    useUiStore.getState().dismissAlertToasts('A');
    expect(useUiStore.getState().toasts.some((t) => t.alertId === 'A')).toBe(false);
  });
});

describe('telemetry store: where the rules come from', () => {
  it('DEMO: nothing is judged before the first frame; HARDWARE: only the backend results, else not evaluated', () => {
    const t = useTelemetryStore.getState();
    const sim = runSim({ profile: 'LOAD_DISCHARGE', steps: 3 });
    const demo = simSnapshot(sim.last, 'LOAD_DISCHARGE', 'NORMAL', sim.last.atMs);
    t.resetSession(demo, sim.last.atMs);
    expect(useTelemetryStore.getState().rules.every((r) => r.state === 'NOT_EVALUATED')).toBe(true);
    useTelemetryStore.getState().ingestFrame(demo, sim.last.atMs);
    expect(useTelemetryStore.getState().rules.some((r) => r.state === 'PASS')).toBe(true);

    const hwSnap = snapshotFromBackendPacket(
      { schema_version: '1.0', device_id: 'ESP', sequence: 1, timestamp: new Date(T0).toISOString(), source: 'SERIAL_HARDWARE', pack_voltage: 13.2, pack_current: 5, power: null, state_of_charge: 70, temperatures: {}, accelerometer: { x: 0, y: 0, z: 1 }, gyroscope: { x: 0, y: 0, z: 0 }, cell_voltages: [3.3, 3.3, 3.3, 3.3] },
      hw,
      { receivedAt: T0, prevBmsLastFrameAt: null }
    );
    useTelemetryStore.getState().resetSession(hwSnap, T0);
    useTelemetryStore.getState().ingestFrame(hwSnap, T0);
    expect(useTelemetryStore.getState().rules.every((r) => r.state === 'NOT_EVALUATED')).toBe(true); // no backend rules yet
    useTelemetryStore.getState().setBackendRules([rule('TEMP_T1', 'WARNING')]);
    expect(useTelemetryStore.getState().rules).toHaveLength(1);
    expect(useTelemetryStore.getState().rules[0].state).toBe('WARNING');
    useTelemetryStore.getState().setBackendRules(null);
    expect(useTelemetryStore.getState().rules.every((r) => r.state === 'NOT_EVALUATED')).toBe(true);
    expect(useTelemetryStore.getState().rules).toHaveLength(20); // the full rule set, every one NOT_EVALUATED

    // ESP32 unplugged: no frames, values unavailable, but the backend still reports the lost link
    useTelemetryStore.getState().setUnavailable('HARDWARE', 'No telemetry frame for more than 10 s (Pi link lost).', { backend: 'UP', stream: 'DOWN', bms: 'DOWN' }, T0 + 12_000);
    useTelemetryStore.getState().setBackendRules([{ ...rule('PI_LINK', 'WARNING', 12), target: { kind: 'LINK', id: 'ESP32-PI' } }]);
    expect(useTelemetryStore.getState().snapshot.provenance).toBe('UNAVAILABLE');
    expect(useTelemetryStore.getState().rules.map((r) => `${r.id}:${r.state}`)).toEqual(['PI_LINK:WARNING']);
  });
});

describe('provenance mapping and what a screen reader hears', () => {
  it('backend SERIAL_HARDWARE is MEASURED, SIMULATION is SIMULATED, missing is UNAVAILABLE', () => {
    const pkt = { schema_version: '1.0', device_id: 'ESP', sequence: 1, timestamp: new Date(T0).toISOString(), pack_voltage: 13.21, pack_current: null, power: null, state_of_charge: 70, temperatures: {}, accelerometer: { x: 0, y: 0, z: 1 }, gyroscope: { x: 0, y: 0, z: 0 }, cell_voltages: [3.3, 3.3, 3.3, 3.3] };
    const real = snapshotFromBackendPacket({ ...pkt, source: 'SERIAL_HARDWARE' }, hw, { receivedAt: T0, prevBmsLastFrameAt: null });
    const sim = snapshotFromBackendPacket({ ...pkt, source: 'SIMULATION' }, hw, { receivedAt: T0, prevBmsLastFrameAt: null });
    expect(real.packVoltage.provenance).toBe('MEASURED');
    expect(sim.packVoltage.provenance).toBe('SIMULATED');
    expect(real.packCurrent).toMatchObject({ value: null, provenance: 'UNAVAILABLE' });
    expect(spokenProvenance(real.packVoltage)).toBe('measured');
    expect(spokenProvenance({ provenance: 'MEASURED', stale: true })).toBe('measured, stale');
    expect(spokenProvenance({ provenance: 'UNAVAILABLE', stale: true })).toBe('unavailable');
  });

  it('the live summary reads the key values with their provenance, rounded', () => {
    const sim = runSim({ profile: 'LOAD_DISCHARGE', steps: 3 });
    const snap = simSnapshot(sim.last, 'LOAD_DISCHARGE', 'NORMAL', sim.last.atMs);
    useTelemetryStore.getState().resetSession(snap, sim.last.atMs);
    useTelemetryStore.getState().ingestFrame(snap, sim.last.atMs);
    useAlertStore.setState({ alerts: [] });
    const text = summaryText();
    expect(text).toMatch(/^pack \d+\.\d volts, \d+\.\d amps discharging, state of charge \d+ percent; no open alerts\. Values simulated\.$/);
  });
});
