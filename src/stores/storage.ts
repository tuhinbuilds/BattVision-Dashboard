/**
 * localStorage wrapper for the persisted stores. Falls back to memory when storage is
 * missing or blocked (private windows, tests), so a store never throws on load.
 */
import { createJSONStorage, StateStorage } from 'zustand/middleware';

const memory = new Map<string, string>();

function browserStorage(): Storage | null {
  try {
    if (typeof window !== 'undefined' && window.localStorage) return window.localStorage;
  } catch {
    // access denied
  }
  return null;
}

export const safeStateStorage: StateStorage = {
  getItem: (name) => {
    try {
      return browserStorage()?.getItem(name) ?? memory.get(name) ?? null;
    } catch {
      return memory.get(name) ?? null;
    }
  },
  setItem: (name, value) => {
    memory.set(name, value);
    try {
      browserStorage()?.setItem(name, value);
    } catch {
      // quota or access error: the in-memory copy still works for this session
    }
  },
  removeItem: (name) => {
    memory.delete(name);
    try {
      browserStorage()?.removeItem(name);
    } catch {
      // ignore
    }
  },
};

export const safeJsonStorage = <T,>() => createJSONStorage<T>(() => safeStateStorage);
