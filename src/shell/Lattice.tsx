/**
 * The ion-lattice background. LiFePO4 (olivine) moves lithium along one-dimensional
 * channels; here every channel is a horizontal row and each dot is a Li+ ion.
 *
 * Every motion is a measurement:
 *   direction  = sign of the pack current (discharge -> right, olivine; charge -> left, cyan)
 *   hop rate   = |current| relative to the discharge warning limit
 *   at rest    = a small thermal jitter proportional to the measured cell temperature
 *   no data    = the lattice freezes and the animation loop stops completely
 * Reduced motion draws a static frame. The loop pauses when the tab is hidden.
 */
import { recordCost } from '../dev/frameCost';
import { useEffect, useRef } from 'react';
import { isPackProbe } from '../config/hardware';
import { isValidNumber, safeMean } from '../lib/format';
import { getHardwareConfig } from '../stores/metaStore';
import { usePrefsStore } from '../stores/prefsStore';
import { useTelemetryStore } from '../stores/telemetryStore';
import { flowOf, type Flow } from '../ui/flow';
import { isReducedMotion } from '../ui/hooks';

interface Ion {
  row: number;
  col: number;
  /** 0..1 progress of the current hop (1 = resting on a site). */
  p: number;
  /** Seconds left before the next hop. */
  dwell: number;
  phase: number;
  speed: number;
}

interface Drive {
  flow: Flow;
  magnitude: number; // 0..1
  thermal: number; // 0..1
}

const RGB: Record<Flow, string> = {
  discharge: '182,227,90',
  charge: '79,216,232',
  rest: '169,180,172',
  none: '90,102,96',
};

function readDrive(): Drive {
  const s = useTelemetryStore.getState().snapshot;
  const hw = getHardwareConfig();
  const flow = flowOf(s.packCurrent);
  const i = s.packCurrent.value;
  const ref = hw.thresholds.dischargeOverCurrentA.warning;
  const magnitude = flow === 'none' || !isValidNumber(i) ? 0 : Math.min(1, Math.abs(i) / ref);
  const cellTemps = hw.probes.map((p, k) => (isPackProbe(p) ? s.temperatures[k]?.value ?? null : null));
  const t = safeMean(cellTemps);
  const thermal = t === null ? 0 : Math.max(0, Math.min(1, (t - 15) / 40));
  return { flow, magnitude, thermal };
}

