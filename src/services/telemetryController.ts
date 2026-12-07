/**
 * Runs the data layer outside React:
 *
 *   DEMO      the simulator ticks on an interval; values are SIMULATED.
 *   HARDWARE  the simulator interval does not exist. A WebSocket to the Pi backend feeds
 *             real frames; with no backend or a dead socket every value is null.
 *
 * A watchdog marks data stale after the stale window (3 s) and unavailable once the link
 * is considered lost (10 s). Timers, clock, socket and fetchers are injectable for tests.
 */
import { BUNDLED_HARDWARE } from '../config/hardware';
import { DEMO_SCENARIOS, SIMULATION_PROFILES } from '../config/systemConfig';
import { createInitialSimState, SimState, stepSimulation } from '../sim/simulationEngine';
import { useEventStore } from '../stores/eventStore';
import { getHardwareConfig, MetaState, useMetaStore } from '../stores/metaStore';
import { useTelemetryStore } from '../stores/telemetryStore';
import type { LinkStates } from '../types/measurement';
import type { TimeAcceleration } from '../types/telemetry';
import { parseBackendRules } from '../rules/ruleEngine';
import { useCapacityStore } from '../stores/capacityStore';
import {
  backendCapacityApi,
  BackendHealthSnapshot,
  BackendTelemetryPayload,
  fetchBackendHardwareConfig,
  fetchBackendHealth,
  fetchBackendHistory,
  getBackendHttpBase,
  getBackendWsUrl,
  parseBackendStatus,
  parseDiagnosticAlert,
  parseLinkStatus,
  parseTelemetryPayload,
  postTimeSync,
  snapshotFromBackendPacket,
  TimeSyncResult,
} from './backendApiService';
import { CapacityTestRefused, CapacityTestRecord, DEMO_TEST_ACCEL, DemoCapacityRun, parseBackendCapacityTest } from './capacityTest';
import { snapshotFromSimFrame, toHistoryPoint } from './snapshotBuilders';
import { SocketLike, TelemetrySocket } from './telemetrySocket';
import type { HardwareConfig } from '../config/hardware';

export const WATCHDOG_INTERVAL_MS = 500;
export const HEALTH_POLL_INTERVAL_MS = 5000;
const SEED_HISTORY_POINTS = 60;
const MAX_SIM_STEP_SEC = 10;

export interface ControllerDeps {
  now: () => number;
  setIntervalFn: (fn: () => void, ms: number) => unknown;
  clearIntervalFn: (handle: unknown) => void;
  setTimeoutFn: (fn: () => void, ms: number) => unknown;
  clearTimeoutFn: (handle: unknown) => void;
  createSocket?: (url: string) => SocketLike;
  fetchHealth: () => Promise<BackendHealthSnapshot | null>;
  fetchHistory: (limit: number) => Promise<BackendTelemetryPayload[]>;
  fetchConfig: () => Promise<HardwareConfig | null>;
  wsUrl: () => string;
  httpBase: () => string;
  timeSync: (clientEpochMs: number) => Promise<TimeSyncResult | null>;
  capacityApi: typeof backendCapacityApi;
}

const defaultDeps: ControllerDeps = {
  now: () => Date.now(),
  setIntervalFn: (fn, ms) => setInterval(fn, ms),
  clearIntervalFn: (h) => clearInterval(h as ReturnType<typeof setInterval>),
  setTimeoutFn: (fn, ms) => setTimeout(fn, ms),
  clearTimeoutFn: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
  fetchHealth: fetchBackendHealth,
  fetchHistory: fetchBackendHistory,
  fetchConfig: fetchBackendHardwareConfig,
  wsUrl: getBackendWsUrl,
  httpBase: getBackendHttpBase,
  timeSync: postTimeSync,
  capacityApi: backendCapacityApi,
};

export interface TelemetryController {
  stop: () => void;
  /** True while the simulator interval exists (DEMO mode only). */
  isSimulationRunning: () => boolean;
}

