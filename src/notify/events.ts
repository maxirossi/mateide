import { t } from "../i18n/index.ts";
import { questionOrigin } from "../decisions/identity";
import type { Attention, ObservedAgent, ObservedSession } from "../shared";
import { PRIORITY, type NotificationEvent, type NotificationKind } from "./types";

// Turns what the app already holds (the observed sessions) into notification events, by comparing each new state with
// the previous one. It reads nothing itself: no transcript, no timer. The first state of a project is a BASELINE and
// produces nothing, so opening the app never replays history; whatever was pending then stays visible in Mission Control.

/** A session or agent seen for the first time after the baseline only announces what is recent: older things are history, not news. */
export const FRESH_MS = 5 * 60_000;

/**
 * Context size (prompt tokens of the latest response) from which a session is worth closing or compacting. Absolute numbers because the
 * transcript does not say whether the session runs a 200k or a 1M window; both are heavy and costly to keep extending by then.
 * A level announces itself once per climb: it re-arms when the context falls under REARM of it (a /compact or a fresh session).
 */
export const CONTEXT_HIGH = 200_000;
export const CONTEXT_VERY_HIGH = 500_000;
const CONTEXT_REARM = 0.6;
const CONTEXT_LEVELS = [CONTEXT_HIGH, CONTEXT_VERY_HIGH];
const contextId = (root: string, s: ObservedSession, level: number) => `context-high|${root}|${s.key}|${level}`;
const mainOf = (s: ObservedSession | undefined) => s?.agents.find((a) => a.kind === "main");

/** The highest level a context size has reached (0 = none). */
const levelOf = (tokens: number): number => CONTEXT_LEVELS.reduce((l, at) => (tokens >= at ? at : l), 0);

function contextEvents(root: string, old: ObservedSession | undefined, s: ObservedSession, now: number): { events: NotificationEvent[]; forget: string[] } {
  const main = mainOf(s);
  const tokens = main?.contextTokens ?? 0;
  const before = mainOf(old)?.contextTokens ?? 0;
  const forget = CONTEXT_LEVELS.filter((at) => before >= at && tokens < at * CONTEXT_REARM).map((at) => contextId(root, s, at));
  const level = levelOf(tokens);
  // A session first seen after the baseline only counts when it is active now: an old transcript is history, a live one is news.
  const fresh = old ? true : now - s.lastActivityMs < FRESH_MS;
  if (!main || level === 0 || !fresh || (old && level <= levelOf(before))) return { events: [], forget };
  return {
    events: [{ id: contextId(root, s, level), kind: "context-high", priority: PRIORITY["context-high"], repo: root, worktreeId: s.worktreeId.value ?? undefined, sessionKey: s.key, agentId: main.id, eventAt: now, contextTokens: tokens }],
    forget,
  };
}

export interface TrackState {
  /** Project and revision the baselines belong to. */
  root: string | null;
  ref: string | null;
  sessions: Map<string, ObservedSession> | null;
}
export const emptyTrack = (): TrackState => ({ root: null, ref: null, sessions: null });

export interface TrackInput {
  root: string | null;
  ref: string | null;
  /** The observation state is ready AND belongs to `root`. */
  observedReady: boolean;
  sessions: ObservedSession[];
  now: number;
}
export interface TrackResult { state: TrackState; events: NotificationEvent[]; /** Ids whose transition was reversed: a later, legitimate repeat may notify again. */ forget: string[] }

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

/** Removes what must never reach a desktop notification even in a preview: paths, long opaque strings, URLs, control characters. */
export function scrub(text: string, n = 80): string {
  return clip(
    text
      .replace(/[\u0000-\u001f\u007f]+/g, " ")
      .replace(/https?:\/\/\S+/gi, t("[enlace]"))
      .replace(/(?:[A-Za-z]:\\|\/)(?:[\w.@~-]+[\\/]){1,}[\w.@~-]*/g, t("[ruta]"))
      .replace(/\b[A-Za-z0-9_\-+/=]{28,}\b/g, "[…]")
      .replace(/\s{2,}/g, " ")
      .trim(),
    n,
  );
}

const agentLabel = (a: ObservedAgent): string => clip((a.agentType.value || a.description || (a.kind === "main" ? t("sesión") : t("agente"))).replace(/\s+/g, " "), 40);

