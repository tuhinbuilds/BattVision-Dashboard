/**
 * Turns alert-lifecycle transitions into shell feedback:
 *   new WARNING          -> toast (auto-dismiss); the pack visuals pulse at the source
 *   new CRITICAL         -> toast that stays until acknowledged, screen-edge flare, flare rail
 *   escalation           -> the same as a new critical (it needs a new acknowledgement)
 *   acknowledged/cleared -> its toast goes away
 *   optional sound (off by default)
 * Everything runs in store subscriptions, never inside React state updaters (audit M-3).
 */
import { useEffect, useMemo } from 'react';
import { summariseAlerts, type AlertInstance, type AlertSummary } from '../alerts/lifecycle';
import { useAlertStore } from '../stores/alertStore';
import { useCapacityStore } from '../stores/capacityStore';
import { useMetaStore } from '../stores/metaStore';
import { usePrefsStore } from '../stores/prefsStore';
import { useTelemetryStore } from '../stores/telemetryStore';
import { useUiStore } from '../stores/uiStore';
import { playAlertSound } from './sound';

function toastFor(a: AlertInstance): void {
  useUiStore.getState().pushToast({
    tone: a.severity === 'CRITICAL' ? 'crit' : 'warn',
    title: a.name,
    body: `${a.lastObserved} · ${a.thresholdLabel}`,
    source: `${a.target.id}${a.provenance === 'SIMULATED' ? ' · simulated' : ''}`,
    sticky: a.severity === 'CRITICAL',
    alertId: a.id,
  });
  if (usePrefsStore.getState().prefs.alertSound) playAlertSound(a.severity);
}

export function useAlertWatcher(): void {
  useEffect(() => {
    // rules -> lifecycle
    const feed = () => {
      const t = useTelemetryStore.getState();
      useAlertStore.getState().sync(t.rules, Date.now(), useMetaStore.getState().mode);
    };
    feed();
    const offRules = useTelemetryStore.subscribe((s, p) => {
      if (s.rules !== p.rules) feed();
    });
    // a different data source: the open alerts' conditions no longer apply
    const offMode = useMetaStore.subscribe((s, p) => {
      if (s.mode !== p.mode) useAlertStore.getState().closeOpen(`Data source changed to ${s.mode}`);
    });
    // lifecycle -> toasts and sound
    const offAlerts = useAlertStore.subscribe((s, p) => {
      if (s.alerts === p.alerts) return;
      const before = new Map(p.alerts.map((a) => [a.id, a]));
      const ui = useUiStore.getState();
      for (const a of s.alerts) {
        const old = before.get(a.id);
        if (a.state === 'CLEARED' || a.state === 'ACKNOWLEDGED') {
          if (old && old.state === 'ACTIVE') ui.dismissAlertToasts(a.id);
          continue;
        }
        if (!old) toastFor(a); // new
        else if (a.severity === 'CRITICAL' && (old.severity !== 'CRITICAL' || old.state !== 'ACTIVE')) toastFor(a); // escalated
      }
    });
    return () => {
      offRules();
      offMode();
      offAlerts();
    };
  }, []);
}

/** Open alerts, whether any is critical, and whether a critical is unacknowledged. */
export function useAlertSummary(): AlertSummary {
  const alerts = useAlertStore((s) => s.alerts);
  return useMemo(() => summariseAlerts(alerts), [alerts]);
}

/**
 * A capacity test that ends while nobody is watching the test bay gets a toast with its
 * result (the bay itself shows the result card when it is open).
 */
export function useCapacityWatcher(): void {
  useEffect(() => {
    return useCapacityStore.subscribe((s, p) => {
      const before = p.current;
      const now = s.current;
      if (!before || !now || before.testId !== now.testId || before.status !== 'RUNNING' || now.status === 'RUNNING') return;
      const ui = useUiStore.getState();
      if (ui.capacityBay?.step === 'live' || ui.capacityBay?.step === 'result') return;
      const sim = now.provenance === 'SIMULATED';
      ui.pushToast({
        tone: now.status === 'COMPLETED' ? 'info' : 'warn',
        title: now.status === 'COMPLETED' ? 'Capacity test complete' : 'Capacity test stopped',
        body:
          now.status === 'COMPLETED' && now.sohPct !== null
            ? `${now.ahIntegrated.toFixed(2)}\u00a0Ah · SoH ${now.sohPct.toFixed(1)}\u00a0%`
            : `${now.ahIntegrated.toFixed(2)}\u00a0Ah · ${now.stopReason ?? ''}`,
        source: `${now.testId}${sim ? ' · simulated' : ''}`,
        sticky: false,
      });
    });
  }, []);
}
