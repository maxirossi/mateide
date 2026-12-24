import { KINDS, type NotificationKind } from "./types";

// Notification preferences: global defaults plus sparse per-project exceptions, versioned, persisted with the app's existing mechanism
// (localStorage, like the other Mate preferences). Pure: the storage is passed in, so tests need no browser.

export const PREFS_VERSION = 1;
export const PREFS_KEY = "mateide.notify.prefs";
/** The single preference that existed before FL-06: "a notice when an agent finishes". Read once to keep the person's choice. */
export const LEGACY_DONE_KEY = "mateide.live.notifyDone";

export type NotifyMode = "normal" | "focus" | "dnd";

export interface NotifyPrefs {
  enabled: boolean;
  /** System notifications while the window is in the background. */
  desktop: boolean;
  /** In-app toasts while the window is focused. */
  toasts: boolean;
  kinds: Record<NotificationKind, boolean>;
  /** Show a short excerpt of the question (never of errors) in notifications. Off by default. */
  preview: boolean;
  grouping: boolean;
  /** How long low-priority events accumulate before one grouped notification. */
  groupWindowSec: number;
  mode: NotifyMode;
  /** Absolute end of "No molestar" (epoch ms); null = until switched off by hand. */
  mutedUntil: number | null;
}

/** A project's exceptions to the global values: only what differs. Mode and mute are global on purpose (fewer things to configure). */
export interface RepoOverride { enabled?: boolean; kinds?: Partial<Record<NotificationKind, boolean>> }

export interface StoredPrefs { v: number; global: NotifyPrefs; perRepo: Record<string, RepoOverride> }

export const DEFAULT_PREFS: NotifyPrefs = {
  enabled: true, desktop: true, toasts: true,
  kinds: {
    decision: true, "decision-reminder": true, "possible-question": true, error: true, "run-finished": true, "context-high": true,
    "info-session": false, "info-agent": false, "info-resolved": false,
  },
  preview: false, grouping: true, groupWindowSec: 10, mode: "normal", mutedUntil: null,
};

export interface LoadedPrefs {
  stored: StoredPrefs;
  /** False when the stored data comes from a newer version or could not be read: it is used in memory and never overwritten. */
  writable: boolean;
}

const isObj = (x: unknown): x is Record<string, unknown> => typeof x === "object" && x !== null && !Array.isArray(x);
const bool = (v: unknown, d: boolean) => (typeof v === "boolean" ? v : d);

/** Merges whatever is stored over the defaults, ignoring anything of the wrong shape (a missing or odd field never breaks the rest). */
export function normalise(raw: unknown): NotifyPrefs {
  const o = isObj(raw) ? raw : {};
  const k = isObj(o.kinds) ? o.kinds : {};
  const kinds = { ...DEFAULT_PREFS.kinds };
  for (const key of KINDS) kinds[key] = bool(k[key], kinds[key]);
  const win = typeof o.groupWindowSec === "number" && o.groupWindowSec >= 2 && o.groupWindowSec <= 120 ? Math.round(o.groupWindowSec) : DEFAULT_PREFS.groupWindowSec;
  const mode: NotifyMode = o.mode === "focus" || o.mode === "dnd" || o.mode === "normal" ? o.mode : "normal";
  const mutedUntil = typeof o.mutedUntil === "number" && Number.isFinite(o.mutedUntil) ? o.mutedUntil : null;
  return { enabled: bool(o.enabled, true), desktop: bool(o.desktop, true), toasts: bool(o.toasts, true), kinds, preview: bool(o.preview, false), grouping: bool(o.grouping, true), groupWindowSec: win, mode, mutedUntil };
}

function normaliseOverrides(raw: unknown): Record<string, RepoOverride> {
  const out: Record<string, RepoOverride> = {};
  if (!isObj(raw)) return out;
  for (const [repo, v] of Object.entries(raw).slice(0, 200)) {
    if (!isObj(v)) continue;
    const kinds: Partial<Record<NotificationKind, boolean>> = {};
    if (isObj(v.kinds)) for (const key of KINDS) if (typeof v.kinds[key] === "boolean") kinds[key] = v.kinds[key] as boolean;
    const o: RepoOverride = {};
    if (typeof v.enabled === "boolean") o.enabled = v.enabled;
    if (Object.keys(kinds).length) o.kinds = kinds;
    if (Object.keys(o).length) out[repo] = o;
  }
  return out;
}

