/**
 * Hardware model: the ONE frontend source of truth for the pack, sensors, load bank,
 * charger and alert thresholds (PRD v4.0).
 *
 * The file describes the hardware as built. Parts of the original design that are not fitted
 * (INA226, ADS1115, ACS758, DS18B20, the load switching) keep their entries with
 * `fitted: false`, so fitting one later is a change to the JSON only. Code asks
 * `sensorFitted()` / `measurementSources()` instead of assuming a sensor exists.
 *
 * The values live in `shared/hardware.json`, which the Python backend reads too and
 * serves at GET /api/v1/config. The dashboard uses the backend copy when connected and
 * this bundled copy otherwise; because both come from the same file they cannot drift.
 *
 * Series and parallel counts are plain config values: an 8S pack later is a JSON change.
 */
import rawBundled from '../../shared/hardware.json';

export type RawHardwareConfig = typeof rawBundled;

export type ThresholdDirection = 'above' | 'below';

export interface ThresholdPair {
  warning: number;
  critical: number;
  direction: ThresholdDirection;
  unit: string;
  note: string;
}

export type ThresholdKey =
  | 'cellOverVoltageV'
  | 'cellUnderVoltageV'
  | 'cellImbalanceMv'
  | 'dischargeOverCurrentA'
  | 'chargeOverCurrentA'
  | 'cellOverTemperatureC'
  | 'heatsinkOverTemperatureC';

/**
 * CELL: on a cell group. LOAD_HEATSINK: on the load bank. AMBIENT: bench air.
 * BMS_NTC: one of the DALY's own NTC probes; it is inside the pack, but where is not mapped.
 */
export type ProbeRole = 'CELL' | 'LOAD_HEATSINK' | 'AMBIENT' | 'BMS_NTC';

export interface ProbeSpec {
  /** "T1" .. "T4" */
  id: string;
  /** Key used in telemetry packets: "TEMP-01" .. "TEMP-04" */
  packetKey: string;
  role: ProbeRole;
  label: string;
  /** 1-based series-group numbers this probe sits next to (cell probes only; empty when not mapped). */
  nearestGroups: number[];
  /** Which thresholds entry applies to this probe. */
  threshold: ThresholdKey;
}

export interface SensorSpec {
  id: string;
  /** False = part of the design, but not fitted in this build: it gives no readings. */
  fitted: boolean;
  role: string;
  bus: string;
  address: string;
  sampleRateHz: number;
  /** This sensor's key in a packet's `sensor_status` (e.g. DALY -> "BMS_CAN"). */
  statusKey: string;
  /** Channels the firmware reads (e.g. ["accelerometer"]); null = every channel of the part. */
  reads: string[] | null;
  note: string;
}

export type PackRowId = 'back' | 'front';

/**
 * Physical layout of the pack, seen from the top plate with the BMS along the front side.
 * Columns count from the left (1) to the right (`cellsPerRow`).
 */
export interface PackLayout {
  view: string;
  rows: number;
  cellsPerRow: number;
  /** Rows from the far side to the BMS side. */
  rowOrder: { id: PackRowId; position: string }[];
  groups: { id: string; row: PackRowId; side: 'left' | 'right'; columns: number[]; terminal: string | null }[];
  /** Series links between neighbouring groups, in path order. */
  links: { from: string; to: string; plate: 'top' | 'bottom'; shape: string; balanceLead: string }[];
  /** `end`: the end of the row the terminal tab sits at, in the layout view. */
  terminals: { id: string; group: string; plate: 'top' | 'bottom'; position: string; end: 'left' | 'right'; on: string }[];
  /** The side of the pack the BMS sits along (the terminal leads run to it), when known. */
  bmsSide: PackRowId | null;
  leads: string | null;
  /** e.g. ["B-", "S1", "S2", "S3", "S4", "B+"] */
  seriesPath: string[];
  pathShape: string;
  pathNote: string;
}

export interface AdsChannelSpec {
  channel: string;
  signal: string;
  dividerRatio: number;
  note: string;
}

