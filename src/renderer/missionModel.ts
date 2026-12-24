import type { Attention, ExecState, ObservedAgent, ObservedSession } from "../shared";
import { isPending } from "./attentionView";
import { t } from "../i18n/index.ts";

// The model behind Mission Control: counters, the attention list, the table of running work, the recent-activity feed and the
// rule for "go to the terminal". Pure (no React, no IPC), so every rule can be tested. Nothing here reads a file, answers a
// question, writes to a terminal or changes the state of anything: it only turns what the observation service already says
// into what the screen shows. Execution state and attention are independent dimensions; no counter here assumes they exclude
// each other.

const base = (p: string) => p.split(/[\\/]/).filter(Boolean).slice(-1)[0] ?? p;
export const wsLabel = (s: ObservedSession): string => {
  const id = s.worktreeId.value;
  if (!id) return "worktree desconocido";
  return id === "main" ? "principal" : base(s.worktreePath.value ?? id);
};
/** `wsLabel` values are compared and persisted: translate the two fixed ones only where they are shown. */
export const wsText = (label: string): string => (label === "principal" ? t("principal") : label === "worktree desconocido" ? t("worktree desconocido") : label);
export const wsId = (s: ObservedSession): string => s.worktreeId.value ?? "?";

// ---------------- scope and indicators ----------------

export type Scope = "all" | string;
export const inScope = (sessions: ObservedSession[], scope: Scope): ObservedSession[] => (scope === "all" ? sessions : sessions.filter((s) => wsId(s) === scope));

/** A pending request counts once, wherever it shows up in the tree or however many times an update repeated it. */
export function pendingUnique(sessions: ObservedSession[]): { a: Attention; s: ObservedSession }[] {
  const seen = new Map<string, { a: Attention; s: ObservedSession }>();
  for (const s of sessions) for (const a of s.attention) if (isPending(a) && !seen.has(a.id)) seen.set(a.id, { a, s });
  return [...seen.values()];
}

export const FINISHED_WINDOW_MS = 60 * 60_000;

/** Subagent (or main thread) that finished recently, with the end observed in the transcript (not guessed). */
export const finishedRecently = (a: ObservedAgent, now: number): boolean => a.state === "completed" && a.endedAt.provenance === "observed" && a.endedAt.value !== null && now - a.endedAt.value <= FINISHED_WINDOW_MS && a.kind === "subagent";

export interface Counters {
  /** Sessions in scope (a count of sessions). */
  sessions: number;
  /** Sessions whose own state is running. */
  activeSessions: number;
  /** Agents (main thread or subagent) whose own state is running (a count of agents). */
  workingAgents: number;
  /** Sessions with at least one agent working (an agent count and a session count are not the same number). */
  sessionsWorking: number;
  /** Sessions that wait for a person: one per session however many questions it has. */
  sessionsNeeding: number;
  /** Confirmed decisions pending (a count of requests, not of sessions). */
  confirmed: number;
  /** Possible questions inferred from free text. */
  possible: number;
  sessionsConfirmed: number;
  sessionsPossible: number;
  /** Agents in a failed state, and the sessions that hold them. */
  errorAgents: number;
  errorSessions: number;
  inactiveSessions: number;
  finishedAgents: number;
  finishedSessions: number;
}

export function countersOf(sessions: ObservedSession[], now: number): Counters {
  const c: Counters = { sessions: sessions.length, activeSessions: 0, workingAgents: 0, sessionsWorking: 0, sessionsNeeding: 0, confirmed: 0, possible: 0, sessionsConfirmed: 0, sessionsPossible: 0, errorAgents: 0, errorSessions: 0, inactiveSessions: 0, finishedAgents: 0, finishedSessions: 0 };
  for (const s of sessions) {
    if (s.state === "running") c.activeSessions++;
    if (s.state === "inactive") c.inactiveSessions++;
    const failed = s.agents.filter((a) => a.state === "failed").length;
    c.errorAgents += failed;
    if (failed) c.errorSessions++;
    const working = s.agents.filter((a) => a.state === "running").length;
    c.workingAgents += working;
    if (working) c.sessionsWorking++;
    const fin = s.agents.filter((a) => finishedRecently(a, now)).length;
    c.finishedAgents += fin;
    if (fin) c.finishedSessions++;
  }
  const items = pendingUnique(sessions);
  c.confirmed = items.filter((x) => x.a.confidence === "confirmed").length;
  c.possible = items.length - c.confirmed;
  c.sessionsNeeding = new Set(items.map((x) => x.s.key)).size;
  c.sessionsConfirmed = new Set(items.filter((x) => x.a.confidence === "confirmed").map((x) => x.s.key)).size;
  c.sessionsPossible = new Set(items.filter((x) => x.a.confidence !== "confirmed").map((x) => x.s.key)).size;
  return c;
}

