import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BUNDLED_HARDWARE, BUNDLED_HARDWARE_RAW, parseBackendHardwareConfig } from '../config/hardware';
import { DASH, fmtM } from '../lib/format';
import type { BackendHealthSnapshot, BackendTelemetryPayload } from '../services/backendApiService';
import { startTelemetryController, TelemetryController } from '../services/telemetryController';
import { reconnectDelayMs, SocketLike, TelemetrySocket } from '../services/telemetrySocket';
import { useCapacityStore } from '../stores/capacityStore';
import { useEventStore } from '../stores/eventStore';
import { META_STORAGE_KEY, useMetaStore } from '../stores/metaStore';
import { safeStateStorage } from '../stores/storage';
import { useTelemetryStore } from '../stores/telemetryStore';
import type { Measurement, TelemetrySnapshot } from '../types/measurement';
import { T0 } from './helpers';

class FakeSocket implements SocketLike {
  static instances: FakeSocket[] = [];
  onopen: ((ev: unknown) => void) | null = null;
  onmessage: ((ev: { data: unknown }) => void) | null = null;
  onclose: ((ev: unknown) => void) | null = null;
  onerror: ((ev: unknown) => void) | null = null;
  closed = false;
  constructor(public url: string) {
    FakeSocket.instances.push(this);
  }
  close(): void {
    this.closed = true;
  }
  open(): void {
    this.onopen?.({});
  }
  send(event: string, data: unknown): void {
    this.onmessage?.({ data: JSON.stringify({ event, data }) });
  }
  drop(): void {
    this.onclose?.({});
  }
  static latest(): FakeSocket {
    return FakeSocket.instances[FakeSocket.instances.length - 1];
  }
}

const packet = (seq: number, over: Partial<BackendTelemetryPayload> = {}): BackendTelemetryPayload => ({
  schema_version: '1.0',
  device_id: 'ESP32-TEST',
  sequence: seq,
  timestamp: new Date(Date.now()).toISOString(),
  source: 'SERIAL_HARDWARE',
  pack_voltage: 13.2,
  pack_current: 5.1,
  state_of_charge: 80,
  temperatures: { 'TEMP-01': 30, 'TEMP-02': 31, 'TEMP-03': 55, 'TEMP-04': 26 },
  accelerometer: { x: 0.001, y: 0.002, z: 1.001 },
  gyroscope: { x: 0.1, y: 0.1, z: 0.1 },
  cell_voltages: [3.3, 3.3, 3.3, 3.3],
  ...over,
});

const healthUp: BackendHealthSnapshot = {
  reachable: true,
  systemId: 'BATTVISION-EDGE-01',
  databaseConnected: true,
  telemetryRecordsCount: 10,
  activeSource: 'SERIAL_HARDWARE',
  freshness: 'LIVE',
  websocketClients: 1,
  mlStatus: 'MODEL_NOT_DEPLOYED',
  bmsStatus: 'NOT_CONFIGURED',
};

function allMeasurements(s: TelemetrySnapshot): Measurement<unknown>[] {
  return [
    s.packVoltage, s.packCurrent, s.power, s.soc, s.imbalanceMv, s.acsCurrent, s.vibrationRmsG, s.loadOn,
    ...s.groupVoltages, ...s.temperatures,
    s.accel.x, s.accel.y, s.accel.z, s.gyro.x, s.gyro.y, s.gyro.z,
    ...s.bms.cellVoltages, s.bms.soc, s.bms.chargeMosOn, s.bms.dischargeMosOn, s.bms.cycleCount,
    s.soh, s.rulCycles,
  ];
}

let controller: TelemetryController | null = null;
let historyResponse: BackendTelemetryPayload[] = [];
let resolveHistory: (() => void) | null = null;

const timeSyncCalls: number[] = [];

type CapacityStart = (notes?: string, manual?: boolean) => Promise<{ ok: boolean; data: unknown; error: string | null }>;

