/** Slow store: what the backend reports about the SoH / RUL model. Not persisted. */
import { create } from 'zustand';
import { NO_MODEL, type ModelInfo } from '../health/model';
import type { PackUsage } from '../health/usage';

export interface HealthState {
  model: ModelInfo;
  /** Epoch ms of the last answer, and the source it came from ('DEMO' | 'HARDWARE'). */
  modelFetchedAt: number;
  modelFor: string;
  setModel: (model: ModelInfo, forKey: string) => void;
  /** The Pi's account of how the pack was used (GET /api/v1/pack/usage); null when unknown. */
  usage: PackUsage | null;
  setUsage: (usage: PackUsage | null) => void;
}

export const useHealthStore = create<HealthState>()((set) => ({
  model: NO_MODEL,
  modelFetchedAt: 0,
  modelFor: '',
  setModel: (model, modelFor) => set({ model, modelFor, modelFetchedAt: Date.now() }),
  usage: null,
  setUsage: (usage) => set({ usage }),
}));
