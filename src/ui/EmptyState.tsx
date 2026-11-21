/** Empty state: one line saying why there is nothing to show. No illustration, no theatre. */
import React from 'react';

export function EmptyState({ reason, action }: { reason: string; action?: React.ReactNode }) {
  return (
    <div className="o-empty" role="status">
      <span className="o-empty__rule" aria-hidden="true" />
      <p className="o-empty__reason">{reason}</p>
      {action}
    </div>
  );
}