function start(opts: { health?: BackendHealthSnapshot | null; deferHistory?: boolean; capacityStart?: CapacityStart } = {}): TelemetryController {
  controller = startTelemetryController({
    timeSync: async (ms) => {
      timeSyncCalls.push(ms);
      return { offsetMs: 0, offsetApplied: false, syncedAt: new Date(ms).toISOString() };
    },
    capacityApi: {
      list: async () => ({ ok: true, data: { tests: [], running: null }, error: null }),
      start: opts.capacityStart ?? (async () => ({ ok: false, data: null, error: 'not in this test' })),
      stop: async () => ({ ok: false, data: null, error: 'not in this test' }),
      get: async () => ({ ok: false, data: null, error: 'not in this test' }),
    },
    createSocket: (url) => new FakeSocket(url),
    fetchHealth: async () => opts.health ?? null,
    fetchConfig: async () => parseBackendHardwareConfig(BUNDLED_HARDWARE_RAW),
    fetchHistory: () =>
      opts.deferHistory
        ? new Promise((resolve) => {
            resolveHistory = () => resolve(historyResponse);
          })
        : Promise.resolve(historyResponse),
    wsUrl: () => 'ws://pi.test/ws/telemetry',
    httpBase: () => 'http://pi.test',
  });
  return controller;
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(T0);
  FakeSocket.instances = [];
  timeSyncCalls.length = 0;
  historyResponse = [];
  resolveHistory = null;
  safeStateStorage.removeItem(META_STORAGE_KEY);
  useEventStore.getState().clear();
  useCapacityStore.setState({ current: null, history: [], error: null });
  useMetaStore.setState({
    mode: 'DEMO',
    profile: 'LOAD_DISCHARGE',
    scenario: 'NORMAL',
    timeAccel: 1,
    sampleRateMs: 1000,
    isPaused: false,
    hardware: BUNDLED_HARDWARE,
    backendHealth: null,
    backendStatus: null,
    socketStatus: 'IDLE',
    reconnectInMs: null,
  });
});

afterEach(() => {
  controller?.stop();
  controller = null;
  vi.useRealTimers();
});

describe('DEMO mode', () => {
  it('runs the simulator and labels every value SIMULATED', async () => {
    const c = start();
    expect(c.isSimulationRunning()).toBe(true);
    const before = useTelemetryStore.getState().sampleCount;
    await vi.advanceTimersByTimeAsync(5000);
    const st = useTelemetryStore.getState();
    expect(st.sampleCount).toBe(before + 5);
    expect(st.snapshot.provenance).toBe('SIMULATED');
    expect(st.snapshot.packVoltage.provenance).toBe('SIMULATED');
    expect(st.snapshot.packVoltage.source).toContain('Simulator');
    expect(st.snapshot.stale).toBe(false);
    expect(st.history.every((p) => p.provenance === 'SIMULATED')).toBe(true);
    // nothing raises; the rules that need minutes of history or the Pi's health inputs wait
    expect(st.rules.filter((r) => r.state !== 'PASS').map((r) => r.id)).toEqual(['TEMP_RISE', 'SOH_LEVEL', 'IR_RISE', 'VIBRATION']);
    expect(FakeSocket.instances).toHaveLength(0);
  });

  it('Pi link lost: the stream goes stale after 3 s and unavailable after 10 s, then recovers', async () => {
    start();
    await vi.advanceTimersByTimeAsync(2000);
    useMetaStore.getState().setScenario('PI_LINK_LOST');
    const frozenCount = useTelemetryStore.getState().sampleCount;

    await vi.advanceTimersByTimeAsync(4000);
    let st = useTelemetryStore.getState();
    expect(st.sampleCount).toBeLessThanOrEqual(frozenCount + 1);
    expect(st.snapshot.stale).toBe(true);
    expect(st.snapshot.packVoltage.stale).toBe(true);
    expect(st.snapshot.packVoltage.value).not.toBeNull();
    expect(st.snapshot.links.stream).toBe('STALE');

    await vi.advanceTimersByTimeAsync(8000);
    st = useTelemetryStore.getState();
    expect(st.snapshot.provenance).toBe('UNAVAILABLE');
    expect(allMeasurements(st.snapshot).every((m) => m.value === null)).toBe(true);
    expect(st.rules.find((r) => r.id === 'PI_LINK')?.state).toBe('WARNING');

    useMetaStore.getState().setScenario('NORMAL');
    await vi.advanceTimersByTimeAsync(2000);
    st = useTelemetryStore.getState();
    expect(st.snapshot.provenance).toBe('SIMULATED');
    expect(st.snapshot.stale).toBe(false);
  });

  it('BMS link lost: the DALY values go missing (as built that is every pack value) and the BMS data rule fires after 10 s', async () => {
    start();
    await vi.advanceTimersByTimeAsync(2000);
    useMetaStore.getState().setScenario('BMS_LINK_LOST');
    await vi.advanceTimersByTimeAsync(2000);
    let st = useTelemetryStore.getState();
    expect(st.snapshot.bms.cellVoltages.every((c) => c.value === null)).toBe(true);
    expect(st.snapshot.packVoltage.value).toBeNull(); // read from the DALY in this build
    expect(st.snapshot.vibrationRmsG.value).not.toBeNull(); // the MPU6050 keeps reporting
    expect(st.rules.find((r) => r.id === 'BMS_LINK')?.state).toBe('PASS'); // not yet 10 s
    await vi.advanceTimersByTimeAsync(9000);
    st = useTelemetryStore.getState();
    expect(st.rules.find((r) => r.id === 'BMS_LINK')?.state).toBe('WARNING');
    expect(st.snapshot.links.bms).toBe('DOWN');
  });

  it('pausing stops the frames without marking them stale', async () => {
    start();
    await vi.advanceTimersByTimeAsync(2000);
    useMetaStore.getState().setPaused(true);
    const count = useTelemetryStore.getState().sampleCount;
    await vi.advanceTimersByTimeAsync(20000);
    const st = useTelemetryStore.getState();
    expect(st.sampleCount).toBe(count);
    expect(st.snapshot.stale).toBe(false);
    expect(st.snapshot.provenance).toBe('SIMULATED');
  });
});

