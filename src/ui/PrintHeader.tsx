/** Shown only on paper: what this report is, for which pack, from which data, and when. */
import { memo } from 'react';
import { LOCAL_ZONE } from '../lib/csv';
import { useHardwareConfig, useMetaStore } from '../stores/metaStore';

export const PrintHeader = memo(function PrintHeader({ title }: { title: string }) {
  const hw = useHardwareConfig();
  const mode = useMetaStore((s) => s.mode);
  return (
    <div className="o-print-only o-print-head">
      <span>
        <b>BattVision · {title}</b> · {hw.pack.id} · {hw.pack.topology} {hw.pack.chemistry}
      </span>
      <span>
        {mode === 'DEMO' ? 'DEMO: simulated data' : 'HARDWARE: data from the Pi'} · printed {new Date().toLocaleString()} ({LOCAL_ZONE})
      </span>
    </div>
  );
});

export function printReport(): void {
  window.print();
}
