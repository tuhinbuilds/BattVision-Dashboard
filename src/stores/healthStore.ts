/** Slow store: what the backend reports about the SoH / RUL model. Not persisted. */
import { create } from 'zustand';
import { NO_MODEL, type ModelInfo } from '../health/model';

export interface HealthState {
  model: ModelInfo;
  /** Epoch ms of the last answer, and the source it came from ('DEMO' | 'HARDWARE'). */
  modelFetchedAt: number;
  modelFor: string;
  setModel: (model: ModelInfo, forKey: string) => void;
}

export const useHealthStore = create<HealthState>()((set) => ({
  model: NO_MODEL,
  modelFetchedAt: 0,
  modelFor: '',
  setModel: (model, modelFor) => set({ model, modelFor, modelFetchedAt: Date.now() }),
}));