/** What an indicator filters. `null` = no indicator selected. They may overlap: a session can be active and waiting. */
export type Focus = "active" | "working" | "confirmed" | "possible" | "errors" | "inactive" | "finished";

export function matchesFocus(s: ObservedSession, focus: Focus | null, now: number): boolean {
  switch (focus) {
    case null: return true;
    case "active": return s.state === "running";
    case "working": return s.agents.some((a) => a.state === "running");
    case "confirmed": return s.attention.some((a) => isPending(a) && a.confidence === "confirmed");
    case "possible": return s.attention.some((a) => isPending(a) && a.confidence !== "confirmed");
    case "errors": return s.agents.some((a) => a.state === "failed");
    case "inactive": return s.state === "inactive";
    case "finished": return s.agents.some((a) => finishedRecently(a, now));
  }
}

// ---------------- attention centre ----------------

export interface AttentionItem {
  a: Attention;
  s: ObservedSession;
  agent: ObservedAgent | undefined;
  /** Number of options, when the request carries them (structured) or when free text enumerated them. */
  options: number;
}

export type AttentionSort = "confirmed-first" | "wait";
/** The date is unknown when the evidence did not carry one. A restart never resets it: `eventAt` is the persistent one. */
export const hasDate = (a: Attention): boolean => Number.isFinite(a.eventAt) && a.eventAt > 0;

export function optionsOf(a: Attention): number {
  const structured = a.questions.reduce((n, q) => n + q.options.length, 0);
  return structured || a.alternatives.length;
}

export const itemOf = (a: Attention, s: ObservedSession): AttentionItem => ({ a, s, agent: s.agents.find((x) => x.id === a.agentId), options: optionsOf(a) });

/** Fixed order: the sort key, then the id. Nothing in it moves with the clock, so a list never reshuffles under the reader. */
export const compareItems = (sort: AttentionSort) => (x: AttentionItem, y: AttentionItem): number => {
  const wait = (i: AttentionItem) => (hasDate(i.a) ? i.a.eventAt : Number.POSITIVE_INFINITY); // unknown dates last: they are the least verifiable
  if (sort === "confirmed-first") {
    const cx = x.a.confidence === "confirmed" ? 0 : 1, cy = y.a.confidence === "confirmed" ? 0 : 1;
    if (cx !== cy) return cx - cy;
  }
  return wait(x) - wait(y) || x.a.id.localeCompare(y.a.id);
};

export function attentionItems(sessions: ObservedSession[], sort: AttentionSort = "confirmed-first"): AttentionItem[] {
  return pendingUnique(sessions).map(({ a, s }) => itemOf(a, s)).sort(compareItems(sort));
}

export interface HeldItem extends AttentionItem { gone?: boolean }

/**
 * The pending list plus the requests the person has open that just closed. A request someone is reading must not vanish when it
 * is answered: it stays, marked with its new status, in the position it had (same order key), until they close it. If the session
 * itself is no longer observed, the last copy seen stays, marked as gone. `last` is the memory of the last items seen (mutated).
 */
export function holdOpen(pending: HeldItem[], sessions: ObservedSession[], open: ReadonlySet<string>, last: Map<string, HeldItem>, sort: AttentionSort): { items: HeldItem[]; held: number } {
  const ids = new Set(pending.map((x) => x.a.id));
  const extra: HeldItem[] = [];
  for (const id of open) {
    if (ids.has(id)) continue;
    const hit = sessions.flatMap((s) => s.attention.map((a) => ({ a, s }))).find((x) => x.a.id === id);
    const prev = last.get(id);
    if (hit) extra.push(itemOf(hit.a, hit.s));
    else if (prev) extra.push({ ...prev, gone: true });
  }
  for (const x of pending) last.set(x.a.id, x);
  if (last.size > 100) for (const k of [...last.keys()].slice(0, 50)) last.delete(k);
  return { items: [...pending, ...extra].sort(compareItems(sort)), held: extra.length };
}

