import { useEffect, useState, useSyncExternalStore } from 'react';
import { usePrefsStore } from '../stores/prefsStore';
import { useTelemetryStore } from '../stores/telemetryStore';
import { flowOf } from './flow';

const REDUCE_QUERY = '(prefers-reduced-motion: reduce)';

function subscribeMedia(cb: () => void): () => void {
  if (typeof window === 'undefined' || !window.matchMedia) return () => {};
  const mq = window.matchMedia(REDUCE_QUERY);
  mq.addEventListener('change', cb);
  return () => mq.removeEventListener('change', cb);
}

function systemReduced(): boolean {
  return typeof window !== 'undefined' && !!window.matchMedia && window.matchMedia(REDUCE_QUERY).matches;
}

/** OS setting, overridden by the in-app preference. */
export function useReducedMotion(): boolean {
  const pref = usePrefsStore((s) => s.prefs.motion);
  const os = useSyncExternalStore(subscribeMedia, systemReduced, () => false);
  return pref === 'reduce' || (pref === 'system' && os);
}

/** True while a CSS media query matches (false where matchMedia is missing, e.g. tests). */
export function useMediaQuery(query: string): boolean {
  return useSyncExternalStore(
    (cb) => {
      if (typeof window === 'undefined' || !window.matchMedia) return () => {};
      const mq = window.matchMedia(query);
      mq.addEventListener('change', cb);
      return () => mq.removeEventListener('change', cb);
    },
    () => typeof window !== 'undefined' && !!window.matchMedia && window.matchMedia(query).matches,
    () => false
  );
}

/** Non-React read of the same decision (canvas loops, boot). */
export function isReducedMotion(): boolean {
  const pref = usePrefsStore.getState().prefs.motion;
  return pref === 'reduce' || (pref === 'system' && systemReduced());
}

/**
 * Keeps <html data-flow> and <html data-motion> in sync with the data and preferences.
 * Subscribes outside React so a telemetry tick never re-renders the shell for this.
 */
export function useRootAttributes(): void {
  const reduced = useReducedMotion();
  useEffect(() => {
    document.documentElement.dataset.motion = reduced ? 'reduce' : 'full';
  }, [reduced]);
  useEffect(() => {
    const apply = () => {
      const s = useTelemetryStore.getState().snapshot;
      const flow = flowOf(s.packCurrent);
      if (document.documentElement.dataset.flow !== flow) document.documentElement.dataset.flow = flow;
    };
    apply();
    return useTelemetryStore.subscribe(apply);
  }, []);
}

/** True when the element is on screen (for pausing animations). */
export function useInView<T extends Element>(ref: React.RefObject<T>, rootMargin = '0px'): boolean {
  const [inView, setInView] = useState(true);
  useEffect(() => {
    const el = ref.current;
    if (!el || typeof IntersectionObserver === 'undefined') return;
    const io = new IntersectionObserver(([entry]) => setInView(entry.isIntersecting), { rootMargin });
    io.observe(el);
    return () => io.disconnect();
  }, [ref, rootMargin]);
  return inView;
}

/** A clock that ticks once a second (one shared interval). */
const clockListeners = new Set<() => void>();
let clockTimer: ReturnType<typeof setInterval> | null = null;
let clockNow = Date.now();
function subscribeClock(cb: () => void): () => void {
  clockListeners.add(cb);
  if (!clockTimer) {
    clockTimer = setInterval(() => {
      clockNow = Date.now();
      clockListeners.forEach((l) => l());
    }, 1000);
  }
  return () => {
    clockListeners.delete(cb);
    if (!clockListeners.size && clockTimer) {
      clearInterval(clockTimer);
      clockTimer = null;
    }
  };
}
export function useNow(): number {
  return useSyncExternalStore(subscribeClock, () => clockNow, () => clockNow);
}

/** Content width of an element, kept current with a ResizeObserver (for pixel-exact SVG charts). */
export function useWidth<T extends Element>(ref: React.RefObject<T>, fallback = 600): number {
  const [width, setWidth] = useState(fallback);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    setWidth(Math.floor(el.getBoundingClientRect().width) || fallback);
    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(([entry]) => setWidth(Math.floor(entry.contentRect.width) || fallback));
    ro.observe(el);
    return () => ro.disconnect();
  }, [ref, fallback]);
  return width;
}

/**
 * How many viewBox units make one CSS pixel where an svg of viewBox w x h is drawn (at least
 * 1). Labels use it (as --u) to stay readable when the drawing shrinks onto a phone, and not
 * to balloon on a wide screen: font-size calc(12px * var(--u)) renders at 12 px either way.
 */
export function useUnitsPerPixel(ref: React.RefObject<SVGSVGElement>, w: number, h: number, { allowBelowOne = false } = {}): number {
  const [u, setU] = useState(1);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const measure = () => {
      const r = el.getBoundingClientRect();
      const scale = Math.min(r.width / w, r.height / h); // preserveAspectRatio "meet"
      if (!(scale > 0)) return;
      const next = Math.round((1 / scale) * 1000) / 1000;
      setU(allowBelowOne ? next : Math.max(1, next));
    };
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, [ref, w, h, allowBelowOne]);
  return u;
}

/** The clock rounded up to `stepMs`: re-renders only when that rounded value changes. */
export function useNowEvery(stepMs: number): number {
  const round = () => Math.ceil(Date.now() / stepMs) * stepMs;
  const [t, setT] = useState(round);
  useEffect(() => {
    const id = setInterval(() => setT(round()), 1000); // same value: React skips the render
    return () => clearInterval(id);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [stepMs]);
  return t;
}

const FOCUSABLE = 'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

/**
 * Keeps keyboard focus inside a dialog while it is open (Tab and Shift+Tab wrap) and gives
 * focus back to whatever had it before the dialog opened.
 */
/**
 * `fallback` gives the element to focus on close when the opener is gone (for example a
 * button that was swapped for another while the dialog was open). Keep it a stable function.
 */
export function useFocusTrap<T extends HTMLElement>(
  ref: React.RefObject<T>,
  active: boolean,
  fallback?: () => HTMLElement | null
): void {
  useEffect(() => {
    if (!active) return;
    const before = document.activeElement as HTMLElement | null;
    const onKey = (e: KeyboardEvent) => {
      const box = ref.current;
      if (e.key !== 'Tab' || !box) return;
      const items = Array.from(box.querySelectorAll<HTMLElement>(FOCUSABLE)).filter((el) => el.offsetParent !== null || el === document.activeElement);
      if (!items.length) {
        e.preventDefault();
        box.focus();
        return;
      }
      const first = items[0];
      const last = items[items.length - 1];
      const inside = box.contains(document.activeElement);
      if (e.shiftKey && (document.activeElement === first || !inside)) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && (document.activeElement === last || !inside)) {
        e.preventDefault();
        first.focus();
      }
    };
    document.addEventListener('keydown', onKey, true);
    return () => {
      document.removeEventListener('keydown', onKey, true);
      window.setTimeout(() => {
        const target = before && document.contains(before) && before !== document.body ? before : fallback?.() ?? null;
        target?.focus({ preventScroll: true });
      }, 0);
    };
  }, [ref, active, fallback]);
}
