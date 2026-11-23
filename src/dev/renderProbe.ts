/**
 * Development only, and only with `?probe` in the URL: counts which components rendered in
 * each React commit, the way React DevTools does (a component rendered when its fiber did
 * work; a subtree whose children were reused did not render). Used to measure re-renders per
 * telemetry tick for audit/redesign/PROGRESS.md:
 *   __bvRenders.reset(); ...wait...; __bvRenders.report()
 * Must be imported before react-dom. Not included in production builds.
 */
type Fiber = { type: unknown; flags: number; child: Fiber | null; sibling: Fiber | null; alternate: Fiber | null };

if (import.meta.env.DEV && typeof window !== 'undefined' && new URLSearchParams(window.location.search).has('probe')) {
  const counts = new Map<string, number>();
  let commits = 0;
  const PERFORMED_WORK = 1;
  const nameOf = (t: unknown): string | null => {
    if (typeof t === 'function') return (t as { displayName?: string; name?: string }).displayName || (t as { name?: string }).name || 'Anonymous';
    if (t && typeof t === 'object') {
      const o = t as { displayName?: string; render?: { name?: string }; type?: unknown };
      return o.displayName || o.render?.name || (o.type ? nameOf(o.type) : null);
    }
    return null;
  };
  const walk = (next: Fiber, prev: Fiber | null) => {
    const name = nameOf(next.type);
    if (name && (prev === null || (next.flags & PERFORMED_WORK) === PERFORMED_WORK)) counts.set(name, (counts.get(name) ?? 0) + 1);
    if (prev && next.child === prev.child) return; // children reused: nothing below rendered
    for (let c = next.child; c; c = c.sibling) walk(c, c.alternate);
  };
  const w = window as unknown as Record<string, unknown>;
  const hook = (w.__REACT_DEVTOOLS_GLOBAL_HOOK__ as Record<string, unknown> | undefined) ?? {
    renderers: new Map(),
    supportsFiber: true,
    inject(this: { renderers: Map<number, unknown> }, r: unknown) {
      this.renderers.set(this.renderers.size + 1, r);
      return this.renderers.size;
    },
    onCommitFiberUnmount() {},
    onPostCommitFiberRoot() {},
    onScheduleFiberRoot() {},
    checkDCE() {},
  };
  const prevCommit = hook.onCommitFiberRoot as ((...a: unknown[]) => void) | undefined;
  hook.onCommitFiberRoot = (id: unknown, root: { current: Fiber }, ...rest: unknown[]) => {
    commits += 1;
    walk(root.current, root.current.alternate);
    prevCommit?.(id, root, ...rest);
  };
  w.__REACT_DEVTOOLS_GLOBAL_HOOK__ = hook;
  w.__bvRenders = {
    reset() {
      counts.clear();
      commits = 0;
    },
    report() {
      const total = [...counts.values()].reduce((a, b) => a + b, 0);
      return { commits, total, top: [...counts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 30) };
    },
  };
}

export {};