describe('HARDWARE mode', () => {
  it('with no backend every value is null / UNAVAILABLE and the simulator does not run', async () => {
    const c = start();
    await vi.advanceTimersByTimeAsync(3000);
    useMetaStore.getState().setMode('HARDWARE');
    expect(c.isSimulationRunning()).toBe(false);

    const afterSwitch = useTelemetryStore.getState();
    await vi.advanceTimersByTimeAsync(60000);
    const st = useTelemetryStore.getState();

    expect(st.snapshot.mode).toBe('HARDWARE');
    expect(st.snapshot.provenance).toBe('UNAVAILABLE');
    for (const m of allMeasurements(st.snapshot)) {
      expect(m.value).toBeNull();
      expect(m.provenance).toBe('UNAVAILABLE');
      expect(fmtM(m as Measurement, 'V', 2)).toBe(DASH);
    }
    expect(st.snapshot.unavailableReason).toContain('Backend not connected');
    expect(st.history).toHaveLength(0);
    expect(st.sampleCount).toBe(0);
    expect(st.stats).toEqual({ minVoltage: null, maxVoltage: null, peakCurrentAbs: null, peakPowerAbs: null });
    // nothing moves: a whole minute produced no new snapshot object and no rule change
    expect(st.snapshot).toBe(afterSwitch.snapshot);
    expect(st.rules).toBe(afterSwitch.rules);
    expect(st.rules.some((r) => r.state === 'PASS')).toBe(false);
    expect(c.isSimulationRunning()).toBe(false);
  });

  it('persists the mode in localStorage', () => {
    start();
    useMetaStore.getState().setMode('HARDWARE');
    const stored = JSON.parse(safeStateStorage.getItem(META_STORAGE_KEY) as string);
    expect(stored.state.mode).toBe('HARDWARE');
  });

  it('shows real frames as MEASURED (SoC ESTIMATED) and handles backend_status and diagnostic_alert', async () => {
    useMetaStore.setState({ mode: 'HARDWARE' });
    start({ health: healthUp });
    await vi.advanceTimersByTimeAsync(10);
    const ws = FakeSocket.latest();
    ws.open();
    ws.send('backend_status', { system_id: 'BATTVISION-EDGE-01', active_source: 'SERIAL_HARDWARE', freshness: 'LIVE', ml_status: 'MODEL_NOT_DEPLOYED', bms_status: 'NOT_CONFIGURED' });
    ws.send('telemetry', packet(1, { temperatures: { 'TEMP-01': 30, 'TEMP-02': null, 'TEMP-03': 55, 'TEMP-04': 26 } }));
    ws.send('diagnostic_alert', { rule_id: 'TEMP-HS-001', rule_name: 'Heatsink temperature', outcome: 'TRIGGERED', severity: 'WARNING', source_component: 'TEMP-03', observed_value: '72.0 C', configured_threshold: '> 70 C', explanation: '', data_source: 'SERIAL_HARDWARE' });
    await vi.advanceTimersByTimeAsync(10);

    const st = useTelemetryStore.getState();
    expect(st.snapshot.provenance).toBe('MEASURED');
    expect(st.snapshot.packVoltage).toMatchObject({ value: 13.2, provenance: 'MEASURED' });
    expect(st.snapshot.soc.provenance).toBe('ESTIMATED');
    expect(st.snapshot.temperatures[1].value).toBeNull(); // null stays null
    expect(useMetaStore.getState().backendStatus?.mlStatus).toBe('MODEL_NOT_DEPLOYED');
    expect(useMetaStore.getState().socketStatus).toBe('OPEN');
    expect(useMetaStore.getState().hardware.origin).toBe('BACKEND');
    expect(useEventStore.getState().backendAlerts[0]).toMatchObject({ ruleId: 'TEMP-HS-001', severity: 'WARNING' });
  });

  it('marks data stale 3 s after the last frame and unavailable after 10 s', async () => {
    useMetaStore.setState({ mode: 'HARDWARE' });
    start({ health: healthUp });
    await vi.advanceTimersByTimeAsync(10);
    const ws = FakeSocket.latest();
    ws.open();
    ws.send('telemetry', packet(1));
    await vi.advanceTimersByTimeAsync(2500);
    expect(useTelemetryStore.getState().snapshot.stale).toBe(false);
    await vi.advanceTimersByTimeAsync(1500);
    let st = useTelemetryStore.getState();
    expect(st.snapshot.stale).toBe(true);
    expect(st.snapshot.packVoltage).toMatchObject({ value: 13.2, stale: true });
    await vi.advanceTimersByTimeAsync(7000);
    st = useTelemetryStore.getState();
    expect(st.snapshot.provenance).toBe('UNAVAILABLE');
    expect(st.snapshot.packVoltage.value).toBeNull();
  });

  it('a dropped socket marks the data stale at once and reconnects with backoff 1 s up to 30 s', async () => {
    useMetaStore.setState({ mode: 'HARDWARE' });
    start({ health: healthUp });
    await vi.advanceTimersByTimeAsync(10);
    FakeSocket.latest().open();
    FakeSocket.latest().send('telemetry', packet(1));
    expect(useTelemetryStore.getState().snapshot.stale).toBe(false);

    FakeSocket.latest().drop();
    expect(useTelemetryStore.getState().snapshot.stale).toBe(true); // immediately, before the 3 s window
    expect(useTelemetryStore.getState().snapshot.packVoltage.stale).toBe(true);
    expect(useMetaStore.getState().socketStatus).toBe('RECONNECTING');

    // Each failed attempt doubles the wait: 1, 2, 4, 8, 16, 30, 30 s
    const expectedDelays = [1000, 2000, 4000, 8000, 16000, 30000, 30000];
    for (const delay of expectedDelays) {
      expect(useMetaStore.getState().reconnectInMs).toBe(delay);
      const count = FakeSocket.instances.length;
      await vi.advanceTimersByTimeAsync(delay - 1);
      expect(FakeSocket.instances.length).toBe(count);
      await vi.advanceTimersByTimeAsync(1);
      expect(FakeSocket.instances.length).toBe(count + 1);
      FakeSocket.latest().onerror?.({}); // connection refused
    }

    // With the socket dead for this long, nothing is shown as a value any more.
    expect(useTelemetryStore.getState().snapshot.provenance).toBe('UNAVAILABLE');
    expect(useTelemetryStore.getState().snapshot.packVoltage.value).toBeNull();

    // A successful reconnect resets the backoff and live frames clear the stale flag.
    await vi.advanceTimersByTimeAsync(30000);
    FakeSocket.latest().open();
    FakeSocket.latest().send('telemetry', packet(2));
    const st = useTelemetryStore.getState();
    expect(st.snapshot.stale).toBe(false);
    expect(st.snapshot.provenance).toBe('MEASURED');
    FakeSocket.latest().drop();
    expect(useMetaStore.getState().reconnectInMs).toBe(1000);
  });

  it('ignores a history response that arrives after newer live frames', async () => {
    useMetaStore.setState({ mode: 'HARDWARE' });
    start({ health: healthUp, deferHistory: true });
    await vi.advanceTimersByTimeAsync(10);
    const ws = FakeSocket.latest();
    ws.open();
    await vi.advanceTimersByTimeAsync(1000);
    ws.send('telemetry', packet(10, { pack_voltage: 13.0 }));
    await vi.advanceTimersByTimeAsync(1000);
    ws.send('telemetry', packet(11, { pack_voltage: 13.1 }));
    const live = useTelemetryStore.getState();
    const firstLiveAt = live.history[0].epochMs;

    // The slow history response: two older stored rows and one that overlaps the live window.
    historyResponse = [
      packet(1, { pack_voltage: 12.0, timestamp: new Date(firstLiveAt - 20000).toISOString() }),
      packet(2, { pack_voltage: 12.1, timestamp: new Date(firstLiveAt - 10000).toISOString() }),
      packet(99, { pack_voltage: 9.9, timestamp: new Date(firstLiveAt + 500).toISOString() }),
    ];
    resolveHistory?.();
    await vi.advanceTimersByTimeAsync(10);

    const st = useTelemetryStore.getState();
    expect(st.snapshot).toBe(live.snapshot); // the live snapshot is untouched
    expect(st.snapshot.packVoltage.value).toBe(13.1);
    expect(st.history.map((p) => p.packVoltage)).toEqual([12.0, 12.1, 13.0, 13.1]); // older rows only, in order
    expect(st.history[st.history.length - 1].packVoltage).toBe(13.1);
  });

  it('does not show the backend\'s replayed last packet as live when the backend says it is STALE', async () => {
    useMetaStore.setState({ mode: 'HARDWARE' });
    start({ health: healthUp });
    await vi.advanceTimersByTimeAsync(10);
    const ws = FakeSocket.latest();
    ws.open();
    ws.send('backend_status', { system_id: 'X', active_source: 'SERIAL_HARDWARE', freshness: 'STALE', ml_status: 'MODEL_NOT_DEPLOYED', bms_status: 'NOT_CONFIGURED' });
    ws.send('telemetry', packet(5)); // replay of an old stored packet
    let st = useTelemetryStore.getState();
    expect(st.snapshot.provenance).toBe('UNAVAILABLE');
    expect(st.snapshot.unavailableReason).toContain('no telemetry frames');
    ws.send('telemetry', packet(6)); // a real new frame
    st = useTelemetryStore.getState();
    expect(st.snapshot.provenance).toBe('MEASURED');
  });

  it('switching back to DEMO closes the socket and restarts the simulator', async () => {
    useMetaStore.setState({ mode: 'HARDWARE' });
    const c = start({ health: healthUp });
    await vi.advanceTimersByTimeAsync(10);
    const ws = FakeSocket.latest();
    ws.open();
    useMetaStore.getState().setMode('DEMO');
    expect(ws.closed).toBe(true);
    expect(c.isSimulationRunning()).toBe(true);
    expect(useTelemetryStore.getState().snapshot.provenance).toBe('SIMULATED');
    expect(useMetaStore.getState().hardware.origin).toBe('BUNDLED');
  });
});

