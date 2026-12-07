/**
 * System: how the data gets here, the Pi it runs on, and every setting in one place.
 * Dominant element: the live signal path.
 */
import { useEffect, useMemo, useState } from 'react';
import { DEMO_SCENARIO_ORDER, DEMO_SCENARIOS, SIMULATION_PROFILE_ORDER, SIMULATION_PROFILES, TIME_ACCELERATION_OPTIONS } from '../config/systemConfig';
import { useModelInfo } from '../health/summary';
import { fmt, isValidNumber } from '../lib/format';
import { fetchSystem, packDataExportUrl, type PiSystemInfo } from '../services/backendApiService';
import { playAlertSound } from '../shell/sound';
import { useHardwareConfig, useMetaStore } from '../stores/metaStore';
import { usePrefsStore } from '../stores/prefsStore';
import { useTelemetryStore } from '../stores/telemetryStore';
import { useUiStore } from '../stores/uiStore';
import { buildSignalPath } from '../system/signalPath';
import { SensorsPanel } from '../system/SensorsPanel';
import { SignalPathView } from '../system/SignalPathView';
import { Faceplate } from '../ui/Faceplate';
import { Segmented } from '../ui/Segmented';
import { useNow } from '../ui/hooks';

const SAMPLE_RATES = [500, 1000, 2000];

function duration(s: number | null): string {
  if (!isValidNumber(s)) return '—';
  const d = Math.floor(s / 86400);
  const h = Math.floor((s % 86400) / 3600);
  const m = Math.floor((s % 3600) / 60);
  return d ? `${d} d ${h} h` : h ? `${h} h ${String(m).padStart(2, '0')} min` : `${m} min`;
}

