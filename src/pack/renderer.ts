/** Which pack renderer to use, and why (shown in the pack's small status line). */
import type { PackRenderer } from '../stores/prefsStore';

export type PackMode = '3d' | '2d';

export interface RendererChoice {
  mode: PackMode;
  reason: string;
}

/** Mean frame time above this during the first 2 s switches 'auto' to 2D (and is remembered). */
export const SLOW_FRAME_MS = 40;
export const PROBE_MS = 2000;

export function choosePackRenderer(opts: {
  pref: PackRenderer;
  reducedMotion: boolean;
  webgl: boolean;
  autoFallback: boolean;
}): RendererChoice {
  if (!opts.webgl) return { mode: '2d', reason: 'WebGL is not available' };
  if (opts.pref === '2d') return { mode: '2d', reason: '2D chosen in settings' };
  if (opts.pref === '3d') return { mode: '3d', reason: '3D chosen in settings' };
  if (opts.reducedMotion) return { mode: '2d', reason: 'Reduced motion' };
  if (opts.autoFallback) return { mode: '2d', reason: '3D was too slow on this device' };
  return { mode: '3d', reason: 'Auto' };
}

let webglCache: boolean | null = null;
export function hasWebGL(): boolean {
  if (webglCache !== null) return webglCache;
  try {
    const c = document.createElement('canvas');
    webglCache = !!(c.getContext('webgl2') || c.getContext('webgl'));
  } catch {
    webglCache = false;
  }
  return webglCache;
}

/** Mean frame time of the samples, or null if there are too few to judge. */
export function meanFrameMs(deltasMs: number[]): number | null {
  const usable = deltasMs.filter((d) => d > 0 && d < 1000);
  if (usable.length < 10) return null;
  return usable.reduce((a, b) => a + b, 0) / usable.length;
}