export interface PackSpec {
  id: string;
  chemistry: string;
  chemistryFull: string;
  /** e.g. "4S3P" (derived from the counts) */
  topology: string;
  seriesCount: number;
  parallelCount: number;
  cellCount: number;
  spareCells: number;
  cellModel: string;
  cellFormat: string;
  cellNominalVoltageV: number;
  cellFullVoltageV: number;
  cellCutoffVoltageV: number;
  cellCapacityAh: number;
  /** Cell size in mm, when the document gives it (32700: 32 x 70 mm). */
  cellDiameterMm: number | null;
  cellHeightMm: number | null;
  /** Capacity of one series group = parallelCount x cell capacity. */
  groupCapacityAh: number;
  nominalVoltageV: number;
  fullChargeVoltageV: number;
  cutoffVoltageV: number;
  capacityAh: number;
  energyWh: number;
}

export interface HardwareConfig {
  configVersion: string;
  prdVersion: string;
  /** Where this copy came from. */
  origin: 'BUNDLED' | 'BACKEND';
  pack: PackSpec;
  bms: {
    model: string;
    port: string;
    interface: string;
    ratedCurrentA: number;
    ratedCurrentNote: string;
    provides: string[];
    /** Direction of pack_current. `verified` false = not yet confirmed on this pack. */
    currentSign: { convention: string; decode: string; verified: boolean; note: string };
    /** How the ESP32 reads the BMS, e.g. CAN at 250 kbit/s through a TJA1050. */
    link: { bus: string; bitrateKbps: number | null; transceiver: string | null };
  };
  controller: {
    model: string;
    gpioProvisional: boolean;
    /** Wired functions only, e.g. can_tx: 17. */
    gpio: Record<string, number>;
    /** Functions of the design that are not wired in this build, with the reason. */
    gpioUnused: Record<string, string>;
  };
  edgeComputer: {
    model: string;
    ramGb: number;
    storage: string;
    network: string;
    os: string;
    hostname: string;
    /** Port the dashboard is served on (null if the file does not say). */
    dashboardPort: number | null;
    /** True when the Pi is shared with another project. */
    shared: boolean;
  };
  esp32PiLink: { primary: string; framing: string; baud: number; alternative: string };
  /** Firmware running on the ESP32 (may live outside this repository). */
  firmware: { id: string; inRepository: boolean; loadCommandSupported: boolean };
  sensors: SensorSpec[];
  adsChannels: AdsChannelSpec[];
  groupVoltageFormulas: { group: string; formula: string }[];
  probes: ProbeSpec[];
  /** null when the document has no layout (an older backend copy). */
  packLayout: PackLayout | null;
  loadBank: {
    /** False = the load bank cannot be switched in this build, so no capacity test can run. */
    fitted: boolean;
    fittedNote: string;
    description: string;
    resistanceOhm: number;
    switch: string;
    idleCurrentA: number;
    /** Derived: nominal pack voltage / resistance. */
    nominalCurrentA: number;
    /** Derived: nominal pack voltage squared / resistance. */
    nominalPowerW: number;
  };
  charger: { mode: string; voltageV: number; currentA: number; taperStopCurrentA: number };
  protection: { fuseA: number; connectors: string; authority: string };
  socMethod: string;
  thresholds: Record<ThresholdKey, ThresholdPair>;
  timeouts: {
    streamStaleMs: number;
    bmsLinkLostMs: number;
    piLinkLostMs: number;
    sensorStuckMs: number;
  };
  /** Hysteresis for firing rules (see shared/hardware.json "alerts"). */
  alerts: {
    hysteresisRelative: number;
    hysteresisTemperatureC: number;
  };
}

const THRESHOLD_KEY_MAP: Record<string, ThresholdKey> = {
  cell_over_voltage_v: 'cellOverVoltageV',
  cell_under_voltage_v: 'cellUnderVoltageV',
  cell_imbalance_mv: 'cellImbalanceMv',
  discharge_over_current_a: 'dischargeOverCurrentA',
  charge_over_current_a: 'chargeOverCurrentA',
  cell_over_temperature_c: 'cellOverTemperatureC',
  heatsink_over_temperature_c: 'heatsinkOverTemperatureC',
};

function round(value: number, decimals: number): number {
  const f = 10 ** decimals;
  return Math.round(value * f) / f;
}

function toThreshold(raw: { warning: number; critical: number; direction: string; unit: string; note: string }): ThresholdPair {
  return {
    warning: raw.warning,
    critical: raw.critical,
    direction: raw.direction === 'below' ? 'below' : 'above',
    unit: raw.unit,
    note: raw.note,
  };
}

