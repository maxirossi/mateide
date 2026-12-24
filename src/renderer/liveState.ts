import { useCallback, useState } from "react";

// Local view preferences of Live Tasks: rows the user removed from the screen (nothing is deleted or stopped anywhere) and the
// "notify when an agent finishes" switch. "Stopped" is no longer kept here: the observation service remembers it per repo,
// worktree and session, and a later run of the session is never hidden by it.

export interface Dismissed {
  has: (key: string) => boolean;
  add: (key: string) => void;
  clear: () => void;
  count: number;
}
const storeKey = (root: string) => `mateide.live.dismissed:${root}`;
const load = (root: string): string[] => { try { const v = JSON.parse(localStorage.getItem(storeKey(root)) ?? "[]"); return Array.isArray(v) ? v.filter((x) => typeof x === "string") : []; } catch { return []; } };

export function useDismissed(root: string): Dismissed {
  const [keys, setKeys] = useState<string[]>(() => load(root));
  const save = (next: string[]) => { setKeys(next); try { localStorage.setItem(storeKey(root), JSON.stringify(next.slice(-500))); } catch { /* not persisted */ } };
  const add = useCallback((key: string) => save([...new Set([...keys, key])]), [keys]); // eslint-disable-line react-hooks/exhaustive-deps
  return { has: (k) => keys.includes(k), add, clear: () => save([]), count: keys.length };
}
