/**
 * Alerts: every alert instance with its lifecycle (see src/alerts/lifecycle.ts), persisted
 * so the timeline and acknowledgements survive a reload. Fed by a store subscription in
 * the shell (useAlertWatcher), never from inside a React state updater.
 */
import { create } from 'zustand';
import { persist } from 'zustand/middleware';
import {
  acknowledgeAlert,
  acknowledgeAll,
  advanceAlerts,
  closeOpenAlerts,
  type AlertInstance,
} from '../alerts/lifecycle';
import type { RuleResult } from '../rules/ruleEngine';
import type { DataSourceMode } from '../types/telemetry';
import { safeJsonStorage } from './storage';

export interface AlertState {
  alerts: AlertInstance[];
  sync: (rules: RuleResult[], nowMs: number, mode: DataSourceMode) => void;
  acknowledge: (id: string, nowMs?: number) => void;
  acknowledgeAll: (nowMs?: number) => void;
  closeOpen: (reason: string, nowMs?: number) => void;
  clearHistory: () => void;
}

export const ALERT_STORAGE_KEY = 'battvision.alerts.v2';

export const useAlertStore = create<AlertState>()(
  persist(
    (set) => ({
      alerts: [],
      sync: (rules, nowMs, mode) =>
        set((s) => {
          const alerts = advanceAlerts(s.alerts, rules, nowMs, mode);
          return alerts === s.alerts ? s : { alerts };
        }),
      acknowledge: (id, nowMs = Date.now()) =>
        set((s) => {
          const alerts = acknowledgeAlert(s.alerts, id, nowMs);
          return alerts === s.alerts ? s : { alerts };
        }),
      acknowledgeAll: (nowMs = Date.now()) =>
        set((s) => {
          const alerts = acknowledgeAll(s.alerts, nowMs);
          return alerts === s.alerts ? s : { alerts };
        }),
      closeOpen: (reason, nowMs = Date.now()) =>
        set((s) => {
          const alerts = closeOpenAlerts(s.alerts, nowMs, reason);
          return alerts === s.alerts ? s : { alerts };
        }),
      clearHistory: () => set((s) => ({ alerts: s.alerts.filter((a) => a.state !== 'CLEARED') })),
    }),
    {
      name: ALERT_STORAGE_KEY,
      storage: safeJsonStorage<Pick<AlertState, 'alerts'>>(),
      partialize: (s) => ({ alerts: s.alerts }),
      merge: (persisted, current) => {
        const raw = (persisted as { alerts?: unknown } | null)?.alerts;
        const alerts = Array.isArray(raw)
          ? (raw as AlertInstance[]).filter((a) => a && typeof a.id === 'string' && typeof a.detectedAt === 'number' && typeof a.ruleId === 'string')
          : [];
        return { ...current, alerts };
      },
    }
  )
);
