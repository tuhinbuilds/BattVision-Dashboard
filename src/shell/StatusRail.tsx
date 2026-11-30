import { memo } from 'react';
import { Link } from 'react-router';
import { useShallow } from 'zustand/react/shallow';
import { useMetaStore } from '../stores/metaStore';
import { useTelemetryStore } from '../stores/telemetryStore';
import { useUiStore } from '../stores/uiStore';
import { useMediaQuery, useNow } from '../ui/hooks';
import { Mark } from './glyphs';
import { linkLeds } from './linkStates';

const ZONE = (() => {
  try {
    const part = new Intl.DateTimeFormat(undefined, { timeZoneName: 'short' })
      .formatToParts(new Date())
      .find((p) => p.type === 'timeZoneName');
    return part?.value ?? '';
  } catch {
    return '';
  }
})();

const Clock = memo(function Clock() {
  const now = useNow();
  const d = new Date(now);
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  const ss = String(d.getSeconds()).padStart(2, '0');
  return (
    <time className="o-rail__clock" dateTime={d.toISOString()} aria-label={`Local time ${hh}:${mm} ${ZONE}`}>
      {hh}:{mm}<span className="muted">:{ss}</span> <span className="muted">{ZONE}</span>
    </time>
  );
});

function ModePill() {
  const mode = useMetaStore((s) => s.mode);
  const prov = useTelemetryStore((s) => s.snapshot.provenance);
  const stale = useTelemetryStore((s) => s.snapshot.stale);
  const openPalette = useUiStore((s) => s.openPalette);
  const text =
    mode === 'DEMO'
      ? prov === 'UNAVAILABLE' ? 'Demo · link lost' : 'Demo · simulated'
      : prov === 'UNAVAILABLE' ? 'Hardware · no data' : stale ? 'Hardware · stale' : 'Hardware · live';
  return (
    <button
      type="button"
      className="o-pill"
      data-mode={mode}
      data-prov={prov}
      onClick={() => {
        if (Date.now() - useUiStore.getState().paletteClosedAt > 300) openPalette('mode');
      }}
      aria-label={`Data source: ${text}. Change mode`}
    >
      <i aria-hidden="true" />
      {text}
    </button>
  );
}

function Leds() {
  const meta = useMetaStore(
    useShallow((s) => ({
      mode: s.mode,
      backendHealth: s.backendHealth,
      backendLink: s.backendLink,
      backendStatus: s.backendStatus,
      socketStatus: s.socketStatus,
    }))
  );
  // Only the link fields matter here; select them so a 1 Hz tick does not re-render.
  const links = useTelemetryStore(useShallow((s) => s.snapshot.links));
  const leds = linkLeds({ links }, meta);
  // On touch the four 7 px LEDs are too small and too close to tap one by one (and hover
  // tooltips do not exist): the cluster becomes one 44 px link to the System page, which
  // shows each link in full.
  const touch = useMediaQuery('(hover: none)');
  if (touch) {
    return (
      <Link to="/system" className="o-rail__leds o-rail__leds--link" aria-label={`Links: ${leds.map((l) => `${l.label} ${l.detail}`).join('; ')}. Open System`}>
        {leds.map((l) => (
          <span key={l.id} className="o-led" data-state={l.state} aria-hidden="true">
            <i />
          </span>
        ))}
      </Link>
    );
  }
  return (
    <ul className="o-rail__leds" aria-label="Links">
      {leds.map((l) => (
        <li key={l.id} className="o-led" data-state={l.state} tabIndex={0} data-tip={`${l.label}: ${l.detail}`} aria-label={`${l.label}: ${l.detail}`}>
          <i aria-hidden="true" />
          <span>{l.label}</span>
        </li>
      ))}
    </ul>
  );
}

export function StatusRail({ critical }: { critical: boolean }) {
  const openPalette = useUiStore((s) => s.openPalette);
  const mac = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform);
  return (
    <header className="o-rail" data-crit={critical || undefined}>
      <Link to="/" className="o-rail__mark" aria-label="BattVision overview">
        <Mark />
        <span>BattVision</span>
      </Link>
      <ModePill />
      <Leds />
      <Clock />
      <button
        type="button"
        className="o-rail__cmd"
        onClick={() => {
          if (Date.now() - useUiStore.getState().paletteClosedAt > 300) openPalette();
        }}
        aria-label="Open command palette"
      >
        <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden="true">
          <circle cx="7" cy="7" r="4.5" />
          <path d="M10.5 10.5L14 14" strokeLinecap="round" />
        </svg>
        <span className="o-kbd">{mac ? '⌘' : 'Ctrl'} K</span>
      </button>
    </header>
  );
}
