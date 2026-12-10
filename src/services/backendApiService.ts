/**
 * REST client for the Raspberry Pi backend and the mapping from its telemetry packets
 * to TelemetrySnapshots. A missing value in a packet stays null: nothing here invents a
 * 0, a 1 g, or a mean to fill a gap.
 */
import { HardwareConfig, measurementSources, parseBackendHardwareConfig, sensorSource } from '../config/hardware';
import { isValidNumber, roundTo } from '../lib/format';
import {
  BmsSnapshot,
  BmsState,
  Measurement,
  measurement,
  ProbeMeasurement,
  Provenance,
  TelemetrySnapshot,
  unavailable,
} from '../types/measurement';
import { deriveImbalanceMv } from './snapshotBuilders';

export interface BackendHealthSnapshot {
  reachable: boolean;
  systemId: string | null;
  databaseConnected: boolean | null;
  telemetryRecordsCount: number | null;
  activeSource: string | null;
  freshness: string | null;
  websocketClients: number | null;
  mlStatus: string | null;
  bmsStatus: string | null;
  hardwarePresentationMode?: boolean | null;
  /** Which release, database and conventions the Pi runs (absent on releases before convention 2). */
  deployment?: DeploymentIdentity | null;
}

/** `deployment` block of GET /api/v1/health (backend app/deployment.py). */
export interface DeploymentIdentity {
  releaseId: string | null;
  apiVersion: string | null;
  hardwareConfigVersion: string | null;
  codeSchemaVersion: number | null;
  dbSchemaVersion: number | null;
  dbCurrentConventionVersion: number | null;
  dataMigrations: { name: string; appliedAt: string | null }[];
  canonicalConvention: string | null;
  canonicalConventionVersion: number | null;
  currentSignVerified: boolean | null;
  firmwareVersion: string | null;
  deviceId: string | null;
  declaredFirmwareConvention: string | null;
  deviceContractConvention: string | null;
  lastPacketBasis: string | null;
  lastPacketInverted: boolean | null;
  activeSource: string | null;
  hardwarePresentationMode: boolean | null;
  demoReplayEnabled: boolean | null;
}

export function parseDeploymentIdentity(raw: unknown): DeploymentIdentity | null {
  if (!raw || typeof raw !== 'object') return null;
  const d = raw as Record<string, unknown>;
  const db = (d.database && typeof d.database === 'object' ? d.database : {}) as Record<string, unknown>;
  const last = (d.last_packet_polarity && typeof d.last_packet_polarity === 'object' ? d.last_packet_polarity : {}) as Record<string, unknown>;
  const migrations = Array.isArray(db.data_migrations) ? db.data_migrations : [];
  return {
    releaseId: str(d.release_id),
    apiVersion: str(d.api_version),
    hardwareConfigVersion: str(d.hardware_config_version),
    codeSchemaVersion: num(d.code_schema_version),
    dbSchemaVersion: num(db.recorded_schema_version),
    dbCurrentConventionVersion: num(db.current_convention_version),
    dataMigrations: migrations
      .filter((m): m is Record<string, unknown> => !!m && typeof m === 'object')
      .map((m) => ({ name: str(m.name) ?? '?', appliedAt: str(m.applied_at) })),
    canonicalConvention: str(d.canonical_current_convention),
    canonicalConventionVersion: num(d.canonical_current_convention_version),
    currentSignVerified: bool(d.current_sign_verified),
    firmwareVersion: str(d.firmware_version),
    deviceId: str(d.device_id),
    declaredFirmwareConvention: str(d.declared_firmware_convention),
    deviceContractConvention: str(d.device_contract_convention),
    lastPacketBasis: str(last.basis),
    lastPacketInverted: bool(last.inverted),
    activeSource: str(d.active_source),
    hardwarePresentationMode: bool(d.hardware_presentation_mode),
    demoReplayEnabled: bool(d.demo_replay_enabled),
  };
}

/** `backend_status` WebSocket message (sent once on connect). */
export interface BackendStatusMessage {
  systemId: string | null;
  activeSource: string | null;
  freshness: string | null;
  mlStatus: string | null;
  bmsStatus: string | null;
}