/** Keeps only finite numbers of a `{ name: pin }` object (an unused pin has no number). */
function numericPins(pins: Record<string, unknown> | undefined): Record<string, number> {
  const out: Record<string, number> = {};
  for (const [name, value] of Object.entries(pins ?? {})) {
    if (typeof value === 'number' && Number.isFinite(value)) out[name] = value;
  }
  return out;
}

/** A terminal's end of the row: the `end` key, else read from the `position` words ("right end"). */
function terminalEnd(t: { end?: string; position: string }): 'left' | 'right' {
  if (t.end === 'left' || t.end === 'right') return t.end;
  return /\bleft\b/i.test(t.position) ? 'left' : 'right';
}

function finiteOrNull(v: unknown): number | null {
  return typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : null;
}

function buildPackLayout(raw: RawHardwareConfig['pack_layout'] | undefined): PackLayout | null {
  if (!raw || !Array.isArray(raw.groups) || !Array.isArray(raw.links)) return null;
  return {
    view: raw.view,
    rows: raw.rows,
    cellsPerRow: raw.cells_per_row,
    rowOrder: raw.row_order.map((r) => ({ id: r.id as PackRowId, position: r.position })),
    groups: raw.groups.map((g) => ({
      id: g.id,
      row: g.row as PackRowId,
      side: g.side === 'left' ? 'left' : 'right',
      columns: [...g.columns],
      terminal: g.terminal ?? null,
    })),
    links: raw.links.map((l) => ({
      from: l.from,
      to: l.to,
      plate: l.plate === 'top' ? 'top' : 'bottom',
      shape: l.shape,
      balanceLead: l.balance_lead,
    })),
    terminals: raw.terminals.map((t) => ({
      id: t.id,
      group: t.group,
      plate: t.plate === 'top' ? 'top' : 'bottom',
      position: t.position,
      end: terminalEnd(t),
      on: t.on,
    })),
    bmsSide: raw.bms_side === 'front' || raw.bms_side === 'back' ? raw.bms_side : null,
    leads: raw.leads ?? null,
    seriesPath: [...raw.series_path],
    pathShape: raw.path_shape,
    pathNote: raw.path_note,
  };
}

/**
 * Turns the shared JSON document (bundled, or fetched from the backend) into the typed model.
 * A backend may be older than this dashboard: keys added later (`fitted`, `pack_layout`,
 * `gpio_unused`, ...) are optional here, and a missing `fitted` means fitted.
 */
