/**
 * The pack, whichever renderer is used: picks 3D or 2D, lazy-loads three.js, keeps the
 * hover / focus state in the UI store, and adds the parts every renderer shares:
 * group chips (keyboard and touch access), the inspector line and the focus panel.
 */
import { Component, lazy, Suspense, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { measurementSources } from '../config/hardware';
import { fmt, fmtSigned } from '../lib/format';
import { useHardwareConfig } from '../stores/metaStore';
import { usePrefsStore } from '../stores/prefsStore';
import { useTelemetryStore } from '../stores/telemetryStore';
import { useUiStore } from '../stores/uiStore';
import { useInView, useReducedMotion } from '../ui/hooks';
import { ProvenanceGlyph } from '../ui/ProvenanceGlyph';
import { Readout } from '../ui/Readout';
import { geometryFor } from './geometry';
import { buildPackView, groupTooltip, type PackView } from './packModel';
import { Pack2D } from './Pack2D';
import { choosePackRenderer, hasWebGL, SLOW_FRAME_MS } from './renderer';

const Pack3D = lazy(() => import('./Pack3D'));

class WebGLBoundary extends Component<{ onError: () => void; children: ReactNode }, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError() {
    return { failed: true };
  }
  componentDidCatch() {
    this.props.onError();
  }
  render() {
    return this.state.failed ? null : this.props.children;
  }
}

function usePageVisible(): boolean {
  const [visible, setVisible] = useState(() => !document.hidden);
  useEffect(() => {
    const on = () => setVisible(!document.hidden);
    document.addEventListener('visibilitychange', on);
    return () => document.removeEventListener('visibilitychange', on);
  }, []);
  return visible;
}

/** A chip shows its group's own alerts and those of the probe that tints it. */
function chipAlert(g: PackView['groups'][number]): 'warning' | 'critical' | undefined {
  const levels = [g.alert, g.probe?.alert ?? 'none'];
  if (levels.includes('critical')) return 'critical';
  if (levels.includes('warning')) return 'warning';
  return undefined;
}

function GroupChips({ view, hover, focus }: { view: PackView; hover: number | null; focus: number | null }) {
  const setHover = useUiStore((s) => s.setPackHover);
  const setFocus = useUiStore((s) => s.setPackFocus);
  return (
    <div className="o-chips" role="toolbar" aria-label="Series groups">
      {view.groups.map((g, k) => (
        <button
          key={g.id}
          type="button"
          className="o-chip"
          aria-pressed={focus === k}
          data-hover={hover === k || undefined}
          data-alert={chipAlert(g)}
          aria-label={`${groupTooltip(g)}. ${focus === k ? 'Leave focus' : 'Focus this group'}`}
          onMouseEnter={() => setHover(k)}
          onMouseLeave={() => setHover(null)}
          onFocus={() => setHover(k)}
          onBlur={() => setHover(null)}
          onClick={() => setFocus(focus === k ? null : k)}
        >
          <span className="o-chip__id">{g.id}</span>
          <span className="o-chip__v">{fmt(g.voltage.value, 'V', 3)}</span>
          <span className="o-chip__d">{g.deviationMv === null ? '' : `${fmtSigned(g.deviationMv, 'mV', 0)}`}</span>
        </button>
      ))}
    </div>
  );
}

function FocusPanel({ view, index }: { view: PackView; index: number }) {
  const setFocus = useUiStore((s) => s.setPackFocus);
  const hw = useHardwareConfig();
  const g = view.groups[index];
  if (!g) return null;
  const P = hw.pack.parallelCount;
  const cellNames = Array.from({ length: P }, (_, p) => `${g.id}-${String.fromCharCode(65 + p)}`).join(' and ');
  const probeM = g.probe
    ? { value: g.probe.value, provenance: g.probe.provenance, source: `Interpolated from ${g.probe.id} (${g.probe.label})`, at: null, stale: g.probe.stale }
    : null;
  return (
    <aside className="o-focus" aria-label={`Series group ${g.id}`}>
      <header className="o-focus__head">
        <h3>{g.id}<span> · series group {index + 1} of {view.groups.length}</span></h3>
        <button type="button" className="o-btn" onClick={() => setFocus(null)}>Back <span className="o-kbd">Esc</span></button>
      </header>
      <div className="o-focus__grid">
        {measurementSources(hw).groups === 'ADS1115' ? (
          <>
            <Readout label="Group voltage · ADS1115 tap" m={g.voltage} unit="V" decimals={3} size="sm" />
            <Readout label="DALY cell voltage" m={g.bmsVoltage} unit="V" decimals={3} size="sm" />
          </>
        ) : (
          <Readout label="Group voltage · DALY" m={g.bmsVoltage} unit="V" decimals={3} size="sm" />
        )}
        {probeM && <Readout label={`Temperature · nearest probe ${g.probe?.id ?? ''}`} m={probeM} unit="°C" decimals={1} size="sm" />}
        <div className="o-focus__dev">
          <span className="o-label">Deviation from mean</span>
          <b>{fmtSigned(g.deviationMv, 'mV', 0)}</b>
        </div>
      </div>
      <p className="o-focus__note">
        {cellNames} are in parallel and share one voltage: a {view.groups.length}S BMS reads one value per series position, so
        the DALY reports a single cell voltage for this group.
      </p>
      {g.alertNames.length > 0 && <p className="o-focus__alerts">{g.alertNames.join(' · ')}</p>}
    </aside>
  );
}

