import type { Attention, ExecState, ObservedAgent, ObservedField, ObservedSession, ObservedSource, ProcessEvidence, SourceAvailability } from "../../shared";
import { clip } from "../transcript";
import { attentionOfAgent, DEFAULT_ATTENTION_CONFIG, pickAttention, type AttentionConfig } from "./attention";
import { cycleIn, specIn, tasksIn, turnEnded, type ChildLink, type FileAcc } from "./reduce";
import { t } from "../../i18n/index.ts";

// Turns the accumulators of one session (its main transcript and its subagents' transcripts) into the ObservedSession the
// screens consume. Pure: `now` and the thresholds come in. Every association is either read from the transcripts (observed),
// derived by a stated rule (inferred) or left unknown; nothing is guessed to fill a gap.

type Json = Record<string, any>;

export const RUNNING_MS = 4 * 60 * 1000; // a transcript silent for longer than this is "inactive", not "running"
export const IN_FLIGHT_MS = 10 * 60 * 1000; // a tool call still waiting for its result extends that window (long builds)
const STOP_GRACE_MS = 2_000;

export interface FileInput {
  acc: FileAcc;
  availability: SourceAvailability;
  lastReadMs: number;
  mtimeMs: number;
  partial: boolean;
}

export interface SubInput extends FileInput {
  id: string;
  meta: Json;
}

export interface SessionInput {
  repoId: string;
  worktree: { id: string; path: string } | null;
  /** Why the worktree is only inferred (it comes from the project folder, or the session left it); null when the transcript's own cwd says so. */
  worktreeNote: string | null;
  sessionId: string;
  main: FileInput;
  subs: SubInput[];
  /** When the person stopped this session from Mate, if they did. */
  stopAt: number | null;
  /** Is the Claude process there (evidence from the process registry). */
  process: ProcessEvidence;
  /** When Mate first saw each request for attention (kept by the caller, so it survives rebuilds). */
  detected?: (id: string, eventAt: number) => number;
  attention?: AttentionConfig;
  now: number;
}

const observed = <T>(value: T, source?: string): ObservedField<T> => ({ value, provenance: "observed", source });
const inferred = <T>(value: T, source: string): ObservedField<T> => ({ value, provenance: "inferred", source });
const unknown = <T>(source?: string): ObservedField<T> => ({ value: null, provenance: "unknown", source });
const optional = <T>(value: T | null | undefined | "" | 0, source: string): ObservedField<T> => (value ? observed(value as T, source) : unknown<T>());

export const sessionKey = (repoId: string, worktreeId: string | null, sessionId: string) => `${repoId}|${worktreeId ?? "?"}|${sessionId}`;

const sourceOf = (f: FileInput): ObservedSource => ({ availability: f.availability, lastReadMs: f.lastReadMs, history: f.partial ? "partial" : "complete" });
const lastActivity = (f: FileInput) => Math.max(f.acc.last, f.mtimeMs);

function minutes(ms: number): string {
  const m = Math.max(0, Math.round(ms / 60_000));
  return m < 1 ? t("menos de 1 min") : m < 60 ? `${m} min` : `${Math.round(m / 60)} h`;
}

/** Execution state of a file that is not finished: what its transcript shows, and why. */
function liveState(f: FileInput, now: number, stopAt: number | null): { state: ExecState; reason: string } {
  if (f.availability !== "available") return { state: "disconnected", reason: f.availability === "missing" ? t("El transcript ya no existe en disco.") : t("El transcript no se puede leer.") };
  const last = lastActivity(f);
  if (!last) return { state: "unknown", reason: t("El transcript no tiene marcas de tiempo.") };
  if (stopAt !== null && last <= stopAt + STOP_GRACE_MS) return { state: "cancelled", reason: t("Se detuvo la sesión desde Mate y no escribió nada después.") };
  if (f.acc.interruptedAt > 0 && f.acc.interruptedAt >= f.acc.last - STOP_GRACE_MS && f.acc.interruptedAt >= f.acc.turnStartedAt) return { state: "cancelled", reason: t("El transcript registra «Request interrupted by user» como último evento.") };
  const silence = now - last;
  const inFlight = f.acc.activity?.inFlight === true;
  if (turnEnded(f.acc) && !inFlight) return { state: "inactive", reason: t("El turno terminó (observado); no hay herramientas en curso.") };
  const window = inFlight ? IN_FLIGHT_MS : RUNNING_MS;
  if (silence < window) return { state: "running", reason: inFlight ? t("Hay una herramienta esperando su resultado.") : t("Escribió hace {v}.", { v: minutes(silence) }) };
  return { state: "inactive", reason: t("Sin escrituras hace {v}{v2}. No implica que esté bloqueado.", { v: minutes(silence), v2: inFlight ? t(", con una herramienta sin resultado") : "" }) };
}

