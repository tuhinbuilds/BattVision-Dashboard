import { lazy } from 'react';

export type RouteId = 'overview' | 'live' | 'health' | 'history' | 'alerts' | 'system';

export interface RouteDef {
  id: RouteId;
  path: string;
  label: string;
  /** One line for the command palette. */
  hint: string;
  keywords: string;
}

export const ROUTES: RouteDef[] = [
  { id: 'overview', path: '/', label: 'Overview', hint: 'Pack, headline values, health and alerts', keywords: 'home pack 3d' },
  { id: 'live', path: '/live', label: 'Live', hint: 'Scope, cell groups, temperatures, sensors', keywords: 'scope telemetry cells temperatures' },
  { id: 'health', path: '/health', label: 'Health', hint: 'SoH, RUL and capacity tests', keywords: 'soh rul capacity test model' },
  { id: 'history', path: '/history', label: 'History', hint: 'Look back and export', keywords: 'past sessions cycles export csv' },
  { id: 'alerts', path: '/alerts', label: 'Alerts', hint: 'Active and past alerts, rules', keywords: 'alarms warnings rules thresholds' },
  { id: 'system', path: '/system', label: 'System', hint: 'Links, Pi, settings, demo', keywords: 'settings demo esp32 bms pi diagnostics' },
];

export const PAGE_COMPONENTS = {
  overview: lazy(() => import('../routes/OverviewRoute')),
  live: lazy(() => import('../routes/LiveRoute')),
  health: lazy(() => import('../routes/HealthRoute')),
  history: lazy(() => import('../routes/HistoryRoute')),
  alerts: lazy(() => import('../routes/AlertsRoute')),
  system: lazy(() => import('../routes/SystemRoute')),
} as const;
