/**
 * One small glyph per value says where it came from:
 *   MEASURED    solid dot          ESTIMATED   half-filled dot
 *   SIMULATED   hatched dot        UNAVAILABLE dashed empty ring
 * Stale values get a small gap in the ring. The tooltip names the source.
 */
import { memo, useId } from 'react';
import { provenanceLabel } from '../lib/format';
import type { Measurement, Provenance } from '../types/measurement';

const SPOKEN: Record<Provenance, string> = {
  MEASURED: 'measured',
  ESTIMATED: 'estimated',
  SIMULATED: 'simulated',
  UNAVAILABLE: 'unavailable',
};

export function spokenProvenance(m: Pick<Measurement<unknown>, 'provenance' | 'stale'>): string {
  return `${SPOKEN[m.provenance]}${m.stale && m.provenance !== 'UNAVAILABLE' ? ', stale' : ''}`;
}

interface Props {
  provenance: Provenance;
  stale?: boolean;
  source?: string;
  size?: number;
}

/** Memoised: its props are a few primitives, and it sits next to almost every value. */
export const ProvenanceGlyph = memo(function ProvenanceGlyph({ provenance, stale = false, source, size = 10 }: Props) {
  const pid = useId().replace(/:/g, '');
  const r = 4;
  const tip = `${provenanceLabel(provenance, stale)}${source ? ` · ${source}` : ''}`;
  return (
    <span className="o-prov" tabIndex={0} aria-label={tip} data-tip={tip} data-p={provenance}>
      <svg width={size} height={size} viewBox="0 0 10 10" aria-hidden="true">
        <defs>
          <pattern id={`h${pid}`} width="2.4" height="2.4" patternUnits="userSpaceOnUse" patternTransform="rotate(45)">
            <rect width="1" height="2.4" fill="currentColor" />
          </pattern>
          <clipPath id={`c${pid}`}>
            <rect x="0" y="0" width="5" height="10" />
          </clipPath>
        </defs>
        {provenance === 'MEASURED' && <circle cx="5" cy="5" r={r} fill="currentColor" />}
        {provenance === 'ESTIMATED' && (
          <>
            <circle cx="5" cy="5" r={r - 0.5} fill="none" stroke="currentColor" strokeWidth="1" />
            <circle cx="5" cy="5" r={r} fill="currentColor" clipPath={`url(#c${pid})`} />
          </>
        )}
        {provenance === 'SIMULATED' && (
          <>
            <circle cx="5" cy="5" r={r} fill={`url(#h${pid})`} />
            <circle cx="5" cy="5" r={r - 0.5} fill="none" stroke="currentColor" strokeWidth="1" />
          </>
        )}
        {provenance === 'UNAVAILABLE' && (
          <circle cx="5" cy="5" r={r - 0.5} fill="none" stroke="currentColor" strokeWidth="1" strokeDasharray="1.6 1.4" />
        )}
        {stale && provenance !== 'UNAVAILABLE' && <rect x="6" y="0" width="4" height="4" fill="var(--ink-0)" />}
      </svg>
    </span>
  );
});
