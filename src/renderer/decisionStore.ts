import { useSyncExternalStore } from "react";
import { applyChange, applyResult, EMPTY, fromView, type LocalState } from "../decisions/sync";
import type { DecisionsChange, Op, OpResult } from "../decisions/types";

// This window's copy of the personal decision records, per project. The truth lives in the main process (one store for every window); this
// keeps a full list once and then applies revisioned deltas. Module-level, so Mission Control, the Decision Center and the reminders read
// the same records no matter which of them is mounted.

const states = new Map<string, LocalState>();
const listeners = new Set<() => void>();
const loading = new Map<string, Promise<void>>();
let wired = false;
const emit = () => listeners.forEach((l) => l());
const set = (root: string, s: LocalState) => { states.set(root, s); emit(); };
export const getState = (root: string | null): LocalState => (root ? states.get(root) ?? EMPTY : EMPTY);

export function reload(root: string): Promise<void> {
  const cur = loading.get(root);
  if (cur) return cur;
  const p = window.mate.decisionsList(root).then((v) => { if (v.rev >= (states.get(root)?.rev ?? -1)) set(root, fromView(v)); }).catch(() => {}).finally(() => loading.delete(root));
  loading.set(root, p);
  return p;
}

/** Call once from the App: listens for changes from every window and loads the project's records. Returns the cleanup. */
export function startSync(root: string | null): () => void {
  if (!root) return () => {};
  if (!wired) wired = true;
  const off = window.mate.onDecisionsChanged((c: DecisionsChange) => {
    const s = states.get(c.root);
    if (!s) return;
    const r = applyChange(s, c);
    if (r.state !== s) set(c.root, r.state);
    if (r.reload) void reload(c.root);
  });
  void reload(root);
  return () => { off(); };
}

export async function mutate(root: string, op: Op): Promise<OpResult> {
  const r = await window.mate.decisionsOp(root, op);
  const s = states.get(root);
  // A claim changes records the answer does not carry; the broadcast (which has them) is what updates this window.
  if (s && op.type !== "claim") {
    const next = applyResult(s, r, { upserts: r.ok && r.record ? [r.record] : [], removed: op.type === "delete" ? [op.id] : op.type === "purge" ? s.records.map((x) => x.id) : [] });
    if (next !== s) set(root, next);
    else if (r.ok && r.changed && r.rev !== s.rev) void reload(root); // we hold an older revision: resync instead of guessing
  }
  return r;
}

export function useDecisionState(root: string | null): LocalState {
  const sub = (cb: () => void) => { listeners.add(cb); return () => { listeners.delete(cb); }; };
  return useSyncExternalStore(sub, () => getState(root));
}