export const partition = <T extends AttentionItem>(items: T[]): { confirmed: T[]; possible: T[] } => ({
  confirmed: items.filter((x) => x.a.confidence === "confirmed"),
  possible: items.filter((x) => x.a.confidence !== "confirmed"),
});

export function copyQuestion(a: Attention): string {
  if (a.questions.length) return a.questions.map((q, i) => `${a.questions.length > 1 ? `${i + 1}. ` : ""}${q.header ? `[${q.header}] ` : ""}${q.text}`).join("\n");
  return a.excerpt;
}
export function copyAlternatives(a: Attention): string {
  if (a.questions.some((q) => q.options.length)) {
    return a.questions.map((q, i) => `${a.questions.length > 1 ? `${i + 1}. ${q.text}\n` : ""}${q.options.map((o) => `- ${o.label}${o.description ? `: ${o.description}` : ""}`).join("\n")}`).join("\n\n");
  }
  return a.alternatives.map((x) => `- ${x}`).join("\n");
}

// ---------------- running work ----------------

export type SortKey = "state" | "agent" | "workspace" | "duration" | "last";
export interface TableOpts { q: string; focus: Focus | null; showAll: boolean; sort: SortKey; dir: 1 | -1 }

const RANK: Record<ExecState, number> = { running: 0, inactive: 1, failed: 2, cancelled: 3, disconnected: 4, unknown: 5, completed: 6 };
export const stateRank = (s: ObservedSession): number => RANK[s.state];

/** In the default view: what is running, has agents running, or waits for a person. Everything else is behind "Todas". */
export const isLive = (s: ObservedSession): boolean => s.state === "running" || s.agents.some((a) => a.state === "running") || s.attention.some(isPending);

export function haystack(s: ObservedSession): string {
  return [s.title, s.id, s.branch.value, wsLabel(s), ...s.agents.map((a) => `${a.description} ${a.agentType.value ?? ""} ${a.lastAction}`)].join(" ").toLowerCase();
}

export function tableRows(sessions: ObservedSession[], o: TableOpts, now: number): ObservedSession[] {
  const needle = o.q.trim().toLowerCase();
  const list = sessions.filter((s) => {
    if (o.focus ? !matchesFocus(s, o.focus, now) : !o.showAll && !isLive(s)) return false;
    return !needle || haystack(s).includes(needle);
  });
  const key = (s: ObservedSession): number | string => {
    switch (o.sort) {
      case "agent": return s.title.toLowerCase();
      case "workspace": return wsLabel(s).toLowerCase();
      case "duration": return s.startedAt ?? Number.POSITIVE_INFINITY;
      case "last": return -s.lastActivityMs;
      default: return stateRank(s);
    }
  };
  return list.sort((x, y) => {
    const kx = key(x), ky = key(y);
    const d = typeof kx === "number" && typeof ky === "number" ? kx - ky : String(kx).localeCompare(String(ky));
    // ties fall back to a fixed order, so a row never jumps because a clock moved
    return (d ? d * o.dir : 0) || (y.startedAt ?? 0) - (x.startedAt ?? 0) || x.key.localeCompare(y.key);
  });
}

export const mainAgent = (s: ObservedSession): ObservedAgent | undefined => s.agents.find((a) => a.kind === "main");
export const subagents = (s: ObservedSession): ObservedAgent[] => s.agents.filter((a) => a.kind === "subagent");

// ---------------- going to the terminal ----------------

export type TerminalAction =
  | { kind: "focus" }
  | { kind: "resume"; cwd: string; command: string; warn: string | null }
  | { kind: "none"; reason: string };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const norm = (p: string) => p.replace(/\\/g, "/").replace(/\/+$/, "");
const within = (child: string, parent: string) => child === parent || child.startsWith(`${parent}/`);

