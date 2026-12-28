import type { ActivityKind, AttentionQuestion, LiveProcess, ObservedActivity } from "../../shared";
import type { Detection } from "./question";
import { clip, textOf } from "../transcript";
import { t as tr } from "../../i18n/index.ts";

// Folds the JSON lines of ONE transcript (a session's main file or one subagent's file) into a small accumulator, one line at a
// time. Pure: no file access, no clock. It is idempotent per line `uuid` (reprocessing a line changes nothing), tolerant of
// out-of-order timestamps, and keeps bounded memory whatever the transcript size. FL-03 will read the same accumulator.

type Json = Record<string, any>;

const SEEN_MAX = 4096;
const COUNTED_MAX = 256;
const ASKS_MAX = 8;
const CLOSING_TEXT_MAX = 6000;
/** Tools that stop the agent until a person answers. Which of them count as attention is decided later (see attention.ts). */
export const WAIT_TOOLS = new Set(["AskUserQuestion", "ExitPlanMode"]);
const ORPHAN_MAX = 100;
const CALLS_MAX = 600;
const RECENT_MAX = 12;
const PROCS_MAX = 16;
const TASK_ID = /\bTASK-\d{1,4}\b/g;
const AGENT_TOOLS = new Set(["Agent", "Task"]);
const TEST_CMD = /\b(mvnw?|gradlew?)\b[^|;&]*\b(test|verify)\b|\b(npm|pnpm|yarn)\s+(run\s+)?test\b|\b(vitest|jest|pytest|mocha)\b|\bgo\s+test\b|\bcargo\s+test\b/;

export interface ChildLink {
  subagentType: string;
  description: string;
  background: boolean;
  /** none: no result seen yet. A background launch also returns "ok" at once, so "ok" never proves the child finished. */
  result: "none" | "ok" | "error" | "interrupted";
  resultAt: number;
}

/** A tool call that waits for a person (AskUserQuestion, or an approval tool): kept with its result so its status survives a restart. */
export interface AskRec {
  id: string;
  tool: string;
  uuid: string;
  messageId: string;
  at: number;
  /** Position among the conversational lines of this file, and the assistant-message generation it was written in. */
  seq: number;
  gen: number;
  questions: AttentionQuestion[];
  /** unknown: it was before a jump in a long file and its result was not seen, so nobody can say. */
  status: "pending" | "resolved" | "cancelled" | "unknown";
  closedAt: number;
}

/** The latest assistant message, as a candidate "closing" (a finished turn that may end in a question). */
export interface ClosingRec {
  uuid: string;
  messageId: string;
  at: number;
  seq: number;
  /** The end of its text (the closing is what matters), bounded. */
  text: string;
  toolUse: boolean;
  endTurn: boolean;
  detLen: number;
  det: Detection | null;
}

export interface FileAcc {
  seen: Set<string>;
  lines: number;
  first: number;
  last: number;
  cwd: string;
  /** The folder the session started in (the first one seen): it names the project folder and decides the worktree. */
  firstCwd: string;
  branch: string;
  branchAt: number;
  title: string;
  model: string;
  toolCalls: number;
  inputTokens: number;
  outputTokens: number;
  /** Size of the prompt of the latest response (fresh input + cache reads + cache writes): how full the context is right now. */
  contextTokens: number;
  /** Usage already added to the totals, per response: its transcript lines repeat the same usage (and a streamed one can grow), so only the difference is added. Bounded. */
  counted: Map<string, { i: number; o: number }>;
  brief: string;
  activity: ObservedActivity | null;
  activityToolId: string;
  lastAction: string;
  lastActionAt: number;
  lastTool: string | null;
  lastError: { text: string; at: number } | null;
  recent: { time: number; label: string }[];
  procs: Map<string, LiveProcess>;
  /** Agent/Task launches made by this transcript, by tool_use id: the observed parent→child links. */
  childLinks: Map<string, ChildLink>;
  /** Task notifications by agent id: how and when a background agent ended. */
  notices: Map<string, { status: string; at: number }>;
  orphans: Map<string, { error: boolean; at: number; text: string }>;
  /** Ids of the tool calls seen (bounded), to tell a result for a known call from one that arrived before its call. */
  calls: Set<string>;
  turnStartedAt: number;
  turnEndedAt: number;
  interruptedAt: number;
  pending: number;
  /** Conversational (user / assistant) lines in file order; what "nothing came after it" is measured against. */
  convSeq: number;
  /** The last message written by a person (not a tool result, a reminder, a notification or an interruption). */
  humanSeq: number;
  humanAt: number;
  interruptSeq: number;
  /** Generation of the assistant message: it changes when the agent starts a new message (so it kept going after an earlier one). */
  msgGen: number;
  msgGenAt: number;
  lastMsgId: string;
  asks: Map<string, AskRec>;
  closing: ClosingRec | null;
  /** The previous finished text message, kept while it is still the latest one that could have been a question (so its fate can be told). */
  prevClosing: ClosingRec | null;
}

