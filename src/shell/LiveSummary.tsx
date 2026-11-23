/**
 * Screen-reader summary of the key values: a polite live region, refreshed at most every
 * 10 s and only when the rounded values change (so it does not chatter at 1 Hz).
 * Reads the stores directly: it never re-renders on a telemetry tick.
 */
import { useEffect, useState } from 'react';
import { summariseAlerts } from '../alerts/lifecycle';
import { isValidNumber } from '../lib/format';
import { useAlertStore } from '../stores/alertStore';
import { useTelemetryStore } from '../stores/telemetryStore';
import { spokenProvenance } from '../ui/ProvenanceGlyph';

const EVERY_MS = 10_000;

export function summaryText(): string {
  const s = useTelemetryStore.getState().snapshot;
  if (s.provenance === 'UNAVAILABLE') return `No pack data: ${s.unavailableReason ?? 'no frames'}.`;
  const v = s.packVoltage.value;
  const i = s.packCurrent.value;
  const soc = s.soc.value;
  const parts = [
    isValidNumber(v) ? `pack ${v.toFixed(1)} volts` : 'pack voltage not available',
    isValidNumber(i) ? (Math.abs(i) < 0.5 ? 'at rest' : `${Math.abs(i).toFixed(1)} amps ${i > 0 ? 'discharging' : 'charging'}`) : 'current not available',
    isValidNumber(soc) ? `state of charge ${Math.round(soc)} percent` : 'state of charge not available',
  ];
  const alerts = summariseAlerts(useAlertStore.getState().alerts);
  const alertText = alerts.open ? `${alerts.open} open alert${alerts.open === 1 ? '' : 's'}${alerts.critical ? ', critical' : ''}` : 'no open alerts';
  return `${parts.join(', ')}; ${alertText}. Values ${spokenProvenance(s.packVoltage)}.`;
}

export function LiveSummary() {
  const [text, setText] = useState('');
  useEffect(() => {
    const update = () => setText((prev) => {
      const next = summaryText();
      return next === prev ? prev : next;
    });
    const first = window.setTimeout(update, 3000);
    const timer = window.setInterval(update, EVERY_MS);
    return () => {
      window.clearTimeout(first);
      window.clearInterval(timer);
    };
  }, []);
  return (
    <div className="visually-hidden" role="status" aria-live="polite" aria-atomic="true">
      {text}
    </div>
  );
}
