import { existsSync, readdirSync, readFileSync, readlinkSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { DelegationReason, LiveAgent, LiveProcess, LiveResult, LiveSession, LiveStatus, LiveStopResult, SessionSummary, SessionsResult, SessionTrace, TraceEvent, TraceResult } from "../shared";
import { t as tr, getLang } from "../i18n/index.ts";

// Reads Claude Code transcripts (~/.claude/projects/<encoded-repo>/<session>.jsonl and <session>/subagents/*): the sessions
// and subagents of a repo, live and past. Read-only, no network. Each poll only re-reads the files that changed.

const SESSION_ID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const SHOW_WINDOW_MS = 20 * 60 * 1000; // sessions touched in the last 20 minutes, so recent results stay visible
const RUNNING_MS = 4 * 60 * 1000; // an unfinished agent silent for longer than this is "stalled", not running
const AGENT_TOOLS = new Set(["Agent", "Task"]);
const TEXT_LIMIT = 700;
const RESULT_LIMIT = 4000;

type Json = Record<string, any>;

export const projectDir = (root: string) => join(homedir(), ".claude", "projects", root.replace(/[^a-zA-Z0-9]/g, "-"));

function readLines(path: string): Json[] {
  let raw: string;
  try {
    raw = readFileSync(path, "utf8");
  } catch {
    return [];
  }
  const out: Json[] = [];
  for (const line of raw.split("\n")) {
    if (!line) continue;
    try {
      out.push(JSON.parse(line));
    } catch {
      /* a partially written last line while the session is live */
    }
  }
  return out;
}

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n)}…` : s);

function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) return content.map((b) => (typeof b === "string" ? b : b?.type === "text" ? String(b.text ?? "") : "")).join("\n");
  return "";
}

function summarizeInput(name: string, input: Json): string {
  const pick = input.command ?? input.file_path ?? input.path ?? input.pattern ?? input.url ?? input.query ?? input.description;
  if (typeof pick === "string") return clip(pick, 240);
  try {
    return clip(JSON.stringify(input), 240);
  } catch {
    return name;
  }
}

/** Real human prompts only: skips tool results, system reminders and notifications. */
function humanPrompt(o: Json): string | null {
  if (o.type !== "user" || o.isSidechain || o.isMeta) return null;
  const content = o.message?.content;
  if (Array.isArray(content) && content.some((b: Json) => b?.type === "tool_result")) return null;
  const t = textOf(content).trim();
  if (!t || t.startsWith("<system-reminder>") || t.startsWith("<task-notification>") || t.startsWith("[SYSTEM")) return null;
  return t;
}

const VERIFIER = /(^|[-_])(qa|review|reviewer|verif\w*|audit\w*|security)([-_]|$)/i;
const EXPLORER = /(^|[-_])(explore|research|analyst|help|search)([-_]|$)/i;
const PARALLEL_WINDOW_MS = 5000;

/** Infers why an agent was delegated to, from its type and whether siblings were launched together (the transcript does not record the reason). */
function classifyReason(ev: TraceEvent, all: TraceEvent[]): DelegationReason {
  if (VERIFIER.test(ev.name)) return "verifier";
  if (EXPLORER.test(ev.name)) return "exploration";
  const t = Date.parse(ev.time);
  const parallel = all.some((o) => o !== ev && o.kind === "agent" && o.turn === ev.turn && Math.abs(Date.parse(o.time) - t) <= PARALLEL_WINDOW_MS);
  return parallel ? "parallel-writers" : "unclear";
}

interface AgentMeta {
  toolUseId: string;
  toolCalls: number;
  model: string | null;
  finished: boolean;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
}

function readAgents(dir: string): Map<string, AgentMeta> {
  const map = new Map<string, AgentMeta>();
  if (!existsSync(dir)) return map;
  for (const f of readdirSync(dir)) {
    if (!f.endsWith(".meta.json")) continue;
    try {
      const meta = JSON.parse(readFileSync(join(dir, f), "utf8"));
      if (!meta.toolUseId) continue;
      const lines = readLines(join(dir, f.replace(".meta.json", ".jsonl")));
      let toolCalls = 0;
      let inTok = 0;
      let outTok = 0;
      let cacheTok = 0;
      for (const l of lines) {
        if (l.type === "assistant" && Array.isArray(l.message?.content)) {
          toolCalls += l.message.content.filter((b: Json) => b?.type === "tool_use").length;
          const u = l.message.usage ?? {};
          inTok += Number(u.input_tokens ?? 0);
          outTok += Number(u.output_tokens ?? 0);
          cacheTok += Number(u.cache_read_input_tokens ?? 0);
        }
      }
      map.set(String(meta.toolUseId), {
        toolUseId: String(meta.toolUseId),
        toolCalls,
        model: meta.pickedEffortModel ?? null,
        finished: Boolean(meta.finished),
        inputTokens: inTok,
        outputTokens: outTok,
        cacheReadTokens: cacheTok,
      });
    } catch {
      /* skip unreadable subagent */
    }
  }
  return map;
}

function parseSession(file: string, dir: string, id: string): SessionTrace {
  const lines = readLines(file);
  const agents = readAgents(join(dir, id, "subagents"));

  const events: TraceEvent[] = [];
  const byToolUse = new Map<string, TraceEvent>();
  const startMs = new Map<string, number>();
  const models = new Set<string>();
  const branches = new Set<string>();
  let title = "";
  let turn = 0;
  let toolCalls = 0;
  let input = 0;
  let output = 0;
  let cacheRead = 0;
  let first = "";
  let last = "";

  for (const o of lines) {
    const ts = typeof o.timestamp === "string" ? o.timestamp : "";
    if (ts) {
      if (!first) first = ts;
      last = ts;
    }
    if (typeof o.gitBranch === "string" && o.gitBranch && o.gitBranch !== "HEAD") branches.add(o.gitBranch);
    if (o.type === "ai-title" && o.aiTitle) title = String(o.aiTitle);

    const prompt = humanPrompt(o);
    if (prompt !== null) {
      turn += 1;
      events.push({ kind: "prompt", turn, time: ts, name: "user", summary: clip(prompt, TEXT_LIMIT), result: null, isError: false, durationMs: null, agent: null });
      continue;
    }

    if (o.type === "assistant" && !o.isSidechain) {
      const m = o.message ?? {};
      if (m.model) models.add(String(m.model));
      const u = m.usage ?? {};
      input += Number(u.input_tokens ?? 0);
      output += Number(u.output_tokens ?? 0);
      cacheRead += Number(u.cache_read_input_tokens ?? 0);
      for (const b of Array.isArray(m.content) ? m.content : []) {
        if (b?.type === "text" && String(b.text ?? "").trim()) {
          events.push({ kind: "text", turn, time: ts, name: "assistant", summary: clip(String(b.text).trim(), TEXT_LIMIT), result: null, isError: false, durationMs: null, agent: null });
        } else if (b?.type === "tool_use") {
          toolCalls += 1;
          const name = String(b.name ?? "?");
          const inp: Json = b.input ?? {};
          const isAgent = AGENT_TOOLS.has(name);
          const meta = isAgent ? agents.get(String(b.id)) : undefined;
          const ev: TraceEvent = {
            kind: isAgent ? "agent" : "tool",
            turn,
            time: ts,
            name: isAgent ? String(inp.subagent_type ?? "general-purpose") : name,
            summary: isAgent ? clip(String(inp.description ?? inp.prompt ?? ""), 240) : summarizeInput(name, inp),
            result: null,
            isError: false,
            durationMs: null,
            agent: isAgent
              ? {
                  description: String(inp.description ?? ""),
                  toolCalls: meta?.toolCalls ?? 0,
                  model: meta?.model ?? null,
                  finished: meta?.finished ?? false,
                  inputTokens: meta?.inputTokens ?? 0,
                  outputTokens: meta?.outputTokens ?? 0,
                  cacheReadTokens: meta?.cacheReadTokens ?? 0,
                  reason: "unclear",
                }
              : null,
          };
          events.push(ev);
          byToolUse.set(String(b.id), ev);
          if (ts) startMs.set(String(b.id), Date.parse(ts));
        }
      }
    } else if (o.type === "user" && Array.isArray(o.message?.content)) {
      for (const b of o.message.content) {
        if (b?.type !== "tool_result") continue;
        const ev = byToolUse.get(String(b.tool_use_id));
        if (!ev) continue;
        ev.result = clip(textOf(b.content).trim(), RESULT_LIMIT);
        ev.isError = Boolean(b.is_error);
        const t0 = startMs.get(String(b.tool_use_id));
        if (t0 && o.timestamp) ev.durationMs = Math.max(0, Date.parse(o.timestamp) - t0);
      }
    }
  }

  for (const e of events) if (e.agent) e.agent.reason = classifyReason(e, events);

  const summary: SessionSummary = {
    id,
    title: title || events.find((e) => e.kind === "prompt")?.summary.slice(0, 80) || id.slice(0, 8),
    startedAt: first,
    endedAt: last,
    turns: turn,
    toolCalls,
    subagents: agents.size,
    models: [...models],
    inputTokens: input,
    outputTokens: output,
    cacheReadTokens: cacheRead,
    delegations: events.filter((e) => e.kind === "agent").length,
    mtimeMs: statSync(file).mtimeMs,
    branches: [...branches],
  };
  return { summary, events };
}


// ---------- past sessions ----------

const parsed = new Map<string, { key: string; trace: SessionTrace }>();
/** Lets the main process serve other requests (terminal data, IPC) between two transcripts: parsing 180 sessions in one go froze the app for seconds. */
const yieldToLoop = () => new Promise<void>((r) => setImmediate(r));
const inflight = new Map<string, Promise<unknown>>();
/** One run at a time per key: the renderer polls, and a slow first pass must not be started twice. */
function once<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const cur = inflight.get(key) as Promise<T> | undefined;
  if (cur) return cur;
  const p = fn().finally(() => inflight.delete(key));
  inflight.set(key, p);
  return p;
}

/** Parsed again only when the transcript or its subagents folder changed. */
function loadParsed(root: string, id: string): SessionTrace | null {
  const dir = projectDir(root);
  const file = join(dir, `${id}.jsonl`);
  let st;
  try {
    st = statSync(file);
  } catch {
    return null;
  }
  const sub = join(dir, id, "subagents");
  const key = `${st.mtimeMs}:${st.size}:${existsSync(sub) ? statSync(sub).mtimeMs : 0}`;
  const hit = parsed.get(file);
  if (hit && hit.key === key) return hit.trace;
  const trace = parseSession(file, dir, id);
  parsed.set(file, { key, trace });
  return trace;
}

/** Every parsed session of the repo (cached): what the session list and the catalog are built from. Yields between transcripts. */
export async function allTraces(root: string): Promise<SessionTrace[]> {
  const dir = projectDir(root);
  if (!existsSync(dir)) return [];
  const out: SessionTrace[] = [];
  for (const f of readdirSync(dir)) {
    const id = f.endsWith(".jsonl") ? f.slice(0, -6) : "";
    if (!SESSION_ID.test(id)) continue;
    const t = loadParsed(root, id);
    if (t) out.push(t);
    await yieldToLoop();
  }
  return out;
}

export function listSessions(root: string): Promise<SessionsResult> {
  return once(`list:${root}`, async (): Promise<SessionsResult> => {
    if (!existsSync(projectDir(root))) return { ok: false, error: tr("Todavía no hay sesiones de Claude Code para este repo.") };
    const sessions: SessionSummary[] = [];
    for (const t of await allTraces(root)) if (t.summary.turns > 0 || t.summary.toolCalls > 0) sessions.push(t.summary);
    sessions.sort((a, b) => b.mtimeMs - a.mtimeMs);
    return { ok: true, sessions };
  });
}

export function loadTrace(root: string, id: string): TraceResult {
  if (!SESSION_ID.test(id)) return { ok: false, error: tr("Id de sesión inválido") };
  const trace = loadParsed(root, id);
  return trace ? { ok: true, trace } : { ok: false, error: tr("Sesión no encontrada") };
}

// ---------- live ----------



const agentCache = new Map<string, { mtimeMs: number; size: number; lang: string; agent: LiveAgent }>();
const titleCache = new Map<string, { mtimeMs: number; title: string; branch: string; cwd: string }>();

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

/** One step in plain words, for the "now" line and the history. */
function humanStep(name: string, input: Json): string {
  switch (name) {
    case "Read":
      return tr("Leyendo {v}", { v: tail(input.file_path) });
    case "Edit":
    case "MultiEdit":
    case "Write":
      return tr("Editando {v}", { v: tail(input.file_path) });
    case "Bash":
      return commandLabel(String(input.command ?? ""), input.description);
    case "Grep":
      return tr("Buscando \"{v}\"", { v: clip(String(input.pattern ?? ""), 40) });
    case "Glob":
      return tr("Buscando archivos {v}", { v: clip(String(input.pattern ?? ""), 40) });
    case "Agent":
    case "Task":
      return tr("Delegando a {v}", { v: input.subagent_type ?? tr("otro agente") });
    case "SubagentHandback":
      return tr("Entregó su informe");
    case "TodoWrite":
      return tr("Actualizando su lista de pasos");
    default:
      return name;
  }
}

function readAgent(dir: string, metaFile: string): LiveAgent | null {
  const base = metaFile.replace(/\.meta\.json$/, "");
  const jsonl = join(dir, `${base}.jsonl`);
  let st;
  try {
    st = statSync(jsonl);
  } catch {
    return null;
  }
  const cached = agentCache.get(jsonl);
  const metaPath = join(dir, metaFile);
  let metaMtime = 0;
  try {
    metaMtime = statSync(metaPath).mtimeMs;
  } catch {
    return null;
  }
  const stamp = Math.max(st.mtimeMs, metaMtime);
  if (cached && cached.mtimeMs === stamp && cached.size === st.size && cached.lang === getLang()) return cached.agent;

  let meta: Json;
  try {
    meta = JSON.parse(readFileSync(metaPath, "utf8"));
  } catch {
    return null;
  }
  const lines = readLines(jsonl);
  let toolCalls = 0;
  let input = 0;
  let output = 0;
  let first = 0;
  let last = 0;
  let current = "";
  let lastStep = "";
  let brief = "";
  const procs = new Map<string, LiveProcess>();
  const recent: { time: number; label: string }[] = [];
  for (const l of lines) {
    const t = typeof l.timestamp === "string" ? Date.parse(l.timestamp) : NaN;
    if (Number.isFinite(t)) {
      if (!first) first = t;
      last = t;
    }
    if (!brief && l.type === "user" && typeof l.message?.content === "string") brief = l.message.content.slice(0, 2000);
    if (l.type === "user" && Array.isArray(l.message?.content)) {
      for (const b of l.message.content) {
        if (b?.type !== "tool_result") continue;
        const p = procs.get(String(b.tool_use_id));
        if (!p) continue;
        p.status = b.is_error ? "error" : "done";
        p.endedAt = Number.isFinite(t) ? t : null;
        p.output = clip(textOf(b.content).trim(), 6000);
      }
    }
    if (l.type === "assistant" && Array.isArray(l.message?.content)) {
      const u = l.message.usage ?? {};
      input += Number(u.input_tokens ?? 0);
      output += Number(u.output_tokens ?? 0);
      for (const b of l.message.content) {
        if (b?.type === "tool_use") {
          toolCalls += 1;
          const name = String(b.name ?? "");
          const inp: Json = b.input ?? {};
          current = `${name}${summarizeInput(name, inp) ? `: ${summarizeInput(name, inp)}` : ""}`;
          const label = humanStep(name, inp);
          lastStep = label;
          recent.push({ time: Number.isFinite(t) ? t : 0, label });
          if (name === "Bash") {
            procs.set(String(b.id), { id: String(b.id), label, command: clip(String(inp.command ?? ""), 600), status: "running", background: Boolean(inp.run_in_background), startedAt: Number.isFinite(t) ? t : 0, endedAt: null, output: "" });
          }
        } else if (b?.type === "text" && String(b.text ?? "").trim()) {
          current = String(b.text).trim();
          lastStep = clip(current.replace(/\s+/g, " "), 120);
        }
      }
    }
  }
  const lastActivityMs = Math.max(last, st.mtimeMs);
  const finished = Boolean(meta.finished);
  const status: LiveStatus = finished ? "done" : Date.now() - lastActivityMs < RUNNING_MS ? "running" : "stalled";
  const description = String(meta.description ?? "");
  const agent: LiveAgent = {
    id: base.replace(/^agent-/, ""),
    agentType: String(meta.agentType ?? "agent"),
    description,
    model: meta.pickedEffortModel ?? meta.model ?? null,
    background: meta.requestShape === "background",
    status,
    startedAt: first || st.birthtimeMs || st.mtimeMs,
    lastActivityMs,
    toolCalls,
    inputTokens: input,
    outputTokens: output,
    action: current ? clip(lastStep, 120) : "",
    processes: [...procs.values()].slice(-8),
    recent: recent.slice(-12),
    brief: clip(brief, 1500),
  };
  agentCache.set(jsonl, { mtimeMs: stamp, size: st.size, lang: getLang(), agent });
  return agent;
}

function sessionInfo(file: string, mtimeMs: number): { title: string; branch: string; cwd: string } {
  const cached = titleCache.get(file);
  if (cached && cached.mtimeMs === mtimeMs) return cached;
  let title = "";
  let branch = "";
  let cwd = "";
  try {
    const raw = readFileSync(file, "utf8");
    const t = raw.lastIndexOf('"type":"ai-title"');
    if (t >= 0) {
      const lineStart = raw.lastIndexOf("\n", t) + 1;
      const lineEnd = raw.indexOf("\n", t);
      try {
        title = String(JSON.parse(raw.slice(lineStart, lineEnd < 0 ? undefined : lineEnd)).aiTitle ?? "");
      } catch {
        /* partial line while it is being written */
      }
    }
    const b = raw.lastIndexOf('"gitBranch":"');
    if (b >= 0) branch = /^"gitBranch":"([^"]*)"/.exec(raw.slice(b, b + 200))?.[1] ?? "";
    const c = raw.lastIndexOf('"cwd":"');
    if (c >= 0) cwd = /^"cwd":"([^"]*)"/.exec(raw.slice(c, c + 400))?.[1] ?? "";
  } catch {
    /* unreadable: no title */
  }
  const info = { mtimeMs, title, branch, cwd };
  titleCache.set(file, info);
  return info;
}

export function liveTasks(root: string): LiveResult {
  const dir = projectDir(root);
  const now = Date.now();
  if (!existsSync(dir)) return { ok: true, sessions: [], now };
  const sessions: LiveSession[] = [];
  for (const f of readdirSync(dir)) {
    if (!f.endsWith(".jsonl")) continue;
    const id = f.slice(0, -".jsonl".length);
    if (!SESSION_ID.test(id)) continue;
    const file = join(dir, f);
    let mtimeMs: number;
    try {
      mtimeMs = statSync(file).mtimeMs;
    } catch {
      continue;
    }
    const subDir = join(dir, id, "subagents");
    const agents: LiveAgent[] = [];
    if (existsSync(subDir)) {
      for (const m of readdirSync(subDir)) {
        if (!m.endsWith(".meta.json")) continue;
        // Cheap filter first: old agents of old sessions are never read.
        let agentMtime = 0;
        try {
          agentMtime = statSync(join(subDir, m.replace(/\.meta\.json$/, ".jsonl"))).mtimeMs;
        } catch {
          continue;
        }
        if (now - Math.max(agentMtime, mtimeMs) > SHOW_WINDOW_MS) continue;
        const a = readAgent(subDir, m);
        if (a && now - a.lastActivityMs <= SHOW_WINDOW_MS) agents.push(a);
      }
    }
    const lastActivityMs = Math.max(mtimeMs, ...agents.map((a) => a.lastActivityMs));
    if (now - lastActivityMs > SHOW_WINDOW_MS) continue;
    const info = sessionInfo(file, mtimeMs);
    agents.sort((a, b) => Number(b.status === "running") - Number(a.status === "running") || b.startedAt - a.startedAt);
    sessions.push({ id, title: info.title || id.slice(0, 8), branch: info.branch, cwd: info.cwd, lastActivityMs, agents });
  }
  sessions.sort((a, b) => b.lastActivityMs - a.lastActivityMs);
  return { ok: true, sessions, now };
}

// ---------- stopping a session ----------

const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
/** The executable itself is `claude` (not a grep, an editor or a script that merely mentions it). */
const isClaudeCli = (args: string) => /(^|\/)claude$/.test(args.trim().split(/\s+/)[0] ?? "");

const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };

/**
 * Claude Code cannot stop one subagent on its own, so "stop" means interrupting the whole Claude session that launched
 * them: SIGINT (what Ctrl+C does), then SIGTERM if it is still there a few seconds later. The process is found by the
 * session id on its command line (the terminals of this app always start `claude` with --session-id/--resume); when the
 * id is not there, by being the only `claude` of this user working in the session's folder. Anything ambiguous is refused:
 * killing the wrong process is worse than not stopping.
 */
export async function stopSession(sessionId: string, cwd: string): Promise<LiveStopResult> {
  if (!UUID.test(sessionId)) return { ok: false, message: tr("Identificador de sesión inválido."), pids: [] };
  const { execFile } = await import("node:child_process");
  const list: string = await new Promise((resolve) => execFile("ps", ["-u", String(process.getuid?.() ?? ""), "-o", "pid=,args="], { encoding: "utf8", maxBuffer: 8 * 1024 * 1024 }, (e, out) => resolve(e ? "" : String(out))));
  const procs = list.split("\n").map((l) => /^\s*(\d+)\s+(.*)$/.exec(l)).filter((m): m is RegExpExecArray => !!m).map((m) => ({ pid: Number(m[1]), args: m[2] })).filter((p) => p.pid !== process.pid);
  let found = procs.filter((p) => p.args.includes(sessionId) && isClaudeCli(p.args));
  if (found.length === 0 && cwd && existsSync("/proc/self")) {
    const sameDir = procs.filter((p) => isClaudeCli(p.args) && !/\s-p(\s|$)|--print/.test(p.args)).filter((p) => { try { return readlinkSync(`/proc/${p.pid}/cwd`) === cwd; } catch { return false; } });
    if (sameDir.length === 1) found = sameDir;
    else if (sameDir.length > 1) return { ok: false, message: tr("Hay {n} sesiones de Claude en esa carpeta y no puedo saber cuál es: detenela desde su terminal.", { n: sameDir.length }), pids: [] };
  }
  if (found.length === 0) return { ok: false, message: tr("No encontré el proceso de esa sesión (puede haber terminado, o correr en otra máquina)."), pids: [] };
  if (found.length > 1) return { ok: false, message: tr("Encontré {n} procesos que coinciden con la sesión; no detengo ninguno para no equivocarme.", { n: found.length }), pids: found.map((p) => p.pid) };
  const pid = found[0].pid;
  try {
    process.kill(pid, "SIGINT");
  } catch (e) {
    return { ok: false, message: tr("No se pudo interrumpir el proceso {pid}: {v}.", { pid, v: e instanceof Error ? e.message : tr("error") }), pids: [pid] };
  }
  setTimeout(() => { if (alive(pid)) { try { process.kill(pid, "SIGTERM"); } catch { /* already gone */ } } }, 5_000);
  return { ok: true, message: tr("Sesión interrumpida."), pids: [pid] };
}