function subState(s: SubInput, link: ChildLink | null, now: number, stopAt: number | null, notice?: { status: string; at: number }): { state: ExecState; reason: string } {
  // Valid while the agent wrote nothing later: a message can wake it up again.
  if (notice && s.acc.last <= notice.at + STOP_GRACE_MS) {
    if (notice.status === "completed") return { state: "completed", reason: t("El padre recibió la notificación de que terminó.") };
    if (notice.status === "killed" || notice.status === "stopped") return { state: "cancelled", reason: t("Claude lo detuvo antes de que terminara.") };
    return { state: "failed", reason: t("El padre recibió la notificación de que falló.") };
  }
  if (link?.result === "interrupted") return { state: "cancelled", reason: t("El agente que lo lanzó recibió su resultado como interrumpido.") };
  if (s.meta.finished === true) {
    if (link?.result === "error") return { state: "failed", reason: t("Terminó y el agente que lo lanzó recibió su resultado como error.") };
    return { state: "completed", reason: t("El archivo de metadatos lo marca como terminado.") };
  }
  if (link?.result === "error") return { state: "failed", reason: t("El agente que lo lanzó recibió su resultado como error.") };
  return liveState(s, now, stopAt);
}

const ACTIVE = new Set<ExecState>(["running"]);

export function buildSession(i: SessionInput): ObservedSession {
  const { main, subs, now } = i;
  const subIds = new Set(subs.map((s) => s.id));

  // Observed launches: tool_use id -> who made it. The only evidence that a given agent belongs to a given parent.
  const launchedBy = new Map<string, { owner: string; link: ChildLink }>();
  for (const [id, link] of main.acc.childLinks) launchedBy.set(id, { owner: i.sessionId, link });
  for (const s of subs) for (const [id, link] of s.acc.childLinks) launchedBy.set(id, { owner: s.id, link });

  const parentOf = new Map<string, ObservedField<string>>();
  const linkOf = new Map<string, ChildLink | null>();
  for (const s of subs) {
    const hit = typeof s.meta.toolUseId === "string" ? launchedBy.get(s.meta.toolUseId) : undefined;
    linkOf.set(s.id, hit?.link ?? null);
    if (hit && (hit.owner === i.sessionId || subIds.has(hit.owner)) && hit.owner !== s.id) parentOf.set(s.id, observed(hit.owner, t("tool_use en el transcript del padre")));
    else if (s.meta.spawnDepth === 1) parentOf.set(s.id, observed(i.sessionId, "meta.spawnDepth = 1"));
    else parentOf.set(s.id, unknown());
  }
  const children = new Map<string, string[]>();
  for (const [child, p] of parentOf) if (p.value) (children.get(p.value) ?? children.set(p.value, []).get(p.value)!).push(child);

  const own = new Map<string, { state: ExecState; reason: string }>();
  const mainOwn = liveState(main, now, i.stopAt);
  own.set(i.sessionId, mainOwn);
  for (const s of subs) own.set(s.id, subState(s, linkOf.get(s.id) ?? null, now, i.stopAt, main.acc.notices.get(s.id)));
  // The process is verified gone: nothing can still be writing, whatever the last timestamps say. (Silence alone never gets here.)
  if (i.process.presence === "ended" && i.process.verified) for (const [id, st] of own) if (st.state === "running") own.set(id, { state: "inactive", reason: t("El proceso de Claude de esta sesión terminó (verificado); nadie sigue escribiendo.") });

  // A running descendant keeps its ancestors "running" in the rollup, however they ended themselves. Cycles are impossible from
  // the data we read, but a visited set keeps a corrupt file from looping.
  const activeBelow = (id: string, seen = new Set<string>()): number => {
    if (seen.has(id)) return 0;
    seen.add(id);
    return (children.get(id) ?? []).reduce((n, c) => n + (ACTIVE.has(own.get(c)?.state as ExecState) ? 1 : 0) + activeBelow(c, seen), 0);
  };
  const rollupOf = (id: string): ExecState => {
    const st = own.get(id)!.state;
    return st !== "disconnected" && !ACTIVE.has(st) && activeBelow(id) > 0 ? "running" : st;
  };

  const agents: ObservedAgent[] = [];
  const make = (f: FileInput, id: string, kind: "main" | "subagent", meta: Json | null): ObservedAgent => {
    const a = f.acc;
    const state = own.get(id)!;
    const description = kind === "main" ? "" : String(meta?.description ?? "");
    const brief = kind === "main" ? "" : a.brief;
    const named = tasksIn(description).length > 0 ? tasksIn(description) : tasksIn(brief).slice(0, 4);
    const type = kind === "subagent" && meta?.agentType ? String(meta.agentType) : "";
    const modelName = kind === "subagent" ? (meta?.pickedEffortModel ?? meta?.model ?? "") : "";
    const finished = kind === "subagent" && meta?.finished === true;
    const spec = specIn(brief || description);
    const cycle = cycleIn(brief || description);
    return {
      id,
      kind,
      agentType: type ? observed(type, "meta.agentType") : unknown(),
      description: description || (kind === "main" ? clip(a.title || "", 120) : ""),
      parentId: kind === "main" ? { value: null, provenance: "observed", source: t("hilo principal: no tiene padre") } : (parentOf.get(id) ?? unknown()),
      childIds: children.get(id) ?? [],
      orchestrator: /orchestrator/i.test(type) ? inferred(true, t("nombre del tipo de agente")) : unknown(),
      model: modelName ? observed(String(modelName), "meta") : optional(a.model, t("mensajes del asistente")),
      state: state.state,
      rollup: rollupOf(id),
      stateReason: state.reason,
      activity: a.activity,
      source: sourceOf(f),
      startedAt: optional(a.first, t("primer evento del transcript")),
      lastActivityMs: lastActivity(f) || null,
      endedAt: finished && a.last ? observed(a.last, t("último evento del transcript")) : unknown(),
      lastAction: a.lastAction,
      lastTool: a.lastTool,
      lastError: a.lastError ? observed(a.lastError.text, t("resultado de herramienta con error")) : unknown(),
      turnEnded: state.state === "inactive" && turnEnded(a) && a.activity?.inFlight !== true,
      toolCalls: a.toolCalls,
      inputTokens: a.inputTokens,
      outputTokens: a.outputTokens,
      contextTokens: a.contextTokens,
      tasks: named.length > 0 ? inferred(named, t("mención en la descripción o las instrucciones")) : unknown(),
      specId: spec ? inferred(spec, t("mención en las instrucciones")) : unknown(),
      cycle: cycle ? inferred(cycle, t("mención en las instrucciones")) : unknown(),
      background: meta?.requestShape === "background",
      activeDescendants: activeBelow(id),
    };
  };

  agents.push(make(main, i.sessionId, "main", null));
  for (const s of [...subs].sort((a, b) => (a.acc.first || a.mtimeMs) - (b.acc.first || b.mtimeMs) || a.id.localeCompare(b.id))) agents.push(make(s, s.id, "subagent", s.meta));

  const cwd = main.acc.cwd || subs.find((s) => s.acc.cwd)?.acc.cwd || "";
  const branch = main.acc.branch || subs.find((s) => s.acc.branch)?.acc.branch || "";
  const all = [main, ...subs];
  const mainView = agents[0];
  const sessionKeyOf = sessionKey(i.repoId, i.worktree?.id ?? null, i.sessionId);
  const detected = i.detected ?? ((_id: string, at: number) => at);
  const cfg = i.attention ?? DEFAULT_ATTENTION_CONFIG;
  const processEnded = i.process.presence === "ended";
  const requests: Attention[] = [];
  const wait = (id: string, kind: "main" | "subagent", f: FileInput) => {
    const parent = kind === "subagent" ? parentOf.get(id) : undefined;
    requests.push(...attentionOfAgent({ sessionKey: sessionKeyOf, agentId: id, kind, parentAgentId: parent?.provenance === "observed" ? parent.value : null, acc: f.acc, detected, processEnded, now }, cfg));
  };
  wait(i.sessionId, "main", main);
  for (const s of subs) wait(s.id, "subagent", s);
  return {
    key: sessionKeyOf,
    id: i.sessionId,
    repoId: i.repoId,
    worktreeId: i.worktree ? (i.worktreeNote ? inferred(i.worktree.id, i.worktreeNote) : observed(i.worktree.id, t("cwd del transcript"))) : unknown(i.worktreeNote ?? undefined),
    worktreePath: i.worktree ? (i.worktreeNote ? inferred(i.worktree.path, i.worktreeNote) : observed(i.worktree.path, t("cwd del transcript"))) : unknown(i.worktreeNote ?? undefined),
    cwd: optional(cwd, t("cwd del transcript")),
    branch: optional(branch, t("gitBranch del transcript")),
    title: main.acc.title || clip(main.acc.brief, 80) || i.sessionId.slice(0, 8),
    startedAt: all.map((f) => f.acc.first).filter(Boolean).sort((a, b) => a - b)[0] ?? null,
    lastActivityMs: Math.max(...all.map(lastActivity)),
    state: mainView.rollup,
    stateReason: mainView.rollup !== mainView.state ? t("{activeDescendants} agente(s) hijo(s) en ejecución; el hilo principal está «{state}».", { activeDescendants: mainView.activeDescendants, state: mainView.state }) : mainView.stateReason,
    source: sourceOf(main),
    process: i.process,
    attention: pickAttention(requests, now, cfg),
    agents,
  };
}
