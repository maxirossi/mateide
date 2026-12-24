import { useSyncExternalStore } from "react";
import { loadPrefs, resolvePrefs, savePrefs, type LoadedPrefs, type NotifyMode, type NotifyPrefs, type RepoOverride, type StoredPrefs } from "../notify/prefs";
import type { NotificationKind } from "../notify/types";

// The preferences of the notification system, with the app's existing persistence (localStorage, as the other Mate preferences). One
// module-level store, so any component can read or change them and the engine always sees the current values. Data written by a newer
// version is used but never overwritten (`writable`).

const read = (k: string): string | null => { try { return localStorage.getItem(k); } catch { return null; } };
const write = (k: string, v: string): void => localStorage.setItem(k, v);

let state: LoadedPrefs = loadPrefs(read);
const subs = new Set<() => void>();
const emit = () => subs.forEach((s) => s());

export const getStored = (): StoredPrefs => state.stored;
export const isWritable = (): boolean => state.writable;
export const subscribePrefs = (cb: () => void): (() => void) => { subs.add(cb); return () => void subs.delete(cb); };

function commit(next: StoredPrefs): void {
  state = { ...state, stored: next };
  savePrefs(state, write);
  emit();
}

export const setGlobal = (patch: Partial<NotifyPrefs>): void => commit({ ...state.stored, global: { ...state.stored.global, ...patch } });
export const setKind = (kind: NotificationKind, on: boolean): void => setGlobal({ kinds: { ...state.stored.global.kinds, [kind]: on } });

export function setOverride(repo: string, patch: RepoOverride | null): void {
  const perRepo = { ...state.stored.perRepo };
  if (!patch || (patch.enabled === undefined && !patch.kinds)) delete perRepo[repo];
  else perRepo[repo] = patch;
  commit({ ...state.stored, perRepo });
}

export function setMode(mode: NotifyMode, mutedUntil: number | null = null): void {
  setGlobal({ mode, mutedUntil: mode === "dnd" ? mutedUntil : null });
}

/** The values in force for a project. */
export const prefsFor = (repo: string | null): NotifyPrefs => resolvePrefs(state.stored, repo);

export function usePrefs(): StoredPrefs { return useSyncExternalStore(subscribePrefs, () => state.stored); }