/** Reads the stored preferences. A value written by a newer version is respected but never modified. */
export function loadPrefs(read: (key: string) => string | null): LoadedPrefs {
  let text: string | null = null;
  try { text = read(PREFS_KEY); } catch { /* unreadable storage: defaults */ }
  if (text === null) {
    const global = { ...DEFAULT_PREFS, kinds: { ...DEFAULT_PREFS.kinds } };
    let legacy: string | null = null;
    try { legacy = read(LEGACY_DONE_KEY); } catch { /* ignore */ }
    if (legacy === "off") global.kinds["run-finished"] = false; // keep the choice made before FL-06
    return { stored: { v: PREFS_VERSION, global, perRepo: {} }, writable: true };
  }
  let data: unknown;
  try { data = JSON.parse(text); } catch { return { stored: { v: PREFS_VERSION, global: normalise({}), perRepo: {} }, writable: false }; }
  if (!isObj(data)) return { stored: { v: PREFS_VERSION, global: normalise({}), perRepo: {} }, writable: false };
  const v = typeof data.v === "number" ? data.v : 0;
  return { stored: { v: Math.min(v, PREFS_VERSION), global: normalise(data.global), perRepo: normaliseOverrides(data.perRepo) }, writable: v <= PREFS_VERSION };
}

export function savePrefs(l: LoadedPrefs, write: (key: string, value: string) => void): boolean {
  if (!l.writable) return false;
  try { write(PREFS_KEY, JSON.stringify({ ...l.stored, v: PREFS_VERSION })); return true; } catch { return false; }
}

/** The mode in force now: "No molestar" with an end in the past is over. */
export const effectiveMode = (p: NotifyPrefs, now: number): NotifyMode => (p.mode === "dnd" && p.mutedUntil !== null && now >= p.mutedUntil ? "normal" : p.mode);

/** Global values with the project's exceptions applied. */
export function resolvePrefs(stored: StoredPrefs, repo: string | null): NotifyPrefs {
  const o = repo ? stored.perRepo[repo] : undefined;
  if (!o) return stored.global;
  return { ...stored.global, enabled: o.enabled ?? stored.global.enabled, kinds: { ...stored.global.kinds, ...o.kinds } };
}

/** What a notification of this kind may do under the current mode: whether it is recorded at all, and whether it may pop up. */
export function decide(p: NotifyPrefs, kind: NotificationKind, now: number, confidence?: "confirmed" | "inferred"): { record: boolean; popup: boolean } {
  if (!p.enabled || !p.kinds[kind]) return { record: false, popup: false }; // disabled explicitly: no mode turns it back on
  const mode = effectiveMode(p, now);
  if (mode === "dnd") return { record: true, popup: false };
  // Concentración lets through confirmed decisions and errors. A reminder is a confirmed decision coming back, so it passes only if it was confirmed.
  if (mode === "focus") return { record: true, popup: kind === "decision" || kind === "error" || (kind === "decision-reminder" && confidence === "confirmed") };
  return { record: true, popup: true };
}

export const MUTE_OPTIONS = [
  { label: "15 minutos", ms: 15 * 60_000 },
  { label: "30 minutos", ms: 30 * 60_000 },
  { label: "1 hora", ms: 60 * 60_000 },
  { label: "2 horas", ms: 120 * 60_000 },
] as const;

export const remainingText = (until: number, now: number): string => {
  const s = Math.max(0, Math.ceil((until - now) / 1000));
  const m = Math.floor(s / 60);
  return m >= 60 ? `${Math.floor(m / 60)} h ${String(m % 60).padStart(2, "0")} min` : m >= 1 ? `${m} min ${String(s % 60).padStart(2, "0")} s` : `${s} s`;
};
