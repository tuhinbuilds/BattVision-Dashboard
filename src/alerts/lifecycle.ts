/**
 * Alert lifecycle (fixes audit M-2): pure functions from rule results to alert instances.
 *
 *   rule fires            -> a new ACTIVE alert, with its detection time fixed for good
 *   operator acknowledges -> ACKNOWLEDGED (an escalation to CRITICAL makes it ACTIVE again)
 *   rule passes           -> CLEARED (INFO counts as passing: it is a note, not an alert)
 *   rule fires again      -> a NEW ACTIVE alert (the cleared one stays in the timeline)
 *   rule NOT_EVALUATED    -> unchanged: the condition is unknown, so nothing is cleared
 *
 * Debounce and hysteresis live in the rule engine, so a value hovering at a limit keeps one alert.
 * Called from store subscriptions, never inside a React state updater (audit M-3).
 */
import type { RuleResult, RuleTargetKind } from '../rules/ruleEngine';
import type { Provenance } from '../types/measurement';
import type { DataSourceMode } from '../types/telemetry';

export type AlertLifecycle = 'ACTIVE' | 'ACKNOWLEDGED' | 'CLEARED';
export type AlertSeverity = 'WARNING' | 'CRITICAL';

export interface AlertInstance {
  /** Stable and unique: rule, detection time and a random suffix. */
  id: string;
  ruleId: string;
  name: string;
  state: AlertLifecycle;
  /** Current level, and the worst level reached. */
  severity: AlertSeverity;
  peak: AlertSeverity;
  detectedAt: number;
  lastSeenAt: number;
  acknowledgedAt: number | null;
  clearedAt: number | null;
  clearReason: string | null;
  target: { kind: RuleTargetKind; id: string };
  firstObserved: string;
  lastObserved: string;
  peakObserved: string;
  /** Worst value seen while open (highest; lowest for under-voltage). */
  peakValue: number | null;
  lastValue: number | null;
  thresholdLabel: string;
  /** The DALY setting this rule warns ahead of ("3.65 V"), "" when the BMS has none. */
  bmsTripLabel: string;
  /** The hardware.json threshold the rule used last (state-dependent); null for rules without one. */
  limitKey: string | null;
  explanation: string;
  provenance: Provenance;
  mode: DataSourceMode;
}

export const ALERT_HISTORY_LIMIT = 300;

/** Rules where a lower value is worse; for every other rule higher is worse. */
const LOWER_IS_WORSE = new Set(['CELL_UNDER_VOLTAGE', 'PACK_UNDER_VOLTAGE', 'BMS_SOC', 'SOH_LEVEL']);
const worseValue = (ruleId: string, next: number | null, peak: number | null): boolean =>
  next !== null && (peak === null || (LOWER_IS_WORSE.has(ruleId) ? next < peak : next > peak));

const firing = (r: RuleResult): r is RuleResult & { state: AlertSeverity } => r.state === 'WARNING' || r.state === 'CRITICAL';