/** `diagnostic_alert` WebSocket message: one triggered backend rule. */
export interface BackendDiagnosticAlert {
  ruleId: string;
  ruleName: string;
  outcome: string;
  severity: string;
  sourceComponent: string;
  observedValue: string;
  configuredThreshold: string;
  explanation: string;
  dataSource: string;
  receivedAt: number;
}

interface Vec3Payload {
  x?: number | null;
  y?: number | null;
  z?: number | null;
}

/** Telemetry packet as broadcast by the backend (v1.0, plus the optional v1.1 fields). */
export interface BackendTelemetryPayload {
  id?: number;
  schema_version?: string;
  device_id?: string;
  sequence?: number;
  timestamp?: string;
  received_at?: string;
  source?: string;
  freshness?: string;
  pack_voltage?: number | null;
  pack_current?: number | null;
  power?: number | null;
  raw_pack_current?: number | null;
  raw_power?: number | null;
  raw_bms_current?: number | null;
  input_current_convention?: string | null;
  current_sign_inverted?: boolean | null;
  current_convention?: string | null;
  state_of_charge?: number | null;
  soc_status?: string;
  soc_anchor?: string | null;
  soc_calibrated?: boolean;
  soc_unmonitored_s?: number;
  temperatures?: Record<string, number | null> | null;
  accelerometer?: Vec3Payload | null;
  gyroscope?: Vec3Payload | null;
  /** v1.0: the series-group voltages. */
  cell_voltages?: (number | null)[] | null;
  /** v1.1 name for the same thing. */
  group_voltages?: (number | null)[] | null;
  current_acs758?: number | null;
  load_on?: boolean | null;
  /** Raw extra channels of the packet; firmware 1.2 puts VIB_RMS_G / VIB_PEAK_G here. */
  adc_channels?: Record<string, number | null> | null;
  /** The backend's stored vibration (schema v6), from adc_channels. */
  vibration?: { rms_g?: number | null; peak_g?: number | null } | null;
  bms?: {
    cell_voltages?: (number | null)[] | null;
    soc?: number | null;
    chg_mos?: boolean | null;
    dsg_mos?: boolean | null;
    cycles?: number | null;
    current?: number | null;
    state?: string | null;
    protection_flags?: string[] | null;
    fault_code?: number | null;
  } | null;
  sensor_status?: Record<string, string>;
}

export function getBackendHttpBase(): string {
  const envBase = import.meta.env.VITE_API_BASE_URL;
  if (envBase) return envBase.replace(/\/$/, '');
  if (typeof window !== 'undefined') {
    // Served by the backend itself (not a Vite dev/preview port): same origin.
    const port = window.location.port;
    if (port !== '5173' && port !== '3000' && port !== '4173') {
      return window.location.origin;
    }
  }
  return 'http://127.0.0.1:8000';
}

export function getBackendWsUrl(): string {
  return `${getBackendHttpBase().replace(/^http/, 'ws')}/ws/telemetry`;
}

function str(v: unknown): string | null {
  return typeof v === 'string' && v.length ? v : null;
}

function num(v: unknown): number | null {
  return isValidNumber(v) ? v : null;
}

function bool(v: unknown): boolean | null {
  return typeof v === 'boolean' ? v : null;
}

export async function fetchBackendHealth(): Promise<BackendHealthSnapshot | null> {
  try {
    const res = await fetch(`${getBackendHttpBase()}/api/v1/health`, {
      signal: AbortSignal.timeout(2000),
    });
    if (!res.ok) return null;
    const body = (await res.json()) as Record<string, unknown>;
    return {
      reachable: true,
      systemId: str(body.system_id),
      databaseConnected: bool(body.database_connected),
      telemetryRecordsCount: num(body.telemetry_records_count),
      activeSource: str(body.active_source),
      freshness: str(body.freshness),
      websocketClients: num(body.websocket_clients),
      mlStatus: str(body.ml_status),
      bmsStatus: str(body.bms_status),
      hardwarePresentationMode: bool(body.hardware_presentation_mode),
      deployment: parseDeploymentIdentity(body.deployment),
    };
  } catch {
    return null;
  }
}

/** GET /api/v1/config: the backend's copy of shared/hardware.json, or null. */
export async function fetchBackendHardwareConfig(): Promise<HardwareConfig | null> {
  try {
    const res = await fetch(`${getBackendHttpBase()}/api/v1/config`, {
      signal: AbortSignal.timeout(3000),
    });
    if (!res.ok) return null;
    return parseBackendHardwareConfig(await res.json());
  } catch {
    return null;
  }
}

