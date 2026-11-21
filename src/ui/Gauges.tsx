/**
 * Small gauges. Their limit marks come from the same thresholds as the alert rules
 * (gaugeRanges / hardware.thresholds), so a gauge can never disagree with an alert.
 */
import type { GaugeRange } from '../config/hardware';
import { fmt, isValidNumber } from '../lib/format';

function frac(v: number, r: GaugeRange): number {
  return Math.max(0, Math.min(1, (v - r.min) / (r.max - r.min || 1)));
}

function toneOf(v: number | null, r: GaugeRange): 'ok' | 'warn' | 'crit' | 'none' {
  if (!isValidNumber(v)) return 'none';
  if (r.critical !== null && v > r.critical) return 'crit';
  if (r.warning !== null && v > r.warning) return 'warn';
  return 'ok';
}

/** Horizontal meter with warning / critical marks (e.g. imbalance, temperature). */
export function LinearMeter({
  value,
  range,
  label,
  unit,
  decimals = 0,
}: {
  value: number | null;
  range: GaugeRange;
  label: string;
  unit: string;
  decimals?: number;
}) {
  const tone = toneOf(value, range);
  return (
    <div className="o-meter" data-tone={tone} role="meter" aria-label={`${label} ${fmt(value, unit, decimals)}`}
      aria-valuemin={range.min} aria-valuemax={range.max} aria-valuenow={isValidNumber(value) ? value : undefined}>
      <div className="o-meter__track">
        {isValidNumber(value) && <div className="o-meter__fill" style={{ width: `${frac(value, range) * 100}%` }} />}
        {range.warning !== null && <i className="o-meter__mark o-meter__mark--warn" style={{ left: `${frac(range.warning, range) * 100}%` }} />}
        {range.critical !== null && <i className="o-meter__mark o-meter__mark--crit" style={{ left: `${frac(range.critical, range) * 100}%` }} />}
      </div>
      <div className="o-meter__scale">
        <span>{fmt(range.min, '', decimals)}</span>
        {range.warning !== null && <span className="o-meter__tick" style={{ left: `${frac(range.warning, range) * 100}%` }}>{fmt(range.warning, '', decimals)}</span>}
        {range.critical !== null && <span className="o-meter__tick" style={{ left: `${frac(range.critical, range) * 100}%` }}>{fmt(range.critical, '', decimals)}</span>}
        <span>{fmt(range.max, unit, decimals)}</span>
      </div>
    </div>
  );
}

