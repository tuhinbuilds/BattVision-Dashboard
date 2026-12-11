/**
 * The signal path as data: every node's real status, last-seen age and one key metric, and
 * every link's state. Pure, so the System page and the tests read the same facts.
 *
 * HARDWARE: Sensors -> ESP32-S3 -> USB serial -> Raspberry Pi 4 -> Database -> Model -> Dashboard,
 *           plus DALY BMS -> ESP32-S3.
 * DEMO:     the sensors, the DALY and the ESP32 are simulated in this browser, so the frames
 *           take a short cut straight to the dashboard; the Pi side is not in the path.
 */
import type { HardwareConfig } from '../config/hardware';
import type { ModelInfo } from '../health/model';
import { sensorLines } from '../live/status';
import { fmt, isValidNumber } from '../lib/format';
import type { BackendHealthSnapshot, BackendLinkStatus, PiSystemInfo } from '../services/backendApiService';
import type { SocketStatus } from '../services/telemetrySocket';
import type { TelemetrySnapshot } from '../types/measurement';
import type { DataSourceMode } from '../types/telemetry';

export type NodeId = 'sensors' | 'daly' | 'esp32' | 'usb' | 'pi' | 'db' | 'model' | 'dashboard';
/** ok = working · stale = late or partial · down = broken · off = not in the path · sim = simulated · unknown */
export type PathState = 'ok' | 'stale' | 'down' | 'off' | 'sim' | 'unknown';

export interface PathNode {
  id: NodeId;
  title: string;
  state: PathState;
  status: string;
  metric: string;
  /** Seconds since this node was last heard from, or null when unknown / not applicable. */
  ageS: number | null;
}

export interface PathLink {
  from: NodeId;
  to: NodeId;
  state: PathState;
}

export interface SignalPath {
  nodes: Record<NodeId, PathNode>;
  /** The chain the frames travel, in order (DEMO: the short cut). */
  chain: NodeId[];
  links: PathLink[];
  /** DALY -> ESP32 */
  bmsLink: PathLink;
}

export interface SignalInput {
  mode: DataSourceMode;
  hw: HardwareConfig;
  snapshot: TelemetrySnapshot;
  nowMs: number;
  framesPerS: number | null;
  socketStatus: SocketStatus;
  backendHealth: BackendHealthSnapshot | null;
  backendLink: BackendLinkStatus | null;
  system: PiSystemInfo | null;
  systemAt: number | null;
  model: ModelInfo;
}

const age = (now: number, at: number | null | undefined): number | null => (isValidNumber(at) ? Math.max(0, (now - at) / 1000) : null);
const rate = (f: number | null) => (isValidNumber(f) ? `${f.toFixed(1)} frames/s` : '— frames/s');

export const MAIN_CHAIN: NodeId[] = ['sensors', 'esp32', 'usb', 'pi', 'db', 'model', 'dashboard'];
export const DEMO_CHAIN: NodeId[] = ['sensors', 'esp32', 'dashboard'];