/** Real Pi metrics every 5 s while the backend is reachable (HARDWARE only). */
function useSystemInfo(active: boolean): { info: PiSystemInfo | null; at: number | null } {
  const [state, setState] = useState<{ info: PiSystemInfo | null; at: number | null }>({ info: null, at: null });
  useEffect(() => {
    if (!active) {
      setState({ info: null, at: null });
      return;
    }
    let cancelled = false;
    const load = () =>
      void fetchSystem().then((info) => {
        if (!cancelled && info) setState({ info, at: Date.now() });
      });
    load();
    const timer = setInterval(load, 5000);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [active]);
  return state;
}

/** Frames per second the dashboard actually received over the last 10 s. */
function useFramesPerS(now: number): number | null {
  const history = useTelemetryStore((s) => s.history);
  const live = useTelemetryStore((s) => s.snapshot.provenance !== 'UNAVAILABLE');
  if (!live) return null;
  const recent = history.filter((p) => p.epochMs > now - 10_000);
  if (recent.length < 2) return recent.length ? null : 0;
  const span = (recent[recent.length - 1].epochMs - recent[0].epochMs) / 1000;
  return span > 0 ? (recent.length - 1) / span : null;
}

function PiPanel({ info, demo, reachable }: { info: PiSystemInfo | null; demo: boolean; reachable: boolean }) {
  const timeSync = useMetaStore((s) => s.timeSync);
  const cores = info?.cpuCount ?? null;
  const memMb = info?.memTotalMb ?? null;
  const freeGb = info?.diskFreeGb ?? null;
  const backendUp = info?.backendUptimeS ?? null;
  const dbMb = info?.dbSizeMb ?? null;
  const rows: [string, string, string?][] = [
    ['CPU', fmt(info?.cpuPct ?? null, '%', 1), isValidNumber(cores) ? `${cores} cores` : undefined],
    ['RAM', fmt(info?.memUsedPct ?? null, '%', 1), isValidNumber(memMb) ? `of ${(memMb / 1024).toFixed(1)} GB` : undefined],
    ['SoC temperature', fmt(info?.socTempC ?? null, '°C', 1)],
    ['Disk', fmt(info?.diskUsedPct ?? null, '% used', 1), isValidNumber(freeGb) ? `${freeGb.toFixed(1)} GB free` : undefined],
    ['Uptime', duration(info?.uptimeS ?? null), isValidNumber(backendUp) ? `backend ${duration(backendUp)}` : undefined],
    ['Database', isValidNumber(dbMb) ? `${dbMb.toFixed(1)} MB` : '—'],
  ];
  const syncLine = demo
    ? 'No Pi clock in DEMO.'
    : !reachable
    ? 'Unknown without the backend.'
    : timeSync?.offsetApplied
    ? `Set from this device at ${timeSync.syncedAt ? new Date(timeSync.syncedAt).toLocaleTimeString() : '—'} (moved ${fmt(timeSync.offsetMs / 1000, 's', 0)}): the Pi has no RTC.`
    : timeSync
    ? 'Checked against this device: already within the threshold, not changed.'
    : 'Not synced from this device yet.';
  const note = demo
    ? 'DEMO has no Pi in the path: nothing here is simulated, so everything shows —.'
    : !reachable
    ? 'Backend not connected: these come from /api/v1/system on the Pi.'
    : info && !info.isLinux
    ? `The backend runs on ${info.platform ?? 'another system'}, not a Pi: /proc and sysfs values are missing.`
    : 'Read from /proc and sysfs on the Pi every 5 s.';
  return (
    <Faceplate title="Raspberry Pi 4" meta={note} className="o-pi">
      <dl className="o-pi__rows">
        {rows.map(([k, v, sub]) => (
          <div key={k}>
            <dt>{k}</dt>
            <dd data-missing={v.startsWith('—') || undefined}>
              <b>{v}</b>
              {sub && <small>{sub}</small>}
            </dd>
          </div>
        ))}
        <div className="o-pi__sync">
          <dt>Clock</dt>
          <dd><span>{syncLine}</span></dd>
        </div>
      </dl>
    </Faceplate>
  );
}

/** Download of every pack's observations and labels for retraining on a laptop. */
function PackDataPanel({ demo, reachable }: { demo: boolean; reachable: boolean }) {
  const ready = !demo && reachable;
  const meta = demo ? 'Only in HARDWARE: the data lives on the Pi' : reachable ? 'From the Pi’s database' : 'Needs the backend';
  return (
    <Faceplate title="Pack data for retraining" meta={meta} className="o-export">
      <p className="o-set__hint">
        Every cycle observation and capacity label per pack, with the pack ID and the deployed model version. On the laptop,
        <code> ml/train.py --pack-data &lt;file&gt;</code> retrains with it and writes a new model only if it is no worse on the
        held-out lab cells and on the packs’ own labels; then rebuild the bundle and reinstall on the Pi.
      </p>
      <div className="o-export__actions">
        {(['json', 'csv'] as const).map((format) =>
          ready ? (
            <a key={format} className="o-btn" href={packDataExportUrl(format)} download>
              Export {format.toUpperCase()}
            </a>
          ) : (
            <button key={format} type="button" className="o-btn" disabled>
              Export {format.toUpperCase()}
            </button>
          ),
        )}
      </div>
    </Faceplate>
  );
}

function Seg<T extends string | number>({ label, value, options, onPick, disabled }: { label: string; value: T; options: { v: T; label: string }[]; onPick: (v: T) => void; disabled?: boolean }) {
  return (
    <div className="o-set__row">
      <span className="o-set__k">{label}</span>
      <Segmented label={label} value={value} options={options.map((o) => ({ value: o.v, label: o.label }))} onChange={onPick} disabled={disabled} />
    </div>
  );
}

function Settings() {
  const mode = useMetaStore((s) => s.mode);
  const setMode = useMetaStore((s) => s.setMode);
  const sampleRateMs = useMetaStore((s) => s.sampleRateMs);
  const setSampleRateMs = useMetaStore((s) => s.setSampleRateMs);
  const timeAccel = useMetaStore((s) => s.timeAccel);
  const setTimeAccel = useMetaStore((s) => s.setTimeAccel);
  const prefs = usePrefsStore((s) => s.prefs);
  const update = usePrefsStore((s) => s.updatePrefs);
  const setKiosk = useUiStore((s) => s.setKiosk);
  const [confirmReset, setConfirmReset] = useState(false);
  const demo = mode === 'DEMO';

  const resetLocal = () => {
    try {
      for (const store of [window.localStorage, window.sessionStorage]) {
        Object.keys(store).filter((k) => k.startsWith('battvision.')).forEach((k) => store.removeItem(k));
      }
    } catch {
      // storage blocked: nothing to clear
    }
    window.location.assign('/');
  };

  return (
    <Faceplate title="Settings" meta="Kept in this browser" className="o-set">
      <h3 className="o-set__group">Data</h3>
      <Seg label="Mode" value={mode} options={[{ v: 'DEMO', label: 'DEMO' }, { v: 'HARDWARE', label: 'HARDWARE' }]} onPick={setMode} />
      <p className="o-set__hint">{demo ? 'Simulated data, labelled as such.' : 'Only data from the Pi backend. With no backend everything shows —.'}</p>
      <Seg label="Sample rate" value={sampleRateMs} options={SAMPLE_RATES.map((ms) => ({ v: ms, label: ms < 1000 ? `${ms} ms` : `${ms / 1000} s` }))} onPick={setSampleRateMs} disabled={!demo} />
      <Seg
        label="Time acceleration"
        value={timeAccel}
        options={TIME_ACCELERATION_OPTIONS.map((f) => ({ v: f, label: `×${f}` }))}
        onPick={setTimeAccel}
        disabled={!demo}
      />
      {!demo && <p className="o-set__hint">Sample rate and time acceleration drive the simulator: DEMO only. The ESP32 sets the real rate.</p>}

      <h3 className="o-set__group">Display</h3>
      <Seg label="Boot animation" value={prefs.bootAnimationEnabled ? 'on' : 'off'} options={[{ v: 'on', label: 'On' }, { v: 'off', label: 'Off' }]} onPick={(v) => update({ bootAnimationEnabled: v === 'on' })} />
      <Seg label="Motion" value={prefs.motion} options={[{ v: 'system', label: 'Follow system' }, { v: 'reduce', label: 'Reduced' }, { v: 'full', label: 'Full' }]} onPick={(v) => update({ motion: v })} />
      <Seg label="Pack" value={prefs.packRenderer} options={[{ v: 'auto', label: 'Auto' }, { v: '3d', label: '3D' }, { v: '2d', label: '2D' }]} onPick={(v) => update({ packRenderer: v, packAutoFallback: false })} />
      <div className="o-set__row">
        <span className="o-set__k">Alert sound</span>
        <div className="o-seg">
          <button type="button" className="o-btn" aria-pressed={!prefs.alertSound} onClick={() => update({ alertSound: false })}>Off</button>
          <button type="button" className="o-btn" aria-pressed={prefs.alertSound} onClick={() => update({ alertSound: true })}>On</button>
          <button type="button" className="o-btn" onClick={() => playAlertSound('CRITICAL')}>Test</button>
        </div>
      </div>

      <h3 className="o-set__group">Kiosk</h3>
      <div className="o-set__row">
        <span className="o-set__k">Projector view</span>
        <div className="o-seg">
          <button type="button" className="o-btn" aria-pressed={prefs.kioskCycle} onClick={() => update({ kioskCycle: !prefs.kioskCycle })}>
            Cycle Overview · Live · Health every 20 s
          </button>
          <button type="button" className="o-btn" onClick={() => setKiosk(true)}>Start kiosk <span className="o-kbd">K</span></button>
        </div>
      </div>

      <h3 className="o-set__group">This browser</h3>
      <div className="o-set__row">
        <span className="o-set__k">Local data</span>
        {confirmReset ? (
          <div className="o-seg">
            <button type="button" className="o-btn o-btn--stop" onClick={resetLocal}>Clear and reload</button>
            <button type="button" className="o-btn" onClick={() => setConfirmReset(false)}>Cancel</button>
          </div>
        ) : (
          <button type="button" className="o-btn" onClick={() => setConfirmReset(true)}>Reset local data…</button>
        )}
      </div>
      {confirmReset && <p className="o-set__hint o-set__hint--warn">Clears this browser’s settings, mode, alert history and acknowledgements, and History filters. Nothing on the Pi is touched.</p>}
    </Faceplate>
  );
}

function DemoPanel() {
  const mode = useMetaStore((s) => s.mode);
  const scenario = useMetaStore((s) => s.scenario);
  const setScenario = useMetaStore((s) => s.setScenario);
  const profile = useMetaStore((s) => s.profile);
  const setProfile = useMetaStore((s) => s.setProfile);
  const restart = useMetaStore((s) => s.restartDemoSession);
  const demo = mode === 'DEMO';
  return (
    <Faceplate title="Demo" meta={demo ? 'Faults injected at the physical level of the simulator · also in ⌘K' : 'Only in DEMO: HARDWARE shows the real pack'} className="o-demo">
      {!demo && <p className="o-set__hint">Scenarios change simulated data only. Switch to DEMO to use them.</p>}
      <div className="o-demo__list" role="radiogroup" aria-label="Demo scenario">
        {DEMO_SCENARIO_ORDER.map((id) => {
          const sc = DEMO_SCENARIOS[id];
          return (
            <button
              key={id}
              type="button"
              role="radio"
              aria-checked={scenario === id}
              className="o-demo__item"
              data-sev={sc.severityTag}
              disabled={!demo}
              onClick={() => setScenario(id)}
            >
              <b>{sc.label}</b>
              <span>{sc.description}</span>
            </button>
          );
        })}
      </div>
      <div className="o-set__row">
        <span className="o-set__k">Simulator</span>
        <div className="o-seg">
          {SIMULATION_PROFILE_ORDER.map((id) => (
            <button key={id} type="button" className="o-btn" aria-pressed={profile === id} disabled={!demo} onClick={() => setProfile(id)}>
              {SIMULATION_PROFILES[id].label}
            </button>
          ))}
          <button type="button" className="o-btn" disabled={!demo} onClick={restart}>Restart session</button>
        </div>
      </div>
    </Faceplate>
  );
}

/** The live part of the page: it follows every frame, so it subscribes on its own. */
function SignalPathSection({ info, at }: { info: PiSystemInfo | null; at: number | null }) {
  const hw = useHardwareConfig();
  const mode = useMetaStore((s) => s.mode);
  const socketStatus = useMetaStore((s) => s.socketStatus);
  const backendHealth = useMetaStore((s) => s.backendHealth);
  const backendLink = useMetaStore((s) => s.backendLink);
  const snapshot = useTelemetryStore((s) => s.snapshot);
  const model = useModelInfo();
  const now = useNow();
  const framesPerS = useFramesPerS(now);
  const path = useMemo(
    () => buildSignalPath({ mode, hw, snapshot, nowMs: now, framesPerS, socketStatus, backendHealth, backendLink, system: info, systemAt: at, model }),
    [mode, hw, snapshot, now, framesPerS, socketStatus, backendHealth, backendLink, info, at, model]
  );
  const broken = (Object.values(path.nodes) as { title: string; state: string }[]).filter((n) => n.state === 'down').map((n) => n.title);
  return (
    <section className="o-sigbox" aria-label="Signal path" data-broken={broken.length > 0 || undefined}>
      <div className="o-sigbox__head">
        <h2 className="o-face__title">Signal path</h2>
        <span className="o-face__meta">{broken.length ? `Not working: ${broken.join(' · ')}` : 'One pulse per frame received'}</span>
      </div>
      <SignalPathView path={path} />
      <ul className="o-sigbox__legend" aria-hidden="true">
        <li data-s="ok">working</li>
        <li data-s="stale">late or partial</li>
        <li data-s="down">broken</li>
        <li data-s="sim">simulated</li>
        <li data-s="off">not in the path</li>
      </ul>
    </section>
  );
}

export default function SystemRoute() {
  const mode = useMetaStore((s) => s.mode);
  const reachable = useMetaStore((s) => !!s.backendHealth?.reachable);
  const demo = mode === 'DEMO';
  const { info, at } = useSystemInfo(!demo && reachable);

  return (
    <div className="o-system2">
      <header className="o-system2__head">
        <h1 className="o-pagehead__title">System</h1>
        <p className="o-pagehead__line">
          {demo
            ? 'DEMO: the sensors, the DALY and the ESP32 are simulated in this browser; the Pi side is not in the path.'
            : reachable
            ? 'Live status of every hop from the sensors to this screen.'
            : 'Backend not connected: the Pi, the database and the model cannot be reached.'}
        </p>
      </header>
      <SignalPathSection info={info} at={at} />
      <div className="o-system2__grid">
        <SensorsPanel info={info} />
        <PiPanel info={info} demo={demo} reachable={reachable} />
        <DemoPanel />
        <Settings />
        <PackDataPanel demo={demo} reachable={reachable} />
      </div>
    </div>
  );
}