export function buildHardwareConfig(
  raw: RawHardwareConfig,
  origin: HardwareConfig['origin'] = 'BUNDLED'
): HardwareConfig {
  const s = raw.pack.series_count;
  const p = raw.pack.parallel_count;
  const cell = raw.pack.cell;
  const nominalVoltageV = round(s * cell.nominal_voltage_v, 2);
  const capacityAh = round(p * cell.capacity_ah, 2);

  const thresholds = {} as Record<ThresholdKey, ThresholdPair>;
  for (const [rawKey, key] of Object.entries(THRESHOLD_KEY_MAP)) {
    thresholds[key] = toThreshold(raw.thresholds[rawKey as keyof typeof raw.thresholds]);
  }

  return {
    configVersion: raw.config_version,
    prdVersion: raw.prd_version,
    origin,
    pack: {
      id: raw.pack.id,
      chemistry: raw.pack.chemistry,
      chemistryFull: raw.pack.chemistry_full,
      topology: `${s}S${p}P`,
      seriesCount: s,
      parallelCount: p,
      cellCount: s * p,
      spareCells: raw.pack.spare_cells,
      cellModel: cell.model,
      cellFormat: cell.format,
      cellNominalVoltageV: cell.nominal_voltage_v,
      cellFullVoltageV: cell.full_voltage_v,
      cellCutoffVoltageV: cell.cutoff_voltage_v,
      cellCapacityAh: cell.capacity_ah,
      cellDiameterMm: finiteOrNull((cell as { diameter_mm?: unknown }).diameter_mm),
      cellHeightMm: finiteOrNull((cell as { height_mm?: unknown }).height_mm),
      groupCapacityAh: capacityAh,
      nominalVoltageV,
      fullChargeVoltageV: round(s * cell.full_voltage_v, 2),
      cutoffVoltageV: round(s * cell.cutoff_voltage_v, 2),
      capacityAh,
      energyWh: round(nominalVoltageV * capacityAh, 1),
    },
    bms: {
      model: raw.bms.model,
      port: raw.bms.port,
      interface: raw.bms.interface,
      ratedCurrentA: raw.bms.rated_current_a,
      ratedCurrentNote: raw.bms.rated_current_note,
      provides: [...raw.bms.provides],
      currentSign: {
        convention: raw.bms.current_sign?.convention ?? 'pack_current + = discharge, - = charge',
        decode: raw.bms.current_sign?.decode ?? '',
        // A document without the block predates the DALY-only build: its sign was the INA226's.
        verified: raw.bms.current_sign?.verified ?? true,
        note: raw.bms.current_sign?.note ?? '',
      },
      link: {
        bus: raw.sensors.find((sn) => sn.id === 'DALY')?.bus ?? 'UART',
        bitrateKbps: raw.firmware?.daly_can?.bitrate_kbps ?? null,
        transceiver: raw.firmware?.daly_can?.transceiver ?? null,
      },
    },
    controller: {
      model: raw.controller.model,
      gpioProvisional: raw.controller.gpio_provisional,
      gpio: numericPins(raw.controller.gpio),
      gpioUnused: { ...(raw.controller.gpio_unused ?? {}) },
    },
    edgeComputer: {
      model: raw.edge_computer.model,
      ramGb: raw.edge_computer.ram_gb,
      storage: raw.edge_computer.storage,
      network: raw.edge_computer.network,
      os: raw.edge_computer.os ?? '',
      hostname: raw.edge_computer.hostname ?? '',
      dashboardPort: raw.edge_computer.dashboard_port ?? null,
      shared: raw.edge_computer.shared ?? false,
    },
    esp32PiLink: {
      primary: raw.esp32_pi_link.primary,
      framing: raw.esp32_pi_link.framing,
      baud: raw.esp32_pi_link.baud,
      alternative: raw.esp32_pi_link.alternative,
    },
    firmware: {
      id: raw.firmware?.id ?? '',
      inRepository: raw.firmware?.in_repository ?? true,
      loadCommandSupported: raw.firmware?.load_command?.supported ?? true,
    },
    sensors: raw.sensors.map((sn) => {
      const entry = sn as typeof sn & { fitted?: boolean; status_key?: string; note?: string; reads?: string[] };
      return {
        id: sn.id,
        fitted: entry.fitted ?? true,
        role: sn.role,
        bus: sn.bus,
        address: sn.address,
        sampleRateHz: sn.sample_rate_hz,
        statusKey: entry.status_key ?? sn.id,
        reads: Array.isArray(entry.reads) ? [...entry.reads] : null,
        note: entry.note ?? '',
      };
    }),
    adsChannels: raw.ads1115_channels.map((c) => ({
      channel: c.channel,
      signal: c.signal,
      dividerRatio: c.divider_ratio,
      note: c.note,
    })),
    groupVoltageFormulas: raw.group_voltage_formulas.map((g) => ({ ...g })),
    probes: raw.temperature_probes.map((pr) => ({
      id: pr.id,
      packetKey: pr.packet_key,
      role: pr.role as ProbeRole,
      label: pr.label,
      nearestGroups: [...pr.nearest_groups],
      threshold: THRESHOLD_KEY_MAP[pr.threshold] ?? 'cellOverTemperatureC',
    })),
    packLayout: buildPackLayout(raw.pack_layout),
    loadBank: {
      fitted: raw.load_bank.fitted ?? true,
      fittedNote: raw.load_bank.fitted_note ?? '',
      description: raw.load_bank.description,
      resistanceOhm: raw.load_bank.resistance_ohm,
      switch: raw.load_bank.switch,
      idleCurrentA: raw.load_bank.electronics_idle_current_a,
      nominalCurrentA: round(nominalVoltageV / raw.load_bank.resistance_ohm, 2),
      nominalPowerW: round((nominalVoltageV * nominalVoltageV) / raw.load_bank.resistance_ohm, 1),
    },
    charger: {
      mode: raw.charger.mode,
      voltageV: raw.charger.voltage_v,
      currentA: raw.charger.current_a,
      taperStopCurrentA: raw.charger.taper_stop_current_a,
    },
    protection: {
      fuseA: raw.protection.fuse_a,
      connectors: raw.protection.connectors,
      authority: raw.protection.authority,
    },
    socMethod: raw.soc_method,
    thresholds,
    timeouts: {
      streamStaleMs: raw.timeouts.stream_stale_seconds * 1000,
      bmsLinkLostMs: raw.timeouts.bms_link_lost_seconds * 1000,
      piLinkLostMs: raw.timeouts.pi_link_lost_seconds * 1000,
      sensorStuckMs: raw.timeouts.sensor_stuck_seconds * 1000,
    },
    alerts: {
      hysteresisRelative: raw.alerts?.hysteresis_relative ?? 0.01,
      hysteresisTemperatureC: raw.alerts?.hysteresis_temperature_c ?? 0.5,
    },
  };
}