export function buildSignalPath(x: SignalInput): SignalPath {
  const { snapshot: s, hw, nowMs } = x;
  const lines = sensorLines(s, hw, nowMs).filter((l) => l.id !== 'DALY');
  const okSensors = lines.filter((l) => l.state === 'OK').length;
  const frameAge = age(nowMs, s.receivedAt);
  const bmsAge = age(nowMs, s.bms.lastFrameAt);
  const noData = s.provenance === 'UNAVAILABLE';
  const bmsState: PathState = s.links.bms === 'UP' ? 'ok' : s.links.bms === 'STALE' ? 'stale' : s.links.bms === 'DOWN' ? 'down' : 'unknown';
  const sensorState: PathState = noData ? 'down' : okSensors === lines.length ? 'ok' : okSensors === 0 ? 'down' : 'stale';
  const dashState: PathState = s.links.stream === 'UP' ? 'ok' : s.links.stream === 'STALE' ? 'stale' : 'down';

  if (x.mode === 'DEMO') {
    const sim = (st: PathState): PathState => (st === 'ok' ? 'sim' : st);
    const off = (id: NodeId, title: string): PathNode => ({ id, title, state: 'off', status: 'not used in DEMO', metric: '—', ageS: null });
    const nodes: Record<NodeId, PathNode> = {
      sensors: { id: 'sensors', title: 'Sensors', state: sim(sensorState), status: `simulated · ${okSensors}/${lines.length} reporting`, metric: `${lines.length} channels`, ageS: frameAge },
      daly: { id: 'daly', title: 'DALY BMS', state: sim(bmsState), status: bmsState === 'ok' ? 'simulated frames' : 'BMS link lost', metric: `cycles ${fmt(s.bms.cycleCount.value, '', 0)}`, ageS: bmsAge },
      esp32: { id: 'esp32', title: 'ESP32-S3', state: sim(dashState), status: 'simulated in this browser', metric: rate(x.framesPerS), ageS: frameAge },
      usb: off('usb', 'USB serial'),
      pi: off('pi', 'Raspberry Pi 4'),
      db: off('db', 'Database'),
      model: off('model', 'Model'),
      dashboard: { id: 'dashboard', title: 'Dashboard', state: dashState === 'ok' ? 'ok' : dashState, status: dashState === 'ok' ? 'simulator running' : 'no frames', metric: rate(x.framesPerS), ageS: frameAge },
    };
    return {
      nodes,
      chain: DEMO_CHAIN,
      links: [
        { from: 'sensors', to: 'esp32', state: sim(sensorState) },
        { from: 'esp32', to: 'dashboard', state: sim(dashState) },
        { from: 'esp32', to: 'usb', state: 'off' },
        { from: 'usb', to: 'pi', state: 'off' },
        { from: 'pi', to: 'db', state: 'off' },
        { from: 'db', to: 'model', state: 'off' },
        { from: 'model', to: 'dashboard', state: 'off' },
      ],
      bmsLink: { from: 'daly', to: 'esp32', state: sim(bmsState) },
    };
  }

  // ---- HARDWARE
  const link = x.backendLink;
  const reachable = !!x.backendHealth?.reachable;
  const espState: PathState = !reachable ? 'unknown' : link?.esp32Link === 'CONNECTED' ? 'ok' : link?.esp32Link === 'NO_DATA' ? 'stale' : link?.esp32Link === 'DISCONNECTED' ? 'down' : 'unknown';
  const usbState: PathState = !reachable ? 'unknown' : link?.transport === 'SERIAL' ? espState : link?.transport === 'HTTP' ? 'stale' : espState;
  const piState: PathState = reachable ? 'ok' : 'down';
  const dbState: PathState = !reachable ? 'unknown' : x.backendHealth?.databaseConnected === true ? 'ok' : x.backendHealth?.databaseConnected === false ? 'down' : 'unknown';
  const modelState: PathState = !reachable ? 'unknown' : x.model.status === 'DEPLOYED' ? 'ok' : x.model.status === 'ARTIFACT_MISSING' ? 'stale' : x.model.status === 'NOT_DEPLOYED' ? 'off' : 'unknown';
  const sockState: PathState = x.socketStatus === 'OPEN' ? 'ok' : x.socketStatus === 'CONNECTING' || x.socketStatus === 'RECONNECTING' ? (reachable ? 'stale' : 'down') : 'down';
  const piAge = reachable ? age(nowMs, x.systemAt) : null;
  const nodes: Record<NodeId, PathNode> = {
    sensors: { id: 'sensors', title: 'Sensors', state: reachable ? sensorState : 'unknown', status: noData ? 'no frames' : `${okSensors} of ${lines.length} reporting`, metric: `${lines.length} channels`, ageS: frameAge },
    daly: { id: 'daly', title: 'DALY BMS', state: reachable ? bmsState : 'unknown', status: !reachable ? 'unknown without the Pi' : bmsState === 'ok' ? 'frames arriving' : bmsState === 'down' ? 'BMS link lost' : bmsState === 'stale' ? 'late' : 'unknown', metric: `cycles ${fmt(s.bms.cycleCount.value, '', 0)}`, ageS: bmsAge },
    esp32: { id: 'esp32', title: 'ESP32-S3', state: espState, status: !reachable ? 'unknown without the Pi' : link?.esp32Link ? link.esp32Link.toLowerCase().replace('_', ' ') : 'unknown', metric: rate(link?.framesPerS ?? null), ageS: link?.lastFrameAgeS ?? null },
    usb: { id: 'usb', title: 'USB serial', state: usbState, status: link?.transport === 'HTTP' ? 'frames via HTTP, not USB' : link?.transport === 'SERIAL' ? 'serial bridge' : 'unknown', metric: `${fmt(link?.badFrames ?? null, '', 0)} bad frames`, ageS: link?.lastFrameAgeS ?? null },
    pi: { id: 'pi', title: 'Raspberry Pi 4', state: piState, status: reachable ? 'backend reachable' : 'not reachable', metric: `CPU ${fmt(x.system?.cpuPct ?? null, '%', 1)}`, ageS: piAge },
    db: { id: 'db', title: 'Database', state: dbState, status: dbState === 'ok' ? 'SQLite connected' : dbState === 'down' ? 'not connected' : 'unknown', metric: isValidNumber(x.system?.dbSizeMb ?? null) ? `${(x.system?.dbSizeMb as number).toFixed(1)} MB` : '— MB', ageS: piAge },
    model: { id: 'model', title: 'Model', state: modelState, status: x.model.status === 'DEPLOYED' ? (x.model.isReferenceFallback ? 'reference demo (deployed)' : 'deployed') : x.model.status === 'NOT_DEPLOYED' ? 'not deployed' : x.model.status === 'ARTIFACT_MISSING' ? 'file missing' : 'unknown', metric: x.model.card ? `v${x.model.card.version}` : 'no version', ageS: null },
    dashboard: { id: 'dashboard', title: 'Dashboard', state: sockState === 'ok' ? dashState : sockState, status: x.socketStatus === 'OPEN' ? 'WebSocket open' : x.socketStatus.toLowerCase(), metric: rate(x.framesPerS), ageS: frameAge },
  };
  return {
    nodes,
    chain: MAIN_CHAIN,
    links: [
      { from: 'sensors', to: 'esp32', state: nodes.sensors.state },
      { from: 'esp32', to: 'usb', state: espState },
      { from: 'usb', to: 'pi', state: usbState },
      { from: 'pi', to: 'db', state: dbState },
      { from: 'db', to: 'model', state: modelState },
      { from: 'model', to: 'dashboard', state: sockState },
    ],
    bmsLink: { from: 'daly', to: 'esp32', state: nodes.daly.state },
  };
}

/** How far along the chain a frame gets before the first broken link (index of the last node reached). */
export function reach(path: SignalPath): number {
  for (let k = 0; k < path.chain.length - 1; k++) {
    const l = path.links.find((x) => x.from === path.chain[k] && x.to === path.chain[k + 1]);
    if (l && l.state === 'down') return k;
  }
  return path.chain.length - 1;
}