/**
 * What the screen may offer for the terminal of a session. Focusing is only offered when the app has a terminal tab started
 * for exactly this session id. Resuming is a separate, explicit action and is offered only when project, worktree and session id
 * check out and nothing says the session is live elsewhere (a second `--resume` on a running session would be a second writer).
 * Selecting a row never calls any of this: the screen decides when a person clicks.
 */
export function terminalAction(s: ObservedSession, inTerminal: readonly string[], opts: { takeOver?: boolean } = {}): TerminalAction {
  if (inTerminal.includes(s.id)) return { kind: "focus" };
  if (!UUID.test(s.id)) return { kind: "none", reason: t("El identificador de la sesión no es válido: no se puede retomar.") };
  if (s.worktreeId.value === null || s.worktreeId.provenance === "unknown") return { kind: "none", reason: t("No se pudo verificar el worktree de la sesión: no se ofrece retomarla.") };
  const wt = s.worktreePath.value, cwd = s.cwd.value;
  if (!wt || !cwd) return { kind: "none", reason: t("La sesión no registra su carpeta: no se puede validar dónde retomarla.") };
  if (!within(norm(cwd), norm(wt))) return { kind: "none", reason: t("La sesión terminó en una carpeta fuera de su worktree: no se ofrece retomarla desde aquí.") };
  if (s.source.availability !== "available") return { kind: "none", reason: t("El transcript de la sesión no está disponible ahora.") };
  // `takeOver` is the explicit "Retomar tarea" button: a session that is live elsewhere is not refused, it asks first (two writers on one conversation).
  const live = s.process.presence === "alive" ? (s.process.pid ? t("Claude sigue ejecutándose para esta sesión fuera de las terminales de la app (pid {pid}).", { pid: s.process.pid }) : t("Claude sigue ejecutándose para esta sesión fuera de las terminales de la app."))
    : s.state === "running" && s.process.presence !== "ended" ? t("La sesión está escribiendo ahora, probablemente desde otra terminal.") : null;
  if (live && !opts.takeOver) return { kind: "none", reason: t("{live} Retomarla abriría una segunda ejecución.", { live }) };
  if (live) return { kind: "resume", cwd, command: `claude --resume ${s.id}`, warn: t("{live} Retomarla abre una segunda ejecución sobre la misma conversación: si la otra sigue activa, las dos escribirían en ella. Cerrala antes si podés.", { live }) };
  return {
    kind: "resume",
    cwd,
    command: `claude --resume ${s.id}`,
    warn: s.process.presence === "unknown" ? t("No hay registro del proceso: si la sesión sigue abierta en otra terminal, retomarla abriría una segunda ejecución.") : null,
  };
}

/** How recently a transcript must have been written for a session without observation to be treated as possibly still running. */
export const HISTORICAL_LIVE_MS = 5 * 60_000;

/**
 * The same policy for a session known only from its saved summary ("Seguir trabajando"). Absence of observation is NOT evidence that the
 * process ended: a session the service does not see may be running in another terminal, so resuming it always asks first, and a
 * transcript written a moment ago is refused. If the service does observe the session, the observed policy (`terminalAction`) decides.
 * `root` is the project the summary list was built for (`listSessions(root)` reads that project's transcript folder only).
 */
export function historicalAction(h: { id: string; mtimeMs: number }, observed: readonly ObservedSession[], inTerminal: readonly string[], root: string, now: number): TerminalAction {
  if (inTerminal.includes(h.id)) return { kind: "focus" };
  const seen = observed.find((s) => s.id === h.id);
  if (seen) return terminalAction(seen, inTerminal);
  if (!UUID.test(h.id)) return { kind: "none", reason: t("El identificador de la sesión no es válido: no se puede retomar.") };
  if (!root) return { kind: "none", reason: t("No hay un proyecto abierto donde retomar la sesión.") };
  const age = now - h.mtimeMs;
  if (Number.isFinite(age) && age < HISTORICAL_LIVE_MS) return { kind: "none", reason: t("El transcript se escribió hace instantes: la sesión puede seguir en ejecución en otra terminal. Retomarla abriría una segunda ejecución.") };
  return {
    kind: "resume",
    cwd: root,
    command: `claude --resume ${h.id}`,
    warn: t("Mate no está observando esta sesión, así que no puede verificar que haya terminado: si sigue abierta en otra terminal, retomarla abriría una segunda ejecución."),
  };
}

