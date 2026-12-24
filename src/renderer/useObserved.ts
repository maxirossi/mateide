import { useEffect, useState } from "react";
import type { ObserveEvent, ObservedSession } from "../shared";
import { applyEvent, fromSnapshot, replay, type SyncState } from "./observeSync";

// One subscription to the observation service per repo, shared by whoever needs the live state (the Live Tasks view, the menu
// badge, the notices). Order matters: listen first, subscribe, then ask for the snapshot, so nothing that happens in between is lost.

export interface ObservedState {
  status: "loading" | "ready" | "error";
  error: string | null;
  sessions: ObservedSession[];
  /** Transcripts that sit in a worktree's folder but belong to another one: not shown anywhere. */
  excluded: number;
  /** Counts the snapshots taken for this repo: it changes on every (re)synchronisation, so a consumer can tell "a new baseline" from "an update". */
  epoch: number;
  /** The repo these sessions belong to (null while none): after a change of repo the previous sessions can still be around for one render. */
  root: string | null;
  /** Time of the last thing heard from the service (an update or a heartbeat). Mutated without a render: read it from a ticking leaf. */
  beat: { current: number };
}

const beat = { current: 0 };
const INITIAL: ObservedState = { status: "loading", error: null, sessions: [], excluded: 0, epoch: 0, root: null, beat };
const FLUSH_MS = 120; // updates that arrive together are painted together

export function useObserved(root: string | null): ObservedState {
  const [state, setState] = useState<ObservedState>(INITIAL);
  useEffect(() => {
    setState(INITIAL);
    if (!root) return;
    beat.current = Date.now();
    let epoch = 0;
    let alive = true;
    let cur: SyncState | null = null;
    let buffer: ObserveEvent[] | null = [];
    let excluded = 0;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let syncing = false;

    const publish = () => {
      if (!cur || timer) return;
      timer = setTimeout(() => {
        timer = null;
        if (alive && cur) setState({ status: "ready", error: null, sessions: [...cur.byKey.values()], excluded, epoch, beat, root });
      }, FLUSH_MS);
    };

    const sync = async () => {
      if (syncing) return;
      syncing = true;
      buffer = [];
      const snap = await window.mate.observeSnapshot(root);
      syncing = false;
      if (!alive) return;
      if (!snap.ok) {
        setState({ status: "error", error: snap.error, sessions: [], excluded: 0, epoch, beat, root });
        buffer = null;
        return;
      }
      excluded = snap.excluded;
      const base = fromSnapshot(snap);
      const r = replay(base, buffer ?? []);
      if (r.resync) return void sync();
      cur = r.next;
      buffer = null;
      epoch++;
      beat.current = Date.now();
      if (timer) { clearTimeout(timer); timer = null; }
      setState({ status: "ready", error: null, sessions: [...cur.byKey.values()], excluded, epoch, beat, root });
    };

    const off = window.mate.onObserveEvent((ev) => {
      if (ev.root !== root) return;
      beat.current = Date.now();
      if (buffer || !cur) return void buffer?.push(ev);
      const r = applyEvent(cur, ev);
      if (r.resync) return void sync();
      if (r.changed) {
        cur = r.next;
        publish();
      }
    });
    void window.mate.observeSubscribe(root).then(() => alive && sync());
    return () => {
      alive = false;
      off();
      if (timer) clearTimeout(timer);
      void window.mate.observeUnsubscribe(root);
    };
  }, [root]);
  return state;
}
