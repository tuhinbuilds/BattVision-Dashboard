import { AnimatePresence, LayoutGroup, MotionConfig, motion } from 'motion/react';
import { Suspense, useEffect, useRef } from 'react';
import { Navigate, Route, Routes, useLocation, useNavigate } from 'react-router';
import { DatasetReplayBanner, DatasetReplayProvider } from '../health/DatasetReplay';
import { usePrefsStore } from '../stores/prefsStore';
import { useUiStore } from '../stores/uiStore';
import { useReducedMotion, useRootAttributes } from '../ui/hooks';
import { useAlertSummary, useAlertWatcher, useCapacityWatcher } from './alerts';
import { BootSequence } from './BootSequence';
import { CommandPalette } from './CommandPalette';
import { Dock } from './Dock';
import { Lattice } from './Lattice';
import { LiveSummary } from './LiveSummary';
import { PAGE_COMPONENTS, ROUTES } from './routes';
import { StatusRail } from './StatusRail';
import { Flare, Toasts } from './Toasts';

const KIOSK_CYCLE = ['/', '/live', '/health'];
const KIOSK_CYCLE_MS = 20_000;

function typing(target: EventTarget | null): boolean {
  const el = target as HTMLElement | null;
  return !!el && (el.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT'].includes(el.tagName));
}

/**
 * Kiosk mode for the projector: K (or ⌘K "Kiosk mode") opens the Overview full screen with
 * larger type and no chrome; Esc leaves. Optionally cycles Overview -> Live -> Health every 20 s.
 */
function useKiosk(): boolean {
  const kiosk = useUiStore((s) => s.kiosk);
  const cycle = usePrefsStore((s) => s.prefs.kioskCycle);
  // useNavigate changes identity with the location: keep it in a ref so the kiosk effects
  // run only when kiosk mode or the cycle setting change.
  const navigate = useNavigate();
  const nav = useRef(navigate);
  nav.current = navigate;

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey || typing(e.target) || useUiStore.getState().paletteOpen) return;
      if (e.key === 'k' || e.key === 'K') useUiStore.getState().setKiosk(!useUiStore.getState().kiosk);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  useEffect(() => {
    if (!kiosk) return;
    nav.current('/');
    document.documentElement.requestFullscreen?.().catch(() => undefined);
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') useUiStore.getState().setKiosk(false);
    };
    const onFs = () => {
      if (!document.fullscreenElement) useUiStore.getState().setKiosk(false);
    };
    window.addEventListener('keydown', onKey);
    document.addEventListener('fullscreenchange', onFs);
    return () => {
      window.removeEventListener('keydown', onKey);
      document.removeEventListener('fullscreenchange', onFs);
      if (document.fullscreenElement) document.exitFullscreen?.().catch(() => undefined);
    };
  }, [kiosk]);

  useEffect(() => {
    if (!kiosk || !cycle) return;
    const timer = setInterval(() => {
      const at = KIOSK_CYCLE.indexOf(window.location.pathname);
      nav.current(KIOSK_CYCLE[(at + 1) % KIOSK_CYCLE.length]);
    }, KIOSK_CYCLE_MS);
    return () => clearInterval(timer);
  }, [kiosk, cycle]);

  return kiosk;
}

function KioskBar() {
  const cycle = usePrefsStore((s) => s.prefs.kioskCycle);
  const location = useLocation();
  const page = location.pathname === '/live' ? 'Live' : location.pathname === '/health' ? 'Health' : 'Overview';
  return (
    <div className="o-kiosk-bar">
      <span>{page}{cycle ? ' · cycling every 20 s' : ''}</span>
      <button type="button" className="o-kiosk-exit" onClick={() => useUiStore.getState().setKiosk(false)}>
        Leave kiosk <span className="o-kbd">Esc</span>
      </button>
    </div>
  );
}

export function Shell() {
  useRootAttributes();
  useAlertWatcher();
  useCapacityWatcher();
  const location = useLocation();
  const reduced = useReducedMotion();
  const kiosk = useKiosk();
  const alerts = useAlertSummary();
  const stageRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    stageRef.current?.scrollTo({ top: 0 });
  }, [location.pathname]);

  return (
    // Reduced motion (OS or in-app): motion's transform and layout animations are skipped too.
    <MotionConfig reducedMotion={reduced ? 'always' : 'never'}>
    <DatasetReplayProvider>
    <div className="o-app" data-kiosk={kiosk || undefined}>
      <a className="o-skip" href="#main">Skip to content</a>
      <Lattice />
      <Flare on={alerts.critical} acknowledged={!alerts.unacknowledgedCritical} />
      {!kiosk && <StatusRail critical={alerts.critical} />}
      <div className="o-stage" ref={stageRef}>
        <DatasetReplayBanner />
        <LayoutGroup>
          <AnimatePresence mode="wait" initial={false}>
            <motion.main
              id="main"
              key={location.pathname}
              className="o-page"
              initial={reduced ? false : { opacity: 0, y: 14 }}
              animate={{ opacity: 1, y: 0 }}
              exit={reduced ? { opacity: 0, transition: { duration: 0 } } : { opacity: 0, y: -8, transition: { duration: 0.14, ease: [0.4, 0, 1, 1] } }}
              transition={{ duration: reduced ? 0 : 0.42, ease: [0.16, 1, 0.3, 1] }}
            >
              <Suspense fallback={<div className="o-page__loading" aria-busy="true" />}>
                <Routes location={location}>
                  {ROUTES.map((r) => {
                    const Page = PAGE_COMPONENTS[r.id];
                    return <Route key={r.id} path={r.path} element={<Page />} />;
                  })}
                  <Route path="*" element={<Navigate to="/" replace />} />
                </Routes>
              </Suspense>
            </motion.main>
          </AnimatePresence>
        </LayoutGroup>
      </div>
      {!kiosk && <Dock alertCount={alerts.open} />}
      {kiosk && (
        <KioskBar />
      )}
      <Toasts />
      <LiveSummary />
      <CommandPalette />
      <BootSequence />
    </div>
    </DatasetReplayProvider>
    </MotionConfig>
  );
}
