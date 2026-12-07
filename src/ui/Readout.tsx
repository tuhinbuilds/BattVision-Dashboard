/**
 * Readout: one measured quantity. Rolling digits, a provenance glyph with its source,
 * optional delta and micro-trace, and an optional shared-element id so the same quantity
 * can glide from one page to another.
 */
import { motion } from 'motion/react';
import React, { memo, useMemo } from 'react';
import { fmt, fmtSigned, isValidNumber, safeMax, safeMin } from '../lib/format';
import type { Measurement } from '../types/measurement';
import { ProvenanceGlyph, spokenProvenance } from './ProvenanceGlyph';
import { RollingNumber } from './RollingNumber';

export type ReadoutSize = 'hero' | 'lg' | 'md' | 'sm';
export type ReadoutTone = 'default' | 'flow' | 'warn' | 'crit';

const SPOKEN_UNITS: Record<string, string> = {
  V: 'volts', A: 'amps', W: 'watts', '%': 'percent', '°C': 'degrees Celsius', mV: 'millivolts',
  Ah: 'amp hours', Wh: 'watt hours', g: 'g', cycles: 'cycles',
};

export interface ReadoutProps {
  label: string;
  m: Measurement;
  unit: string;
  decimals?: number;
  size?: ReadoutSize;
  tone?: ReadoutTone;
  /** Recent values for the micro-trace (nulls leave gaps). */
  trace?: (number | null)[];
  /** Change over a stated window, e.g. { value: -0.02, window: '1 min' }. */
  delta?: { value: number | null; window: string } | null;
  /** Line under the number (e.g. flow words, a limit). */
  note?: React.ReactNode;
  /** Shared-element id: the readout morphs between pages with the same id. */
  sharedId?: string;
  /** Show absolute value (e.g. current magnitude while the sign is in the note). */
  absolute?: boolean;
  /** Show the sign of positive values too (+5.12). */
  signed?: boolean;
  /** Text shown instead of the number (e.g. "~0" inside the current dead-band). */
  display?: string;
}

export function Trace({ values }: { values: (number | null)[] }) {
  const d = useMemo(() => {
    const lo = safeMin(values);
    const hi = safeMax(values);
    if (lo === null || hi === null || values.length < 2) return '';
    const span = hi - lo || 1;
    let path = '';
    let pen = false;
    values.forEach((v, i) => {
      if (!isValidNumber(v)) {
        pen = false;
        return;
      }
      const x = (i / (values.length - 1)) * 116 + 2;
      const y = 34 - ((v - lo) / span) * 30;
      path += `${pen ? 'L' : 'M'}${x.toFixed(1)} ${y.toFixed(1)}`;
      pen = true;
    });
    return path;
  }, [values]);
  return (
    <svg className="o-readout__trace" viewBox="0 0 120 38" preserveAspectRatio="none" aria-hidden="true">
      {d && <path d={d} />}
    </svg>
  );
}

export const Readout = memo(function Readout({
  label,
  m,
  unit,
  decimals = 1,
  size = 'md',
  tone = 'default',
  trace,
  delta,
  note,
  sharedId,
  absolute = false,
  signed = false,
  display,
}: ReadoutProps) {
  const value = absolute && isValidNumber(m.value) ? Math.abs(m.value) : m.value;
  const text = display !== undefined && isValidNumber(value) ? display : signed ? fmtSigned(value, '', decimals) : fmt(value, '', decimals);
  const missing = text === '—';
  const spoken = `${label} ${missing ? 'not available' : `${text} ${SPOKEN_UNITS[unit] ?? unit}`}, ${spokenProvenance(m)}`;
  const body = (
    <div
      className={`o-readout o-readout--${size} o-readout--${tone}`}
      data-missing={missing || undefined}
      data-stale={m.stale || undefined}
      role="group"
      aria-label={spoken}
    >
      <div className="o-readout__label">
        <ProvenanceGlyph provenance={m.provenance} stale={m.stale} source={m.source} />
        <span>{label}</span>
      </div>
      <div className="o-readout__row">
        <div className="o-readout__num" aria-hidden="true">
          <RollingNumber text={text} />
          {!missing && <span className="o-readout__unit">{unit}</span>}
        </div>
        {trace && trace.length > 1 && <Trace values={trace} />}
      </div>
      {(delta || note) && (
        <div className="o-readout__meta">
          {delta && isValidNumber(delta.value) && (
            <span className="o-readout__delta">
              {fmtSigned(delta.value, unit, decimals)} <span className="muted">/ {delta.window}</span>
            </span>
          )}
          {note && <span className="o-readout__note">{note}</span>}
        </div>
      )}
    </div>
  );
  return sharedId ? (
    <motion.div layoutId={sharedId} layout="position" transition={{ duration: 0.5, ease: [0.16, 1, 0.3, 1] }}>
      {body}
    </motion.div>
  ) : (
    body
  );
});
