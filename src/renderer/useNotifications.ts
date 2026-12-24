import { nativeKey } from "../notify/crossWindow";
import { useCallback, useEffect, useMemo, useRef, useSyncExternalStore } from "react";
import type { ObservedSession } from "../shared";
import { NotifyEngine, type Delivery, type CenterItem } from "../notify/engine";
import { emptyTrack, trackStep, type TrackState } from "../notify/events";
import { navigationFor, type NavContext } from "../notify/navigate";
import type { NavTarget, NotificationEvent } from "../notify/types";
import { buildDecisions } from "../decisions/model";
import { getState as getDecisionState } from "./decisionStore";
import { getStored, subscribePrefs } from "./notifyStore";
import { pushToast } from "./Toasts";
import type { ObservedState } from "./useObserved";
import { t } from "../i18n/index.ts";

// Glue between the app and the notification core. It lives in the App (not in any screen), so notifications keep working whatever
// section is showing and while the window is minimized. It adds NO observation of its own: it compares the observed sessions
// the app already holds, each time they change. No timer except the engine's bounded ones, no polling, no IPC except showing a
// system notification and learning whether the system can.

export interface NotifyApi {
  engine: NotifyEngine;
  items: CenterItem[];
  unread: number;
  /** Goes where the notification points; validates first. Marks it read (it was looked at), nothing else. */
  open: (e: NotificationEvent) => void;
  ctx: NavContext;
}

const isFocused = (): boolean => { try { return document.hasFocus() && document.visibilityState === "visible"; } catch { return false; } };

export function useNotifications(args: { root: string | null; ref: string | null; observed: ObservedState; onNavigate: (t: NavTarget) => void; onSwitchProject: (repo: string) => void }): NotifyApi {
  const { root, ref, observed, onNavigate, onSwitchProject } = args;
  const sessions = useMemo<ObservedSession[]>(() => (observed.status === "ready" && observed.root === root ? observed.sessions : []), [observed.status, observed.root, observed.sessions, root]);
  const live = useRef({ root, sessions, onNavigate, onSwitchProject });
  live.current = { root, sessions, onNavigate, onSwitchProject };
  const native = useRef({ supported: false });

  const openRef = useRef<(e: NotificationEvent) => void>(() => {});
  const engine = useMemo(() => new NotifyEngine({
    clock: { now: () => Date.now(), setTimeout: (fn, ms) => setTimeout(fn, ms), clearTimeout: (h) => clearTimeout(h as ReturnType<typeof setTimeout>) },
    prefs: getStored,
    stillPending: (e) => {
      if (e.kind === "decision-reminder") {
        const l = live.current;
        const d = buildDecisions({ root: e.repo, sessions: l.sessions, records: getDecisionState(e.repo).records, now: Date.now() }).find((x) => x.id === e.decisionId);
        return d ? d.open && !d.archived : false;
      }
      if (e.kind !== "decision" && e.kind !== "possible-question") return null;
      const a = live.current.sessions.find((s) => s.key === e.sessionKey)?.attention.find((x) => x.id === e.attentionId);
      return a ? a.status === "pending" : false;
    },
    presenter: {
      focused: isFocused,
      nativeSupported: () => native.current.supported,
      toast: (d: Delivery) => pushToast({
        title: d.title, body: d.body, tone: d.kind === "error" ? "warn" : "info",
        actions: d.kind === "summary" && !d.id ? [] : [{ label: t("Ir"), run: () => { const it = engine.list().find((i) => i.event.id === d.id); if (it) openRef.current(it.event); } }],
      }),
      native: (d: Delivery) => window.mate.notifyNative({ id: d.id, title: d.title, body: d.body, key: nativeKey(d) }),
    },
  }), []); // eslint-disable-line react-hooks/exhaustive-deps

  openRef.current = (e) => {
    engine.markRead(e.id);
    const l = live.current;
    const nav = navigationFor(e, { root: l.root, sessions: l.sessions });
    if (nav.ok) return l.onNavigate(nav.target);
    if (nav.reason === "other-project") {
      pushToast({ title: t("Otro proyecto"), body: nav.message, tone: "info", actions: [{ label: t("Cambiar de proyecto"), run: () => l.onSwitchProject(nav.repo) }] });
      return;
    }
    pushToast({ title: t("No disponible"), body: nav.message, tone: "info" });
  };

  // system support (once) and clicks on system notifications
  useEffect(() => {
    let alive = true;
    void window.mate.notifySupport().then((r) => { if (alive) native.current.supported = r.supported; }).catch(() => {});
    const off = window.mate.onNotifyClick((id) => {
      const it = engine.list().find((i) => i.event.id === id);
      if (it) openRef.current(it.event);
    });
    const offPrefs = subscribePrefs(() => engine.syncMute());
    engine.syncMute();
    return () => { alive = false; off(); offPrefs(); };
  }, [engine]);
  useEffect(() => () => engine.dispose(), [engine]);

  // the tracker: one comparison per change of what the app already holds
  const track = useRef<TrackState>(emptyTrack());
  useEffect(() => {
    const r = trackStep(track.current, { root, ref, observedReady: observed.status === "ready" && observed.root === root, sessions, now: Date.now() });
    track.current = r.state;
    if (r.events.length || r.forget.length) engine.ingest(r.events, r.forget);
  }, [root, ref, sessions, observed.status, observed.root, engine]);

  const version = useSyncExternalStore(engine.subscribe, engine.getVersion);
  void version;
  const open = useCallback((e: NotificationEvent) => openRef.current(e), []);
  return { engine, items: engine.list(), unread: engine.unread(), open, ctx: { root, sessions } };
}
