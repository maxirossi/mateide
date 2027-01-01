// One reading of a Claude Code session, shared by every screen that shows numbers about it. Tokens are counted once per
// response (responsesOf), a background agent ends when its task notification says so, and nothing is assumed finished.
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { addBuckets, emptyBuckets, responsesOf } from "../main/usage.ts";
import { classifySend, type Admission } from "../../resources/claude-native/mate-state.mjs";
import type { TokenBuckets } from "../shared.ts";

type Json = Record<string, any>;

export type AgentStatus = "completed" | "cancelled" | "failed" | "open";
export interface AgentRun {
  toolUseId: string; id: string | null; type: string; description: string; prompt: string; report: string;
  status: AgentStatus; startedAt: number; endedAt: number | null;
  /** Time it was working: from each launch or message to the notification that answered it. */
  activeMs: number; spans: [number, number][];
  /** The call that started each span: the Agent launch, then one SendMessage per reactivation. */
  triggers: string[];
  denied?: boolean;
  tokens: TokenBuckets; tools: Record<string, number>; files: string[];
}
/** A SendMessage as the transcript tells it. `text` is used by the local audit report and is not stored anywhere else. */
export interface SentMessage { id: string; at: number; text: string; admission: Admission }
export interface TestRun { at: number; runner: "unittest" | "node"; total: number; passed: number; by: string }
export interface Command { at: number; name: string; args: string }
export interface ToolCall { at: number; by: string; tool: string; target: string; failed: boolean }

export interface SessionAnalysis {
  sessionId: string; model: string | null;
  startedAt: number; lastAt: number;
  commands: Command[];
  /** Messages typed by the person. */
  humanPrompts: number;
  denials: number;
  /** A turn of the main session is still open. */
  turnOpen: boolean;
  turns: number;
  agents: AgentRun[];
  messages: SentMessage[];
  own: TokenBuckets;
  total: TokenBuckets;
  toolCalls: ToolCall[];
  tests: TestRun[];
  /** Last time an agent or the session that writes code changed a file. */
  lastCodeChangeAt: number;
  finalMessage: string;
}

const CODE_WRITERS = new Set(["mate-developer", "mate-backend", "mate-frontend", "mate-database", "mate-debugger", "general-purpose"]);

export function readJsonl(file: string): Json[] {
  let raw: string;
  try {
    raw = readFileSync(file, "utf8");
  } catch {
    return [];
  }
  return raw.split("\n").flatMap((line) => {
    try {
      return line ? [JSON.parse(line) as Json] : [];
    } catch {
      return []; // the last line may still be being written
    }
  });
}

const time = (o: Json) => (typeof o.timestamp === "string" ? Date.parse(o.timestamp) || 0 : 0);
const text = (content: unknown): string => (typeof content === "string" ? content : Array.isArray(content) ? content.map((b) => (b?.type === "text" ? String(b.text ?? "") : "")).join("\n") : "");
const tag = (s: string, name: string) => new RegExp(`<${name}>([\\s\\S]*?)</${name}>`).exec(s)?.[1]?.trim() ?? "";
const target = (input: Json) => String(input?.file_path ?? input?.description ?? input?.command ?? input?.pattern ?? input?.to ?? "").replace(/\s+/g, " ").slice(0, 120);

/** What a test command printed. Only real runner output counts, never a sentence saying tests passed. */
export function testRuns(output: string, at: number, by: string): TestRun[] {
  const out: TestRun[] = [];
  for (const m of output.matchAll(/^Ran (\d+) tests? in [\d.]+s\s*\n\s*\n?(OK|FAILED \(([^)]*)\))/gm)) {
    const total = Number(m[1]);
    const broken = [...(m[3] ?? "").matchAll(/(?:failures|errors)=(\d+)/g)].reduce((n, x) => n + Number(x[1]), 0);
    out.push({ at, runner: "unittest", total, passed: total - broken, by });
  }
  const node = /ℹ tests (\d+)[\s\S]*?ℹ pass (\d+)/.exec(output);
  if (node) out.push({ at, runner: "node", total: Number(node[1]), passed: Number(node[2]), by });
  return out;
}

/** Tool calls and test output of one transcript (the session or a subagent). */
function scan(lines: Json[], by: string, calls: ToolCall[], tests: TestRun[], seen: Set<string>): void {
  const open = new Map<string, ToolCall & { name: string }>();
  for (const o of lines) {
    const content = o.message?.content;
    if (!Array.isArray(content)) continue;
    for (const b of content) {
      if (o.type === "assistant" && b?.type === "tool_use" && !seen.has(String(b.id))) {
        seen.add(String(b.id));
        const call = { at: time(o), by, tool: String(b.name), target: target(b.input), failed: false, name: String(b.name) };
        calls.push(call);
        open.set(String(b.id), call);
      } else if (o.type === "user" && b?.type === "tool_result") {
        const call = open.get(String(b.tool_use_id));
        if (!call) continue;
        call.failed = b.is_error === true;
        if (call.name === "Bash") tests.push(...testRuns(text(b.content), time(o), by));
      }
    }
  }
}

