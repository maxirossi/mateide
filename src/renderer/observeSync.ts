import type { ObserveEvent, ObserveSnapshot, ObservedSession } from "../shared";

// The client side of the observation stream, with no React: a snapshot sets the revision, and each update must follow it
// exactly (`base` equals the revision held). A duplicate or old update is ignored; a gap, or a heartbeat that disagrees, asks for
// a new snapshot. Unchanged sessions keep their object identity, so memoised rows do not re-render.

export interface SyncState {
  seq: number;
  byKey: Map<string, ObservedSession>;
}

export const fromSnapshot = (s: ObserveSnapshot): SyncState => ({ seq: s.seq, byKey: new Map(s.sessions.map((x) => [x.key, x])) });

export type Applied = { next: SyncState; changed: boolean; resync: false } | { next: SyncState; changed: false; resync: true };

export function applyEvent(state: SyncState, ev: ObserveEvent): Applied {
  if (ev.type === "hb") return ev.seq === state.seq ? { next: state, changed: false, resync: false } : { next: state, changed: false, resync: true };
  if (ev.seq <= state.seq) return { next: state, changed: false, resync: false }; // already applied (or older)
  if (ev.base !== state.seq) return { next: state, changed: false, resync: true }; // an update was lost
  const byKey = new Map(state.byKey);
  for (const k of ev.removed) byKey.delete(k);
  for (const s of ev.upserts) byKey.set(s.key, s);
  return { next: { seq: ev.seq, byKey }, changed: true, resync: false };
}

/** Applies the updates that arrived while the snapshot was in flight. */
export function replay(state: SyncState, buffered: ObserveEvent[]): Applied {
  let cur = state;
  let changed = false;
  for (const ev of [...buffered].sort((a, b) => a.seq - b.seq)) {
    const r = applyEvent(cur, ev);
    if (r.resync) return { next: state, changed: false, resync: true };
    cur = r.next;
    changed = changed || r.changed;
  }
  return { next: cur, changed, resync: false };
}
