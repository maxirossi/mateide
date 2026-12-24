import type { Attention, AttentionKind, AttentionStatus, ObservedAgent, ObservedSession } from "../shared";
import { t } from "../i18n/index.ts";
import { wsId, wsLabel } from "../renderer/missionModel";
import { decisionId, isManualId } from "./identity";
import { cleanCopy } from "./schema";
import { PRIORITY_RANK, type DecisionQuestion, type ManualContent, type ObservedCopy, type PersonalRecord, type Priority, type WorkStatus } from "./types";

// The Decision Center's view model: the merge of the OBSERVED request (Attention) with the PERSONAL record, derived on every call. Pure
// (no React, no IPC, no files). Nothing here changes either side: the observed status is copied as it is, and the personal fields are
// only read.

export type ObservedState = AttentionStatus | "none" | "unavailable";

export interface Decision {
  id: string;
  origin: "observed" | "manual";
  confidence: "confirmed" | "inferred" | "unknown" | "manual";
  kind: AttentionKind | "manual";
  title: string;
  questions: DecisionQuestion[];
  /** Closing text of a possible (inferred) question. */
  excerpt: string;
  /** Alternatives as plain labels (free text enumerated them, or a manual decision lists them). */
  alternatives: string[];
  optionCount: number;
  /** Index (inside the first question's options, or `alternatives`) the AGENT explicitly marked as recommended. Never inferred. */
  recommended: number | null;
  sessionKey: string | null;
  attentionId: string | null;
  agentId: string | null;
  agentLabel: string;
  /** The live session, when it is observed now (needed to focus its terminal). */
  session: ObservedSession | null;
  worktreeId: string | null;
  workspace: string;
  branch: string | null;
  /** When the agent asked (the wait is measured from here). Null = the source does not carry it. */
  eventAt: number | null;
  createdAt: number;
  updatedAt: number;
  /** A: what the transcript says. "unavailable" = it is no longer observed (pruned / partial); the last copy is shown. */
  observed: { status: ObservedState; live: boolean; processEnded: boolean; source: string; closedAt: number | null; lastSeen: AttentionStatus | null };
  /** B: what the person did. */
  personal: PersonalRecord | null;
  priority: Priority;
  work: WorkStatus;
  investigating: boolean;
  /** The postponement is in force now. `snoozedUntil` null with `snoozed` true = no date. */
  snoozed: boolean;
  snoozedUntil: number | null;
  hasDraft: boolean;
  archived: boolean;
  /** Manual decision closed by the person. */
  done: boolean;
  /** Waiting for a person: observed pending, or a manual decision not done. */
  open: boolean;
  /** Closed (answered, cancelled, replaced, or marked done): candidate for "resueltas recientemente". */
  closed: boolean;
}

const RECOMMENDED = /\((?:recommended|recomendad[oa])\)|\brecomendad[oa]\b\s*[:)]|^\s*[★⭐]/i;
export const isRecommended = (label: string, description?: string): boolean => RECOMMENDED.test(label) || RECOMMENDED.test(description ?? "");

const agentLabelOf = (a: ObservedAgent | undefined): string => (!a ? "agente desconocido" : a.kind === "main" ? "principal" : a.agentType.value ?? "agente");
/** The fixed values of `agentLabel` are compared and persisted: translate them only where they are shown. */
export const agentText = (label: string): string => (label === "agente desconocido" ? t("agente desconocido") : label === "principal" ? t("principal") : label === "agente" ? t("agente") : label);
const clip = (s: string, n: number) => { const t = s.replace(/\s+/g, " ").trim(); return t.length > n ? `${t.slice(0, n - 1)}…` : t; };

export const workStatusOf = (r: PersonalRecord | null, now: number): { work: WorkStatus; snoozed: boolean; snoozedUntil: number | null } => {
  const snoozed = !!r && !!r.snooze && !r.snooze.fired && (r.snooze.until === null || r.snooze.until > now);
  const snoozedUntil = snoozed ? r!.snooze!.until : null;
  if (!r) return { work: "pending", snoozed: false, snoozedUntil: null };
  const work: WorkStatus = r.archived ? "archived" : snoozed ? "snoozed" : r.investigating ? "investigating" : r.draft && r.draft.text.trim() ? "draft" : "pending";
  return { work, snoozed, snoozedUntil };
};

/** What is persisted the first time the person manages an observed decision (see ObservedCopy). */
export function copyOf(a: Attention, s: ObservedSession): ObservedCopy {
  const agent = s.agents.find((x) => x.id === a.agentId);
  return cleanCopy({
    sessionKey: s.key, attentionId: a.id, agentId: a.agentId, agentLabel: agentLabelOf(agent), kind: a.kind, confidence: a.confidence, eventAt: a.eventAt, source: a.source,
    questions: a.questions, excerpt: a.excerpt, alternatives: a.alternatives, branch: s.branch.value ?? undefined, worktree: wsLabel(s), sessionTitle: s.title,
  })!;
}

const recommendedOf = (qs: DecisionQuestion[], alts: string[]): number | null => {
  const opts = qs[0]?.options ?? [];
  const i = opts.findIndex((o) => isRecommended(o.label, o.description));
  if (i >= 0) return i;
  const j = alts.findIndex((x) => isRecommended(x));
  return j >= 0 ? j : null;
};

