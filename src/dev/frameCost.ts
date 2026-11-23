/**
 * Development only, with `?probe` in the URL: CPU time of the lattice draw and of the 3D
 * pack's render call, per frame. `__bvCost()` returns mean / p95 / max per source.
 * A no-op in production builds and without `?probe`.
 */
const ON = import.meta.env.DEV && typeof window !== 'undefined' && new URLSearchParams(window.location.search).has('probe');
const samples: Record<string, number[]> = {};

export function recordCost(name: string, ms: number): void {
  if (!ON) return;
  const list = (samples[name] ??= []);
  list.push(ms);
  if (list.length > 2000) list.shift();
}

if (ON) {
  (window as unknown as Record<string, unknown>).__bvCost = (reset = false) => {
    const out: Record<string, { frames: number; meanMs: number; p95Ms: number; maxMs: number }> = {};
    for (const [k, v] of Object.entries(samples)) {
      const d = [...v].sort((a, b) => a - b);
      if (!d.length) continue;
      out[k] = { frames: d.length, meanMs: +(d.reduce((a, b) => a + b, 0) / d.length).toFixed(3), p95Ms: +d[Math.floor(d.length * 0.95)].toFixed(3), maxMs: +d[d.length - 1].toFixed(2) };
      if (reset) v.length = 0;
    }
    return out;
  };
}