// ---------------- recent activity ----------------

export type FeedKind = "session-new" | "agent-start" | "agent-end" | "agent-error" | "attention-new" | "attention-closed" | "session-idle" | "resync";
export interface FeedEvent {
  id: string;
  /** When Mate SAW the transition (not when it happened: the transcript has no event stream here). */
  at: number;
  kind: FeedKind;
  sessionKey: string;
  attentionId: string | null;
  text: string;
  /** Plural form for grouped events ("agentes iniciados"). */
  plural: string | null;
  subjects: string[];
  count: number;
  tone: "run" | "ok" | "warn" | "err" | "att" | "off";
}

export interface FeedState {
  root: string | null;
  epoch: number;
  prev: Map<string, ObservedSession> | null;
  events: FeedEvent[];
  /** When the buffer began: nothing earlier is known, and the screen says so. */
  since: number;
}

export const FEED_CAP = 150;
export const FEED_GROUP_MS = 60_000;
export const FEED_RESYNC_MAX = 8;
const GROUPABLE = new Set<FeedKind>(["agent-start", "agent-end", "session-new"]);

export const emptyFeed = (): FeedState => ({ root: null, epoch: 0, prev: null, events: [], since: Date.now() });

const agentName = (a: ObservedAgent): string => (a.description || a.agentType.value || t("agente")).slice(0, 60);
const sessionName = (s: ObservedSession): string => (s.title || s.id.slice(0, 8)).slice(0, 60);

/** The transitions between two observations of the same repo. Only what both snapshots verify; a removed session is not an event. */
export function diffSessions(prev: Map<string, ObservedSession>, next: ObservedSession[], now: number): FeedEvent[] {
  const out: FeedEvent[] = [];
  const ev = (e: Omit<FeedEvent, "at" | "plural" | "count" | "attentionId"> & { plural?: string; attentionId?: string }) => out.push({ at: now, plural: e.plural ?? null, count: 1, attentionId: e.attentionId ?? null, ...e });
  for (const s of next) {
    const old = prev.get(s.key);
    if (!old) {
      const fresh = s.startedAt !== null && now - s.startedAt < 120_000;
      ev({ id: `session-new|${s.key}`, kind: "session-new", sessionKey: s.key, text: fresh ? t("Sesión iniciada: {name}", { name: sessionName(s) }) : t("Sesión en observación: {name}", { name: sessionName(s) }), plural: fresh ? t("sesiones iniciadas") : t("sesiones en observación"), subjects: [sessionName(s)], tone: "run" });
    } else if (old !== s) {
      const before = new Map(old.agents.map((a) => [a.id, a]));
      for (const a of s.agents) {
        const p = before.get(a.id);
        if (!p) {
          if (a.kind === "subagent") ev({ id: `agent-start|${s.key}|${a.id}`, kind: "agent-start", sessionKey: s.key, text: t("Agente iniciado: {name}", { name: agentName(a) }), plural: t("agentes iniciados"), subjects: [agentName(a)], tone: "run" });
        } else if (p.state === "running" && a.state !== "running") {
          if (a.state === "failed") ev({ id: `agent-error|${s.key}|${a.id}`, kind: "agent-error", sessionKey: s.key, text: a.kind === "main" ? t("Error en la sesión: {name}", { name: sessionName(s) }) : t("Error en el agente: {name}", { name: agentName(a) }), subjects: [agentName(a)], tone: "err" });
          else if (a.state === "completed" || a.state === "cancelled") ev({ id: `agent-end|${s.key}|${a.id}|${a.state}`, kind: "agent-end", sessionKey: s.key, text: a.kind === "main" ? (a.state === "completed" ? t("Sesión terminó: {name}", { name: sessionName(s) }) : t("Sesión cancelado: {name}", { name: sessionName(s) })) : a.state === "completed" ? t("Agente terminó: {name}", { name: agentName(a) }) : t("Agente cancelado: {name}", { name: agentName(a) }), plural: a.state === "completed" ? t("agentes terminaron") : t("agentes cancelados"), subjects: [agentName(a)], tone: a.state === "completed" ? "ok" : "off" });
        }
      }
      if (old.state === "running" && s.state === "inactive") ev({ id: `session-idle|${s.key}|${now}`, kind: "session-idle", sessionKey: s.key, text: t("Sesión sin actividad reciente: {name}", { name: sessionName(s) }), subjects: [sessionName(s)], tone: "warn" });
    }
    const wasPending = new Set((old?.attention ?? []).filter(isPending).map((a) => a.id));
    for (const a of s.attention) {
      if (isPending(a) && !wasPending.has(a.id)) ev({ id: `attention-new|${a.id}`, kind: "attention-new", sessionKey: s.key, attentionId: a.id, text: a.confidence === "confirmed" ? t("Nueva decisión pendiente: {name}", { name: sessionName(s) }) : t("Posible pregunta: {name}", { name: sessionName(s) }), subjects: [sessionName(s)], tone: "att" });
      else if (!isPending(a) && wasPending.has(a.id)) {
        const name = sessionName(s);
        const text = a.status === "resolved" ? t("Intervención respondida: {name}", { name }) : a.status === "cancelled" ? t("Intervención cancelada: {name}", { name }) : a.status === "superseded" ? t("Intervención reemplazada por actividad posterior: {name}", { name }) : t("Intervención cerrada, estado desconocido: {name}", { name });
        ev({ id: `attention-closed|${a.id}|${a.status}`, kind: "attention-closed", sessionKey: s.key, attentionId: a.id, text, subjects: [sessionName(s)], tone: "ok" });
      }
    }
  }
  return out;
}

