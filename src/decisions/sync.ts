import type { DecisionsChange, OpResult, PersonalRecord, RepoView } from "./types";

// How a window keeps its copy of the personal records in step with the main process: a full list once, then revisioned deltas (the same
// idea as the observation stream). A delta that does not follow the revision this window holds means it missed something: it asks for a
// full list again instead of guessing. Pure, so it is testable.

export interface LocalState { rev: number; records: PersonalRecord[]; readOnly: boolean; problem: string | null; loaded: boolean }
export const EMPTY: LocalState = { rev: 0, records: [], readOnly: false, problem: null, loaded: false };

export const fromView = (v: RepoView): LocalState => ({ rev: v.rev, records: v.records, readOnly: v.readOnly, problem: v.problem, loaded: true });

export function applyChange(s: LocalState, c: DecisionsChange): { state: LocalState; reload: boolean } {
  if (c.rev <= s.rev) return { state: s, reload: false }; // already have it (our own write came back as an event)
  if (!s.loaded || c.base !== s.rev) return { state: s, reload: true };
  const gone = new Set(c.removed);
  const up = new Map(c.upserts.map((r) => [r.id, r]));
  const records = s.records.filter((r) => !gone.has(r.id) && !up.has(r.id)).concat(c.upserts);
  return { state: { ...s, rev: c.rev, records }, reload: false };
}

/** Folds the answer to our own operation into the local copy, when it directly follows what we hold. */
export function applyResult(s: LocalState, r: OpResult, change: { upserts?: PersonalRecord[]; removed?: string[] } = {}): LocalState {
  if (!r.ok || !r.changed || r.rev <= s.rev) return s;
  if (r.rev !== s.rev + 1) return s; // a gap: the broadcast (or a reload) will repair it
  const gone = new Set(change.removed ?? []);
  const up = new Map((change.upserts ?? (r.record ? [r.record] : [])).map((x) => [x.id, x]));
  return { ...s, rev: r.rev, records: s.records.filter((x) => !gone.has(x.id) && !up.has(x.id)).concat([...up.values()]) };
}