export function newAlertId(ruleId: string, at: number): string {
  return `${ruleId}-${at.toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
}

function trim(list: AlertInstance[]): AlertInstance[] {
  if (list.length <= ALERT_HISTORY_LIMIT) return list;
  const open = list.filter((a) => a.state !== 'CLEARED');
  const closed = list.filter((a) => a.state === 'CLEARED').sort((a, b) => b.detectedAt - a.detectedAt);
  return [...open, ...closed.slice(0, Math.max(0, ALERT_HISTORY_LIMIT - open.length))];
}

/**
 * Applies one evaluation. Returns the same array when nothing changed (so subscribers do
 * not re-render on every frame).
 */
export function advanceAlerts(
  list: AlertInstance[],
  rules: RuleResult[],
  nowMs: number,
  mode: DataSourceMode,
  makeId: (ruleId: string, at: number) => string = newAlertId
): AlertInstance[] {
  let changed = false;
  const next = list.slice();
  for (const r of rules) {
    const idx = next.findIndex((a) => a.ruleId === r.id && a.state !== 'CLEARED');
    const open = idx >= 0 ? next[idx] : null;
    if (firing(r)) {
      if (!open) {
        next.push({
          id: makeId(r.id, nowMs),
          ruleId: r.id,
          name: r.name,
          state: 'ACTIVE',
          severity: r.state,
          peak: r.state,
          detectedAt: nowMs,
          lastSeenAt: nowMs,
          acknowledgedAt: null,
          clearedAt: null,
          clearReason: null,
          target: r.target,
          firstObserved: r.observedLabel,
          lastObserved: r.observedLabel,
          peakObserved: r.observedLabel,
          peakValue: r.observed,
          lastValue: r.observed,
          thresholdLabel: r.thresholdLabel,
          bmsTripLabel: r.bmsTripLabel ?? '',
          limitKey: r.limitKey ?? null,
          explanation: r.explanation,
          provenance: r.provenance,
          mode,
        });
        changed = true;
        continue;
      }
      const escalated = r.state === 'CRITICAL' && open.peak === 'WARNING';
      const severityChanged = r.state !== open.severity;
      const valueChanged = r.observedLabel !== open.lastObserved || r.thresholdLabel !== open.thresholdLabel;
      if (!escalated && !severityChanged && !valueChanged) continue;
      const newPeak = escalated || worseValue(r.id, r.observed, open.peakValue ?? null);
      next[idx] = {
        ...open,
        severity: r.state,
        peak: escalated ? 'CRITICAL' : open.peak,
        peakObserved: newPeak ? r.observedLabel : open.peakObserved,
        peakValue: newPeak ? r.observed : open.peakValue ?? null,
        // An escalation needs a new acknowledgement.
        state: escalated && open.state === 'ACKNOWLEDGED' ? 'ACTIVE' : open.state,
        acknowledgedAt: escalated ? null : open.acknowledgedAt,
        lastSeenAt: nowMs,
        lastObserved: r.observedLabel,
        lastValue: r.observed,
        target: r.target,
        thresholdLabel: r.thresholdLabel,
        bmsTripLabel: r.bmsTripLabel ?? '',
        limitKey: r.limitKey ?? null,
        explanation: r.explanation,
      };
      changed = true;
    } else if ((r.state === 'PASS' || r.state === 'INFO') && open) {
      next[idx] = { ...open, state: 'CLEARED', clearedAt: nowMs, clearReason: 'Back within limits', lastSeenAt: nowMs };
      changed = true;
    }
  }
  return changed ? trim(next) : list;
}

export function acknowledgeAlert(list: AlertInstance[], id: string, nowMs: number): AlertInstance[] {
  let changed = false;
  const next = list.map((a) => {
    if (a.id !== id || a.state !== 'ACTIVE') return a;
    changed = true;
    return { ...a, state: 'ACKNOWLEDGED' as const, acknowledgedAt: nowMs };
  });
  return changed ? next : list;
}

export function acknowledgeAll(list: AlertInstance[], nowMs: number): AlertInstance[] {
  if (!list.some((a) => a.state === 'ACTIVE')) return list;
  return list.map((a) => (a.state === 'ACTIVE' ? { ...a, state: 'ACKNOWLEDGED' as const, acknowledgedAt: nowMs } : a));
}

/** Closes every open alert (e.g. the data source changed, so their conditions no longer apply). */
export function closeOpenAlerts(list: AlertInstance[], nowMs: number, reason: string): AlertInstance[] {
  if (!list.some((a) => a.state !== 'CLEARED')) return list;
  return list.map((a) => (a.state === 'CLEARED' ? a : { ...a, state: 'CLEARED' as const, clearedAt: nowMs, clearReason: reason }));
}

export interface AlertSummary {
  /** Open alerts (active or acknowledged). */
  open: number;
  active: number;
  critical: boolean;
  unacknowledgedCritical: boolean;
}

export function summariseAlerts(list: AlertInstance[]): AlertSummary {
  const open = list.filter((a) => a.state !== 'CLEARED');
  return {
    open: open.length,
    active: open.filter((a) => a.state === 'ACTIVE').length,
    critical: open.some((a) => a.severity === 'CRITICAL'),
    unacknowledgedCritical: open.some((a) => a.severity === 'CRITICAL' && a.state === 'ACTIVE'),
  };
}
