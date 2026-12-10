/**
 * Deterministic bench simulator for the pack described by the hardware config
 * (4S3P LiFePO4, 14.6 V / 5 A CC-CV charger). It simulates the build in the config:
 * in the hardware as built the DALY reports every pack value (over CAN), so each frame
 * carries a DALY frame with the pack voltage and current at the DALY's resolution, its four
 * NTC temperatures and its own charge state; the MPU6050 gives vibration RMS / peak over a
 * 1 s window. There is no load switching (load_bank.fitted = false): the discharge profile
 * is an external load on the pack, and the frame never reports the load as switched on.
 * Every value the dashboard shows from it is labelled SIMULATED.
 *
 * Pure functions only: the same state and inputs always give the same frame. All
 * randomness comes from a seeded PRNG carried in the state; nothing reads the clock.
 *
 * Demo scenarios are injected at the physical level (a probe temperature, a group
 * voltage, a missing frame), so every value derived later - means, history, the pack
 * visual, the alert rules - sees the same fault.
 */
import { isPackProbe, type HardwareConfig } from '../config/hardware';
import type { SimPhase } from '../types/measurement';
import type { DemoScenarioId, SimulationProfile } from '../types/telemetry';

/** Resistance of one series group (two cells in parallel, incl. contacts), in ohms. */
const GROUP_RESISTANCE_OHM = 0.014;
/** Extra per-cell voltage at full charger current when the cell is full (the steep end-of-charge rise). */
const TOP_OF_CHARGE_ETA_V = 4.5;
/** Thermal resistance and time constants. */
const CELL_THETA_C_PER_W = 2.2;
const CELL_TAU_S = 900;
const HEATSINK_THETA_C_PER_W = 0.42;
const HEATSINK_TAU_S = 200;
/** Surface-charge relaxation after charging stops. */
const RELAX_TAU_REST_S = 300;
const RELAX_TAU_LOAD_S = 40;
/** How quickly an injected fault ramps in or out (real seconds, not accelerated). */
const SCENARIO_TAU_S = 6;

const OVERHEAT_TARGET_C = 48;
const HEATSINK_HOT_TARGET_C = 75;
const IMBALANCE_OFFSET_V = -0.07;
const IMBALANCE_GROUP_INDEX = 2; // series group 3

const AMBIENT_BASE_C = 26;
const BMS_CYCLE_COUNT = 14;

/** Resting open-circuit voltage of one LiFePO4 cell versus state of charge. */
const OCV_TABLE: readonly (readonly [number, number])[] = [
  [0, 2.5],
  [5, 2.95],
  [10, 3.15],
  [20, 3.22],
  [50, 3.28],
  [90, 3.33],
  [99, 3.38],
  [100, 3.42],
];

export function cellOcv(socPct: number): number {
  const s = Math.max(0, Math.min(100, socPct));
  for (let i = 1; i < OCV_TABLE.length; i++) {
    const [s1, v1] = OCV_TABLE[i];
    if (s <= s1) {
      const [s0, v0] = OCV_TABLE[i - 1];
      return v0 + ((s - s0) / (s1 - s0)) * (v1 - v0);
    }
  }
  return OCV_TABLE[OCV_TABLE.length - 1][1];
}

function clamp01(x: number): number {
  return Math.max(0, Math.min(1, x));
}

function round(value: number, decimals: number): number {
  const f = 10 ** decimals;
  return Math.round(value * f) / f;
}

/** Small fixed OCV offsets between series groups (sum to zero). */
function groupOffsets(seriesCount: number): number[] {
  const raw = Array.from({ length: seriesCount }, (_, i) => 0.003 * Math.sin(i * 1.7 + 0.4));
  const mean = raw.reduce((a, b) => a + b, 0) / seriesCount;
  return raw.map((v) => v - mean);
}

/**
 * The DALY measures the same groups with its own ADC, so its readings differ slightly
 * from the ADS1115 taps. The simulated offset is 0 to -2 mV (never positive) so that a
 * normal end of charge at exactly 3.65 V per cell stays at the warning limit instead of
 * 1-2 mV above it. On real hardware a positive sensor offset at the charger setpoint WILL
 * cross a strict "> 3.65 V" warning; that needs calibration or a debounce (see PROGRESS.md).
 */