/** A background agent's end is only told by its notification, queued or delivered to the parent. */
function noteTask(acc: FileAcc, o: Json, at: number): void {
  const raw = o.type === "attachment" ? o.attachment?.prompt : o.type === "user" ? o.message?.content : null;
  if (typeof raw !== "string" || !raw.includes("<task-notification>")) return;
  const id = /<task-id>(\w+)<\/task-id>/.exec(raw)?.[1];
  const status = /<status>(\w+)<\/status>/.exec(raw)?.[1];
  if (!id || !status) return;
  acc.notices.set(id, { status, at });
  if (acc.notices.size > ORPHAN_MAX) acc.notices.delete(acc.notices.keys().next().value as string);
}

export function newAcc(): FileAcc {
  return { seen: new Set(), lines: 0, first: 0, last: 0, cwd: "", firstCwd: "", branch: "", branchAt: 0, title: "", model: "", toolCalls: 0, inputTokens: 0, outputTokens: 0, contextTokens: 0, counted: new Map(), brief: "", activity: null, activityToolId: "", lastAction: "", lastActionAt: 0, lastTool: null, lastError: null, recent: [], procs: new Map(), childLinks: new Map(), notices: new Map(), orphans: new Map(), calls: new Set(), turnStartedAt: 0, turnEndedAt: 0, interruptedAt: 0, pending: 0, convSeq: 0, humanSeq: 0, humanAt: 0, interruptSeq: 0, msgGen: 0, msgGenAt: 0, lastMsgId: "", asks: new Map(), closing: null, prevClosing: null };
}

const tail = (p: unknown) => String(p ?? "").split("/").slice(-2).join("/");

/** What a Bash command is, in a few words (Maven · tests, npm install…); falls back to the tool's own description. */
function commandLabel(command: string, description: unknown): string {
  const c = command.trim();
  if (/\b(mvn|mvnw|\.\/mvnw)\b/.test(c)) {
    const goal = /\b(test|verify|package|install|compile|clean)\b/.exec(c)?.[1];
    const what = goal === "test" || goal === "verify" ? "tests" : goal === "compile" ? tr("compilación") : goal === "package" || goal === "install" ? tr("empaquetado") : goal ?? "";
    return `Maven${what ? ` · ${what}` : ""}`;
  }
  if (/\b(gradlew?|\.\/gradlew)\b/.test(c)) return `Gradle${/\btest\b/.test(c) ? " · tests" : ""}`;
  const npm = /\b(npm|pnpm|yarn)\s+(?:run\s+)?([a-z:.-]+)/.exec(c);
  if (npm) return `${npm[1]} ${npm[2]}`;
  const git = /\bgit\s+([a-z-]+)/.exec(c);
  if (git) return `git ${git[1]}`;
  if (typeof description === "string" && description.trim()) return clip(description.trim(), 60);
  return clip(c.replace(/\s+/g, " "), 60);
}

