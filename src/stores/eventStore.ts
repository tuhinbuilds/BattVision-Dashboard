/**
 * Slow store: the dashboard's own event log and alerts pushed by the backend
 * (`diagnostic_alert` WebSocket messages).
 */
import { create } from 'zustand';
import { formatTimeShort } from '../lib/format';
import type { BackendDiagnosticAlert } from '../services/backendApiService';
import type { Provenance } from '../types/measurement';
import type { EventSeverity, SystemEvent } from '../types/telemetry';

const EVENT_LIMIT = 100;
const ALERT_LIMIT = 100;

let eventCounter = 0;

export interface EventState {
  events: SystemEvent[];
  backendAlerts: BackendDiagnosticAlert[];
  logEvent: (
    code: string,
    subsystem: string,
    message: string,
    severity?: EventSeverity,
    provenance?: Provenance
  ) => void;
  addBackendAlert: (alert: BackendDiagnosticAlert) => void;
  clear: () => void;
}

export const useEventStore = create<EventState>()((set) => ({
  events: [],
  backendAlerts: [],
  logEvent: (code, subsystem, message, severity = 'INFO', provenance = 'MEASURED') => {
    const now = Date.now();
    eventCounter += 1;
    const entry: SystemEvent = {
      id: `evt-${now}-${eventCounter}`,
      timestamp: new Date(now).toISOString(),
      timeLabel: formatTimeShort(now),
      code,
      subsystem,
      message,
      severity,
      provenance,
    };
    set((s) => ({ events: [entry, ...s.events].slice(0, EVENT_LIMIT) }));
  },
  addBackendAlert: (alert) =>
    set((s) => ({ backendAlerts: [alert, ...s.backendAlerts].slice(0, ALERT_LIMIT) })),
  clear: () => set({ events: [], backendAlerts: [] }),
}));