export async function fetchBackendHistory(limit = 60): Promise<BackendTelemetryPayload[]> {
  try {
    const res = await fetch(`${getBackendHttpBase()}/api/v1/telemetry/history?limit=${limit}`, {
      signal: AbortSignal.timeout(3000),
    });
    if (!res.ok) return [];
    const body = (await res.json()) as { records?: unknown };
    if (!Array.isArray(body.records)) return [];
    return body.records.map(parseTelemetryPayload).filter((r): r is BackendTelemetryPayload => r !== null);
  } catch {
    return [];
  }
}

export function parseTelemetryPayload(data: unknown): BackendTelemetryPayload | null {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return null;
  return data as BackendTelemetryPayload;
}

export function parseBackendStatus(data: unknown): BackendStatusMessage | null {
  if (!data || typeof data !== 'object') return null;
  const d = data as Record<string, unknown>;
  return {
    systemId: str(d.system_id),
    activeSource: str(d.active_source),
    freshness: str(d.freshness),
    mlStatus: str(d.ml_status),
    bmsStatus: str(d.bms_status),
  };
}

export function parseDiagnosticAlert(data: unknown, receivedAt: number): BackendDiagnosticAlert | null {
  if (!data || typeof data !== 'object') return null;
  const d = data as Record<string, unknown>;
  const ruleId = str(d.rule_id);
  if (!ruleId) return null;
  return {
    ruleId,
    ruleName: str(d.rule_name) ?? ruleId,
    outcome: str(d.outcome) ?? 'TRIGGERED',
    severity: str(d.severity) ?? 'WARNING',
    sourceComponent: str(d.source_component) ?? '',
    observedValue: str(d.observed_value) ?? '',
    configuredThreshold: str(d.configured_threshold) ?? '',
    explanation: str(d.explanation) ?? '',
    dataSource: str(d.data_source) ?? '',
    receivedAt,
  };
}

export interface BackendSnapshotContext {
  /** Dashboard clock when the packet arrived. */
  receivedAt: number;
  /** Receive time of the previous DALY frame, carried over while BMS data is missing. */
  prevBmsLastFrameAt: number | null;
}

const MIN_PLAUSIBLE_EPOCH_MS = Date.UTC(2020, 0, 1);

/**
 * Maps a backend packet to a snapshot.
 * - Packets the backend marks SIMULATION are SIMULATED, everything else MEASURED.
 * - SoC is coulomb-counted by the backend, so it is ESTIMATED.
 * - null (or a non-finite number) stays null with provenance UNAVAILABLE.
 */
function bmsState(v: unknown): BmsState | null {
  return v === 'IDLE' || v === 'CHARGE' || v === 'DISCHARGE' ? v : null;
}

/** Why the backend has no SoC estimate (backend/app/telemetry/soc_service.py anchoring policy). */
export function socUnavailableReason(status: string | undefined): string {
  if (status === 'INVALIDATED_AFTER_GAP') return 'SoC not carried across a long gap without current; waiting for a DALY SoC or a full charge';
  return 'SoC not initialised by the backend';
}

/** The anchor of the estimate, as the backend reports it. */
export function socAnchorText(p: { soc_anchor?: string | null; soc_calibrated?: boolean; soc_unmonitored_s?: number }): string {
  const gap = typeof p.soc_unmonitored_s === 'number' && p.soc_unmonitored_s > 0 ? `, ${Math.round(p.soc_unmonitored_s)} s without current since` : '';
  if (p.soc_anchor === 'FULL_CHARGE') return p.soc_calibrated ? ` · anchored at full charge${gap}` : ` · full-charge anchor, uncalibrated${gap}`;
  if (p.soc_anchor === 'BMS_SEED') return ` · seeded from the DALY SoC, uncalibrated${gap}`;
  return '';
}

