// WorkflowLifecycleManager: reads each watched project, keeps one consolidated record per loop in SQLite and says when
// a person should be told. It never runs a model, never writes in a project and tells each thing once.
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { analyzeSession, loopSessions, wallMs, type SessionAnalysis } from "./analyze.ts";
import { evaluate, latestTests, parseResult, planProgress, type NativeSignal, type ResultClaim, type WorkflowState } from "./state.ts";

export type NotifyKind = "completion" | "error" | "intervention";
export interface LifecyclePrefs { desktop: boolean; sound: boolean; completion: boolean; error: boolean; intervention: boolean }
export const DEFAULT_PREFS: LifecyclePrefs = { desktop: true, sound: false, completion: true, error: true, intervention: true };

export interface Workflow {
  key: string; root: string; project: string; sessionId: string; runId: string | null;
  state: WorkflowState; label: string; missing: string[];
  provider: string; model: string | null; requirement: string;
  startedAt: number; lastAt: number; durationMs: number; agentMs: number; agentWallMs: number;
  agentsUsed: number; delegations: number; toolCalls: number; tokens: number;
  requirementsPassed: number | null; requirementsTotal: number; tasksDone: number; tasksTotal: number;
  testsExecuted: number; testsPassed: number; corrections: number; interventions: number;
  files: string[]; pendingIssues: string[]; summary: string;
  agents: { type: string; description: string; status: string; activeMs: number; tokens: number }[];
}

export interface Notice { key: string; kind: NotifyKind; title: string; body: string; root: string; workflow: string }

const KIND: Partial<Record<WorkflowState, NotifyKind>> = {
  COMPLETED: "completion", COMPLETED_WITH_WARNINGS: "completion", FAILED: "error", INTERRUPTED: "error",
  PAUSED_USAGE_LIMIT: "intervention", WAITING_PERMISSION: "intervention", WAITING_USER: "intervention",
};
const TITLE: Partial<Record<WorkflowState, string>> = {
  COMPLETED: "Proyecto completado", COMPLETED_WITH_WARNINGS: "Proyecto terminado con advertencias", FAILED: "La ejecución falló", INTERRUPTED: "Ejecución interrumpida",
  PAUSED_USAGE_LIMIT: "Límite del plan alcanzado", WAITING_PERMISSION: "Hay un permiso esperando", WAITING_USER: "Claude espera tu intervención",
};
/** A state that only counts once it has been seen twice: between two steps a loop can look idle for a moment. */
const SETTLING = new Set<WorkflowState>(["WAITING_USER", "COMPLETED", "COMPLETED_WITH_WARNINGS", "FAILED", "INTERRUPTED"]);

export const duration = (ms: number) => {
  const s = Math.round(ms / 1000);
  return s < 60 ? `${s} s` : `${Math.floor(s / 60)} min ${s % 60} s`;
};

const IGNORED = new Set([".git", ".claude", ".mateide", "__pycache__", "node_modules", "data"]);
/** Files of the project written while the loop was running. */
export function changedFiles(root: string, from: number, to: number): string[] {
  const out: string[] = [];
  const walk = (dir: string, prefix: string) => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      if (IGNORED.has(e.name) || out.length >= 500) continue;
      if (e.isDirectory()) walk(join(dir, e.name), `${prefix}${e.name}/`);
      else if (e.isFile()) {
        const at = statSync(join(dir, e.name)).mtimeMs;
        if (at >= from - 1000 && at <= to + 60_000) out.push(`${prefix}${e.name}`);
      }
    }
  };
  try {
    walk(root, "");
  } catch {
    /* the folder is gone */
  }
  return out.sort();
}

const read = (file: string): string => {
  try {
    return readFileSync(file, "utf8");
  } catch {
    return "";
  }
};

/** What the hook recorded for a session. */
export function nativeSignal(root: string, sessionId: string): (NativeSignal & { runId: string | null; updatedAt: number; savedPlan: string }) | null {
  const file = join(root, ".mateide", "native", "state.sqlite");
  if (!existsSync(file)) return null;
  let db: DatabaseSync | null = null;
  try {
    db = new DatabaseSync(file, { readOnly: true });
    let r = db.prepare("SELECT * FROM runs WHERE session_id = ? ORDER BY id DESC LIMIT 1").get(sessionId) as Record<string, unknown> | undefined;
    if (!r) {
      // A session whose run was resumed elsewhere is still linked to it.
      try {
        r = db.prepare("SELECT r.* FROM runs r JOIN run_sessions s ON s.run_key = r.run_key WHERE s.session_id = ? ORDER BY r.id DESC LIMIT 1").get(sessionId) as Record<string, unknown> | undefined;
      } catch {
        /* a database from an earlier hook has no links */
      }
    }
    if (!r) return null;
    const str = (v: unknown) => (typeof v === "string" && v ? v : null);
    const runId = str(r.run_key);
    // The run's own plan, or the copy the hook saved. Never the folder's shared plan.md: it may be another session's.
    const own = runId && /^[\w-]{1,80}$/.test(runId) ? read(join(root, ".mateide", "runs", runId, "plan.md")) : "";
    return { status: String(r.status), reason: str(r.reason), waiting: str(r.waiting) as NativeSignal["waiting"], savedPlan: own || String(r.plan ?? ""), runId, updatedAt: Date.parse(String(r.updated_at)) || 0 };
  } catch {
    return null;
  } finally {
    db?.close();
  }
}

