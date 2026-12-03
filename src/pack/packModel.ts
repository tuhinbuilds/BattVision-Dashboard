/**
 * Pure mapping from a telemetry snapshot to what the pack visual shows. Shared by the
 * 3D pack and the 2D fallback so both always agree, and unit-tested.
 *
 * - SoC drives the inner glow level of every cell (one pack SoC: cells are not measured
 *   individually).
 * - A cell's temperature is interpolated from its nearest CELL probe (T1 near S1/S2,
 *   T2 near S3/S4 in the shared config); the heatsink and ambient probes never tint a cell.
 *   A probe with no mapped position (the DALY's NTC probes, role BMS_NTC) tints no group either.
 * - Group voltage is the ADS1115 tap reading; the DALY reports one voltage per series
 *   position, so both parallel cells of a group share that reading.
 * - Alerts are placed where they happen: a rule targeting S3 pulses S3, a rule on T1
 *   pulses the T1 probe.
 */
import type { HardwareConfig, ProbeSpec } from '../config/hardware';
import { isValidNumber, safeMean } from '../lib/format';
import type { RuleResult } from '../rules/ruleEngine';
import type { Measurement, Provenance, TelemetrySnapshot } from '../types/measurement';
import { flowOf, type Flow } from '../ui/flow';

export type AlertLevel = 'none' | 'warning' | 'critical';

export interface ProbeView {
  id: string;
  label: string;
  role: ProbeSpec['role'];
  value: number | null;
  provenance: Provenance;
  stale: boolean;
  warningC: number;
  criticalC: number;
  /** 0 = cool, 1 = at the warning limit, 2 = at the critical limit (null if no reading). */
  heat: number | null;
  alert: AlertLevel;
}

export interface GroupView {
  id: string; // "S1"
  index: number; // 0-based
  voltage: Measurement;
  bmsVoltage: Measurement;
  /** Deviation from the mean of all group voltages, in mV (null if any group is missing). */
  deviationMv: number | null;
  /** Nearest cell probe (by config), its reading tints the cells. */
  probe: ProbeView | null;
  alert: AlertLevel;
  /** Rule names currently firing for this group or its probe. */
  alertNames: string[];
}

export interface PackView {
  live: boolean;
  provenance: Provenance;
  stale: boolean;
  flow: Flow;
  /** 0..1, |I| relative to the discharge warning limit. */
  magnitude: number;
  current: number | null;
  soc: number | null; // %
  groups: GroupView[];
  probes: ProbeView[];
  heatsink: ProbeView | null;
  ambient: ProbeView | null;
  /** False = no load bank in the build: the drawings end the current path at B+. */
  loadBank: boolean;
  imbalanceMv: number | null;
  reason: string | null;
}

function worst(a: AlertLevel, b: AlertLevel): AlertLevel {
  const rank = { none: 0, warning: 1, critical: 2 };
  return rank[b] > rank[a] ? b : a;
}

function levelOf(r: RuleResult): AlertLevel {
  return r.state === 'CRITICAL' ? 'critical' : r.state === 'WARNING' ? 'warning' : 'none';
}

/** 0 at 20 °C (or below), 1 at the probe's warning limit, 2 at its critical limit. */
export function heatIndex(value: number | null, warningC: number, criticalC: number, coolC = 20): number | null {
  if (!isValidNumber(value)) return null;
  if (value <= warningC) return Math.max(0, (value - coolC) / (warningC - coolC));
  return Math.min(2.2, 1 + (value - warningC) / (criticalC - warningC));
}