function merge(base: Omit<Decision, "personal" | "priority" | "work" | "investigating" | "snoozed" | "snoozedUntil" | "hasDraft" | "archived" | "done" | "open" | "closed" | "updatedAt" | "createdAt">, rec: PersonalRecord | null, now: number): Decision {
  const w = workStatusOf(rec, now);
  const done = !!rec && rec.doneAt !== null;
  const st = base.observed.status;
  const open = base.origin === "manual" ? !done : st === "pending";
  const closed = base.origin === "manual" ? done : st === "resolved" || st === "cancelled" || st === "superseded";
  return { ...base, personal: rec, priority: rec?.priority ?? "normal", work: w.work, investigating: rec?.investigating ?? false, snoozed: w.snoozed, snoozedUntil: w.snoozedUntil, hasDraft: !!rec?.draft && rec.draft.text.trim() !== "", archived: rec?.archived ?? false, done, open, closed, createdAt: rec?.createdAt ?? base.eventAt ?? now, updatedAt: rec?.updatedAt ?? base.eventAt ?? 0 };
}

const fromCopy = (id: string, c: ObservedCopy, rec: PersonalRecord, session: ObservedSession | null, now: number): Decision => merge({
  id, origin: "observed", confidence: c.confidence, kind: c.kind, title: clip(c.questions[0]?.text || c.excerpt || t("(sin texto)"), 140), questions: c.questions, excerpt: c.excerpt, alternatives: c.alternatives,
  optionCount: c.questions.reduce((n, q) => n + q.options.length, 0) || c.alternatives.length, recommended: recommendedOf(c.questions, c.alternatives), sessionKey: c.sessionKey, attentionId: c.attentionId, agentId: c.agentId, agentLabel: c.agentLabel,
  session, worktreeId: session ? wsId(session) : null, workspace: c.worktree ?? "worktree desconocido", branch: c.branch ?? null, eventAt: c.eventAt > 0 ? c.eventAt : null,
  observed: { status: "unavailable", live: false, processEnded: false, source: c.source, closedAt: null, lastSeen: rec.lastSeen?.status ?? null },
}, rec, now);

const fromManual = (id: string, m: ManualContent, rec: PersonalRecord, sessions: ObservedSession[], now: number): Decision => {
  const session = m.sessionKey ? sessions.find((s) => s.key === m.sessionKey) ?? null : null;
  return merge({
    id, origin: "manual", confidence: "manual", kind: "manual", title: clip(m.title, 140), questions: [{ text: m.question, multiSelect: false, options: m.options }], excerpt: "", alternatives: m.options.map((o) => o.label),
    optionCount: m.options.length, recommended: null, sessionKey: m.sessionKey ?? null, attentionId: null, agentId: null, agentLabel: "—", session,
    worktreeId: session ? wsId(session) : null, workspace: m.workspace ?? (session ? wsLabel(session) : "—"), branch: session?.branch.value ?? null, eventAt: null,
    observed: { status: "none", live: false, processEnded: false, source: t("Decisión creada a mano: no proviene de una sesión."), closedAt: null, lastSeen: null },
  }, rec, now);
};

export interface BuildInput { root: string; sessions: ObservedSession[]; records: readonly PersonalRecord[]; now: number }

export function buildDecisions({ root, sessions, records, now }: BuildInput): Decision[] {
  const recById = new Map(records.map((r) => [r.id, r]));
  const out = new Map<string, Decision>();
  for (const s of sessions) {
    for (const a of s.attention) {
      if (a.kind === "unknown") continue;
      const id = decisionId(root, a);
      const rec = recById.get(id) ?? null;
      const agent = s.agents.find((x) => x.id === a.agentId);
      const alts = a.alternatives;
      const d = merge({
        id, origin: "observed", confidence: a.confidence, kind: a.kind, title: clip(a.questions[0]?.text || a.excerpt.split(/\n\s*\n/).map((p) => p.trim()).filter(Boolean).at(-1) || t("(sin texto)"), 140),
        questions: a.questions, excerpt: a.excerpt, alternatives: alts, optionCount: a.questions.reduce((n, q) => n + q.options.length, 0) || alts.length, recommended: recommendedOf(a.questions, alts),
        sessionKey: s.key, attentionId: a.id, agentId: a.agentId, agentLabel: agentLabelOf(agent), session: s,
        worktreeId: wsId(s), workspace: wsLabel(s), branch: s.branch.value ?? null, eventAt: Number.isFinite(a.eventAt) && a.eventAt > 0 ? a.eventAt : null,
        observed: { status: a.status, live: true, processEnded: a.processEnded, source: a.source, closedAt: a.closedAt, lastSeen: rec?.lastSeen?.status ?? null },
      }, rec, now);
      const prev = out.get(id);
      // A parent replaying a sub-agent's question has the same origin: one decision. A pending copy wins over a closed one.
      if (!prev || (prev.observed.status !== "pending" && d.observed.status === "pending")) out.set(id, d);
    }
  }
  for (const r of records) {
    if (out.has(r.id)) continue;
    if (r.origin === "manual" && r.manual) out.set(r.id, fromManual(r.id, r.manual, r, sessions, now));
    else if (r.origin === "observed" && r.observed) out.set(r.id, fromCopy(r.id, r.observed, r, sessions.find((s) => s.key === r.observed!.sessionKey) ?? null, now));
  }
  return [...out.values()];
}

