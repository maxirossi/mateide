import { t } from "../i18n/index.ts";
import { contentFor, type Content } from "./content";
import { decide, effectiveMode, resolvePrefs, type StoredPrefs } from "./prefs";
import type { NotificationEvent, NotificationKind } from "./types";

// The central decision layer of FL-06: deduplication, preferences, modes, grouping and the choice of channel, with the clock, the timers
// and the presentation injected (so it is testable without a browser or a real notification). It owns no observation of its own: events
// come in from the tracker, which compares states the app already holds. Every timer it creates is bounded and released.

export interface Clock {
  now(): number;
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

export interface Delivery extends Content {
  /** Id of the first event it covers (a click on a grouped notification opens that one). */
  id: string;
  kind: NotificationKind | "summary";
  repo: string;
  count: number;
}

export interface Presenter {
  /** The window is visible and has the focus. */
  focused(): boolean;
  nativeSupported(): boolean;
  toast(d: Delivery): void;
  /** Resolves false when the system refused or failed: the engine then stops trying native notifications. */
  native(d: Delivery): Promise<boolean> | boolean;
}

export interface CenterItem {
  event: NotificationEvent;
  /** When it entered the centre. */
  at: number;
  /** Read is only about the notification. It never resolves a decision or changes a task. */
  read: boolean;
}

export interface EngineOptions {
  clock: Clock;
  presenter: Presenter;
  prefs: () => StoredPrefs;
  /** Is the request this event announced still waiting? null = not a question. Used to drop stale grouped notices and in summaries. */
  stillPending: (e: NotificationEvent) => boolean | null;
}

export const LIMITS = {
  center: 100,
  seen: 1000,
  seenTtlMs: 30 * 60_000,
  burstMs: 2000,
  suppressed: 200,
  popupsPerMinute: 5,
};

interface Bucket { events: NotificationEvent[]; timer: unknown | null; kind: NotificationKind; repo: string; leading: boolean }

export class NotifyEngine {
  private o: EngineOptions;
  private items: CenterItem[] = [];
  private seen = new Map<string, number>();
  private buckets = new Map<string, Bucket>();
  private suppressed: NotificationEvent[] = [];
  private muteTimer: unknown | null = null;
  private muteWatching: number | null = null;
  private wasDnd = false;
  private popupTimes: number[] = [];
  private overflow = 0;
  private overflowTimer: unknown | null = null;
  private nativeBroken = false;
  private subs = new Set<() => void>();
  private version = 0;
  private disposed = false;
  /** Counters for tests and benchmarks. */
  stats = { ingested: 0, deduped: 0, dropped: 0, recorded: 0, toasts: 0, natives: 0, summaries: 0 };

  constructor(o: EngineOptions) { this.o = o; }

  // ---- reading state (for the UI) ----
  subscribe = (cb: () => void): (() => void) => { this.subs.add(cb); return () => void this.subs.delete(cb); };
  getVersion = (): number => this.version;
  list = (): CenterItem[] => this.items;
  unread = (): number => this.items.reduce((n, i) => n + (i.read ? 0 : 1), 0);
  activeTimers = (): number => [...this.buckets.values()].filter((b) => b.timer !== null).length + (this.muteTimer ? 1 : 0) + (this.overflowTimer ? 1 : 0);
  bucketCount = (): number => this.buckets.size;
  seenCount = (): number => this.seen.size;
  private bump(): void { this.version++; for (const s of this.subs) s(); }

  // ---- centre actions ----
  markRead(id: string): void { const i = this.items.find((x) => x.event.id === id); if (i && !i.read) { i.read = true; this.items = [...this.items]; this.bump(); } }
  markAllRead(): void { if (this.items.some((i) => !i.read)) { this.items = this.items.map((i) => (i.read ? i : { ...i, read: true })); this.bump(); } }
  /** Dismiss: removes entries from the centre. Does not touch the underlying decisions or tasks. */
  dismiss(id: string): void { this.items = this.items.filter((i) => i.event.id !== id); this.bump(); }
  clear(): void { if (this.items.length) { this.items = []; this.bump(); } }

