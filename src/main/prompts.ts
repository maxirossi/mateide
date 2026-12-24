import { existsSync, readdirSync, statSync } from "node:fs";
import { basename, join, sep } from "node:path";
import type { PromptEntry, PromptHistory, PromptSource, PromptTurn } from "../shared";
import { redact } from "../decisions/redact";
import { clip, projectDir, readLines, textOf } from "./transcript";
import { t as tr } from "../i18n/index.ts";

// The prompts a person typed into Claude Code, newest first, with what each one led to. Read from the local transcripts (read-only, no
// network, nothing stored): Claude Code marks them (`origin.kind === "human"` and `promptSource`); transcripts from before that marker
// fall back to the same rules the trace uses (not a tool result, reminder, notification or meta line).

type Json = Record<string, any>;

export const PROMPT_LIMIT = 500;
const TEXT_LIMIT = 4000;
const RESPONSE_LIMIT = 6000;
const SESSION_ID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const EDIT_TOOLS = new Set(["Edit", "Write", "MultiEdit", "NotebookEdit"]);
const AGENT_TOOLS = new Set(["Agent", "Task"]);

const sourceOf = (o: Json): PromptSource => {
  switch (o.promptSource) {
    case "typed": return "typed";
    case "suggestion_accepted": return "suggestion";
    case "queued": return "queued";
    default: return "other";
  }
};

/**
 * What is kept of a prompt or an answer: terminal escape codes and the wrappers Claude Code adds around pasted text are removed, blank runs
 * collapse, and what looks like a credential or personal data is masked (the organisation never stores those). The transcript stays the
 * source of truth; this is only the cleaned view the history holds.
 */
export function sanitizeText(raw: string): string {
  const cleaned = raw
    .replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, "") // ANSI escapes
    .replace(/\r\n?/g, "\n")
    .replace(/<\/?pasted_content\b[^>]*>/g, "")
    .replace(/[ \t]+$/gm, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  return redact(cleaned);
}

/** A prompt worth keeping says something: ".", "…" or a lone "/" (what people send to just open Claude) carry nothing. */
const hasContent = (text: string): boolean => /[\p{L}\p{N}]/u.test(text);

interface Parsed { text: string; images: number; pastes: number; command: string | null }

/** The person's prompt in this line, or null when the line is not one (tool result, injected reminder, notification, interruption marker…). */
function promptOf(o: Json): Parsed | null {
  if (o.type !== "user" || o.isSidechain || o.isMeta || o.isCompactSummary) return null;
  if (o.origin && typeof o.origin === "object" && o.origin.kind !== "human") return null;
  const content = o.message?.content;
  if (Array.isArray(content) && content.some((b: Json) => b?.type === "tool_result")) return null;
  const raw = textOf(content).trim();
  if (!raw || raw.startsWith("<system-reminder>") || raw.startsWith("<task-notification>") || raw.startsWith("[SYSTEM") || raw.startsWith("[Request interrupted")) return null;
  const images = Array.isArray(content) ? content.filter((b: Json) => b?.type === "image").length : 0;
  const pastes = (raw.match(/<pasted_content\b/g) ?? []).length;
  const cmd = /<command-name>\s*([^<\s]+)\s*<\/command-name>/.exec(raw);
  if (cmd) {
    const args = /<command-args>([\s\S]*?)<\/command-args>/.exec(raw)?.[1]?.trim() ?? "";
    return { text: `${cmd[1]}${args ? ` ${args}` : ""}`, images, pastes, command: cmd[1] };
  }
  if (raw.startsWith("<command-") || raw.startsWith("<local-command-")) return null; // command output echoed back, not typed
  return { text: raw, images, pastes, command: null };
}

const emptyTurn = (): PromptTurn => ({ toolCalls: 0, agents: [], tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, durationMs: null, model: null, effort: null, filesEdited: 0, errors: 0, interrupted: false });

interface Open { respId: string; respText: string; entry: PromptEntry; startMs: number; lastMs: number; msgs: Map<string, PromptTurn["tokens"]>; tools: Set<string>; files: Set<string> }