/** One tool call in plain words and as a kind of activity. */
export function classifyTool(name: string, input: Json): { kind: ActivityKind; label: string } {
  switch (name) {
    case "Read":
      return { kind: "reading", label: tr("Leyendo {v}", { v: tail(input.file_path) }) };
    case "Edit":
    case "MultiEdit":
    case "Write":
    case "NotebookEdit":
      return { kind: "editing", label: tr("Editando {v}", { v: tail(input.file_path ?? input.notebook_path) }) };
    case "Bash": {
      const command = String(input.command ?? "");
      return { kind: TEST_CMD.test(command) ? "testing" : "command", label: commandLabel(command, input.description) };
    }
    case "Grep":
      return { kind: "searching", label: tr("Buscando \"{v}\"", { v: clip(String(input.pattern ?? ""), 40) }) };
    case "Glob":
      return { kind: "searching", label: tr("Buscando archivos {v}", { v: clip(String(input.pattern ?? ""), 40) }) };
    case "Agent":
    case "Task":
      return { kind: "delegating", label: tr("Delegando a {v}", { v: input.subagent_type ?? tr("otro agente") }) };
    case "TodoWrite":
      return { kind: "planning", label: tr("Actualizando su lista de pasos") };
    default:
      return { kind: "tool", label: name };
  }
}

const ts = (v: unknown): number => {
  const t = typeof v === "string" ? Date.parse(v) : NaN;
  return Number.isFinite(t) ? t : 0;
};

const interrupted = (text: string) => text.includes("[Request interrupted");

function setActivity(acc: FileAcc, next: ObservedActivity, toolId = ""): void {
  if (acc.activity && next.at < acc.activity.at) return; // an older event arriving late must not rewrite the present
  acc.activity = next;
  acc.activityToolId = toolId;
}

function setAction(acc: FileAcc, at: number, label: string): void {
  if (at >= acc.lastActionAt) {
    acc.lastAction = label;
    acc.lastActionAt = at;
  }
}

function finishTool(acc: FileAcc, id: string, error: boolean, at: number, text: string): void {
  const proc = acc.procs.get(id);
  if (proc) {
    proc.status = error ? "error" : "done";
    proc.endedAt = at || null;
    proc.output = clip(text.trim(), 6000);
  }
  const link = acc.childLinks.get(id);
  if (link) {
    link.result = interrupted(text) ? "interrupted" : error ? "error" : "ok";
    link.resultAt = at;
  }
  if (error && !link) {
    if (!acc.lastError || at >= acc.lastError.at) acc.lastError = { text: clip(text.trim().replace(/\s+/g, " "), 200), at };
  }
  if (acc.activityToolId === id && acc.activity) acc.activity = { ...acc.activity, inFlight: false };
  settleAsk(acc, id, error, at, text);
}