export function startTelemetryController(overrides: Partial<ControllerDeps> = {}): TelemetryController {
  const deps: ControllerDeps = { ...defaultDeps, ...overrides };
  const meta = useMetaStore;
  const telemetry = useTelemetryStore;
  const events = useEventStore;

  let simState: SimState | null = null;
  let simTimer: unknown = null;
  let lastSimTickMs = 0;
  let watchdogTimer: unknown = null;
  let healthTimer: unknown = null;
  let socket: TelemetrySocket | null = null;
  let dropNextReplay = false;
  let stopped = false;
  /** DEMO capacity test running on the simulator, if any. */
  let demoRun: DemoCapacityRun | null = null;
  /** Time acceleration before a DEMO test switched to ×20; restored when it ends. */
  let accelBeforeTest: TimeAcceleration | null = null;
  const capacity = useCapacityStore;
  /** Guards async results (history, config) against a mode switch or reconnect in between. */
  let streamEpoch = 0;

  /* ------------------------------ DEMO ------------------------------ */

  /** Development only: how far __bvSimFastForward has moved the simulated clock ahead. */
  let devClockOffsetMs = 0;

  const simTick = (): void => {
    const m = meta.getState();
    if (!simState || m.mode !== 'DEMO' || m.isPaused) return;
    const now = deps.now() + devClockOffsetMs;
    const dtSec = Math.min(MAX_SIM_STEP_SEC, Math.max(0, (now - lastSimTickMs) / 1000));
    lastSimTickMs = now;
    const hw = getHardwareConfig();
    const { state, frame } = stepSimulation(
      simState,
      { profile: m.profile, scenario: m.scenario, dtSec, timeAccel: m.timeAccel, atMs: now },
      hw
    );
    simState = state;
    if (!frame.delivered) return; // Pi link lost: the dashboard receives nothing
    const snapshot = snapshotFromSimFrame(frame, hw, {
      profile: m.profile,
      scenario: m.scenario,
      prevBmsLastFrameAt: telemetry.getState().snapshot.bms.lastFrameAt,
      bmsLinkLostMs: hw.timeouts.bmsLinkLostMs,
    });
    telemetry.getState().ingestFrame(snapshot, now);
    if (demoRun) {
      const record = demoRun.onSnapshot(snapshot, telemetry.getState().rules);
      if (demoRun.running) capacity.getState().setCurrent(record);
      else finishDemoRun(record);
    }
  };

  /* ------------------------------------------------------ capacity tests */

  function finishDemoRun(record: CapacityTestRecord): void {
    demoRun = null;
    capacity.getState().addFinished(record);
    if (accelBeforeTest !== null) {
      if (meta.getState().timeAccel === DEMO_TEST_ACCEL) meta.getState().setTimeAccel(accelBeforeTest);
      accelBeforeTest = null;
    }
    // "LOAD OFF": back to electronics-only draw
    if (meta.getState().mode === 'DEMO' && meta.getState().profile === 'LOAD_DISCHARGE') {
      meta.getState().setProfile('BENCH_IDLE');
    }
    events.getState().logEvent(
      record.status === 'COMPLETED' ? 'CAP-200' : 'CAP-499',
      'CAPACITY TEST',
      `${record.testId} ${record.status}: ${record.stopReason ?? ''} (${record.ahIntegrated.toFixed(2)} Ah)`,
      record.status === 'COMPLETED' ? 'NOMINAL' : 'WARNING',
      record.provenance
    );
  }

  const applyBackendCapacity = (data: unknown): void => {
    const record = parseBackendCapacityTest(data);
    if (!record) return;
    if (record.status === 'RUNNING') capacity.getState().setCurrent(record);
    else capacity.getState().addFinished(record);
  };

  const loadBackendCapacityTests = async (): Promise<void> => {
    const epoch = streamEpoch;
    const res = await deps.capacityApi.list();
    if (stopped || epoch !== streamEpoch || !res.ok || !res.data || typeof res.data !== 'object') return;
    const body = res.data as { tests?: unknown[]; running?: unknown };
    capacity
      .getState()
      .setHistory((body.tests ?? []).map(parseBackendCapacityTest).filter((r): r is CapacityTestRecord => r !== null));
    const running = parseBackendCapacityTest(body.running);
    capacity.getState().setCurrent(running);
  };

  const capacityHandlers = {
    start: async (notes = ''): Promise<void> => {
      const m = meta.getState();
      if (m.mode === 'DEMO') {
        if (demoRun) {
          capacity.getState().setError(`Capacity test ${demoRun.current.testId} is already running.`);
          return;
        }
        try {
          const t = telemetry.getState();
          demoRun = new DemoCapacityRun(getHardwareConfig(), t.snapshot, t.rules, deps.now(), undefined, DEMO_TEST_ACCEL);
        } catch (err) {
          capacity.getState().setError(err instanceof CapacityTestRefused ? err.message : 'Could not start the test.');
          return;
        }
        if (m.isPaused) m.setPaused(false);
        accelBeforeTest = m.timeAccel;
        m.setTimeAccel(DEMO_TEST_ACCEL); // a full discharge in about 7 minutes
        m.setProfile('LOAD_DISCHARGE'); // "LOAD ON"
        capacity.getState().setCurrent(demoRun.current);
        events.getState().logEvent('CAP-100', 'CAPACITY TEST', `${demoRun.current.testId} started on the simulator${notes ? `: ${notes}` : ''}.`, 'INFO', 'SIMULATED');
        return;
      }
      // No load switching in this build: a MANUAL test (no LOAD ON; the operator connects the load).
      const res = await deps.capacityApi.start(notes, !getHardwareConfig().loadBank.fitted);
      if (!res.ok) {
        capacity.getState().setError(res.error);
        return;
      }
      applyBackendCapacity(res.data);
    },
    stop: async (): Promise<void> => {
      if (demoRun) {
        finishDemoRun(demoRun.abort('Stopped by operator', deps.now()));
        return;
      }
      const current = capacity.getState().current;
      if (!current || current.status !== 'RUNNING') return;
      const res = await deps.capacityApi.stop(current.testId);
      if (!res.ok) capacity.getState().setError(res.error);
      else applyBackendCapacity(res.data);
    },
    /** DEMO only: put the simulated pack at 100 % and at rest, as after a full charge. */
    primeFull: (): boolean => {
      if (meta.getState().mode !== 'DEMO' || !simState || demoRun) return false;
      simState = { ...simState, socPct: 100, chargeComplete: true, dischargeCutoff: false, relaxV: 0.02 };
      if (meta.getState().profile !== 'BENCH_IDLE') meta.getState().setProfile('BENCH_IDLE');
      events.getState().logEvent('SIM-210', 'SIMULATOR', 'Simulated pack set to full (100 %, at rest) for a capacity test.', 'INFO', 'SIMULATED');
      return true;
    },
  };
  capacity.getState().setHandlers(capacityHandlers);

  // Development only: run the DEMO simulator `seconds` ahead in 1 s steps, for checking long
  // flows (a capacity test) in a background tab where the browser throttles timers to about
  // one tick a minute. Frames get timestamps a little in the future. Not in production builds.
  if (import.meta.env.DEV && typeof window !== 'undefined') {
    (window as unknown as { __bvTicks?: () => number }).__bvTicks = () => telemetry.getState().sampleCount;
    (window as unknown as { __bvSimFastForward?: (seconds: number) => void }).__bvSimFastForward = (seconds) => {
      for (let i = 0; i < seconds && simState; i++) {
        lastSimTickMs = deps.now() + devClockOffsetMs;
        devClockOffsetMs += 1000;
        simTick();
      }
    };
  }

  const stopSim = (): void => {
    if (simTimer !== null) {
      deps.clearIntervalFn(simTimer);
      simTimer = null;
    }
    simState = null;
  };

  const startSimInterval = (): void => {
    if (simTimer !== null) deps.clearIntervalFn(simTimer);
    simTimer = deps.setIntervalFn(simTick, meta.getState().sampleRateMs);
  };

  const enterDemo = (): void => {
    stopHardware();
    if (demoRun) finishDemoRun(demoRun.abort('Simulator restarted', deps.now()));
    capacity.getState().setCurrent(null);
    capacity.getState().setHistory([]);
    streamEpoch += 1;
    const m = meta.getState();
    if (m.hardware.origin !== 'BUNDLED') m.setHardware(BUNDLED_HARDWARE);
    const hw = getHardwareConfig();
    const now = deps.now();

    // Seed one minute of simulated history so charts are not empty on first paint.
    let state = createInitialSimState(hw, m.profile);
    const store = telemetry.getState();
    let first = true;
    for (let i = SEED_HISTORY_POINTS; i >= 0; i--) {
      const atMs = now - i * 1000;
      const stepped = stepSimulation(
        state,
        { profile: m.profile, scenario: 'NORMAL', dtSec: 1, timeAccel: 1, atMs },
        hw
      );
      state = stepped.state;
      const snapshot = snapshotFromSimFrame(stepped.frame, hw, {
        profile: m.profile,
        scenario: 'NORMAL',
        prevBmsLastFrameAt: null,
        bmsLinkLostMs: hw.timeouts.bmsLinkLostMs,
      });
      if (first) {
        store.resetSession(snapshot, atMs);
        first = false;
      }
      telemetry.getState().ingestFrame(snapshot, atMs);
    }
    simState = state;
    lastSimTickMs = now;
    meta.getState().setSessionStartMs(now - SEED_HISTORY_POINTS * 1000);
    startSimInterval();
    events.getState().logEvent(
      'SIM-100',
      'SIMULATOR',
      `Simulator started for ${hw.pack.id} (${SIMULATION_PROFILES[m.profile].label}).`,
      'NOMINAL',
      'SIMULATED'
    );
  };

  /* ---------------------------- HARDWARE ---------------------------- */

  const hardwareLinks = (): LinkStates => ({
    backend: meta.getState().backendHealth?.reachable ? 'UP' : 'DOWN',
    stream: 'DOWN',
    bms: 'DOWN',
  });

  const hardwareUnavailableReason = (): string => {
    const m = meta.getState();
    if (m.socketStatus === 'OPEN') {
      return 'Backend connected, but no telemetry frames are arriving from the ESP32.';
    }
    return `Backend not connected (${deps.httpBase()}). No hardware data.`;
  };

  const showHardwareUnavailable = (): void => {
    telemetry
      .getState()
      .setUnavailable('HARDWARE', hardwareUnavailableReason(), hardwareLinks(), deps.now());
  };

  const pollHealth = async (): Promise<void> => {
    const epoch = streamEpoch;
    const health = await deps.fetchHealth();
    if (stopped || epoch !== streamEpoch || meta.getState().mode !== 'HARDWARE') return;
    const wasReachable = Boolean(meta.getState().backendHealth?.reachable);
    meta.getState().setBackendHealth(health);
    const reachable = Boolean(health?.reachable);
    if (reachable && (!wasReachable || meta.getState().hardware.origin !== 'BACKEND')) {
      const cfg = await deps.fetchConfig();
      if (!stopped && epoch === streamEpoch && cfg) meta.getState().setHardware(cfg);
    }
    if (!reachable && meta.getState().hardware.origin !== 'BUNDLED') {
      meta.getState().setHardware(BUNDLED_HARDWARE);
    }
    if (telemetry.getState().snapshot.provenance === 'UNAVAILABLE') showHardwareUnavailable();
  };

  const loadStoredHistory = async (): Promise<void> => {
    const epoch = streamEpoch;
    const records = await deps.fetchHistory(600);
    if (stopped || epoch !== streamEpoch || meta.getState().mode !== 'HARDWARE' || !records.length) return;
    const hw = getHardwareConfig();
    const now = deps.now();
    const points = records.map((r) => {
      const snap = snapshotFromBackendPacket(r, hw, { receivedAt: now, prevBmsLastFrameAt: null });
      return toHistoryPoint(snap, hw, snap.at ?? now);
    });
    telemetry.getState().mergeHistory(points);
  };

  const startHardware = (): void => {
    showHardwareUnavailable();
    void pollHealth();
    healthTimer = deps.setIntervalFn(() => void pollHealth(), HEALTH_POLL_INTERVAL_MS);

    socket = new TelemetrySocket(
      deps.wsUrl(),
      {
        onStatus: (status, info) => {
          const previous = meta.getState().socketStatus;
          meta.getState().setSocketStatus(status, info.nextDelayMs);
          if (status === 'OPEN') {
            streamEpoch += 1;
            dropNextReplay = false;
            telemetry.getState().beginStream();
            void loadStoredHistory();
            void pollHealth();
            void loadBackendCapacityTests();
            void deps.timeSync(deps.now()).then((sync) => {
              if (!stopped && sync) meta.getState().setTimeSync(sync);
            });
            if (telemetry.getState().snapshot.provenance === 'UNAVAILABLE') showHardwareUnavailable();
            events.getState().logEvent('HW-200', 'BACKEND', 'Telemetry WebSocket connected.', 'NOMINAL');
          } else {
            // No socket, no authority: the backend's last results are not current any more.
            telemetry.getState().setBackendRules(null);
          }
          if (status === 'RECONNECTING' && previous === 'OPEN') {
            // The socket dropped: the last values stay on screen but are flagged stale at once.
            telemetry.getState().markStale(deps.now());
            events.getState().logEvent('HW-503', 'BACKEND', 'Telemetry WebSocket lost. Reconnecting.', 'WARNING');
          }
        },
        onBackendStatus: (data) => {
          const status = parseBackendStatus(data);
          if (!status) return;
          meta.getState().setBackendStatus(status);
          const link = parseLinkStatus((data as { link?: unknown } | null)?.link, deps.now());
          if (link) meta.getState().setBackendLink(link);
          // The backend replays its last stored packet right after this message. When it
          // says that packet is not LIVE, the replay is old data and must not be shown as live.
          dropNextReplay = status.freshness === 'STALE';
        },
        onTelemetry: (data) => {
          const payload = parseTelemetryPayload(data);
          if (!payload) return;
          if (dropNextReplay) {
            dropNextReplay = false;
            return;
          }
          const now = deps.now();
          // The backend is the rule authority in HARDWARE: its results arrive with the packet.
          const rules = parseBackendRules((data as { rules?: unknown } | null)?.rules);
          if (rules) telemetry.getState().setBackendRules(rules);
          telemetry.getState().ingestFrame(
            snapshotFromBackendPacket(payload, getHardwareConfig(), {
              receivedAt: now,
              prevBmsLastFrameAt: telemetry.getState().snapshot.bms.lastFrameAt,
            }),
            now
          );
        },
        onLinkStatus: (data) => {
          const link = parseLinkStatus(data, deps.now());
          if (link) meta.getState().setBackendLink(link);
        },
        onCapacityTest: applyBackendCapacity,
        // Every 2 s: the full rule set re-evaluated on the Pi (link ages change without packets).
        onAlertRules: (data) => {
          const rules = parseBackendRules((data as { rules?: unknown } | null)?.rules);
          if (rules) telemetry.getState().setBackendRules(rules);
        },
        onDiagnosticAlert: (data) => {
          const alert = parseDiagnosticAlert(data, deps.now());
          if (!alert) return;
          events.getState().addBackendAlert(alert);
          events.getState().logEvent(
            alert.ruleId,
            alert.sourceComponent || 'BACKEND',
            `${alert.ruleName}: ${alert.observedValue} (${alert.configuredThreshold})`,
            alert.severity === 'CRITICAL' ? 'ALERT' : 'WARNING'
          );
        },
      },
      {
        createSocket: deps.createSocket,
        setTimeoutFn: deps.setTimeoutFn,
        clearTimeoutFn: deps.clearTimeoutFn,
      }
    );
    socket.start();
  };

  function stopHardware(): void {
    if (healthTimer !== null) {
      deps.clearIntervalFn(healthTimer);
      healthTimer = null;
    }
    if (socket) {
      socket.stop();
      socket = null;
    }
    dropNextReplay = false;
    meta.getState().setBackendLink(null);
  }

  const enterHardware = (): void => {
    if (demoRun) finishDemoRun(demoRun.abort('Switched to HARDWARE mode', deps.now()));
    capacity.getState().setCurrent(null);
    capacity.getState().setHistory([]);
    stopSim(); // the simulator interval must not exist in HARDWARE mode
    streamEpoch += 1;
    const m = meta.getState();
    if (m.scenario !== 'NORMAL') m.setScenario('NORMAL');
    const now = deps.now();
    telemetry.getState().resetSession(telemetry.getState().snapshot, now);
    m.setSessionStartMs(now);
    startHardware();
    showHardwareUnavailable();
    events.getState().logEvent(
      'HW-100',
      'MODE',
      'HARDWARE mode: showing backend data only. Values are unavailable until frames arrive.',
      'INFO'
    );
  };

  /* ---------------------------- watchdog ---------------------------- */

  const watchdog = (): void => {
    const m = meta.getState();
    if (m.mode === 'DEMO' && m.isPaused) return;
    // DEMO frames carry the simulator's clock; the dev fast-forward moves it ahead of the wall
    // clock (0 in production), and the re-evaluation must use the same clock as the frames.
    const now = m.mode === 'DEMO' ? deps.now() + devClockOffsetMs : deps.now();
    const hw = getHardwareConfig();
    const snap = telemetry.getState().snapshot;
    if (snap.receivedAt !== null) {
      const age = now - snap.receivedAt;
      if (age > hw.timeouts.piLinkLostMs) {
        const seconds = Math.round(hw.timeouts.piLinkLostMs / 1000);
        if (m.mode === 'HARDWARE') {
          telemetry
            .getState()
            .setUnavailable('HARDWARE', `No telemetry frame for more than ${seconds} s (Pi link lost).`, hardwareLinks(), now);
        } else {
          if (demoRun) {
            finishDemoRun(demoRun.abort(`Link lost: no telemetry for more than ${seconds} s`, now));
          }
          telemetry
            .getState()
            .setUnavailable(
              'DEMO',
              `Simulated Pi link lost: no frame for more than ${seconds} s.`,
              { backend: 'NOT_APPLICABLE', stream: 'DOWN', bms: 'DOWN' },
              now
            );
        }
      } else if (age > hw.timeouts.streamStaleMs && !snap.stale) {
        telemetry.getState().markStale(now);
      }
    }
    telemetry.getState().refreshRules(now);
  };

  /* ------------------------- store reactions ------------------------- */

  const onMetaChange = (state: MetaState, prev: MetaState): void => {
    if (stopped) return;
    if (state.mode !== prev.mode) {
      if (state.mode === 'DEMO') enterDemo();
      else enterHardware();
      return;
    }
    if (state.mode !== 'DEMO') return;
    if (state.demoRestartNonce !== prev.demoRestartNonce) {
      enterDemo();
      return;
    }
    if (state.sampleRateMs !== prev.sampleRateMs && simState) startSimInterval();
    if (state.isPaused !== prev.isPaused) {
      if (!state.isPaused) lastSimTickMs = deps.now(); // no jump after a pause
      events.getState().logEvent(
        state.isPaused ? 'SIM-301' : 'SIM-302',
        'SIMULATOR',
        state.isPaused ? 'Simulator paused.' : 'Simulator resumed.',
        'INFO',
        'SIMULATED'
      );
    }
    if (state.profile !== prev.profile) {
      events.getState().logEvent('SIM-204', 'SIMULATOR', `Profile: ${SIMULATION_PROFILES[state.profile].label}.`, 'INFO', 'SIMULATED');
    }
    if (state.scenario !== prev.scenario) {
      const sc = DEMO_SCENARIOS[state.scenario];
      events.getState().logEvent(
        'SCN-001',
        'DEMO SCENARIO',
        `Scenario: ${sc.label}. ${sc.description}`,
        sc.severityTag === 'CRITICAL' ? 'ALERT' : sc.severityTag === 'WARNING' ? 'WARNING' : 'NOMINAL',
        'SIMULATED'
      );
    }
    if (state.timeAccel !== prev.timeAccel) {
      events.getState().logEvent('SIM-205', 'SIMULATOR', `Time acceleration ×${state.timeAccel}.`, 'INFO', 'SIMULATED');
    }
  };

  const unsubscribe = meta.subscribe(onMetaChange);
  watchdogTimer = deps.setIntervalFn(watchdog, WATCHDOG_INTERVAL_MS);
  if (meta.getState().mode === 'DEMO') enterDemo();
  else enterHardware();

  return {
    stop: () => {
      stopped = true;
      capacity.getState().setHandlers(null);
      unsubscribe();
      stopSim();
      stopHardware();
      if (watchdogTimer !== null) {
        deps.clearIntervalFn(watchdogTimer);
        watchdogTimer = null;
      }
    },
    isSimulationRunning: () => simTimer !== null,
  };
}