export function buildPackView(s: TelemetrySnapshot, hw: HardwareConfig, rules: RuleResult[]): PackView {
  const flow = flowOf(s.packCurrent);
  const current = s.packCurrent.value;
  const ref = hw.thresholds.dischargeOverCurrentA.warning;
  const magnitude = flow === 'none' || !isValidNumber(current) ? 0 : Math.min(1, Math.abs(current) / ref);

  const active = rules.filter((r) => r.state === 'WARNING' || r.state === 'CRITICAL');
  const alertFor = (kind: 'GROUP' | 'PROBE', id: string): RuleResult[] =>
    active.filter((r) => r.target.kind === kind && r.target.id === id);

  const probes: ProbeView[] = hw.probes.map((p, k) => {
    const m = s.temperatures[k];
    const limits = hw.thresholds[p.threshold];
    const firing = alertFor('PROBE', p.id);
    return {
      id: p.id,
      label: p.label,
      role: p.role,
      value: m?.value ?? null,
      provenance: m?.provenance ?? 'UNAVAILABLE',
      stale: m?.stale ?? false,
      warningC: limits.warning,
      criticalC: limits.critical,
      heat: heatIndex(m?.value ?? null, limits.warning, limits.critical),
      alert: firing.reduce<AlertLevel>((a, r) => worst(a, levelOf(r)), 'none'),
    };
  });

  const volts = s.groupVoltages.map((g) => g.value);
  const mean = volts.every(isValidNumber) ? safeMean(volts) : null;

  const groups: GroupView[] = s.groupVoltages.map((g, i) => {
    const id = `S${i + 1}`;
    const probeIndex = hw.probes.findIndex((p) => p.role === 'CELL' && p.nearestGroups.includes(i + 1));
    const probe = probeIndex >= 0 ? probes[probeIndex] : null;
    const firing = [...alertFor('GROUP', id), ...(probe ? alertFor('PROBE', probe.id) : [])];
    return {
      id,
      index: i,
      voltage: g,
      bmsVoltage: s.bms.cellVoltages[i] ?? { value: null, provenance: 'UNAVAILABLE', source: 'No DALY frame', at: null, stale: false },
      deviationMv: mean !== null && isValidNumber(g.value) ? Math.round((g.value - mean) * 1000) : null,
      probe,
      alert: alertFor('GROUP', id).reduce<AlertLevel>((a, r) => worst(a, levelOf(r)), 'none'),
      alertNames: firing.map((r) => r.name),
    };
  });

  return {
    live: s.provenance !== 'UNAVAILABLE' && !s.stale,
    provenance: s.provenance,
    stale: s.stale,
    flow,
    magnitude,
    current: isValidNumber(current) ? current : null,
    // the glow follows the BMS SOC (the DALY's own value), like the SoC tile
    soc: isValidNumber(s.bms.soc.value) ? Math.max(0, Math.min(100, s.bms.soc.value)) : null,
    groups,
    probes,
    heatsink: probes.find((p) => p.role === 'LOAD_HEATSINK') ?? null,
    ambient: probes.find((p) => p.role === 'AMBIENT') ?? null,
    loadBank: hw.loadBank.fitted,
    imbalanceMv: s.imbalanceMv.value,
    reason: s.unavailableReason,
  };
}

/** Temperature tint for a cap / heatsink: neutral grey -> olivine-warm -> ember -> flare. */
export function heatColor(heat: number | null): string {
  if (heat === null) return '#3a4440';
  if (heat < 0.6) return mix('#8a968e', '#c9d6a8', heat / 0.6);
  if (heat < 1) return mix('#c9d6a8', '#ffb547', (heat - 0.6) / 0.4);
  return mix('#ffb547', '#ff6a5a', Math.min(1, heat - 1));
}

export function mix(a: string, b: string, t: number): string {
  const pa = parseInt(a.slice(1), 16);
  const pb = parseInt(b.slice(1), 16);
  const c = (shift: number) => {
    const x = (pa >> shift) & 255;
    const y = (pb >> shift) & 255;
    return Math.round(x + (y - x) * Math.max(0, Math.min(1, t)));
  };
  return `#${((c(16) << 16) | (c(8) << 8) | c(0)).toString(16).padStart(6, '0')}`;
}

export const FLOW_COLOR: Record<Flow, string> = {
  discharge: '#b6e35a',
  charge: '#4fd8e8',
  rest: '#a9b4ac',
  none: '#3a4440',
};

/** One-line tooltip text for a group (hover / tap). */
export function groupTooltip(g: GroupView): string {
  const v = isValidNumber(g.voltage.value) ? `${g.voltage.value.toFixed(3)} V` : '—';
  const d = g.deviationMv === null ? '' : ` · ${g.deviationMv > 0 ? '+' : ''}${g.deviationMv} mV vs mean`;
  const t =
    g.probe && isValidNumber(g.probe.value)
      ? ` · ${g.probe.value.toFixed(1)} °C, interpolated from ${g.probe.id} (${g.probe.label})`
      : g.probe
      ? ` · temperature unknown: ${g.probe.id} has no reading`
      : '';
  return `${g.id} · ${v}${d}${t}`;
}
