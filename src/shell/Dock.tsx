/**
 * Floating dock. The active page sits on a sliding slab; the dock's top edge is a charge
 * bar showing the state of charge (hatched when simulated, absent when unknown).
 */
import { motion } from 'motion/react';
import { NavLink, useLocation } from 'react-router';
import { fmt, isValidNumber } from '../lib/format';
import { useTelemetryStore } from '../stores/telemetryStore';
import { useReducedMotion } from '../ui/hooks';
import { RouteGlyph } from './glyphs';
import { ROUTES } from './routes';

function ChargeBar() {
  const soc = useTelemetryStore((s) => (isValidNumber(s.snapshot.bms.soc.value) ? Math.round(s.snapshot.bms.soc.value * 2) / 2 : null));
  const prov = useTelemetryStore((s) => s.snapshot.bms.soc.provenance);
  if (soc === null) return null;
  return (
    <div className="o-dock__charge" data-prov={prov} aria-hidden="true" title={`BMS SOC ${fmt(soc, '%', 1)} (${prov.toLowerCase()})`}>
      <b style={{ transform: `scaleX(${Math.max(0, Math.min(100, soc)) / 100})` }} />
    </div>
  );
}

export function Dock({ alertCount }: { alertCount: number }) {
  const { pathname } = useLocation();
  const reduced = useReducedMotion();
  return (
    <nav className="o-dock" aria-label="Pages">
      <ChargeBar />
      <ul>
        {ROUTES.map((r) => {
          const active = r.path === '/' ? pathname === '/' : pathname.startsWith(r.path);
          return (
            <li key={r.id}>
              <NavLink to={r.path} end={r.path === '/'} className="o-dock__item" aria-current={active ? 'page' : undefined}>
                {active && (
                  <motion.span
                    className="o-dock__slab"
                    layoutId="dock-slab"
                    transition={reduced ? { duration: 0 } : { type: 'spring', stiffness: 520, damping: 42 }}
                  />
                )}
                <RouteGlyph id={r.id} />
                <span className="o-dock__label">{r.label}</span>
                {r.id === 'alerts' && alertCount > 0 && (
                  <span className="o-dock__badge" aria-label={`${alertCount} active`}>{alertCount}</span>
                )}
              </NavLink>
            </li>
          );
        })}
      </ul>
    </nav>
  );
}
