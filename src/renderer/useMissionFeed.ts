import { useEffect, useRef, useState } from "react";
import { emptyFeed, feedStep, type FeedEvent } from "./missionModel";
import type { ObservedState } from "./useObserved";

// The recent-activity buffer of Mission Control: transitions between what the observation service reported, kept in memory (bounded,
// gone when the app closes). It lives in the App, not in the screen, so what happened while another section was showing is still there.
// It adds no subscription and no reads: it only compares two arrays the app already holds, by object identity first.

export interface MissionFeed { events: FeedEvent[]; since: number }

export function useMissionFeed(root: string | null, observed: ObservedState): MissionFeed {
  const st = useRef(emptyFeed());
  const [out, setOut] = useState<MissionFeed>({ events: [], since: st.current.since });
  useEffect(() => {
    const next = feedStep(st.current, { root, epoch: observed.epoch, sessions: observed.sessions, ready: observed.status === "ready" && observed.root === root, now: Date.now() });
    if (next === st.current) return;
    const changed = next.events !== st.current.events || next.since !== st.current.since;
    st.current = next;
    if (changed) setOut({ events: next.events, since: next.since });
  }, [root, observed.sessions, observed.epoch, observed.status, observed.root]);
  return out;
}