/**
 * Validates a document fetched from GET /api/v1/config. Returns null when it does not
 * look like the shared hardware document, so a bad response can never replace the
 * bundled copy.
 */
export function parseBackendHardwareConfig(body: unknown): HardwareConfig | null {
  if (!body || typeof body !== 'object') return null;
  const raw = body as Partial<RawHardwareConfig>;
  const pack = raw.pack;
  const ok =
    typeof raw.config_version === 'string' &&
    !!pack &&
    Number.isInteger(pack.series_count) &&
    pack.series_count > 0 &&
    Number.isInteger(pack.parallel_count) &&
    pack.parallel_count > 0 &&
    !!pack.cell &&
    typeof pack.cell.nominal_voltage_v === 'number' &&
    !!raw.thresholds &&
    Object.keys(THRESHOLD_KEY_MAP).every((k) => {
      const t = (raw.thresholds as Record<string, { warning?: unknown; critical?: unknown }>)[k];
      return !!t && typeof t.warning === 'number' && typeof t.critical === 'number';
    }) &&
    Array.isArray(raw.temperature_probes) &&
    Array.isArray(raw.sensors) &&
    Array.isArray(raw.ads1115_channels) &&
    !!raw.load_bank &&
    !!raw.charger &&
    !!raw.timeouts &&
    !!raw.bms &&
    !!raw.controller &&
    !!raw.edge_computer &&
    !!raw.esp32_pi_link &&
    !!raw.protection &&
    Array.isArray(raw.group_voltage_formulas);
  if (!ok) return null;
  try {
    return buildHardwareConfig(raw as RawHardwareConfig, 'BACKEND');
  } catch {
    return null;
  }
}

/** The copy bundled with the dashboard (used whenever the backend is not connected). */
export const BUNDLED_HARDWARE: HardwareConfig = buildHardwareConfig(rawBundled, 'BUNDLED');

/** The raw shared document, for tests that compare it with the backend copy. */
export const BUNDLED_HARDWARE_RAW: RawHardwareConfig = rawBundled;

export function probeThreshold(hw: HardwareConfig, probe: ProbeSpec): ThresholdPair {
  return hw.thresholds[probe.threshold];
}

/** Why a capacity test cannot start in a build without load switching (same text as the backend). */
export const LOAD_BANK_NOT_FITTED = 'Load bank not fitted in this build - capacity tests need a controlled discharge';

/** True when the sensor is in the file and fitted in this build. */
export function sensorFitted(hw: HardwareConfig, sensorId: string): boolean {
  return hw.sensors.some((sn) => sn.id === sensorId && sn.fitted);
}

/**
 * A probe that measures the pack itself: on a cell group, or one of the DALY's NTC probes
 * (inside the pack, position not mapped). Heatsink and ambient probes are not pack probes.
 */
export function isPackProbe(probe: ProbeSpec): boolean {
  return probe.role === 'CELL' || probe.role === 'BMS_NTC';
}

export interface MeasurementSources {
  /** Pack voltage and current: the INA226 when fitted, otherwise the DALY's own readings. */
  pack: 'INA226' | 'DALY';
  /** Series-group voltages: the ADS1115 taps when fitted, otherwise the DALY cell voltages. */
  groups: 'ADS1115' | 'DALY';
  /** TEMP-01..: DS18B20 probes when fitted, otherwise the DALY NTC probes. */
  temperatures: 'DS18B20' | 'DALY';
  /** Second current source for a cross-check, or null when there is none. */
  currentCrossCheck: 'ACS758-50B' | null;
}