export function analyzeSession(dir: string, sessionId: string): SessionAnalysis | null {
  const lines = readJsonl(join(dir, `${sessionId}.jsonl`)).filter((o) => !o.isSidechain);
  if (!lines.length) return null;
  const commands: Command[] = [];
  const agents = new Map<string, AgentRun>();
  const byTask = new Map<string, AgentRun>();
  const since = new Map<AgentRun, number>();
  const answered = new Set<string>();
  const sends = new Map<string, SentMessage & { to: string; ran: boolean }>();
  /** The call each open activation came from. */
  const current = new Map<AgentRun, string>();
  let humanPrompts = 0;
  let denials = 0;
  let turns = 0;
  let turnOpen = false;
  let finalMessage = "";
  let startedAt = 0;
  let lastAt = 0;
  let model: string | null = null;

  const begin = (a: AgentRun, at: number, trigger: string) => {
    since.set(a, at);
    current.set(a, trigger);
    a.status = "open";
    a.endedAt = null;
  };
  const end = (a: AgentRun, at: number, status: AgentStatus) => {
    const from = since.get(a);
    if (from !== undefined) {
      a.spans.push([from, at]);
      a.triggers.push(current.get(a) ?? a.toolUseId);
      a.activeMs += Math.max(0, at - from);
      since.delete(a);
    }
    a.status = status;
    a.endedAt = at;
  };
  const notice = (body: string, at: number) => {
    const id = tag(body, "task-id");
    const status = tag(body, "status");
    const call = tag(body, "tool-use-id");
    const a = byTask.get(id);
    // The id of the call says which activation ended. A notice about another one closes nothing.
    const send = sends.get(call);
    if (a && send && !send.ran && send.admission !== "DENIED" && send.admission !== "REJECTED") {
      // Proof after the fact that this message did start the agent.
      send.ran = true;
      send.admission = "RESUMED";
      begin(a, send.at, call);
    }
    if (a && call && (sends.has(call) || call === a.toolUseId) && current.get(a) !== call) return;
    // The same notification is recorded both queued and delivered.
    if (!a || !status || answered.has(`${id}:${a.spans.length}:${a.status}`) || a.status !== "open") return;
    answered.add(`${id}:${a.spans.length}:${a.status}`);
    end(a, at, status === "completed" ? "completed" : status === "killed" || status === "stopped" ? "cancelled" : "failed");
  };

  for (const o of lines) {
    const at = time(o);
    if (at && (o.type === "user" || o.type === "assistant")) {
      startedAt ||= at;
      lastAt = Math.max(lastAt, at);
    }
    if (o.type === "system" && (o.subtype === "stop_hook_summary" || o.subtype === "turn_duration")) {
      if (turnOpen) turns++;
      turnOpen = false;
    } else if (o.type === "attachment" && o.attachment?.type === "queued_command" && (o.attachment.commandMode ?? "task-notification") === "task-notification") {
      const body = String(o.attachment.prompt ?? "");
      if (body.includes("<task-notification>")) notice(body, at);
    } else if (o.type === "user") {
      const content = o.message?.content;
      if (Array.isArray(content) && content.some((b: Json) => b?.type === "tool_result")) {
        for (const b of content) {
          if (b?.type !== "tool_result") continue;
          if (b.is_error && /doesn't want to proceed|permission (to use|for this)|was denied/i.test(text(b.content))) denials++;
          const send = sends.get(String(b.tool_use_id));
          if (send && !send.ran) {
            const answer = classifySend(b.is_error ? b.content : (o.toolUseResult ?? b.content), b.is_error === true);
            send.admission = answer.admission;
            const target = byTask.get(answer.agentId ?? send.to);
            if (answer.admission === "RESUMED" && target) {
              send.ran = true;
              begin(target, send.at, send.id);
            }
          }
          const a = agents.get(String(b.tool_use_id));
          if (!a) continue;
          if (b.is_error && classifySend(b.content, true).admission === "DENIED") a.denied = true;
          const r: Json = o.toolUseResult ?? {};
          if (r.agentId) {
            a.id = String(r.agentId);
            byTask.set(a.id, a);
          }
          if (r.status !== "async_launched") {
            a.report = text(b.content);
            end(a, at, b.is_error ? "failed" : "completed");
          }
        }
        turnOpen = true;
        continue;
      }
      const body = text(content);
      // The same tags typed by a person are theirs, not Claude Code's: they close nothing.
      if (body.includes("<task-notification>") && o.origin?.kind !== "human") notice(body, at);
      const hand = /<agent-message from="(\w+)">/.exec(body);
      if (hand) {
        const a = byTask.get(hand[1]);
        if (a) a.report = body.slice(body.indexOf("report follows:") + 15, body.lastIndexOf("</agent-message>")).trim();
      }
      const name = tag(body, "command-name");
      if (name && /^\/?mate-/.test(name)) commands.push({ at, name: name.replace(/^\//, ""), args: tag(body, "command-args") });
      if (o.origin?.kind === "human") humanPrompts++;
      if (!o.isMeta || body.includes("<agent-message")) turnOpen = true;
    } else if (o.type === "assistant") {
      turnOpen = true;
      model = o.message?.model ?? model;
      for (const b of Array.isArray(o.message?.content) ? o.message.content : []) {
        if (b?.type === "text" && String(b.text).trim()) finalMessage = String(b.text).trim();
        if (b?.type !== "tool_use") continue;
        if ((b.name === "Agent" || b.name === "Task") && !agents.has(String(b.id))) {
          const a: AgentRun = {
            toolUseId: String(b.id), id: null, type: String(b.input?.subagent_type ?? "general-purpose"), description: String(b.input?.description ?? ""),
            prompt: String(b.input?.prompt ?? ""), report: "", status: "open", startedAt: at, endedAt: null, activeMs: 0, spans: [], triggers: [], tokens: emptyBuckets(), tools: {}, files: [],
          };
          agents.set(a.toolUseId, a);
          begin(a, at, a.toolUseId);
        } else if (b.name === "SendMessage" && !sends.has(String(b.id))) {
          sends.set(String(b.id), { id: String(b.id), at, to: String(b.input?.to), text: String(b.input?.message ?? ""), admission: "PENDING", ran: false });
        }
      }
    }
  }

  const calls: ToolCall[] = [];
  const tests: TestRun[] = [];
  const seen = new Set<string>();
  scan(lines, "main", calls, tests, seen);

  const sub = join(dir, sessionId, "subagents");
  if (existsSync(sub)) {
    for (const file of readdirSync(sub).filter((f) => f.endsWith(".meta.json"))) {
      let meta: Json;
      try {
        meta = JSON.parse(readFileSync(join(sub, file), "utf8"));
      } catch {
        continue;
      }
      const a = agents.get(String(meta.toolUseId));
      if (!a) continue;
      const own = readJsonl(join(sub, file.replace(".meta.json", ".jsonl")));
      for (const r of responsesOf(own, { sidechain: true })) addBuckets(a.tokens, r.tokens);
      const mine: ToolCall[] = [];
      scan(own, a.type, mine, tests, seen);
      for (const c of mine) {
        a.tools[c.tool] = (a.tools[c.tool] ?? 0) + 1;
        if ((c.tool === "Write" || c.tool === "Edit") && !c.failed && !a.files.includes(c.target)) a.files.push(c.target);
      }
      calls.push(...mine);
    }
  }

  const own = emptyBuckets();
  for (const r of responsesOf(lines, { sidechain: false })) addBuckets(own, r.tokens);
  const total = { ...own };
  for (const a of agents.values()) addBuckets(total, a.tokens);
  // Writers can change files from the shell, so the end of their work counts as a change too.
  const changes = [
    ...calls.filter((c) => (c.tool === "Write" || c.tool === "Edit") && !c.failed && !/[\\/]\.mateide[\\/]|\.md$/.test(c.target)).map((c) => c.at),
    ...[...agents.values()].filter((a) => CODE_WRITERS.has(a.type) && a.status !== "cancelled").flatMap((a) => a.spans.map((s) => s[1])),
  ];
  return {
    sessionId, model, startedAt, lastAt, commands, humanPrompts, denials, turnOpen, turns, agents: [...agents.values()], messages: [...sends.values()].map(({ id, at, text, admission }) => ({ id, at, text, admission })), own, total,
    toolCalls: calls.sort((a, b) => a.at - b.at), tests: tests.sort((a, b) => a.at - b.at), lastCodeChangeAt: changes.reduce((m, x) => Math.max(m, x), 0), finalMessage,
  };
}

const loops = new Map<string, { stamp: string; loop: boolean }>();
/** Sessions of a project that ran a MateIDE loop. A transcript is read again only when it changed. */
export function loopSessions(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((f) => /^[0-9a-f-]{36}\.jsonl$/i.test(f))
    .filter((f) => {
      try {
        const file = join(dir, f);
        const st = statSync(file);
        const stamp = `${st.mtimeMs}:${st.size}`;
        const hit = loops.get(file);
        if (hit?.stamp === stamp) return hit.loop;
        const loop = hit?.loop || /<command-name>\/?mate-(start|resume)</.test(readFileSync(file, "utf8"));
        loops.set(file, { stamp, loop });
        return loop;
      } catch {
        return false;
      }
    })
    .map((f) => f.slice(0, -6));
}

/** Time with at least one agent working: parallel spans are not added twice. */
export function wallMs(spans: [number, number][]): number {
  let total = 0;
  let until = 0;
  for (const [from, to] of [...spans].sort((a, b) => a[0] - b[0])) {
    total += Math.max(0, to - Math.max(from, until));
    until = Math.max(until, to);
  }
  return total;
}