export function snapshotFromBackendPacket(
  p: BackendTelemetryPayload,
  hw: HardwareConfig,
  ctx: BackendSnapshotContext
): TelemetrySnapshot {
  const parsedMs = typeof p.timestamp === 'string' ? Date.parse(p.timestamp) : NaN;
  // The ESP32 has no clock: a missing or pre-2020 device time falls back to the receive time.
  const at = Number.isFinite(parsedMs) && parsedMs >= MIN_PLAUSIBLE_EPOCH_MS ? parsedMs : ctx.receivedAt;

  const isBackendSim = p.source === 'SIMULATION';
  const base: Exclude<Provenance, 'UNAVAILABLE'> = isBackendSim ? 'SIMULATED' : 'MEASURED';
  const via = isBackendSim ? 'Backend simulated sender, modelling ' : '';
  const src = (sensorId: string): string => `${via}${sensorSource(hw, sensorId)}`;
  const m = <T>(value: T | null, sensorId: string, missing: string): Measurement<T> =>
    value === null ? unavailable<T>(missing) : measurement(value, base, src(sensorId), at);

  // Which sensor each value comes from follows the build (shared/hardware.json): without an
  // INA226 / ADS1115 / DS18B20 the pack values, group voltages and temperatures are the DALY's.
  const sources = measurementSources(hw);
  const packVoltage = m(num(p.pack_voltage), sources.pack, `${sources.pack} voltage missing in packet`);
  const packCurrent = m(num(p.pack_current), sources.pack, `${sources.pack} current missing in packet`);

  let powerValue = num(p.power);
  if (powerValue === null && packVoltage.value !== null && packCurrent.value !== null) {
    powerValue = roundTo(packVoltage.value * packCurrent.value, 2);
  }
  const power: Measurement =
    powerValue === null
      ? unavailable('Needs pack voltage and current')
      : measurement(powerValue, base, `${via}V × I of ${sensorSource(hw, sources.pack)}`, at);

  const socValue = num(p.state_of_charge);
  const soc: Measurement =
    socValue === null
      ? unavailable(socUnavailableReason(p.soc_status))
      : measurement(
          socValue,
          isBackendSim ? 'SIMULATED' : 'ESTIMATED',
          `${via}Backend coulomb counting on ${sources.pack} current${socAnchorText(p)}`,
          at
        );

  const rawGroups = Array.isArray(p.group_voltages) ? p.group_voltages : p.cell_voltages;
  const groupsOk = Array.isArray(rawGroups) && rawGroups.length === hw.pack.seriesCount;
  const groupVoltages: Measurement[] = Array.from({ length: hw.pack.seriesCount }, (_, i) =>
    groupsOk
      ? m(num(rawGroups[i]), sources.groups, `Group S${i + 1} voltage missing in packet`)
      : unavailable('Packet carries no series-group voltages')
  );

  const temperatures: ProbeMeasurement[] = hw.probes.map((probe) => {
    const value = num(p.temperatures?.[probe.packetKey]);
    return {
      ...m(value, sources.temperatures, `${probe.id} missing in packet`),
      probeId: probe.id,
    };
  });

  const vec = (v: Vec3Payload | null | undefined, missing: string) => ({
    x: m(num(v?.x), 'MPU6050', missing),
    y: m(num(v?.y), 'MPU6050', missing),
    z: m(num(v?.z), 'MPU6050', missing),
  });
  const accel = vec(p.accelerometer, 'MPU6050 acceleration missing in packet');
  const gyro = vec(p.gyroscope, 'MPU6050 rotation missing in packet');

  // Vibration RMS and peak as the firmware computed them over its last 1 s window
  // (adc_channels.VIB_RMS_G / VIB_PEAK_G; the backend also returns them as `vibration`).
  const vibRms = num(p.vibration?.rms_g ?? p.adc_channels?.VIB_RMS_G);
  const vibPeak = num(p.vibration?.peak_g ?? p.adc_channels?.VIB_PEAK_G);
  const vibSrc = `${via}${sensorSource(hw, 'MPU6050')}, 1 s window`;
  const vibrationRmsG: Measurement = vibRms === null ? unavailable('Vibration RMS not in packet') : measurement(vibRms, base, vibSrc, at);
  const vibrationPeakG: Measurement = vibPeak === null ? unavailable('Vibration peak not in packet') : measurement(vibPeak, base, vibSrc, at);

  // DALY data arrives in the optional `bms` block (packet schema 1.1).
  const bmsCells = p.bms && Array.isArray(p.bms.cell_voltages) ? p.bms.cell_voltages : null;
  const hasBmsFrame = bmsCells !== null && bmsCells.length === hw.pack.seriesCount && bmsCells.some((v) => num(v) !== null);
  const bmsMissing = 'No DALY frame in this packet';
  const bms: BmsSnapshot = hasBmsFrame
    ? {
        cellVoltages: bmsCells.map((v, i) => m(num(v), 'DALY', `DALY cell ${i + 1} missing`)),
        soc: m(num(p.bms?.soc), 'DALY', 'DALY SoC missing'),
        chargeMosOn: m(bool(p.bms?.chg_mos), 'DALY', 'DALY MOSFET state missing'),
        dischargeMosOn: m(bool(p.bms?.dsg_mos), 'DALY', 'DALY MOSFET state missing'),
        cycleCount: m(num(p.bms?.cycles), 'DALY', 'DALY cycle count missing'),
        state: m(bmsState(p.bms?.state), 'DALY', 'DALY state missing'),
        protectionFlags: Array.isArray(p.bms?.protection_flags) ? p.bms!.protection_flags!.filter((f): f is string => typeof f === 'string' && f !== '') : [],
        faultCode: num(p.bms?.fault_code),
        lastFrameAt: ctx.receivedAt,
      }
    : {
        cellVoltages: Array.from({ length: hw.pack.seriesCount }, () => unavailable(bmsMissing)),
        soc: unavailable(bmsMissing),
        chargeMosOn: unavailable<boolean>(bmsMissing),
        dischargeMosOn: unavailable<boolean>(bmsMissing),
        cycleCount: unavailable(bmsMissing),
        state: unavailable(bmsMissing),
        protectionFlags: null,
        faultCode: null,
        lastFrameAt: ctx.prevBmsLastFrameAt,
      };
  const bmsAge = bms.lastFrameAt === null ? Infinity : ctx.receivedAt - bms.lastFrameAt;

  const anyValue =
    packVoltage.value !== null ||
    packCurrent.value !== null ||
    groupVoltages.some((g) => g.value !== null) ||
    temperatures.some((t) => t.value !== null);

  return {
    mode: 'HARDWARE',
    at,
    receivedAt: ctx.receivedAt,
    sequence: num(p.sequence),
    deviceId: str(p.device_id),
    stale: false,
    provenance: anyValue ? base : 'UNAVAILABLE',
    unavailableReason: anyValue ? null : 'The packet carried no sensor values',
    packVoltage,
    packCurrent,
    power,
    soc,
    groupVoltages,
    imbalanceMv: deriveImbalanceMv(groupVoltages, bms.cellVoltages, at),
    acsCurrent: sources.currentCrossCheck
      ? m(num(p.current_acs758), sources.currentCrossCheck, 'ACS758 cross-check not in packet')
      : unavailable('ACS758 not fitted in this build'),
    temperatures,
    accel,
    gyro,
    vibrationRmsG,
    vibrationPeakG,
    loadOn: hw.loadBank.fitted ? m(bool(p.load_on), 'ADS1115', 'Load state not in packet') : unavailable<boolean>('No load switching in this build'),
    bms,
    sensorStatus: p.sensor_status && typeof p.sensor_status === 'object' ? { ...p.sensor_status } : {},
    soh: unavailable('Model not deployed'),
    rulCycles: unavailable('Model not deployed'),
    links: {
      backend: 'UP',
      stream: 'UP',
      bms: hasBmsFrame ? 'UP' : bmsAge > hw.timeouts.bmsLinkLostMs ? 'DOWN' : 'STALE',
    },
    sim: null,
  };
}

