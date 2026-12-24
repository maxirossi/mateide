import { useEffect, useMemo, useRef } from "react";
import type { ObservedSession } from "../shared";
import { buildDecisions } from "../decisions/model";
import { decisionId } from "../decisions/identity";
import { delayFor, dueItems, nextDue, reminderEvents } from "../decisions/reminders";
import type { NotifyEngine } from "../notify/engine";
import { getState, mutate, startSync, useDecisionState } from "./decisionStore";
import type { ObservedState } from "./useObserved";

// App-level lifecycle of the Decision Center, independent of whether its screen (or Mission Control) is mounted:
//  - keeps this window's copy of the personal records in step with the main process;
//  - arms ONE bounded timer for the earliest postponement and hands due reminders to the notification engine (FL-06);
//  - remembers, for decisions the person manages, that the question was closed (so it can still be shown after the transcript is gone).
// It adds no polling and no observation: it reacts to the observed state and the records the app already has.

export function useDecisionLifecycle(args: { root: string | null; observed: ObservedState; engine: NotifyEngine }): void {
  const { root, observed, engine } = args;
  const state = useDecisionState(root);
  const ready = observed.status === "ready" && observed.root === root;
  const sessions = useMemo<ObservedSession[]>(() => (ready ? observed.sessions : []), [ready, observed.sessions]);
  const live = useRef({ root, sessions, engine });
  live.current = { root, sessions, engine };
  const firing = useRef(new Set<string>());

  useEffect(() => startSync(root), [root]);

  // ---- reminders ----
  const records = state.records;
  useEffect(() => {
    if (!root || !state.loaded || !ready) return;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let cancelled = false;
    const tick = () => {
      if (cancelled) return;
      const now = Date.now();
      const due = dueItems(getState(root).records, now).filter((d) => !firing.current.has(`${d.id}|${d.until}`));
      if (due.length) {
        for (const d of due) firing.current.add(`${d.id}|${d.until}`);
        // The claim is atomic in the main process: of several windows (or restarts) exactly one gets each expiry, so nobody notifies twice.
        void mutate(root, { type: "claim", items: due }).then((r) => {
          if (cancelled || !r.ok || !r.claimed?.length) return;
          const l = live.current;
          const decisions = buildDecisions({ root, sessions: l.sessions, records: getState(root).records, now: Date.now() });
          const events = reminderEvents(root, due.filter((d) => r.claimed!.includes(d.id)), decisions);
          if (events.length) l.engine.ingest(events, []);
        }).finally(() => { for (const d of due) firing.current.delete(`${d.id}|${d.until}`); });
      }
      const next = nextDue(getState(root).records, now);
      if (next !== null) timer = setTimeout(tick, delayFor(next, now) + 25);
    };
    tick();
    return () => { cancelled = true; if (timer) clearTimeout(timer); };
  }, [root, state.loaded, ready, records]); // eslint-disable-line react-hooks/exhaustive-deps

  // ---- "closed" memory for managed decisions: a write only on a real transition, never because an agent merely updated ----
  useEffect(() => {
    if (!root || !state.loaded || !ready) return;
    const managed = records.filter((r) => r.origin === "observed" && !r.archived);
    if (managed.length === 0) return;
    const status = new Map<string, string>();
    for (const s of sessions) for (const a of s.attention) status.set(decisionId(root, a), a.status);
    const t = setTimeout(() => {
      for (const r of managed) {
        const st = status.get(r.id);
        if (!st || st === r.lastSeen?.status) continue;
        if (st === "pending" && r.lastSeen === null) continue; // still the state it was seen in: nothing to remember
        void mutate(root, { type: "patch", id: r.id, patch: { type: "seen", status: st as never, at: Date.now() } });
      }
    }, 1000);
    return () => clearTimeout(t);
  }, [root, state.loaded, ready, records, sessions]);
}