function bmsReadingOffset(index: number): number {
  return -0.001 * (1 + Math.cos(index * 2.3));
}

export interface SimState {
  /** PRNG state (mulberry32). */
  rng: number;
  tick: number;
  /** Simulated seconds elapsed (real seconds x time acceleration). */
  simTimeSec: number;
  socPct: number;
  /** Temperature rise above ambient for each CELL probe, in hardware-config order. */
  cellRiseC: number[];
  heatsinkRiseC: number;
  /** Per-cell surface charge left from charging; decays at rest. */
  relaxV: number;
  chargeComplete: boolean;
  dischargeCutoff: boolean;
  /** 0..1 ramps for the injected faults. */
  overheatBlend: number;
  heatsinkBlend: number;
  imbalanceBlend: number;
}

export interface SimInput {
  profile: SimulationProfile;
  scenario: DemoScenarioId;
  /** Real seconds since the previous step. */
  dtSec: number;
  /** Simulated seconds per real second (1 = real time). */
  timeAccel: number;
  /** Timestamp to stamp on the frame (epoch ms). */
  atMs: number;
}

export interface SimBmsFrame {
  cellVoltages: number[];
  socPct: number;
  chargeMosOn: boolean;
  dischargeMosOn: boolean;
  cycleCount: number;
  /** Pack voltage and current as the DALY reports them (0.1 V / 0.1 A steps; + = charge, - = discharge). */
  packVoltage: number;
  current: number;
  /** The DALY's own charge state. */
  state: 'IDLE' | 'CHARGE' | 'DISCHARGE';
  /** Protection flags: the simulator models none (its cut-off only switches discharge off). */
  protectionFlags: string[];
  remainingAh: number;
  /** NTC temperatures in whole °C, one per probe (null = probe not reporting). */
  ntc: (number | null)[];
}

export interface SimFrame {
  atMs: number;
  /** Simulated seconds since the simulator started (wall time x time acceleration). */
  simTimeSec: number;
  tick: number;
  phase: SimPhase;
  packVoltage: number;
  /** Canonical: positive = charge, negative = discharge. power = V * I. */
  packCurrent: number;
  power: number;
  socPct: number;
  groupVoltages: number[];
  /** ACS758 cross-check reading. */
  acsCurrent: number;
  /** One entry per probe in hardware-config order; null = probe not answering. */
  temps: (number | null)[];
  accel: { x: number; y: number; z: number };
  gyro: { x: number; y: number; z: number };
  /** Vibration over a 1 s window, gravity removed (as the firmware reports it), in g. */
  vibrationRmsG: number;
  vibrationPeakG: number;
  /** True only when the build can switch a load bank and the profile switched it on. */
  loadOn: boolean;
  /** null = no DALY frame this tick. */
  bms: SimBmsFrame | null;
  /** false = the frame never reaches the dashboard (Pi link lost). */
  delivered: boolean;
}

export function createInitialSimState(
  hw: HardwareConfig,
  profile: SimulationProfile = 'LOAD_DISCHARGE',
  seed = 0x4b56_2a17
): SimState {
  // Probes in the pack (cell probes, or the DALY's NTC probes) warm with the cells.
  const cellProbeCount = hw.probes.filter(isPackProbe).length;
  // Start thermally settled for the chosen profile so the first frame is plausible.
  const loadCurrent = profile === 'LOAD_DISCHARGE' ? hw.loadBank.nominalCurrentA + hw.loadBank.idleCurrentA : 0;
  const chargeCurrent = profile === 'CC_CV_CHARGE' ? hw.charger.currentA : 0;
  const i = Math.max(loadCurrent, chargeCurrent);
  const cellRise = i * i * GROUP_RESISTANCE_OHM * hw.pack.seriesCount * CELL_THETA_C_PER_W * 0.8;
  const heatsinkRise = profile === 'LOAD_DISCHARGE' ? hw.loadBank.nominalPowerW * HEATSINK_THETA_C_PER_W * 0.9 : 0;
  return {
    rng: seed | 0,
    tick: 0,
    simTimeSec: 0,
    socPct: 78,
    cellRiseC: Array.from({ length: cellProbeCount }, (_, k) => cellRise * (1 + 0.15 * k)),
    heatsinkRiseC: heatsinkRise,
    relaxV: 0,
    chargeComplete: false,
    dischargeCutoff: false,
    overheatBlend: 0,
    heatsinkBlend: 0,
    imbalanceBlend: 0,
  };
}

