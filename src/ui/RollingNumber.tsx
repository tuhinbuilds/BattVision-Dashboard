/**
 * Rolling numerals. Only a digit that changes moves: the new digit slides in from below
 * when the value rises and from above when it falls (a short, odometer-like step instead
 * of sweeping through every digit). Motion here is data - nothing moves while the value
 * holds. Missing values show placeholder dash.
 */
import { memo, useRef } from 'react';

interface RollingNumberProps {
  /** Pre-formatted text, e.g. "13.21" or placeholder. */
  text: string;
  className?: string;
}

const DigitSlot = memo(function DigitSlot({ digit, dir }: { digit: string; dir: 'up' | 'down' }) {
  return (
    <span className="o-roll__slot" aria-hidden="true">
      <span key={digit} className="o-roll__digit" data-dir={dir}>
        {digit}
      </span>
    </span>
  );
});

function numeric(text: string): number | null {
  const n = Number(text);
  return Number.isFinite(n) ? n : null;
}

export const RollingNumber = memo(function RollingNumber({ text, className }: RollingNumberProps) {
  const prev = useRef<{ text: string; dir: 'up' | 'down' }>({ text, dir: 'up' });
  if (prev.current.text !== text) {
    const a = numeric(prev.current.text);
    const b = numeric(text);
    prev.current = { text, dir: a !== null && b !== null && b < a ? 'down' : 'up' };
  }
  const dir = prev.current.dir;
  const chars = Array.from(text);
  return (
    <span className={`o-roll ${className ?? ''}`}>
      <span className="visually-hidden">{text}</span>
      {chars.map((ch, i) => {
        // Key slots from the right so "9.99" -> "10.00" keeps units aligned with units.
        const key = chars.length - i;
        return ch >= '0' && ch <= '9' ? (
          <DigitSlot key={key} digit={ch} dir={dir} />
        ) : (
          <span key={`s${key}`} className={`o-roll__sym${ch === '—' ? ' o-roll__dash' : ''}`} aria-hidden="true">
            {ch}
          </span>
        );
      })}
    </span>
  );
});