// ---------------- order, filters, counters ----------------

export type SortKey = "priority" | "wait";
/** Fixed keys only (priority, when it was asked, id): nothing that moves with the clock or with a status, so a list never reshuffles under the reader. */
export function sortDecisions(list: Decision[], key: SortKey, dir: 1 | -1 = 1): Decision[] {
  const wait = (d: Decision) => d.eventAt ?? d.createdAt ?? Number.POSITIVE_INFINITY;
  const cmp = key === "priority"
    ? (x: Decision, y: Decision) => PRIORITY_RANK[x.priority] - PRIORITY_RANK[y.priority] || wait(x) - wait(y) || x.id.localeCompare(y.id)
    : (x: Decision, y: Decision) => wait(x) - wait(y) || PRIORITY_RANK[x.priority] - PRIORITY_RANK[y.priority] || x.id.localeCompare(y.id);
  return list.slice().sort((a, b) => dir * cmp(a, b));
}

export type StateFilter = "active" | "closed" | "archived" | "all";
export type Flag = "open" | "investigating" | "snoozed" | "draft" | "recent";
export interface Filters { state: StateFilter; q: string; priority: Priority | null; agent: string | null; workspace: string | null; origin: "all" | "observed" | "manual"; confidence: "all" | "confirmed" | "inferred"; flag: Flag | null }
export const DEFAULT_FILTERS: Filters = { state: "active", q: "", priority: null, agent: null, workspace: null, origin: "all", confidence: "all", flag: null };
export const RECENT_MS = 24 * 3_600_000;

const norm = (s: string) => s.toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "");
export const haystack = (d: Decision): string => norm([d.title, d.questions.map((q) => `${q.text} ${q.options.map((o) => o.label).join(" ")}`).join(" "), d.excerpt, d.agentLabel, d.workspace, d.branch ?? ""].join(" "));

export const closedAt = (d: Decision): number | null => (d.origin === "manual" ? d.personal?.doneAt ?? null : d.observed.closedAt ?? (d.closed ? d.personal?.lastSeen?.at ?? null : null));
export const isRecent = (d: Decision, now: number): boolean => { const t = closedAt(d); return d.closed && !d.archived && t !== null && now - t <= RECENT_MS; };

export function flagMatches(d: Decision, f: Flag, now: number): boolean {
  if (d.archived) return false;
  switch (f) {
    case "open": return d.open;
    case "investigating": return d.investigating && !d.closed;
    case "snoozed": return d.snoozed;
    case "draft": return d.hasDraft;
    case "recent": return isRecent(d, now);
  }
}

export function filterDecisions(list: Decision[], f: Filters, now: number, keepId?: string | null): Decision[] {
  const terms = norm(f.q.trim()).split(/\s+/).filter(Boolean); // every word must appear, in any order
  return list.filter((d) => {
    if (keepId && d.id === keepId) return true; // what the person is reading never vanishes because its state changed
    if (f.flag) { if (!flagMatches(d, f.flag, now)) return false; }
    else if (f.state === "active" ? d.archived || d.closed : f.state === "closed" ? d.archived || !d.closed : f.state === "archived" ? !d.archived : false) return false;
    if (f.priority && d.priority !== f.priority) return false;
    if (f.agent && d.agentLabel !== f.agent) return false;
    if (f.workspace && d.workspace !== f.workspace) return false;
    if (f.origin !== "all" && d.origin !== f.origin) return false;
    if (f.confidence !== "all" && d.confidence !== f.confidence) return false;
    if (terms.length === 0) return true;
    const h = haystack(d);
    return terms.every((t) => h.includes(t));
  });
}

export interface Counters { open: number; investigating: number; snoozed: number; drafts: number; recent: number; total: number }
/** Overlapping on purpose (a decision can be open AND investigating AND have a draft): the screen says so. */
export function countersOf(list: Decision[], now: number): Counters {
  const c: Counters = { open: 0, investigating: 0, snoozed: 0, drafts: 0, recent: 0, total: list.length };
  for (const d of list) {
    if (flagMatches(d, "open", now)) c.open++;
    if (flagMatches(d, "investigating", now)) c.investigating++;
    if (flagMatches(d, "snoozed", now)) c.snoozed++;
    if (flagMatches(d, "draft", now)) c.drafts++;
    if (flagMatches(d, "recent", now)) c.recent++;
  }
  return c;
}

export const filterOptions = (list: Decision[]) => ({
  agent: [...new Set(list.map((d) => d.agentLabel).filter((x) => x !== "—"))].sort(),
  workspace: [...new Set(list.map((d) => d.workspace).filter((x) => x !== "—"))].sort(),
});

export const isManual = (d: Decision): boolean => d.origin === "manual" && isManualId(d.id);
