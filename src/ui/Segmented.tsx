/**
 * Segmented control for ONE choice out of a few (a radio group): one tab stop, arrow keys
 * move and select, Home / End jump. For several independent toggles use buttons with
 * aria-pressed instead.
 */
import { useRef } from 'react';

export interface SegOption<T extends string | number> {
  value: T;
  label: React.ReactNode;
  disabled?: boolean;
}

interface Props<T extends string | number> {
  label: string;
  value: T;
  options: SegOption<T>[];
  onChange: (value: T) => void;
  disabled?: boolean;
  className?: string;
}

export function Segmented<T extends string | number>({ label, value, options, onChange, disabled, className }: Props<T>) {
  const refs = useRef<(HTMLButtonElement | null)[]>([]);
  const current = options.findIndex((o) => o.value === value);
  const enabled = options.map((o, k) => (!disabled && !o.disabled ? k : -1)).filter((k) => k >= 0);

  const go = (from: number, step: number) => {
    if (!enabled.length) return;
    const at = enabled.indexOf(from);
    const next = enabled[(((at < 0 ? 0 : at) + step) % enabled.length + enabled.length) % enabled.length];
    onChange(options[next].value);
    refs.current[next]?.focus();
  };

  return (
    <div className={`o-seg${className ? ` ${className}` : ''}`} role="radiogroup" aria-label={label}>
      {options.map((o, k) => (
        <button
          key={String(o.value)}
          ref={(el) => {
            refs.current[k] = el;
          }}
          type="button"
          role="radio"
          aria-checked={o.value === value}
          tabIndex={k === (current >= 0 ? current : enabled[0]) ? 0 : -1}
          className="o-btn"
          disabled={disabled || o.disabled}
          onClick={() => onChange(o.value)}
          onKeyDown={(e) => {
            if (e.key === 'ArrowRight' || e.key === 'ArrowDown') {
              e.preventDefault();
              go(k, 1);
            } else if (e.key === 'ArrowLeft' || e.key === 'ArrowUp') {
              e.preventDefault();
              go(k, -1);
            } else if (e.key === 'Home' && enabled.length) {
              e.preventDefault();
              go(enabled[0], 0);
            } else if (e.key === 'End' && enabled.length) {
              e.preventDefault();
              go(enabled[enabled.length - 1], 0);
            }
          }}
        >
          {o.label}
        </button>
      ))}
    </div>
  );
}