/** Which fitted sensor each quantity comes from (same decision as the backend's config). */
export function measurementSources(hw: HardwareConfig): MeasurementSources {
  return {
    pack: sensorFitted(hw, 'INA226') ? 'INA226' : 'DALY',
    groups: sensorFitted(hw, 'ADS1115') ? 'ADS1115' : 'DALY',
    temperatures: sensorFitted(hw, 'DS18B20') ? 'DS18B20' : 'DALY',
    currentCrossCheck: sensorFitted(hw, 'ACS758-50B') ? 'ACS758-50B' : null,
  };
}

/** True when the firmware reads this channel of a fitted part (e.g. MPU6050 "gyroscope"). */
export function channelRead(hw: HardwareConfig, sensorId: string, channel: string): boolean {
  const sn = hw.sensors.find((x) => x.id === sensorId);
  return !!sn && sn.fitted && (sn.reads === null || sn.reads.includes(channel));
}

/** "CAN 250 kbit/s via TJA1050" (only the parts the config states). */
export function bmsLinkText(hw: HardwareConfig): string {
  const { bus, bitrateKbps, transceiver } = hw.bms.link;
  return [bus, bitrateKbps !== null ? `${bitrateKbps} kbit/s` : null, transceiver ? `via ${transceiver}` : null]
    .filter(Boolean)
    .join(' ');
}

/** Source text for a sensor, e.g. "INA226 · 0x40 · 1 Hz". */
export function sensorSource(hw: HardwareConfig, sensorId: string): string {
  const sn = hw.sensors.find((x) => x.id === sensorId);
  if (!sn) return sensorId;
  return `${sn.id} · ${sn.address} · ${sn.sampleRateHz} Hz`;
}

export interface GaugeRange {
  min: number;
  max: number;
  /** Warning limit (same number the alert rules use), or null when the scale has none. */
  warning: number | null;
  critical: number | null;
}

/**
 * Scale ranges for gauges and charts. Every limit shown comes from the thresholds above,
 * so a display can never disagree with the alert rules.
 */
export function gaugeRanges(hw: HardwareConfig): {
  packVoltage: GaugeRange;
  cellVoltage: GaugeRange;
  dischargeCurrent: GaugeRange;
  chargeCurrent: GaugeRange;
  power: GaugeRange;
  cellTemperature: GaugeRange;
  heatsinkTemperature: GaugeRange;
  imbalanceMv: GaugeRange;
} {
  const t = hw.thresholds;
  const s = hw.pack.seriesCount;
  return {
    packVoltage: {
      min: hw.pack.cutoffVoltageV,
      max: round(s * t.cellOverVoltageV.critical, 2),
      warning: round(s * t.cellOverVoltageV.warning, 2),
      critical: round(s * t.cellOverVoltageV.critical, 2),
    },
    cellVoltage: {
      min: hw.pack.cellCutoffVoltageV,
      max: t.cellOverVoltageV.critical,
      warning: t.cellOverVoltageV.warning,
      critical: t.cellOverVoltageV.critical,
    },
    dischargeCurrent: {
      min: 0,
      max: round(t.dischargeOverCurrentA.critical * 1.2, 1),
      warning: t.dischargeOverCurrentA.warning,
      critical: t.dischargeOverCurrentA.critical,
    },
    chargeCurrent: {
      min: 0,
      max: round(t.chargeOverCurrentA.critical * 1.2, 1),
      warning: t.chargeOverCurrentA.warning,
      critical: t.chargeOverCurrentA.critical,
    },
    power: {
      min: -round(hw.charger.voltageV * t.chargeOverCurrentA.critical, 0),
      max: round(hw.pack.fullChargeVoltageV * t.dischargeOverCurrentA.critical, 0),
      warning: null,
      critical: null,
    },
    cellTemperature: {
      min: 0,
      max: round(t.cellOverTemperatureC.critical + 10, 0),
      warning: t.cellOverTemperatureC.warning,
      critical: t.cellOverTemperatureC.critical,
    },
    heatsinkTemperature: {
      min: 0,
      max: round(t.heatsinkOverTemperatureC.critical + 15, 0),
      warning: t.heatsinkOverTemperatureC.warning,
      critical: t.heatsinkOverTemperatureC.critical,
    },
    imbalanceMv: {
      min: 0,
      max: round(t.cellImbalanceMv.critical * 1.5, 0),
      warning: t.cellImbalanceMv.warning,
      critical: t.cellImbalanceMv.critical,
    },
  };
}