/* ------------------------------------------------------------------ link & time */

export type Esp32LinkState = 'CONNECTED' | 'NO_DATA' | 'DISCONNECTED';

/** `link_status` WebSocket message / `link` in backend_status: ESP32 -> Pi link health. */
export interface BackendLinkStatus {
  esp32Link: Esp32LinkState | null;
  transport: 'SERIAL' | 'HTTP' | null;
  lastFrameAgeS: number | null;
  framesPerS: number | null;
  badFrames: number | null;
  piLinkLost: boolean | null;
  /** The serial device the backend reads the ESP32 from (null: none configured) and whether it is open. */
  serialPort: string | null;
  portOpen: boolean | null;
  receivedAt: number;
}

export function parseLinkStatus(data: unknown, receivedAt: number): BackendLinkStatus | null {
  if (!data || typeof data !== 'object') return null;
  const d = data as Record<string, unknown>;
  const link = d.esp32_link;
  return {
    esp32Link: link === 'CONNECTED' || link === 'NO_DATA' || link === 'DISCONNECTED' ? link : null,
    transport: d.transport === 'SERIAL' || d.transport === 'HTTP' ? d.transport : null,
    lastFrameAgeS: num(d.last_frame_age_s),
    framesPerS: num(d.frames_per_s),
    badFrames: num(d.bad_frames),
    piLinkLost: bool(d.pi_link_lost),
    serialPort: str(d.serial_port),
    portOpen: bool(d.port_open),
    receivedAt,
  };
}

