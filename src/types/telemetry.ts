import type { Provenance } from './measurement';

export type DataSourceMode = 'DEMO' | 'HARDWARE';

/** Simulator load profiles (DEMO mode). */
export type SimulationProfile = 'REST' | 'BENCH_IDLE' | 'LOAD_DISCHARGE' | 'CC_CV_CHARGE';

/** Demo fault scenarios (DEMO mode). */
export type DemoScenarioId =
  | 'NORMAL'
  | 'CELL_OVERHEAT'
  | 'PROBE_DISCONNECTED'
  | 'CELL_IMBALANCE'
  | 'HEATSINK_HOT'
  | 'BMS_LINK_LOST'
  | 'PI_LINK_LOST';

/** Simulated time per real second (DEMO mode). 20 is used only while a DEMO capacity test runs (never persisted or offered as an option). */
export type TimeAcceleration = 1 | 10 | 20 | 60 | 240;

export type EventSeverity = 'INFO' | 'NOMINAL' | 'WARNING' | 'ALERT';

export interface SystemEvent {
  id: string;
  timestamp: string;
  timeLabel: string;
  code: string;
  subsystem: string;
  message: string;
  severity: EventSeverity;
  /** Where the event came from: the simulator, the backend, or the dashboard itself. */
  provenance: Provenance;
}