function close(open: Open | null): void {
  if (!open) return;
  const t = open.entry.turn;
  for (const u of open.msgs.values()) {
    t.tokens.input += u.input;
    t.tokens.output += u.output;
    t.tokens.cacheRead += u.cacheRead;
    t.tokens.cacheWrite += u.cacheWrite;
  }
  t.filesEdited = open.files.size;
  open.entry.response = clip(sanitizeText(open.respText), RESPONSE_LIMIT);
  open.entry.responseLength = sanitizeText(open.respText).length;
  t.durationMs = open.lastMs > open.startMs ? open.lastMs - open.startMs : null;
}

/** Prompts of one transcript, in order, each with a summary of its turn (what ran until the next prompt). Subagent work is not in `turn.tokens`. */
export function parseTranscript(lines: Json[], sessionId: string): PromptEntry[] {
  const out: PromptEntry[] = [];
  let title = "";
  for (const o of lines) if (o.type === "ai-title" && o.aiTitle) title = String(o.aiTitle);
  let open: Open | null = null;
  let n = 0;
  for (const o of lines) {
    const ms = typeof o.timestamp === "string" ? Date.parse(o.timestamp) : NaN;
    const p = promptOf(o);
    if (p) {
      close(open);
      open = null;
      n += 1;
      const text = sanitizeText(p.text);
      // Not the person's own words: an empty greeting, or a prompt the app itself sent through the SDK (e.g. a suggested answer).
      if (!hasContent(text) || (typeof o.entrypoint === "string" && o.entrypoint.startsWith("sdk") && o.promptSource !== "typed")) continue;
      const entry: PromptEntry = {
        id: String(o.uuid ?? `${sessionId}:${n}`),
        promptId: typeof o.promptId === "string" ? o.promptId : null,
        sessionId,
        sessionTitle: title || sessionId.slice(0, 8),
        time: typeof o.timestamp === "string" ? o.timestamp : "",
        text: clip(text, TEXT_LIMIT),
        length: text.length,
        response: "",
        responseLength: 0,
        source: p.command ? "command" : sourceOf(o),
        command: p.command,
        permissionMode: typeof o.permissionMode === "string" ? o.permissionMode : null,
        entrypoint: typeof o.entrypoint === "string" ? o.entrypoint : null,
        version: typeof o.version === "string" ? o.version : null,
        cwd: typeof o.cwd === "string" ? o.cwd : null,
        branch: typeof o.gitBranch === "string" && o.gitBranch && o.gitBranch !== "HEAD" ? o.gitBranch : null,
        index: typeof o.turnPosition?.promptIndex === "number" ? o.turnPosition.promptIndex : n,
        images: p.images,
        pastes: p.pastes,
        turn: emptyTurn(),
      };
      out.push(entry);
      open = { respId: "", respText: "", entry, startMs: Number.isFinite(ms) ? ms : 0, lastMs: Number.isFinite(ms) ? ms : 0, msgs: new Map(), tools: new Set(), files: new Set() };
      continue;
    }
    if (!open) continue;
    if (o.type === "user" && typeof textOf(o.message?.content) === "string" && textOf(o.message?.content).startsWith("[Request interrupted")) open.entry.turn.interrupted = true;
    // The turn ends with the last response or tool result; injected reminders and notifications are not work.
    const worked = o.type === "assistant" || (o.type === "user" && Array.isArray(o.message?.content) && o.message.content.some((b: Json) => b?.type === "tool_result"));
    if (Number.isFinite(ms) && worked && !o.isSidechain) open.lastMs = Math.max(open.lastMs, ms);
    if (o.isSidechain) continue;
    if (o.type === "assistant" && o.message) {
      const m = o.message;
      const t = open.entry.turn;
      if (!t.model && typeof m.model === "string" && m.model !== "<synthetic>") t.model = m.model;
      if (!t.effort && typeof o.effort === "string") t.effort = o.effort;
      if (m.usage) {
        const id = typeof m.id === "string" && m.id ? m.id : `anon-${open.msgs.size}`;
        const u = { input: Number(m.usage.input_tokens ?? 0), output: Number(m.usage.output_tokens ?? 0), cacheRead: Number(m.usage.cache_read_input_tokens ?? 0), cacheWrite: Number(m.usage.cache_creation_input_tokens ?? 0) };
        const prev = open.msgs.get(id);
        if (!prev || u.output >= prev.output) open.msgs.set(id, u); // one response spans several lines; keep the fullest
      }
      // The answer is the closing message: the text of the last response that had any (its blocks come on separate lines).
      const text = textOf(m.content).trim();
      if (text) {
        const id = typeof m.id === "string" && m.id ? m.id : `anon-${o.uuid}`;
        if (id !== open.respId) { open.respId = id; open.respText = text; } else open.respText += `\n\n${text}`;
      }
      for (const b of Array.isArray(m.content) ? m.content : []) {
        if (b?.type !== "tool_use" || open.tools.has(String(b.id))) continue;
        open.tools.add(String(b.id));
        t.toolCalls += 1;
        const name = String(b.name ?? "");
        if (AGENT_TOOLS.has(name)) t.agents.push(String(b.input?.subagent_type ?? "general-purpose"));
        if (EDIT_TOOLS.has(name)) {
          const f = String(b.input?.file_path ?? b.input?.notebook_path ?? "");
          if (f) open.files.add(f);
        }
      }
    } else if (o.type === "user" && Array.isArray(o.message?.content)) {
      for (const b of o.message.content) if (b?.type === "tool_result" && b.is_error) open.entry.turn.errors += 1;
    }
  }
  close(open);
  return out;
}