export function Lattice() {
  const canvasRef = useRef<HTMLCanvasElement>(null);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    let dpr = 1;
    let w = 0;
    let h = 0;
    let sp = 56;
    let rowH = 0;
    let rows = 0;
    let cols = 0;
    let ions: Ion[] = [];
    let grid: HTMLCanvasElement | null = null;
    let raf = 0;
    let last = performance.now();
    let drive = readDrive();
    let seed = 0x2545f491;
    const rand = () => {
      seed ^= seed << 13;
      seed ^= seed >>> 17;
      seed ^= seed << 5;
      return ((seed >>> 0) % 100000) / 100000;
    };

    const build = () => {
      dpr = Math.min(1.5, window.devicePixelRatio || 1);
      w = Math.floor(window.innerWidth * dpr);
      h = Math.floor(window.innerHeight * dpr);
      canvas.width = w;
      canvas.height = h;
      canvas.style.width = `${window.innerWidth}px`;
      canvas.style.height = `${window.innerHeight}px`;
      const small = window.innerWidth < 720;
      sp = (small ? 44 : 56) * dpr;
      rowH = (sp * Math.sqrt(3)) / 2;
      rows = Math.ceil(h / rowH) + 2;
      cols = Math.ceil(w / sp) + 2;

      // Static lattice: octahedral network (hairlines) with the Li channels slightly stronger.
      grid = document.createElement('canvas');
      grid.width = w;
      grid.height = h;
      const g = grid.getContext('2d')!;
      g.lineWidth = dpr;
      for (let r = -1; r < rows; r++) {
        const y = r * rowH;
        const off = r % 2 ? sp / 2 : 0;
        for (let c = -1; c < cols; c++) {
          const x = c * sp + off;
          g.strokeStyle = 'rgba(138,150,142,0.055)';
          g.beginPath();
          g.moveTo(x, y);
          g.lineTo(x + sp / 2, y + rowH);
          g.moveTo(x, y);
          g.lineTo(x - sp / 2, y + rowH);
          g.stroke();
        }
        if (r % 2 === 0) {
          // a lithium channel
          g.strokeStyle = 'rgba(138,150,142,0.09)';
          g.beginPath();
          g.moveTo(0, y);
          g.lineTo(w, y);
          g.stroke();
        }
      }
      g.fillStyle = 'rgba(138,150,142,0.15)';
      for (let r = 0; r < rows; r++) {
        for (let c = 0; c < cols; c++) {
          g.beginPath();
          g.arc(c * sp + (r % 2 ? sp / 2 : 0), r * rowH, 1.1 * dpr, 0, Math.PI * 2);
          g.fill();
        }
      }

      const channelRows = Math.ceil(rows / 2);
      const count = Math.max(24, Math.min(small ? 56 : 150, Math.round((window.innerWidth * window.innerHeight) / (small ? 7000 : 9500))));
      ions = Array.from({ length: count }, () => ({
        row: Math.floor(rand() * channelRows) * 2,
        col: Math.floor(rand() * cols),
        p: 1,
        dwell: rand() * 2,
        phase: rand() * Math.PI * 2,
        speed: 0.7 + rand() * 0.6,
      }));
    };

    const draw = (now: number, animate: boolean) => {
      const dt = Math.min(0.05, (now - last) / 1000);
      last = now;
      ctx.clearRect(0, 0, w, h);
      if (grid) ctx.drawImage(grid, 0, 0);
      const { flow, magnitude, thermal } = drive;
      const dir = flow === 'discharge' ? 1 : flow === 'charge' ? -1 : 0;
      const live = flow !== 'none';
      const rgb = RGB[flow];
      const hopRate = 0.12 + 2.4 * magnitude; // hops per second per ion
      const alpha = live ? 0.32 + magnitude * 0.5 : 0.14;
      const radius = (1.5 + magnitude * 1.3) * dpr;
      const t = now / 1000;
      for (const ion of ions) {
        if (animate && dir !== 0) {
          if (ion.p >= 1) {
            ion.dwell -= dt;
            if (ion.dwell <= 0) {
              ion.p = 0;
              ion.dwell = (1 / hopRate) * (0.5 + Math.random());
            }
          } else {
            ion.p = Math.min(1, ion.p + dt * (1.4 + 3 * magnitude) * ion.speed);
            if (ion.p >= 1) {
              ion.col += dir;
              if (ion.col > cols) ion.col = -1;
              if (ion.col < -1) ion.col = cols;
            }
          }
        }
        const eased = ion.p >= 1 ? 0 : 1 - Math.pow(1 - ion.p, 3);
        const off = ion.row % 2 ? sp / 2 : 0;
        let x = ion.col * sp + off + (ion.p >= 1 ? 0 : eased * sp * dir);
        let y = ion.row * rowH;
        if (animate && dir === 0 && live) {
          // Thermal motion at rest, proportional to the measured cell temperature
          const amp = (0.4 + thermal * 1.8) * dpr;
          x += Math.sin(t * 1.3 * ion.speed + ion.phase) * amp;
          y += Math.cos(t * 1.1 * ion.speed + ion.phase * 1.7) * amp;
        }
        ctx.fillStyle = `rgba(${rgb},${alpha})`;
        ctx.beginPath();
        ctx.arc(x, y, radius, 0, Math.PI * 2);
        ctx.fill();
        if (live && magnitude > 0.2) {
          ctx.fillStyle = `rgba(${rgb},${alpha * 0.16})`;
          ctx.beginPath();
          ctx.arc(x, y, radius * 3.4, 0, Math.PI * 2);
          ctx.fill();
        }
      }
    };

    const shouldAnimate = () => !isReducedMotion() && drive.flow !== 'none' && !document.hidden;

    const loop = (now: number) => {
      const t0 = import.meta.env.DEV ? performance.now() : 0;
      draw(now, true);
      if (import.meta.env.DEV) recordCost('lattice', performance.now() - t0);
      raf = shouldAnimate() ? requestAnimationFrame(loop) : 0;
    };

    const refresh = () => {
      const next = readDrive();
      const changed = next.flow !== drive.flow || Math.abs(next.magnitude - drive.magnitude) > 0.01 || Math.abs(next.thermal - drive.thermal) > 0.01;
      drive = next;
      if (shouldAnimate()) {
        if (!raf) {
          last = performance.now();
          raf = requestAnimationFrame(loop);
        }
      } else if (changed || !raf) {
        if (raf) cancelAnimationFrame(raf);
        raf = 0;
        draw(performance.now(), false); // one still frame; nothing moves
      }
    };

    build();
    refresh();
    draw(performance.now(), false);

    const onResize = () => {
      build();
      draw(performance.now(), false);
      refresh();
    };
    window.addEventListener('resize', onResize);
    document.addEventListener('visibilitychange', refresh);
    const unsubTelemetry = useTelemetryStore.subscribe(refresh);
    const unsubPrefs = usePrefsStore.subscribe(refresh);
    const mq = window.matchMedia?.('(prefers-reduced-motion: reduce)');
    mq?.addEventListener('change', refresh);
    return () => {
      cancelAnimationFrame(raf);
      window.removeEventListener('resize', onResize);
      document.removeEventListener('visibilitychange', refresh);
      unsubTelemetry();
      unsubPrefs();
      mq?.removeEventListener('change', refresh);
    };
  }, []);

  return <canvas ref={canvasRef} className="o-lattice" aria-hidden="true" />;
}