function attentionEvent(root: string, s: ObservedSession, a: Attention, now: number): NotificationEvent | null {
  if (a.status !== "pending" || a.processEnded) return null; // nobody can answer it where it was asked
  const confirmed = a.kind === "structured-question" && a.confidence === "confirmed";
  if (!confirmed) return null; // inferred questions (possible-question) and permission/approval/unknown requests are never announced
  const kind: NotificationKind = "decision";
  const agent = s.agents.find((x) => x.id === a.agentId);
  const alternatives = confirmed ? a.questions.reduce((n, q) => n + q.options.length, 0) : a.alternatives.length;
  const text = confirmed ? a.questions[0]?.text ?? "" : a.excerpt;
  // The tool call (or message) the request came from is the identity: a parent that replays a subagent's question carries the same one.
  const origin = questionOrigin(a);
  return {
    id: `${kind}|${root}|${s.key}|${origin}`,
    kind, priority: PRIORITY[kind], repo: root,
    worktreeId: s.worktreeId.value ?? undefined, sessionKey: s.key, agentId: a.agentId, attentionId: a.id,
    eventAt: a.eventAt, confidence: confirmed ? "confirmed" : "inferred",
    agentLabel: agent ? agentLabel(agent) : undefined, alternatives, preview: text ? scrub(text) : undefined,
  };
}

/** Events of one session between two observations (`old` is null when the session is new to us). */
export function diffSession(root: string, old: ObservedSession | undefined, s: ObservedSession, now: number): NotificationEvent[] {
  const out: NotificationEvent[] = [];
  const known = new Set((old?.attention ?? []).filter((a) => a.status === "pending").map((a) => a.id));
  for (const a of s.attention) {
    if (a.status === "pending" && !known.has(a.id)) {
      if (!old && now - a.eventAt > FRESH_MS) continue; // an old request of a session we just discovered: part of the baseline
      const e = attentionEvent(root, s, a, now);
      if (e) out.push(e);
    } else if (a.status !== "pending" && known.has(a.id)) {
      out.push({ id: `info-resolved|${root}|${s.key}|${questionOrigin(a)}|${a.status}`, kind: "info-resolved", priority: "low", repo: root, sessionKey: s.key, agentId: a.agentId, attentionId: a.id, eventAt: now });
    }
  }
  const before = new Map((old?.agents ?? []).map((a) => [a.id, a]));
  for (const a of s.agents) {
    const p = before.get(a.id);
    if (!p) {
      if (old && a.kind === "subagent") out.push({ id: `info-agent|${root}|${s.key}|${a.id}`, kind: "info-agent", priority: "low", repo: root, sessionKey: s.key, agentId: a.id, eventAt: now, agentLabel: agentLabel(a) });
      if (!old && a.state === "failed" && now - (a.lastActivityMs ?? 0) < FRESH_MS) out.push(errorEvent(root, s, a, now));
      continue;
    }
    // A real failure of an execution: the launcher received the result as an error. A tool call that failed and that the agent
    // worked around never gets here (that is `lastError`, which is not used).
    if (p.state !== "failed" && a.state === "failed") out.push(errorEvent(root, s, a, now));
  }
  if (!old) {
    if (s.startedAt !== null && now - s.startedAt < 120_000) out.push({ id: `info-session|${root}|${s.key}`, kind: "info-session", priority: "low", repo: root, sessionKey: s.key, eventAt: now });
  }
  return out;
}

const errorEvent = (root: string, s: ObservedSession, a: ObservedAgent, now: number): NotificationEvent => ({
  id: `error|${root}|${s.key}|${a.id}`, kind: "error", priority: "high", repo: root, worktreeId: s.worktreeId.value ?? undefined, sessionKey: s.key, agentId: a.id, eventAt: now, confidence: "confirmed", agentLabel: agentLabel(a),
});

/**
 * One step of the tracker. The first ready state of a project (and of a branch) is the baseline: no events.
 * `sessions` are compared by object identity first (the observed array only changes when something did).
 */
export function trackStep(state: TrackState, input: TrackInput): TrackResult {
  const { root, ref, observedReady, sessions, now } = input;
  let st = state;
  const events: NotificationEvent[] = [];
  const forget: string[] = [];
  if (root !== st.root || ref !== st.ref) st = { root, ref, sessions: root !== state.root ? null : st.sessions };
  if (root === null) return { state: st, events, forget };

  if (observedReady) {
    const next = new Map(sessions.map((s) => [s.key, s]));
    if (st.sessions) {
      for (const s of sessions) {
        const old = st.sessions.get(s.key);
        if (old === s) continue;
        events.push(...diffSession(root, old, s, now));
        const c = contextEvents(root, old, s, now);
        events.push(...c.events);
        forget.push(...c.forget);
      }
      st = { ...st, sessions: next };
    } else st = { ...st, sessions: next };
  }

  return { state: st, events, forget };
}