  // ---- ingestion ----
  /** `forget` lists ids whose transition was reversed (a task became blocked again): a later identical transition may notify. */
  ingest(events: NotificationEvent[], forget: string[] = []): void {
    if (this.disposed) return;
    for (const f of forget) this.seen.delete(f);
    const now = this.o.clock.now();
    for (const e of events) {
      this.stats.ingested++;
      const at = this.seen.get(e.id);
      if (at !== undefined && now - at < LIMITS.seenTtlMs) { this.stats.deduped++; continue; }
      this.seen.set(e.id, now);
      const prefs = resolvePrefs(this.o.prefs(), e.repo);
      const d = decide(prefs, e.kind, now, e.confidence);
      if (!d.record) { this.stats.dropped++; continue; }
      this.record(e, now);
      if (d.popup) this.queue(e);
      else if (effectiveMode(prefs, now) === "dnd" && (e.kind === "decision" || e.kind === "error" || e.kind === "possible-question")) this.suppress(e);
    }
    this.trimSeen(now);
    this.syncMute();
    this.bump();
  }

  private record(e: NotificationEvent, now: number): void {
    this.stats.recorded++;
    this.items = [{ event: e, at: now, read: false }, ...this.items];
    if (this.items.length > LIMITS.center) this.items = this.items.slice(0, LIMITS.center);
  }

  private trimSeen(now: number): void {
    if (this.seen.size <= LIMITS.seen) return;
    for (const [id, at] of this.seen) { if (now - at >= LIMITS.seenTtlMs || this.seen.size > LIMITS.seen) this.seen.delete(id); if (this.seen.size <= LIMITS.seen * 0.8) break; }
  }

  private suppress(e: NotificationEvent): void {
    this.suppressed.push(e);
    if (this.suppressed.length > LIMITS.suppressed) this.suppressed.shift();
  }

  // ---- grouping ----
  private queue(e: NotificationEvent): void {
    const prefs = resolvePrefs(this.o.prefs(), e.repo);
    const key = `${e.repo}|${e.kind}`; // never mixes projects, and never mixes confirmed with inferred (different kinds)
    let b = this.buckets.get(key);
    if (e.priority === "low") {
      if (!prefs.grouping) return this.deliver(e.kind, e.repo, [e]);
      if (!b) { b = { events: [], timer: null, kind: e.kind, repo: e.repo, leading: false }; this.buckets.set(key, b); }
      b.events.push(e);
      if (b.timer === null) b.timer = this.o.clock.setTimeout(() => this.flush(key), prefs.groupWindowSec * 1000);
      return;
    }
    // High and medium: the first one goes out at once; whatever follows within a short burst is folded into one follow-up.
    if (!b) {
      b = { events: [], timer: null, kind: e.kind, repo: e.repo, leading: true };
      this.buckets.set(key, b);
      b.timer = this.o.clock.setTimeout(() => this.flush(key), LIMITS.burstMs);
      this.deliver(e.kind, e.repo, [e]);
    } else b.events.push(e);
  }

  private flush(key: string): void {
    const b = this.buckets.get(key);
    if (!b || this.disposed) return;
    b.timer = null;
    const pending = b.events.filter((e) => this.o.stillPending(e) !== false); // a question answered before delivery is not announced
    b.events = [];
    if (pending.length) {
      this.deliver(b.kind, b.repo, pending);
      if (b.leading) b.timer = this.o.clock.setTimeout(() => this.flush(key), LIMITS.burstMs); // keep coalescing a continuing burst
      else this.buckets.delete(key);
    } else this.buckets.delete(key);
    this.bump();
  }

  // ---- delivery ----
  private deliver(kind: NotificationKind, repo: string, events: NotificationEvent[]): void {
    const now = this.o.clock.now();
    const prefs = resolvePrefs(this.o.prefs(), repo);
    // The mode may have changed while the group was waiting.
    const d = decide(prefs, kind, now, events.some((e) => e.confidence === "confirmed") ? "confirmed" : events[0]?.confidence);
    if (!d.popup) { if (effectiveMode(prefs, now) === "dnd") for (const e of events) if (e.kind === "decision" || e.kind === "error" || e.kind === "possible-question") this.suppress(e); return; }
    this.popupTimes = this.popupTimes.filter((t) => now - t < 60_000);
    if (this.popupTimes.length >= LIMITS.popupsPerMinute) { this.overflow += events.length; this.armOverflow(); return; }
    this.popupTimes.push(now);
    this.present({ ...contentFor(kind, events, prefs.preview), id: events[0].id, kind, repo, count: events.length }, prefs.toasts, prefs.desktop);
  }

  private armOverflow(): void {
    if (this.overflowTimer !== null) return;
    this.overflowTimer = this.o.clock.setTimeout(() => {
      this.overflowTimer = null;
      const n = this.overflow;
      this.overflow = 0;
      if (n > 0) this.present({ title: t("{n} novedades más", { n }), body: t("Hay más avisos de los que se muestran de a uno. Están en el centro de notificaciones."), id: this.items[0]?.event.id ?? "", kind: "summary", repo: this.items[0]?.event.repo ?? "", count: n }, true, true);
      this.bump();
    }, 60_000);
  }