describe('backend link, time sync and capacity tests', () => {
  it('syncs the Pi clock on connect and stores link_status', async () => {
    useMetaStore.setState({ mode: 'HARDWARE' });
    start({ health: healthUp });
    await vi.advanceTimersByTimeAsync(10);
    FakeSocket.latest().open();
    await vi.advanceTimersByTimeAsync(10);
    expect(timeSyncCalls).toEqual([Date.now() - 10]);
    expect(useMetaStore.getState().timeSync?.offsetApplied).toBe(false);
    FakeSocket.latest().send('link_status', { esp32_link: 'NO_DATA', transport: 'SERIAL', last_frame_age_s: 12.5, frames_per_s: 0, bad_frames: 3, pi_link_lost: true });
    expect(useMetaStore.getState().backendLink).toMatchObject({ esp32Link: 'NO_DATA', transport: 'SERIAL', badFrames: 3, piLinkLost: true });
  });

  it('mirrors backend capacity_test messages', async () => {
    useMetaStore.setState({ mode: 'HARDWARE' });
    start({ health: healthUp });
    await vi.advanceTimersByTimeAsync(10);
    FakeSocket.latest().open();
    FakeSocket.latest().send('capacity_test', { test_id: 'CAP-9', status: 'RUNNING', started_at: new Date().toISOString(), ah_integrated: 1.2, data_source: 'SERIAL_HARDWARE' });
    expect(useCapacityStore.getState().current).toMatchObject({ testId: 'CAP-9', status: 'RUNNING', provenance: 'MEASURED' });
    FakeSocket.latest().send('capacity_test', { test_id: 'CAP-9', status: 'ABORTED', started_at: new Date().toISOString(), stop_reason: 'Link lost', data_source: 'SERIAL_HARDWARE' });
    expect(useCapacityStore.getState().history[0]).toMatchObject({ testId: 'CAP-9', status: 'ABORTED' });
  });

  it('starts a MANUAL test on the real pack when the build has no load switching (no LOAD ON)', async () => {
    useMetaStore.setState({ mode: 'HARDWARE' });
    const calls: [string | undefined, boolean | undefined][] = [];
    start({
      health: healthUp,
      capacityStart: async (notes, manual) => {
        calls.push([notes, manual]);
        return { ok: true, data: { test_id: 'CAP-M', status: 'RUNNING', started_at: new Date().toISOString(), kind: 'MANUAL', load_commanded: false, data_source: 'SERIAL_HARDWARE' }, error: null };
      },
    });
    await vi.advanceTimersByTimeAsync(10);
    expect(BUNDLED_HARDWARE.loadBank.fitted).toBe(false);
    await useCapacityStore.getState().start();
    expect(calls).toEqual([['', true]]);
    expect(useCapacityStore.getState().current).toMatchObject({ testId: 'CAP-M', status: 'RUNNING', loadCommanded: false });
  });

  it('runs a DEMO capacity test on the simulator: load on, then aborted when the Pi link is lost', async () => {
    start();
    await vi.advanceTimersByTimeAsync(2000);
    await useCapacityStore.getState().start('viva demo');
    expect(useMetaStore.getState().profile).toBe('LOAD_DISCHARGE');
    expect(useCapacityStore.getState().current?.status).toBe('RUNNING');
    await vi.advanceTimersByTimeAsync(5000);
    expect(useCapacityStore.getState().current!.ahIntegrated).toBeGreaterThan(0);
    useMetaStore.getState().setScenario('PI_LINK_LOST');
    await vi.advanceTimersByTimeAsync(12000);
    const ended = useCapacityStore.getState().history[0];
    expect(ended.status).toBe('ABORTED');
    expect(ended.stopReason).toMatch(/Link lost/);
    expect(useMetaStore.getState().profile).toBe('BENCH_IDLE'); // load off
  });

  it('runs a full DEMO capacity test end to end: fill, x20, cut-off, SoH, acceleration restored', async () => {
    useMetaStore.setState({ profile: 'BENCH_IDLE', timeAccel: 10 });
    start();
    await vi.advanceTimersByTimeAsync(2000);
    expect(useCapacityStore.getState().primeFull()).toBe(true);
    await vi.advanceTimersByTimeAsync(2000);
    expect(useTelemetryStore.getState().snapshot.soc.value).toBeGreaterThanOrEqual(99.9);
    await useCapacityStore.getState().start();
    expect(useMetaStore.getState().timeAccel).toBe(20);
    expect(useCapacityStore.getState().current?.timeAcceleration).toBe(20);
    // Allow enough simulated time to discharge the 18 Ah pack.
    for (let k = 0; k < 90 && useCapacityStore.getState().current?.status === 'RUNNING'; k++) {
      await vi.advanceTimersByTimeAsync(10_000);
    }
    const done = useCapacityStore.getState().history[0];
    expect(done.status).toBe('COMPLETED');
    expect(done.stopReason).toMatch(/Cut-off/);
    expect(done.ahIntegrated).toBeGreaterThan(17);
    expect(done.ahIntegrated).toBeLessThan(19);
    expect(done.sohPct).toBeCloseTo((done.ahIntegrated / 18) * 100, 6);
    expect(done.startSocPct).toBeGreaterThanOrEqual(99.9);
    expect(done.curve.length).toBeGreaterThan(300);
    expect(done.curve[done.curve.length - 1].v).toBeLessThanOrEqual(10.0);
    expect(useMetaStore.getState().timeAccel).toBe(10); // back to what it was
    expect(useMetaStore.getState().profile).toBe('BENCH_IDLE'); // load off
  }, 20_000); // simulates hours of discharge step by step: allow more than the default 5 s on a busy machine

  it('a DEMO test that does not start full gives no SoH', async () => {
    start();
    await vi.advanceTimersByTimeAsync(2000);
    await useCapacityStore.getState().start(); // the simulator starts at ~78 %
    for (let k = 0; k < 90 && useCapacityStore.getState().current?.status === 'RUNNING'; k++) {
      await vi.advanceTimersByTimeAsync(10_000);
    }
    const done = useCapacityStore.getState().history[0];
    expect(done.status).toBe('COMPLETED');
    expect(done.sohPct).toBeNull();
    expect(done.stopReason).toMatch(/not the full capacity/);
  });

  it('DEMO operator stop aborts and a second start while running is refused', async () => {
    start();
    await vi.advanceTimersByTimeAsync(2000);
    await useCapacityStore.getState().start();
    await useCapacityStore.getState().start();
    expect(useCapacityStore.getState().error).toMatch(/already running/);
    await useCapacityStore.getState().stop();
    expect(useCapacityStore.getState().history[0]).toMatchObject({ status: 'ABORTED', stopReason: 'Stopped by operator' });
  });
});