function resultOf(root: string, runId: string | null): ResultClaim | null {
  if (!runId || !/^[\w-]{1,80}$/.test(runId)) return null;
  try {
    return parseResult(JSON.parse(read(join(root, ".mateide", "runs", runId, "result.json"))));
  } catch {
    return null;
  }
}

export function describe(root: string, a: SessionAnalysis, now: number): Workflow {
  const native = nativeSignal(root, a.sessionId);
  // plan.md of the folder is only read where no hook ever recorded runs.
  const shared = existsSync(join(root, ".mateide", "native", "state.sqlite")) ? "" : read(join(root, ".mateide", "native", "plan.md"));
  const plan = planProgress(native?.savedPlan ?? shared);
  const result = resultOf(root, native?.runId ?? null);
  const e = evaluate(a, plan, native, result, now);
  const tests = latestTests(a);
  const spans = a.agents.flatMap((x) => x.spans);
  // A correction is a writer launched after a review had answered.
  const firstReview = Math.min(...a.agents.filter((x) => /review/.test(x.type) && x.spans.length).map((x) => x.spans[0][1]), Infinity);
  const asked = [...a.commands].reverse().find((c) => c.name === "mate-start" && c.args) ?? a.commands[0];
  return {
    key: a.sessionId, root, project: basename(root), sessionId: a.sessionId, runId: native?.runId ?? null,
    state: e.state, label: e.label, missing: e.validation?.missing ?? [],
    provider: "Claude Code CLI", model: a.model, requirement: asked?.args.slice(0, 4000) ?? "",
    startedAt: a.startedAt, lastAt: a.lastAt, durationMs: Math.max(0, a.lastAt - a.startedAt),
    agentMs: a.agents.reduce((n, x) => n + x.activeMs, 0), agentWallMs: wallMs(spans),
    agentsUsed: new Set(a.agents.map((x) => x.type)).size, delegations: a.agents.length, toolCalls: a.toolCalls.length,
    tokens: a.total.input + a.total.output + a.total.cacheRead + a.total.cacheWrite,
    requirementsPassed: result?.requirementsPassed ?? null, requirementsTotal: result?.requirementsTotal ?? plan.requirements,
    tasksDone: plan.done, tasksTotal: plan.total,
    testsExecuted: tests.reduce((n, t) => n + t.total, 0), testsPassed: tests.reduce((n, t) => n + t.passed, 0),
    corrections: a.agents.filter((x) => !/review|qa|validator|planner|architect/.test(x.type) && x.startedAt > firstReview).length,
    interventions: Math.max(0, a.humanPrompts - 1) + a.denials,
    files: changedFiles(root, a.startedAt, a.lastAt), pendingIssues: result?.pendingIssues ?? [], summary: (result?.summary || a.finalMessage).slice(0, 4000),
    agents: a.agents.map((x) => ({ type: x.type, description: x.description, status: x.status === "open" ? (e.state === "INTERRUPTED" ? "INTERRUPTED" : now - a.lastAt > 15 * 60_000 ? "UNKNOWN" : "RUNNING") : x.status.toUpperCase(), activeMs: x.activeMs, tokens: x.tokens.input + x.tokens.output + x.tokens.cacheRead + x.tokens.cacheWrite })),
  };
}

export interface ManagerOptions {
  /** MateIDE's own database, never inside a project. */
  file: string;
  /** Where Claude Code keeps the transcripts of a project. */
  projectDir: (root: string) => string;
  notify: (notice: Notice) => void;
  now?: () => number;
}

export class WorkflowLifecycleManager {
  private db: DatabaseSync;
  private options: ManagerOptions;
  private now: () => number;
  private born: number;
  private cache = new Map<string, { stamp: string; analysis: SessionAnalysis }>();

  constructor(options: ManagerOptions) {
    this.options = options;
    this.now = options.now ?? Date.now;
    this.born = this.now();
    mkdirSync(dirname(options.file), { recursive: true });
    this.db = new DatabaseSync(options.file);
    this.db.exec(`CREATE TABLE IF NOT EXISTS workflows (key TEXT PRIMARY KEY, root TEXT NOT NULL, state TEXT NOT NULL, data TEXT NOT NULL, updated_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS notified (key TEXT PRIMARY KEY, at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS watched (root TEXT PRIMARY KEY);
      CREATE TABLE IF NOT EXISTS prefs (id INTEGER PRIMARY KEY CHECK (id = 1), data TEXT NOT NULL);`);
  }