export function PackStage() {
  const hw = useHardwareConfig();
  const snapshot = useTelemetryStore((s) => s.snapshot);
  const rules = useTelemetryStore((s) => s.rules);
  const view = useMemo(() => buildPackView(snapshot, hw, rules), [snapshot, hw, rules]);
  const geo = useMemo(() => geometryFor(hw), [hw]);
  const hover = useUiStore((s) => s.packHover);
  const focus = useUiStore((s) => s.packFocus);
  const setHover = useUiStore((s) => s.setPackHover);
  const setFocus = useUiStore((s) => s.setPackFocus);
  const prefs = usePrefsStore((s) => s.prefs);
  const updatePrefs = usePrefsStore((s) => s.updatePrefs);
  const reduced = useReducedMotion();
  const [webglFailed, setWebglFailed] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  const inView = useInView(ref, '80px');
  const visible = usePageVisible();

  const choice = choosePackRenderer({
    pref: prefs.packRenderer,
    reducedMotion: reduced,
    webgl: !webglFailed && hasWebGL(),
    autoFallback: prefs.packAutoFallback,
  });
  const mode = choice.mode;

  // Esc leaves focus; leaving the page clears hover / focus
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && useUiStore.getState().packFocus !== null && !useUiStore.getState().paletteOpen) {
        setFocus(null);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('keydown', onKey);
      setHover(null);
      setFocus(null);
    };
  }, [setFocus, setHover]);

  const common = {
    view,
    geo,
    seriesCount: hw.pack.seriesCount,
    parallelCount: hw.pack.parallelCount,
    hover,
    focus,
    onHover: setHover,
    onFocus: setFocus,
    reducedMotion: reduced,
  };
  const inspected = hover ?? focus;
  const twoD = <Pack2D {...common} />;

  return (
    <div className="o-pack" ref={ref} data-live={view.live || undefined} data-mode={mode}>
      <div className="o-pack__viewport">
        {mode === '3d' ? (
          <WebGLBoundary onError={() => setWebglFailed(true)}>
            <Suspense fallback={twoD}>
              <Pack3D
                {...common}
                active={inView && visible}
                probe={prefs.packRenderer === 'auto' && !prefs.packAutoFallback}
                onProbeResult={(ms) => {
                  if (ms !== null && ms > SLOW_FRAME_MS) updatePrefs({ packAutoFallback: true });
                }}
              />
            </Suspense>
          </WebGLBoundary>
        ) : (
          twoD
        )}
        {!view.live && <p className="o-pack__reason">{view.reason ?? (view.stale ? 'Stream stale: values held, nothing moves.' : 'No data')}</p>}
        {focus !== null && <FocusPanel view={view} index={focus} />}
      </div>
      <p className="o-pack__inspect" aria-live="polite">
        {inspected !== null && view.groups[inspected] ? (
          <>
            <ProvenanceGlyph provenance={view.groups[inspected].voltage.provenance} source={view.groups[inspected].voltage.source} />
            {groupTooltip(view.groups[inspected])}
          </>
        ) : (
          <span className="muted">
            Glow = BMS SOC · {hw.probes.some((p) => p.role === 'CELL') ? 'cap = nearest cell probe · ' : ''}dots = current {geo.seriesPath[0]} → {geo.seriesPath[geo.seriesPath.length - 1]} on discharge{mode === '3d' ? ' · drag to turn' : ''}
            {!geo.fromLayout && ` · no pack layout (${geo.fallbackReason}): groups drawn in a line`}
          </span>
        )}
      </p>
      <div className="o-pack__foot">
        <GroupChips view={view} hover={hover} focus={focus} />
        <div className="o-pack__renderer">
          <span className="o-label">{mode.toUpperCase()} · {choice.reason.toLowerCase()}</span>
          <button
            type="button"
            className="o-btn"
            onClick={() => updatePrefs({ packRenderer: mode === '3d' ? '2d' : '3d' })}
            aria-label={`Show the pack in ${mode === '3d' ? '2D' : '3D'}`}
          >
            {mode === '3d' ? '2D' : '3D'}
          </button>
        </div>
      </div>
    </div>
  );
}