describe('TelemetrySocket', () => {
  it('backoff sequence is 1, 2, 4, 8, 16, 30, 30 seconds', () => {
    expect([1, 2, 3, 4, 5, 6, 7, 20].map((n) => reconnectDelayMs(n))).toEqual([1000, 2000, 4000, 8000, 16000, 30000, 30000, 30000]);
  });

  it('onerror followed by onclose schedules only one reconnect, and stop() cancels it', async () => {
    const statuses: string[] = [];
    const socket = new TelemetrySocket('ws://x', { onStatus: (s) => statuses.push(s) }, { createSocket: (u) => new FakeSocket(u) });
    socket.start();
    const first = FakeSocket.latest();
    first.onerror?.({});
    first.onclose?.({}); // handlers were detached: must be a no-op
    await vi.advanceTimersByTimeAsync(1000);
    expect(FakeSocket.instances).toHaveLength(2);
    FakeSocket.latest().drop();
    socket.stop();
    await vi.advanceTimersByTimeAsync(60000);
    expect(FakeSocket.instances).toHaveLength(2);
    expect(statuses[statuses.length - 1]).toBe('STOPPED');
  });

  it('ignores malformed frames and unknown events', () => {
    const seen: unknown[] = [];
    const socket = new TelemetrySocket('ws://x', { onTelemetry: (d) => seen.push(d) }, { createSocket: (u) => new FakeSocket(u) });
    socket.start();
    const ws = FakeSocket.latest();
    ws.open();
    ws.onmessage?.({ data: '{not json' });
    ws.onmessage?.({ data: JSON.stringify({ event: 'pong', data: {} }) });
    ws.onmessage?.({ data: 42 });
    ws.send('telemetry', { sequence: 1 });
    expect(seen).toEqual([{ sequence: 1 }]);
    socket.stop();
  });
});
