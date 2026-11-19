/**
 * Hardware model: the ONE frontend source of truth for the pack, sensors, load bank,
 * charger and alert thresholds (PRD v4.0).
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

export type ProbeRole = 'CELL' | 'LOAD_HEATSINK' | 'AMBIENT';

export interface ProbeSpec {
  /** "T1" .. "T4" */
  id: string;
  /** Key used in telemetry packets: "TEMP-01" .. "TEMP-04" */
  packetKey: string;
  role: ProbeRole;
  label: string;
  /** 1-based series-group numbers this probe sits next to (cell probes only). */
  nearestGroups: number[];
  /** Which thresholds entry applies to this probe. */
  threshold: ThresholdKey;
}

export interface SensorSpec {
  id: string;
  role: string;
  bus: string;
  address: string;
  sampleRateHz: number;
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
  /** e.g. "4S2P" (derived from the counts) */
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
  };
  controller: {
    model: string;
    gpioProvisional: boolean;
    gpio: Record<string, number>;
  };
  edgeComputer: { model: string; ramGb: number; storage: string; network: string };
  esp32PiLink: { primary: string; framing: string; baud: number; alternative: string };
  sensors: SensorSpec[];
  adsChannels: AdsChannelSpec[];
  groupVoltageFormulas: { group: string; formula: string }[];
  probes: ProbeSpec[];
  loadBank: {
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

/** Turns the shared JSON document (bundled, or fetched from the backend) into the typed model. */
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
    },
    controller: {
      model: raw.controller.model,
      gpioProvisional: raw.controller.gpio_provisional,
      gpio: { ...raw.controller.gpio },
    },
    edgeComputer: {
      model: raw.edge_computer.model,
      ramGb: raw.edge_computer.ram_gb,
      storage: raw.edge_computer.storage,
      network: raw.edge_computer.network,
    },
    esp32PiLink: { ...raw.esp32_pi_link },
    sensors: raw.sensors.map((sn) => ({
      id: sn.id,
      role: sn.role,
      bus: sn.bus,
      address: sn.address,
      sampleRateHz: sn.sample_rate_hz,
    })),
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
    loadBank: {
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