export interface TimeSyncResult {
  offsetMs: number;
  offsetApplied: boolean;
  syncedAt: string | null;
}

/** POST /api/v1/time/sync with this browser's clock (the Pi has no RTC). */
export async function postTimeSync(clientEpochMs: number): Promise<TimeSyncResult | null> {
  try {
    const res = await fetch(`${getBackendHttpBase()}/api/v1/time/sync`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ client_epoch_ms: Math.round(clientEpochMs) }),
      signal: AbortSignal.timeout(3000),
    });
    if (!res.ok) return null;
    const body = (await res.json()) as Record<string, unknown>;
    return {
      offsetMs: num(body.offset_ms) ?? 0,
      offsetApplied: body.offset_applied === true,
      syncedAt: str(body.synced_at),
    };
  } catch {
    return null;
  }
}

/* ----------------------------------------------------------------- capacity tests */

export interface CapacityApiResult {
  ok: boolean;
  data: unknown;
  error: string | null;
}

async function capacityCall(path: string, body?: unknown): Promise<CapacityApiResult> {
  try {
    const res = await fetch(`${getBackendHttpBase()}${path}`, {
      method: body === undefined ? 'GET' : 'POST',
      headers: body === undefined ? undefined : { 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(5000),
    });
    const data = (await res.json().catch(() => null)) as unknown;
    if (!res.ok) {
      const detail = data && typeof data === 'object' ? (data as Record<string, unknown>).detail : null;
      return { ok: false, data, error: typeof detail === 'string' ? detail : `HTTP ${res.status}` };
    }
    return { ok: true, data, error: null };
  } catch (err) {
    return { ok: false, data: null, error: err instanceof Error ? err.message : 'Backend not reachable' };
  }
}

export const backendCapacityApi = {
  list: () => capacityCall('/api/v1/capacity-tests'),
  /** manual: no LOAD ON; the operator connects a resistor load (builds without load switching). */
  start: (notes = '', manual = false) => capacityCall('/api/v1/capacity-tests/start', manual ? { notes, manual } : { notes }),
  stop: (testId: string) => capacityCall(`/api/v1/capacity-tests/${encodeURIComponent(testId)}/stop`, {}),
  /** One test with its V-vs-Ah curve. */
  get: (testId: string) => capacityCall(`/api/v1/capacity-tests/${encodeURIComponent(testId)}`),
};

/* -------------------------------------------------------------- history & cycles */

/** GET /api/v1/history/aggregate (min / mean / max per bucket). Null if unreachable. */
export async function fetchAggregate(fromMs: number, toMs: number, bucketS: number): Promise<unknown | null> {
  try {
    const q = new URLSearchParams({ from: String(Math.round(fromMs)), to: String(Math.round(toMs)), bucket: String(bucketS) });
    const res = await fetch(`${getBackendHttpBase()}/api/v1/history/aggregate?${q}`, { signal: AbortSignal.timeout(8000) });
    return res.ok ? await res.json() : null;
  } catch {
    return null;
  }
}

/** GET /api/v1/cycles (charge / discharge sessions). Null if unreachable. */
export async function fetchCycles(fromMs: number, toMs: number): Promise<unknown | null> {
  try {
    const q = new URLSearchParams({ from: String(Math.round(fromMs)), to: String(Math.round(toMs)) });
    const res = await fetch(`${getBackendHttpBase()}/api/v1/cycles?${q}`, { signal: AbortSignal.timeout(8000) });
    return res.ok ? await res.json() : null;
  } catch {
    return null;
  }
}

/* ------------------------------------------------------------------ health */

async function getJson(path: string, timeoutMs = 8000): Promise<unknown | null> {
  try {
    const res = await fetch(`${getBackendHttpBase()}${path}`, { signal: AbortSignal.timeout(timeoutMs) });
    return res.ok ? await res.json() : null;
  } catch {
    return null;
  }
}

/** GET /api/v1/ml/status: model status, card and (once a runtime exists) its outputs. */
export function fetchMlStatus(): Promise<unknown | null> {
  return getJson('/api/v1/ml/status', 5000);
}

/** GET /api/v1/pack/usage: equivalent full cycles, DALY counter, cycle observations, capacity labels. */
export function fetchPackUsage(): Promise<unknown | null> {
  return getJson('/api/v1/pack/usage', 8000);
}

/** GET /api/v1/ml/export: every pack's cycle observations and capacity labels, as a download
 *  for ml/train.py --pack-data on a laptop. */
export function packDataExportUrl(format: 'json' | 'csv'): string {
  return `${getBackendHttpBase()}/api/v1/ml/export?format=${format}`;
}

/** GET /api/v1/ml/replay: is the dataset replay on? Small; null when no backend answers. */
export function fetchDatasetReplayStatus(): Promise<unknown | null> {
  return getJson('/api/v1/ml/replay', 5000);
}

/** GET /api/v1/ml/replay/timeline: every replay frame plus the model card (fetched once). */
export function fetchDatasetReplay(): Promise<unknown | null> {
  return getJson('/api/v1/ml/replay/timeline', 5000);
}

/** GET /api/v1/health/load-steps: load on/off steps with R = dV/dI (canonical current). */
export function fetchLoadSteps(fromMs: number, toMs: number): Promise<unknown | null> {
  const q = new URLSearchParams({ from: String(Math.round(fromMs)), to: String(Math.round(toMs)) });
  return getJson(`/api/v1/health/load-steps?${q}`, 15000);
}

/* ------------------------------------------------------------------ system */

export interface PiSystemInfo {
  isLinux: boolean;
  platform: string | null;
  cpuPct: number | null;
  cpuCount: number | null;
  memUsedPct: number | null;
  memTotalMb: number | null;
  socTempC: number | null;
  diskUsedPct: number | null;
  diskFreeGb: number | null;
  diskTotalGb: number | null;
  uptimeS: number | null;
  backendUptimeS: number | null;
  dbSizeMb: number | null;
  timeSync: { offsetMs: number | null; applied: boolean; syncedAt: string | null; thresholdS: number | null } | null;
  /** The ESP32's last status line ({"type":"status","firmware":...}); null when none arrived. */
  device: { firmware: string | null; event: string | null; deviceId: string | null; receivedAt: string | null } | null;
}

/** GET /api/v1/system: real /proc and sysfs values from the Pi (null where unreadable). */
export async function fetchSystem(): Promise<PiSystemInfo | null> {
  try {
    const res = await fetch(`${getBackendHttpBase()}/api/v1/system`, { signal: AbortSignal.timeout(5000) });
    if (!res.ok) return null;
    const b = (await res.json()) as Record<string, unknown>;
    const o = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' ? (v as Record<string, unknown>) : {});
    const mem = o(b.memory);
    const disk = o(b.disk);
    const ts = b.time_sync && typeof b.time_sync === 'object' ? o(b.time_sync) : null;
    const dev = b.device_status && typeof b.device_status === 'object' ? o(b.device_status) : null;
    return {
      isLinux: b.is_linux === true,
      platform: str(b.platform),
      cpuPct: num(b.cpu_pct),
      cpuCount: num(b.cpu_count),
      memUsedPct: num(mem.used_pct),
      memTotalMb: num(mem.total_mb),
      socTempC: num(b.soc_temp_c),
      diskUsedPct: num(disk.used_pct),
      diskFreeGb: num(disk.free_gb),
      diskTotalGb: num(disk.total_gb),
      uptimeS: num(b.uptime_s),
      backendUptimeS: num(b.backend_uptime_s),
      dbSizeMb: num(o(b.database).size_mb),
      timeSync: ts ? { offsetMs: num(ts.offset_ms), applied: ts.offset_applied === true, syncedAt: str(ts.synced_at), thresholdS: num(ts.threshold_s) } : null,
      device: dev ? { firmware: str(dev.firmware), event: str(dev.event), deviceId: str(dev.device_id), receivedAt: str(dev.received_at) } : null,
    };
  } catch {
    return null;
  }
}