  /** One channel per notification: the in-app toast while the window has the focus, the system notification otherwise. Never both. */
  private present(d: Delivery, toasts: boolean, desktop: boolean): void {
    const p = this.o.presenter;
    if (p.focused()) { if (toasts) { this.stats.toasts++; p.toast(d); } return; }
    if (!desktop || this.nativeBroken || !p.nativeSupported()) return; // the centre and badges still show it
    this.stats.natives++;
    try {
      void Promise.resolve(p.native(d)).then((ok) => { if (ok === false) this.nativeBroken = true; }, () => { this.nativeBroken = true; });
    } catch { this.nativeBroken = true; }
  }

  /**
   * "Probar notificación": fully synthetic content, never recorded in the centre. "toast" shows the in-app one; "native" forces the
   * system one even though the window is focused (the only way to try it from the settings dialog).
   */
  async test(channel: "toast" | "native"): Promise<"toast" | "native" | "unsupported" | "failed"> {
    const d: Delivery = { title: t("Notificación de prueba"), body: t("Contenido sintético: no corresponde a ningún trabajo real."), id: "", kind: "summary", repo: "", count: 1 };
    if (channel === "toast") { this.o.presenter.toast(d); return "toast"; }
    if (!this.o.presenter.nativeSupported()) return "unsupported";
    try { return (await Promise.resolve(this.o.presenter.native(d))) === false ? "failed" : "native"; } catch { return "failed"; }
  }

  /** Call when the person turns desktop notifications back on: a previously failed channel is tried again once. */
  retryNative(): void { this.nativeBroken = false; }

  // ---- Do not disturb ----
  /**
   * Call after any change of preferences (and it runs on every ingest). Arms or releases the single timer that ends a timed "No molestar",
   * and, when the mode leaves "No molestar" (by hand or by time), sends ONE summary of what still matters instead of a replay.
   */
  syncMute(): void {
    if (this.disposed) return;
    const now = this.o.clock.now();
    const p = this.o.prefs().global;
    const dnd = effectiveMode(p, now) === "dnd";
    if (this.wasDnd && !dnd) this.summarize();
    this.wasDnd = dnd;
    const until = p.mode === "dnd" ? p.mutedUntil : null;
    if (until === this.muteWatching && (this.muteTimer !== null || until === null || until <= now)) return;
    if (this.muteTimer !== null) { this.o.clock.clearTimeout(this.muteTimer); this.muteTimer = null; }
    this.muteWatching = until;
    if (until === null || until <= now) return;
    this.muteTimer = this.o.clock.setTimeout(() => { this.muteTimer = null; this.syncMute(); this.bump(); }, Math.min(until - now, 2 ** 31 - 1));
  }

  private summarize(): void {
    const list = this.suppressed;
    this.suppressed = [];
    const live = list.filter((e) => this.o.stillPending(e) !== false && this.items.some((i) => i.event.id === e.id && !i.read));
    if (live.length === 0) return;
    const count = (k: NotificationKind) => live.filter((e) => e.kind === k).length;
    const parts = [
      count("decision") && (count("decision") === 1 ? t("1 decisión pendiente") : t("{n} decisiones pendientes", { n: count("decision") })),
      count("possible-question") && (count("possible-question") === 1 ? t("1 posible pregunta") : t("{n} posibles preguntas", { n: count("possible-question") })),
      count("error") && (count("error") === 1 ? t("1 error") : t("{n} errores", { n: count("error") })),
    ].filter(Boolean).join(" · ");
    this.stats.summaries++;
    const repo = live[0].repo;
    const prefs = resolvePrefs(this.o.prefs(), repo);
    this.present({ ...contentFor("summary", live, false, parts), id: live[0].id, kind: "summary", repo, count: live.length }, prefs.toasts, prefs.desktop);
  }

  /** Releases every timer and listener. */
  dispose(): void {
    this.disposed = true;
    for (const b of this.buckets.values()) if (b.timer !== null) this.o.clock.clearTimeout(b.timer);
    this.buckets.clear();
    if (this.muteTimer !== null) this.o.clock.clearTimeout(this.muteTimer);
    if (this.overflowTimer !== null) this.o.clock.clearTimeout(this.overflowTimer);
    this.muteTimer = this.overflowTimer = null;
    this.subs.clear();
  }
}
