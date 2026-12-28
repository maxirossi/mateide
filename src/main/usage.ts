import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import type { TokenBuckets, UsageAgent, UsageReport, UsageSession } from "../shared";
import { projectDir, readLines } from "./transcript.ts";
import { t as tr } from "../i18n/index.ts";

// Token spend read from Claude Code transcripts. Read-only, local, no network.
// Claude writes one transcript line per content block of a response and every one of them repeats the response's `usage`
// (a 3-block answer = 3 identical lines), so usage is counted once per `message.id`, never once per line.

type Json = Record<string, any>;

const SESSION_ID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

export const emptyBuckets = (): TokenBuckets => ({ input: 0, output: 0, thinking: 0, cacheRead: 0, cacheWrite: 0, messages: 0 });

export function addBuckets(a: TokenBuckets, b: TokenBuckets): void {
  a.input += b.input;
  a.output += b.output;
  a.thinking += b.thinking;
  a.cacheRead += b.cacheRead;
  a.cacheWrite += b.cacheWrite;
  a.messages += b.messages;
}

const num = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) ? v : 0);

function bucketsOf(u: Json): TokenBuckets {
  return {
    input: num(u.input_tokens),
    output: num(u.output_tokens),
    thinking: num(u.output_tokens_details?.thinking_tokens), // already part of output_tokens: shown apart, never added again
    cacheRead: num(u.cache_read_input_tokens),
    cacheWrite: num(u.cache_creation_input_tokens),
    messages: 1,
  };
}

export interface Response { id: string; model: string; time: string; tokens: TokenBuckets }

/** One entry per response. When a response appears on several lines the one with the most output wins (a streamed line can be partial). */
export function responsesOf(lines: Json[], opts: { sidechain: boolean }): Response[] {
  const byId = new Map<string, Response>();
  let anon = 0;
  for (const o of lines) {
    if (o.type !== "assistant" || !o.message?.usage) continue;
    if (!opts.sidechain && o.isSidechain) continue;
    const m = o.message;
    const id = typeof m.id === "string" && m.id ? m.id : `anon-${anon++}`;
    const r: Response = { id, model: typeof m.model === "string" ? m.model : "unknown", time: typeof o.timestamp === "string" ? o.timestamp : "", tokens: bucketsOf(m.usage) };
    const prev = byId.get(id);
    if (!prev || r.tokens.output >= prev.tokens.output) byId.set(id, { ...r, time: prev?.time || r.time });
  }
  return [...byId.values()];
}

function sumBy<K extends string>(rs: Response[], key: (r: Response) => K): Record<K, TokenBuckets> {
  const out = {} as Record<K, TokenBuckets>;
  for (const r of rs) addBuckets((out[key(r)] ??= emptyBuckets()), r.tokens);
  return out;
}

function total(rs: Response[]): TokenBuckets {
  const t = emptyBuckets();
  for (const r of rs) addBuckets(t, r.tokens);
  return t;
}

function agentsOf(dir: string): UsageAgent[] {
  const out: UsageAgent[] = [];
  if (!existsSync(dir)) return out;
  for (const f of readdirSync(dir)) {
    if (!f.endsWith(".meta.json")) continue;
    try {
      const meta = JSON.parse(readFileSync(join(dir, f), "utf8"));
      const rs = responsesOf(readLines(join(dir, f.replace(".meta.json", ".jsonl"))), { sidechain: true });
      out.push({ type: String(meta.agentType ?? "general-purpose"), description: String(meta.description ?? ""), model: meta.pickedEffortModel ?? meta.model ?? null, toolUseId: String(meta.toolUseId ?? ""), tokens: total(rs) });
    } catch {
      /* unreadable subagent */
    }
  }
  return out;
}

function parseSession(file: string, dir: string, id: string): UsageSession {
  const lines = readLines(file);
  const rs = responsesOf(lines, { sidechain: false });
  const branches = new Set<string>();
  let title = "";
  let first = "";
  let last = "";
  let compactions = 0;
  for (const o of lines) {
    if (typeof o.timestamp === "string" && o.timestamp) {
      if (!first) first = o.timestamp;
      last = o.timestamp;
    }
    if (typeof o.gitBranch === "string" && o.gitBranch && o.gitBranch !== "HEAD") branches.add(o.gitBranch);
    if (o.type === "ai-title" && o.aiTitle) title = String(o.aiTitle);
    if (o.isCompactSummary) compactions++;
  }
  return {
    id,
    title: title || id.slice(0, 8),
    startedAt: first,
    endedAt: last,
    branches: [...branches],
    own: total(rs),
    byModel: sumBy(rs, (r) => r.model),
    byDay: sumBy(rs, (r) => (r.time || first).slice(0, 10)),
    agents: agentsOf(join(dir, id, "subagents")),
    compactions,
  };
}

const cache = new Map<string, { key: string; session: UsageSession }>();

/** Spend of every indexed session of the repo, newest first. Parsed again only when the transcript or its subagents changed. */
export function usageReport(root: string): UsageReport {
  const dir = projectDir(root);
  if (!existsSync(dir)) return { ok: false, error: tr("No hay transcripts de Claude Code para {root}", { root }) };
  const sessions: UsageSession[] = [];
  for (const f of readdirSync(dir)) {
    if (!f.endsWith(".jsonl")) continue;
    const id = f.slice(0, -".jsonl".length);
    if (!SESSION_ID.test(id)) continue;
    const file = join(dir, f);
    try {
      const sub = join(dir, id, "subagents");
      const st = statSync(file);
      const key = `${st.mtimeMs}:${st.size}:${existsSync(sub) ? statSync(sub).mtimeMs : 0}`;
      const hit = cache.get(file);
      if (hit?.key === key) {
        sessions.push(hit.session);
        continue;
      }
      const session = parseSession(file, dir, id);
      cache.set(file, { key, session });
      sessions.push(session);
    } catch {
      /* vanished while listing */
    }
  }
  sessions.sort((a, b) => b.endedAt.localeCompare(a.endedAt));
  return { ok: true, sessions };
}