const cache = new Map<string, { key: string; cwd: string; entries: PromptEntry[] }>();

/** Folder of a worktree relative to the repo, for display: null at the repo root. */
const within = (cwd: string, dir: string) => cwd === dir || cwd.startsWith(dir.endsWith(sep) ? dir : dir + sep);

/**
 * The latest `limit` prompts of the repo and its worktrees, newest first. Files are read newest first and reading stops once no older file
 * can still hold a prompt that belongs in the list; a file is parsed again only when it changed.
 */
export function promptHistory(root: string, worktrees: { path: string }[], limit = PROMPT_LIMIT): PromptHistory {
  const roots = [root, ...worktrees.map((w) => w.path)];
  const files: { file: string; id: string; mtime: number; size: number }[] = [];
  for (const base of roots) {
    const dir = projectDir(base);
    if (!existsSync(dir)) continue;
    for (const f of readdirSync(dir)) {
      if (!f.endsWith(".jsonl")) continue;
      const id = f.slice(0, -".jsonl".length);
      if (!SESSION_ID.test(id)) continue;
      try {
        const st = statSync(join(dir, f));
        files.push({ file: join(dir, f), id, mtime: st.mtimeMs, size: st.size });
      } catch {
        /* vanished while listing */
      }
    }
  }
  if (files.length === 0) return { ok: false, error: tr("No hay transcripts de Claude Code para {root}", { root }) };
  files.sort((a, b) => b.mtime - a.mtime);

  const all: PromptEntry[] = [];
  const seen = new Set<string>();
  let scanned = 0;
  for (const f of files) {
    if (all.length >= limit) {
      all.sort((a, b) => b.time.localeCompare(a.time));
      const cutoff = Date.parse(all[limit - 1].time);
      if (Number.isFinite(cutoff) && f.mtime < cutoff) break; // a file last written before the 500th prompt cannot hold a newer one
    }
    scanned += 1;
    if (seen.has(f.id)) continue; // the same session found under two project folders
    seen.add(f.id);
    const key = `${f.mtime}:${f.size}`;
    let hit = cache.get(f.file);
    if (hit?.key !== key) {
      hit = { key, cwd: "", entries: parseTranscript(readLines(f.file), f.id) };
      cache.set(f.file, hit);
    }
    for (const e of hit.entries) if (!e.cwd || roots.some((r) => within(e.cwd!, r))) all.push(e); // the project folder name is lossy: trust the recorded cwd
  }
  all.sort((a, b) => b.time.localeCompare(a.time));
  const prompts = all.slice(0, limit).map((e) => ({ ...e, worktree: e.cwd && !within(e.cwd, root) ? basename(roots.find((r) => within(e.cwd!, r)) ?? e.cwd) : null }));
  return { ok: true, prompts, scannedSessions: scanned, totalSessions: files.length };
}