  close(): void {
    this.db.close();
  }

  watch(root: string): void {
    this.db.prepare("INSERT OR IGNORE INTO watched (root) VALUES (?)").run(root);
  }

  roots(): string[] {
    return (this.db.prepare("SELECT root FROM watched").all() as { root: string }[]).map((r) => r.root);
  }

  prefs(): LifecyclePrefs {
    const row = this.db.prepare("SELECT data FROM prefs WHERE id = 1").get() as { data: string } | undefined;
    return { ...DEFAULT_PREFS, ...(row ? (JSON.parse(row.data) as Partial<LifecyclePrefs>) : {}) };
  }

  setPrefs(patch: Partial<LifecyclePrefs>): LifecyclePrefs {
    const next = this.prefs();
    for (const k of Object.keys(DEFAULT_PREFS) as (keyof LifecyclePrefs)[]) if (typeof patch?.[k] === "boolean") next[k] = patch[k]!;
    this.db.prepare("INSERT OR REPLACE INTO prefs (id, data) VALUES (1, ?)").run(JSON.stringify(next));
    return next;
  }

  list(root: string): Workflow[] {
    return (this.db.prepare("SELECT data FROM workflows WHERE root = ? ORDER BY updated_at DESC LIMIT 20").all(root) as { data: string }[]).map((r) => JSON.parse(r.data) as Workflow);
  }

  analysis(root: string, sessionId: string): SessionAnalysis | null {
    const dir = this.options.projectDir(root);
    const subDir = join(dir, sessionId, "subagents");
    const files = [join(dir, `${sessionId}.jsonl`), ...(existsSync(subDir) ? readdirSync(subDir).map((f) => join(subDir, f)) : [])];
    const stamp = files.map((p) => (existsSync(p) ? `${statSync(p).mtimeMs}:${statSync(p).size}` : "-")).join("|");
    const hit = this.cache.get(sessionId);
    if (hit?.stamp === stamp) return hit.analysis;
    const analysis = analyzeSession(dir, sessionId);
    if (analysis) this.cache.set(sessionId, { stamp, analysis });
    return analysis;
  }

  /** One pass over every watched project. */
  scan(): Workflow[] {
    const out: Workflow[] = [];
    for (const root of this.roots()) {
      for (const id of loopSessions(this.options.projectDir(root))) {
        const analysis = this.analysis(root, id);
        if (analysis) out.push(this.record(describe(root, analysis, this.now())));
      }
    }
    return out;
  }

  private record(w: Workflow): Workflow {
    const before = this.db.prepare("SELECT state FROM workflows WHERE key = ?").get(w.key) as { state: string } | undefined;
    this.db.prepare("INSERT OR REPLACE INTO workflows (key, root, state, data, updated_at) VALUES (?,?,?,?,?)").run(w.key, w.root, w.state, JSON.stringify(w), w.lastAt);
    const kind = KIND[w.state];
    if (!kind) return w;
    // What had already happened before MateIDE ever saw it is history, not news.
    if (!before && w.lastAt < this.born - 60_000) {
      this.mark(this.noticeKey(w));
      return w;
    }
    if (SETTLING.has(w.state) && before?.state !== w.state) return w;
    if (!this.mark(this.noticeKey(w))) return w;
    const count = `${w.delegations} delegaciones · ${w.toolCalls} herramientas.`;
    const body =
      kind === "completion" ? `${w.project} terminó${w.label.includes("INCOMPLETE") ? ", sin validación suficiente" : ""}. Duración: ${duration(w.durationMs)}. ${count}`
      : `${w.project}: ${w.label}. ${w.tasksDone}/${w.tasksTotal} tareas.`;
    this.send({ key: this.noticeKey(w), kind, title: `MateIDE — ${TITLE[w.state]}`, body, root: w.root, workflow: w.key });
    return w;
  }

  private noticeKey = (w: Workflow) => `${w.key}:${w.state}:${w.tasksDone}/${w.tasksTotal}:${w.delegations}`;

  /** True the first time only. */
  private mark(key: string): boolean {
    return this.db.prepare("INSERT OR IGNORE INTO notified (key, at) VALUES (?,?)").run(key, this.now()).changes === 1;
  }

  /** Also used by the automatic loop, whose states come from its own engine. */
  send(notice: Notice): void {
    const prefs = this.prefs();
    this.mark(notice.key);
    if (prefs.desktop && prefs[notice.kind]) this.options.notify(notice);
  }
}
