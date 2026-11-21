/**
 * Boot sequence: once per browser session, at most 2.5 s, skippable with any key or click,
 * off under reduced motion or via the preference. The pack assembles cell by cell and the
 * busbars weld, while the list underneath shows only REAL checks as they resolve.
 */
import { useEffect, useMemo, useState } from 'react';
import { getBackendHttpBase } from '../services/backendApiService';
import { getHardwareConfig, useMetaStore } from '../stores/metaStore';
import { usePrefsStore } from '../stores/prefsStore';
import { useUiStore } from '../stores/uiStore';
import { isReducedMotion } from '../ui/hooks';
import { Mark } from './glyphs';

const SESSION_KEY = 'battvision.boot.v2';
const MAX_MS = 2400;
const CHECK_TIMEOUT_MS = 1400;

type CheckTone = 'ok' | 'warn' | 'neutral' | 'pending';
interface Check {
  label: string;
  value: string;
  tone: CheckTone;
}

interface Health {
  system_id?: string;
  esp32_link?: string;
  bms_status?: string;
  ml_status?: string;
}

function seenThisSession(): boolean {
  try {
    return sessionStorage.getItem(SESSION_KEY) === '1';
  } catch {
    return false;
  }
}

function markSeen(): void {
  try {
    sessionStorage.setItem(SESSION_KEY, '1');
  } catch {
    // private mode: the boot may show again, which is harmless
  }
}

const words = (s: string | undefined) => (s ? s.replace(/_/g, ' ').toLowerCase() : 'unknown');

function useRealChecks(active: boolean): Check[] {
  const mode = useMetaStore((s) => s.mode);
  const [health, setHealth] = useState<Health | null | 'pending'>('pending');
  useEffect(() => {
    if (!active) return;
    let cancelled = false;
    setHealth('pending');
    fetch(`${getBackendHttpBase()}/api/v1/health`, { signal: AbortSignal.timeout(CHECK_TIMEOUT_MS) })
      .then((r) => (r.ok ? (r.json() as Promise<Health>) : null))
      .catch(() => null)
      .then((h) => {
        if (!cancelled) setHealth(h);
      });
    return () => {
      cancelled = true;
    };
  }, [active]);

  const hw = getHardwareConfig();
  const demo = mode === 'DEMO';
  const host = getBackendHttpBase().replace(/^https?:\/\//, '');
  const pending = health === 'pending';
  const h = pending ? null : health;
  return [
    { label: 'Pack configuration', value: `${hw.pack.id} · ${hw.pack.topology} ${hw.pack.chemistry}`, tone: 'ok' },
    {
      label: 'Backend',
      value: pending ? 'checking…' : h ? `reachable · ${h.system_id ?? host}` : demo ? `not reachable at ${host} · not needed in DEMO` : `not reachable at ${host}`,
      tone: pending ? 'pending' : h ? 'ok' : demo ? 'neutral' : 'warn',
    },
    {
      label: 'ESP32 link',
      value: demo ? 'simulated (DEMO)' : pending ? 'checking…' : h ? words(h.esp32_link) : 'unknown · no backend',
      tone: demo ? 'neutral' : pending ? 'pending' : h?.esp32_link === 'CONNECTED' ? 'ok' : 'warn',
    },
    {
      label: 'BMS link',
      value: demo ? 'simulated (DEMO)' : pending ? 'checking…' : h ? words(h.bms_status) : 'unknown · no backend',
      tone: demo ? 'neutral' : pending ? 'pending' : h?.bms_status === 'CONNECTED' ? 'ok' : 'warn',
    },
    {
      label: 'Model',
      value: pending ? 'checking…' : h ? words(h.ml_status) : 'unknown · no backend',
      tone: pending ? 'pending' : h && h.ml_status && h.ml_status !== 'MODEL_NOT_DEPLOYED' ? 'ok' : 'neutral',
    },
  ];
}

function PackAssembly() {
  const hw = getHardwareConfig();
  const S = hw.pack.seriesCount;
  const P = hw.pack.parallelCount;
  const cw = 26;
  const ch = 46;
  const gapX = 14;
  const gapY = 10;
  const width = S * cw + (S - 1) * gapX;
  const height = P * ch + (P - 1) * gapY;
  const cells = [];
  for (let s = 0; s < S; s++) {
    for (let p = 0; p < P; p++) {
      const i = s * P + p;
      cells.push(
        <g key={i} className="o-boot__cell" style={{ animationDelay: `${120 + i * 70}ms` }}>
          <rect x={s * (cw + gapX)} y={p * (ch + gapY)} width={cw} height={ch} rx={6} />
          <rect className="o-boot__core" x={s * (cw + gapX) + 6} y={p * (ch + gapY) + 10} width={cw - 12} height={ch - 18} rx={3} />
        </g>
      );
    }
  }
  const weldDelay = 120 + S * P * 70 + 80;
  const bars = [];
  for (let s = 0; s < S - 1; s++) {
    const x1 = s * (cw + gapX) + cw / 2;
    const x2 = (s + 1) * (cw + gapX) + cw / 2;
    const y = s % 2 === 0 ? -8 : height + 8;
    bars.push(
      <g key={s} style={{ animationDelay: `${weldDelay + s * 110}ms` }} className="o-boot__weld">
        <path className="o-boot__bar" d={`M${x1} ${y} H${x2}`} style={{ animationDelay: `${weldDelay + s * 110}ms` }} />
        <circle className="o-boot__spark" cx={x2} cy={y} r={3} style={{ animationDelay: `${weldDelay + s * 110 + 160}ms` }} />
      </g>
    );
  }
  return (
    <svg className="o-boot__pack" viewBox={`-12 -20 ${width + 24} ${height + 40}`} aria-hidden="true">
      {cells}
      {bars}
    </svg>
  );
}

export function BootSequence() {
  const enabled = usePrefsStore((s) => s.prefs.bootAnimationEnabled);
  const replay = useUiStore((s) => s.bootReplayNonce);
  const [visible, setVisible] = useState(() => enabled && !isReducedMotion() && !seenThisSession());
  const [leaving, setLeaving] = useState(false);
  const checks = useRealChecks(visible);

  useEffect(() => {
    if (replay > 0 && !isReducedMotion()) {
      setLeaving(false);
      setVisible(true);
    }
  }, [replay]);

  useEffect(() => {
    if (!visible) return;
    markSeen();
    const finish = () => {
      setLeaving(true);
      window.setTimeout(() => setVisible(false), 260);
    };
    const timer = window.setTimeout(finish, MAX_MS - 260);
    const skip = () => finish();
    window.addEventListener('keydown', skip, { once: true });
    window.addEventListener('pointerdown', skip, { once: true });
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener('keydown', skip);
      window.removeEventListener('pointerdown', skip);
    };
  }, [visible, replay]);

  const hw = useMemo(() => getHardwareConfig(), []);
  if (!visible) return null;
  return (
    <div className="o-boot" data-leaving={leaving || undefined} role="status" aria-label="Starting BattVision">
      <div className="o-boot__stage">
        <PackAssembly />
        <div className="o-boot__brand">
          <Mark size={26} />
          <span>BattVision</span>
          <span className="o-boot__pack-id">{hw.pack.id}</span>
        </div>
        <ul className="o-boot__checks">
          {checks.map((c, i) => (
            <li key={c.label} data-tone={c.tone} style={{ animationDelay: `${200 + i * 90}ms` }}>
              <span>{c.label}</span>
              <span>{c.value}</span>
            </li>
          ))}
        </ul>
        <p className="o-boot__skip">Press any key to skip</p>
      </div>
    </div>
  );
}