/** How a waiting tool call ended, from its result: answered, turned down by the person, or not understood (unknown). */
function settleAsk(acc: FileAcc, id: string, error: boolean, at: number, text: string): void {
  const a = acc.asks.get(id);
  if (!a || (a.status !== "pending" && a.status !== "unknown")) return;
  const t = text.toLowerCase();
  a.closedAt = at;
  if (error) a.status = /user (doesn't|does not|did not) want|rejected|declined|denied|interrupted/.test(t) ? "cancelled" : "unknown";
  else a.status = /did not answer|no answer|skipped/.test(t) ? "cancelled" : "resolved";
}

const askQuestions = (name: string, input: Json): AttentionQuestion[] => {
  if (name === "ExitPlanMode") return typeof input.plan === "string" && input.plan.trim() ? [{ text: clip(input.plan.trim(), 800), multiSelect: false, options: [] }] : [];
  const qs = Array.isArray(input.questions) ? input.questions : [];
  return qs.slice(0, 4).map((q: Json): AttentionQuestion => ({
    text: clip(String(q?.question ?? ""), 300),
    header: typeof q?.header === "string" ? clip(q.header, 60) : undefined,
    multiSelect: q?.multiSelect === true,
    options: (Array.isArray(q?.options) ? q.options : []).slice(0, 6).map((o: Json) => ({ label: clip(String(o?.label ?? ""), 80), description: typeof o?.description === "string" ? clip(o.description, 140) : undefined })),
  }));
};

/** The start of a long file was attached and the middle skipped: what was open before the jump can no longer be followed. */
export function markGap(acc: FileAcc): void {
  for (const a of acc.asks.values()) if (a.status === "pending") a.status = "unknown";
  acc.closing = null;
  acc.prevClosing = null;
}

/** Folds one parsed line into the accumulator. Returns false when the line was already applied. */
export function applyLine(acc: FileAcc, o: Json): boolean {
  if (!o || typeof o !== "object") return false;
  if (typeof o.uuid === "string" && o.uuid) {
    if (acc.seen.has(o.uuid)) return false;
    acc.seen.add(o.uuid);
    if (acc.seen.size > SEEN_MAX) acc.seen.delete(acc.seen.values().next().value as string);
  }
  acc.lines += 1;
  const t = ts(o.timestamp);
  if (t) {
    if (!acc.first || t < acc.first) acc.first = t;
    if (t > acc.last) acc.last = t;
  }
  noteTask(acc, o, t);
  if (typeof o.cwd === "string" && o.cwd) {
    acc.cwd = o.cwd;
    if (!acc.firstCwd) acc.firstCwd = o.cwd;
  }
  if (typeof o.gitBranch === "string" && o.gitBranch && o.gitBranch !== "HEAD" && t >= acc.branchAt) {
    acc.branch = o.gitBranch;
    acc.branchAt = t;
  }
  if (o.type === "ai-title" && o.aiTitle) acc.title = String(o.aiTitle);

  if (o.type === "system" && o.subtype === "turn_duration") {
    acc.turnEndedAt = Math.max(acc.turnEndedAt, t);
    return true;
  }

  if (o.type === "user") {
    acc.convSeq += 1;
    const content = o.message?.content;
    if (Array.isArray(content)) {
      for (const b of content) {
        if (b?.type === "tool_result") {
          const id = String(b.tool_use_id);
          const text = textOf(b.content);
          if (acc.calls.has(id)) finishTool(acc, id, Boolean(b.is_error), t, text);
          else {
            // The call line is still to come (out of order): remember the result for it.
            acc.orphans.set(id, { error: Boolean(b.is_error), at: t, text });
            if (acc.orphans.size > ORPHAN_MAX) acc.orphans.delete(acc.orphans.keys().next().value as string);
          }
          acc.pending = Math.max(0, acc.pending - 1);
        }
      }
    }
    const text = textOf(content).trim();
    if (text && !(Array.isArray(content) && content.some((b: Json) => b?.type === "tool_result"))) {
      if (interrupted(text)) {
        acc.interruptedAt = Math.max(acc.interruptedAt, t);
        acc.interruptSeq = acc.convSeq;
      } else if (!o.isMeta && !text.startsWith("<system-reminder>") && !text.startsWith("<task-notification>")) {
        if (!acc.brief) acc.brief = clip(text, 2000);
        acc.turnStartedAt = Math.max(acc.turnStartedAt, t);
        acc.humanSeq = acc.convSeq;
        acc.humanAt = t;
      }
    }
    return true;
  }

  if (o.type === "assistant") {
    acc.convSeq += 1;
    const m = o.message ?? {};
    const msgId = typeof m.id === "string" ? m.id : "";
    if (msgId ? msgId !== acc.lastMsgId : false) {
      acc.msgGen += 1;
      acc.msgGenAt = t;
      acc.lastMsgId = msgId;
    }
    // The latest assistant message is a candidate closing. Lines of one message share its id and extend the same candidate.
    if (!(msgId && acc.closing && acc.closing.messageId === msgId)) {
      const old = acc.closing;
      if (old && !old.toolUse && old.text.trim() && (old.endTurn || acc.turnEndedAt >= old.at)) acc.prevClosing = old;
      acc.closing = { uuid: String(o.uuid ?? ""), messageId: msgId, at: t, seq: acc.convSeq, text: "", toolUse: false, endTurn: false, detLen: -1, det: null };
    }
    const closing = acc.closing!;
    closing.seq = acc.convSeq;
    closing.at = Math.max(closing.at, t);
    if (m.stop_reason === "end_turn") closing.endTurn = true;
    if (m.model && m.model !== "<synthetic>") acc.model = String(m.model);
    const u = m.usage ?? {};
    const inTok = Number(u.input_tokens ?? 0);
    const outTok = Number(u.output_tokens ?? 0);
    const done = msgId ? acc.counted.get(msgId) : undefined;
    acc.inputTokens += inTok - (done?.i ?? 0);
    acc.outputTokens += outTok - (done?.o ?? 0);
    if (msgId) {
      acc.counted.delete(msgId);
      acc.counted.set(msgId, { i: Math.max(inTok, done?.i ?? 0), o: Math.max(outTok, done?.o ?? 0) });
      if (acc.counted.size > COUNTED_MAX) acc.counted.delete(acc.counted.keys().next().value as string);
    }
    if (m.usage) acc.contextTokens = Number(u.input_tokens ?? 0) + Number(u.cache_read_input_tokens ?? 0) + Number(u.cache_creation_input_tokens ?? 0); // a compaction shows as a smaller prompt in the next response
    for (const b of Array.isArray(m.content) ? m.content : []) {
      if (b?.type === "tool_use") {
        acc.toolCalls += 1;
        acc.pending += 1;
        acc.turnStartedAt = Math.max(acc.turnStartedAt, t);
        const name = String(b.name ?? "");
        const input: Json = b.input ?? {};
        const id = String(b.id);
        closing.toolUse = true;
        if (WAIT_TOOLS.has(name)) {
          acc.asks.set(id, { id, tool: name, uuid: String(o.uuid ?? ""), messageId: msgId, at: t, seq: acc.convSeq, gen: acc.msgGen, questions: askQuestions(name, input), status: "pending", closedAt: 0 });
          if (acc.asks.size > ASKS_MAX) acc.asks.delete(acc.asks.keys().next().value as string);
        }
        acc.calls.add(id);
        if (acc.calls.size > CALLS_MAX) acc.calls.delete(acc.calls.values().next().value as string);
        const { kind, label } = classifyTool(name, input);
        acc.lastTool = name;
        setAction(acc, t, label);
        acc.recent.push({ time: t, label });
        if (acc.recent.length > RECENT_MAX) acc.recent.shift();
        setActivity(acc, { kind, label, tool: name, inFlight: true, at: t }, id);
        if (name === "Bash") {
          acc.procs.set(id, { id, label, command: clip(String(input.command ?? ""), 600), status: "running", background: Boolean(input.run_in_background), startedAt: t, endedAt: null, output: "" });
          if (acc.procs.size > PROCS_MAX) acc.procs.delete(acc.procs.keys().next().value as string);
        }
        if (AGENT_TOOLS.has(name)) acc.childLinks.set(id, { subagentType: String(input.subagent_type ?? "general-purpose"), description: String(input.description ?? ""), background: Boolean(input.run_in_background), result: "none", resultAt: 0 });
        const orphan = acc.orphans.get(id);
        if (orphan) {
          acc.orphans.delete(id);
          finishTool(acc, id, orphan.error, orphan.at, orphan.text);
        }
      } else if (b?.type === "text" && String(b.text ?? "").trim()) {
        const text = String(b.text).trim();
        closing.text = (closing.text ? `${closing.text}\n\n${text}` : text).slice(-CLOSING_TEXT_MAX);
        setAction(acc, t, clip(text.replace(/\s+/g, " "), 120));
        setActivity(acc, { kind: "responding", label: tr("Respondiendo"), tool: null, inFlight: false, at: t });
      }
    }
    if (m.stop_reason === "end_turn") {
      acc.turnEndedAt = Math.max(acc.turnEndedAt, t);
      setActivity(acc, { kind: "idle", label: tr("Turno terminado"), tool: null, inFlight: false, at: t });
    }
    return true;
  }
  return true;
}

/** The turn ended (end_turn or turn_duration) after the last prompt or tool call. */
export const turnEnded = (acc: FileAcc): boolean => acc.turnEndedAt > 0 && acc.turnEndedAt >= acc.turnStartedAt;

export const tasksIn = (text: string): string[] => [...new Set(text.match(TASK_ID) ?? [])];
export const specIn = (text: string): string | null => /\bspec-[a-z0-9]+(?:-[a-z0-9]+)+\b/.exec(text)?.[0] ?? null;
export const cycleIn = (text: string): string | null => /\bcycle-\d+\b/.exec(text)?.[0] ?? null;