export function stepSimulation(
  prev: SimState,
  input: SimInput,
  hw: HardwareConfig
): { state: SimState; frame: SimFrame } {
  const { profile, scenario, atMs } = input;
  const dtReal = Math.max(0, input.dtSec);
  const dtSim = dtReal * Math.max(0, input.timeAccel);
  const S = hw.pack.seriesCount;

  // --- seeded noise ---
  let rng = prev.rng;
  const noise = (): number => {
    rng = (rng + 0x6d2b79f5) | 0;
    let r = Math.imul(rng ^ (rng >>> 15), 1 | rng);
    r = (r + Math.imul(r ^ (r >>> 7), 61 | r)) ^ r;
    return (((r ^ (r >>> 14)) >>> 0) / 4294967296) * 2 - 1; // -1..1
  };

  // --- injected-fault ramps (real time, so a demo reacts in seconds at any acceleration) ---
  const ramp = (current: number, active: boolean): number =>
    current + ((active ? 1 : 0) - current) * (1 - Math.exp(-dtReal / SCENARIO_TAU_S));
  const overheatBlend = ramp(prev.overheatBlend, scenario === 'CELL_OVERHEAT');
  const heatsinkBlend = ramp(prev.heatsinkBlend, scenario === 'HEATSINK_HOT');
  const imbalanceBlend = ramp(prev.imbalanceBlend, scenario === 'CELL_IMBALANCE');

  // --- electrical model ---
  let socPct = prev.socPct;
  let chargeComplete = prev.chargeComplete && socPct >= 99;
  let dischargeCutoff = prev.dischargeCutoff && profile !== 'CC_CV_CHARGE';
  let relaxV = prev.relaxV;

  const topBalance = clamp01((socPct - 88) / 6); // top balancing removes the spread before CV starts
  const offsets = groupOffsets(S).map((o, i) => {
    const injected = i === IMBALANCE_GROUP_INDEX ? IMBALANCE_OFFSET_V * imbalanceBlend : 0;
    return o * (1 - topBalance) + injected;
  });
  const sumOffsets = offsets.reduce((a, b) => a + b, 0);
  const rPack = GROUP_RESISTANCE_OHM * S;
  const ocv = cellOcv(socPct);
  const emf = S * (ocv + relaxV) + sumOffsets;

  const rLoad = hw.loadBank.resistanceOhm;
  const idleA = hw.loadBank.idleCurrentA;
  const chargeA = hw.charger.currentA;
  const cvVoltage = hw.charger.voltageV;
  const topFactor = clamp01((socPct - 94) / 6) ** 2;

  let dischargeA = 0; // internal physics: discharge current, positive = discharge (emitted canonical: + = charge)
  let phase: SimPhase = 'REST';
  let loadOn = false;
  let etaCell = 0; // per-cell end-of-charge rise

  if (profile === 'BENCH_IDLE') {
    dischargeA = idleA;
    phase = 'IDLE';
  } else if (profile === 'LOAD_DISCHARGE') {
    if (dischargeCutoff) {
      phase = 'DISCHARGE_CUTOFF';
    } else {
      // A resistive load of the config's load-bank value. Without load switching in the build
      // it is an external load on the pack, so the load-on flag stays false.
      const v = (emf - idleA * rPack) / (1 + rPack / rLoad);
      dischargeA = v / rLoad + idleA;
      loadOn = hw.loadBank.fitted;
      phase = 'DISCHARGE';
    }
  } else if (profile === 'CC_CV_CHARGE') {
    if (chargeComplete) {
      phase = 'CHARGE_COMPLETE';
    } else {
      const vAtFullCurrent = emf + chargeA * rPack + S * TOP_OF_CHARGE_ETA_V * topFactor;
      if (vAtFullCurrent < cvVoltage) {
        dischargeA = -chargeA;
        etaCell = TOP_OF_CHARGE_ETA_V * topFactor;
        phase = 'CHARGE_CC';
      } else {
        const iCv = (cvVoltage - emf) / (rPack + (S * TOP_OF_CHARGE_ETA_V * topFactor) / chargeA);
        if (iCv <= hw.charger.taperStopCurrentA || socPct >= 99.98) {
          // Taper reached: the charger stops and SoC is reset to 100 %.
          chargeComplete = true;
          socPct = 100;
          relaxV = Math.max(0, (cvVoltage - sumOffsets) / S - cellOcv(100));
          phase = 'CHARGE_COMPLETE';
        } else {
          dischargeA = -iCv;
          etaCell = TOP_OF_CHARGE_ETA_V * topFactor * (iCv / chargeA);
          phase = 'CHARGE_CV';
        }
      }
    }
  }

  const ocvNow = phase === 'CHARGE_COMPLETE' ? cellOcv(socPct) : ocv;
  const inCv = phase === 'CHARGE_CV';
  const groupTrue = offsets.map((o) => ocvNow + relaxV + o - dischargeA * GROUP_RESISTANCE_OHM + etaCell);

  // Under-voltage cut-off: the DALY opens its discharge MOSFET.
  if (phase === 'DISCHARGE') {
    const packTrue = groupTrue.reduce((a, b) => a + b, 0);
    if (Math.min(...groupTrue) <= hw.pack.cellCutoffVoltageV || packTrue <= hw.pack.cutoffVoltageV) {
      dischargeCutoff = true;
    }
  }

  // ADC noise (none while the charger regulates the voltage in CV).
  const groupVoltages = groupTrue.map((v) => round(v + (inCv ? 0 : noise() * 0.0004), 3));
  const packVoltage = round(
    groupTrue.reduce((a, b) => a + b, 0) + (inCv ? 0 : noise() * 0.0006),
    3
  );
  // Emitted current is canonical (+ = charge, - = discharge), as the DALY reports it.
  const measuredCurrent = dischargeA === 0 ? 0 : round(-(dischargeA + noise() * 0.008), 3);
  const power = round(packVoltage * measuredCurrent, 2);
  const acsCurrent = round(-dischargeA + 0.06 + noise() * 0.04, 2);

  // --- state of charge (coulomb counting on the true current) ---
  if (phase !== 'CHARGE_COMPLETE') {
    socPct = Math.max(0, Math.min(100, socPct - ((dischargeA * dtSim) / 3600 / hw.pack.capacityAh) * 100));
  }

  // --- surface-charge relaxation ---
  if (dischargeA < 0) {
    relaxV = 0;
  } else if (phase !== 'CHARGE_COMPLETE' || prev.chargeComplete) {
    const tau = dischargeA > 0.5 ? RELAX_TAU_LOAD_S : RELAX_TAU_REST_S;
    relaxV = relaxV * Math.exp(-dtSim / tau);
    if (relaxV < 1e-5) relaxV = 0;
  }

  // --- thermal model (simulated time) ---
  const simTimeSec = prev.simTimeSec + dtSim;
  const ambientC = AMBIENT_BASE_C + 0.4 * Math.sin((2 * Math.PI * simTimeSec) / 3600);
  const approach = (value: number, target: number, tau: number): number =>
    value + (target - value) * (1 - Math.exp(-dtSim / tau));

  const cellHeatW = dischargeA * dischargeA * rPack;
  const cellRiseC = prev.cellRiseC.map((rise, k) =>
    approach(rise, cellHeatW * CELL_THETA_C_PER_W * (1 + 0.15 * k), CELL_TAU_S)
  );
  const loadPowerW = loadOn ? (packVoltage * packVoltage) / rLoad : 0;
  const heatsinkRiseC = approach(prev.heatsinkRiseC, loadPowerW * HEATSINK_THETA_C_PER_W, HEATSINK_TAU_S);

  let cellProbeIndex = 0;
  const temps: (number | null)[] = hw.probes.map((probe) => {
    let natural: number;
    if (isPackProbe(probe)) {
      natural = ambientC + (cellRiseC[cellProbeIndex] ?? 0);
      cellProbeIndex += 1;
    } else if (probe.role === 'LOAD_HEATSINK') {
      natural = ambientC + heatsinkRiseC;
    } else {
      natural = ambientC;
    }
    let value = natural;
    if (probe.id === 'T1') value = natural + overheatBlend * (OVERHEAT_TARGET_C - natural);
    if (probe.role === 'LOAD_HEATSINK') value = natural + heatsinkBlend * (HEATSINK_HOT_TARGET_C - natural);
    const reading = value + noise() * 0.03;
    if (scenario === 'PROBE_DISCONNECTED' && probe.id === 'T2') return null;
    // 0.0625 degC steps (DS18B20 resolution). The DALY's NTC probes report coarser steps;
    // DEMO does not imitate that.
    return round(Math.round(reading / 0.0625) * 0.0625, 2);
  });

  // --- MPU6050: a bench pack barely moves; a running load adds a little hum ---
  const vib = 0.0035 + (dischargeA > 1 ? 0.0025 : 0);
  const accel = {
    x: round(noise() * vib, 4),
    y: round(noise() * vib, 4),
    z: round(1 + noise() * vib, 4),
  };
  const gyro = {
    x: round(noise() * 0.12, 2),
    y: round(noise() * 0.12, 2),
    z: round(noise() * 0.12, 2),
  };
  const dz = accel.z - 1;
  // RMS and peak over a 1 s window, as the firmware reports them: the window's RMS sits near
  // the hum level, its peak about three times higher.
  const vibrationRmsG = round(vib * (0.75 + 0.1 * noise()), 4);
  const vibrationPeakG = round(Math.max(vibrationRmsG, Math.abs(accel.x), Math.abs(accel.y), Math.abs(dz), vibrationRmsG * (2.8 + 0.4 * noise())), 4);

  // --- DALY frame (0.1 V / 0.1 A pack readings, mV cells, whole-degree NTC probes) ---
  const daly01 = (x: number): number => round(Math.round(x * 10) / 10, 1);
  const bms: SimBmsFrame | null =
    scenario === 'BMS_LINK_LOST'
      ? null
      : {
          cellVoltages: groupVoltages.map((v, i) => round(v + bmsReadingOffset(i), 3)),
          socPct: round(socPct, 1),
          chargeMosOn: true,
          dischargeMosOn: !dischargeCutoff,
          cycleCount: BMS_CYCLE_COUNT,
          packVoltage: daly01(packVoltage),
          current: dischargeA === 0 ? 0 : daly01(measuredCurrent),
          state: dischargeA > 0.5 ? 'DISCHARGE' : dischargeA < -0.5 ? 'CHARGE' : 'IDLE',
          protectionFlags: [],
          remainingAh: round((socPct / 100) * hw.pack.capacityAh, 3),
          ntc: temps.map((t) => (t === null ? null : Math.round(t))),
        };

  const tick = prev.tick + 1;
  return {
    state: {
      rng,
      tick,
      simTimeSec,
      socPct,
      cellRiseC,
      heatsinkRiseC,
      relaxV,
      chargeComplete,
      dischargeCutoff,
      overheatBlend,
      heatsinkBlend,
      imbalanceBlend,
    },
    frame: {
      atMs,
      simTimeSec,
      tick,
      phase,
      packVoltage,
      packCurrent: measuredCurrent,
      power,
      socPct: round(socPct, 2),
      groupVoltages,
      acsCurrent,
      temps,
      accel,
      gyro,
      vibrationRmsG,
      vibrationPeakG,
      loadOn,
      bms,
      delivered: scenario !== 'PI_LINK_LOST',
    },
  };
}