/** Merges repetitive events of one session into one line, drops duplicates and keeps the buffer bounded. */
export function pushEvents(buffer: FeedEvent[], add: FeedEvent[]): FeedEvent[] {
  let list = buffer;
  for (const e of add) {
    if (e.kind !== "session-idle" && list.slice(0, 60).some((x) => x.id === e.id)) continue;
    const head = list[0];
    if (head && GROUPABLE.has(e.kind) && head.kind === e.kind && head.sessionKey === e.sessionKey && e.at - head.at < FEED_GROUP_MS && head.plural) {
      list = [{ ...head, id: head.id, at: e.at, count: head.count + 1, subjects: [...head.subjects, ...e.subjects].slice(0, 4), text: `${head.count + 1} ${head.plural}` }, ...list.slice(1)];
    } else list = [e, ...list];
  }
  return list.length > FEED_CAP ? list.slice(0, FEED_CAP) : list;
}

/**
 * One step of the feed. The first snapshot of a repo is the baseline and produces no events (that would be dozens of false ones).
 * After a resynchronisation the same diff is applied, but a burst larger than FEED_RESYNC_MAX is summarised in one line: the
 * transitions that happened while the stream was down cannot be told apart from each other.
 */
export function feedStep(state: FeedState, input: { root: string | null; epoch: number; sessions: ObservedSession[]; ready: boolean; now: number }): FeedState {
  const { root, epoch, sessions, ready, now } = input;
  if (root !== state.root) return ready ? { root, epoch, prev: new Map(sessions.map((s) => [s.key, s])), events: [], since: now } : { ...emptyFeed(), root, since: now };
  if (!ready) return state;
  if (!state.prev) return { ...state, epoch, prev: new Map(sessions.map((s) => [s.key, s])), since: now };
  const next = new Map(sessions.map((s) => [s.key, s]));
  let events = diffSessions(state.prev, sessions, now);
  if (epoch !== state.epoch && events.length > FEED_RESYNC_MAX) {
    const keep = events.filter((e) => e.kind === "attention-new" || e.kind === "attention-closed" || e.kind === "agent-error");
    const dropped = events.length - keep.length;
    events = [...keep, { id: `resync|${epoch}`, at: now, kind: "resync", sessionKey: "", attentionId: null, text: t("Se resincronizó la fuente: {n} cambios no se detallan", { n: dropped }), plural: null, subjects: [], count: 1, tone: "off" }];
  }
  return { ...state, epoch, prev: next, events: events.length ? pushEvents(state.events, events) : state.events };
}
