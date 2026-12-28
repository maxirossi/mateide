// ai.sqlite: history, permissions and usage of autonomous runs. Separate from the notes database, so removing the
// feature is deleting one file. Timestamps are UTC ISO strings.
import { randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, copyFileSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { assertRunTransition, assertTaskTransition } from "./machine.ts";
import { ACTIVE_RUN_STATUSES, type AgentProfile, type EventType, type ProviderId, type RunEvent, type RunInfo, type RunStatus, type RunSummary, type TaskStatus, type TaskView, type UsageTotals } from "./types.ts";

export const SCHEMA_VERSION = 4;
export const nowIso = () => new Date().toISOString();
const ACTIVE = ACTIVE_RUN_STATUSES.map((s) => `'${s}'`).join(",");

const MIGRATIONS: string[] = [
  `
  CREATE TABLE ai_runs (id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, workspace_path TEXT NOT NULL, prompt TEXT NOT NULL, model TEXT NOT NULL,
    params_json TEXT NOT NULL, status TEXT NOT NULL, reason TEXT, created_at TEXT NOT NULL, ended_at TEXT, active_ms INTEGER NOT NULL DEFAULT 0, summary_json TEXT);
  CREATE UNIQUE INDEX ai_runs_one_active ON ai_runs (workspace_id) WHERE status IN (${ACTIVE});
  CREATE TABLE ai_tasks (id TEXT PRIMARY KEY, run_id TEXT NOT NULL REFERENCES ai_runs(id) ON DELETE CASCADE, task_key TEXT NOT NULL, position INTEGER NOT NULL,
    title TEXT NOT NULL, description TEXT NOT NULL, depends_json TEXT NOT NULL, criteria_json TEXT NOT NULL, files_json TEXT NOT NULL,
    status TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, qa_sha TEXT, UNIQUE (run_id, task_key));
  CREATE TABLE ai_task_attempts (id TEXT PRIMARY KEY, task_id TEXT NOT NULL REFERENCES ai_tasks(id) ON DELETE CASCADE, n INTEGER NOT NULL, status TEXT NOT NULL,
    patch_hash TEXT, error_signature TEXT, evidence_json TEXT, feedback TEXT, started_at TEXT NOT NULL, ended_at TEXT);
  CREATE TABLE ai_agent_profiles (id TEXT PRIMARY KEY, definition_json TEXT NOT NULL, updated_at TEXT NOT NULL);
  CREATE TABLE ai_messages (id TEXT PRIMARY KEY, run_id TEXT NOT NULL REFERENCES ai_runs(id) ON DELETE CASCADE, task_id TEXT, agent_id TEXT NOT NULL,
    kind TEXT NOT NULL, content TEXT NOT NULL, created_at TEXT NOT NULL);
  CREATE TABLE ai_tool_executions (id TEXT PRIMARY KEY, run_id TEXT NOT NULL REFERENCES ai_runs(id) ON DELETE CASCADE, task_id TEXT, attempt_id TEXT,
    agent_id TEXT NOT NULL, tool TEXT NOT NULL, args_json TEXT NOT NULL, status TEXT NOT NULL, result_json TEXT, started_at TEXT NOT NULL, ended_at TEXT);
  CREATE TABLE ai_permissions (id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, agent_id TEXT NOT NULL, capability TEXT NOT NULL, resource_scope TEXT NOT NULL,
    decision TEXT NOT NULL CHECK (decision IN ('allow','deny')), persistence_scope TEXT NOT NULL CHECK (persistence_scope IN ('once','run','workspace')),
    run_id TEXT, created_at TEXT NOT NULL, expires_at TEXT, revoked_at TEXT, consumed_at TEXT);
  CREATE INDEX ai_permissions_lookup ON ai_permissions (workspace_id, agent_id, capability);
  CREATE TABLE ai_permission_events (id TEXT PRIMARY KEY, permission_id TEXT, run_id TEXT, workspace_id TEXT NOT NULL, agent_id TEXT NOT NULL,
    capability TEXT NOT NULL, event TEXT NOT NULL, detail TEXT NOT NULL, at TEXT NOT NULL);
  CREATE TABLE ai_usage (request_id TEXT PRIMARY KEY, run_id TEXT NOT NULL REFERENCES ai_runs(id) ON DELETE CASCADE, task_id TEXT, agent_id TEXT NOT NULL,
    model TEXT NOT NULL, workspace_id TEXT NOT NULL, status TEXT NOT NULL, at TEXT NOT NULL,
    input_tokens INTEGER, output_tokens INTEGER, estimated_input INTEGER NOT NULL, estimated_output INTEGER NOT NULL,
    prompt_eval_ms INTEGER, eval_ms INTEGER, load_ms INTEGER, total_ms INTEGER, ttft_ms INTEGER);
  CREATE TABLE ai_run_events (seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE, run_id TEXT NOT NULL REFERENCES ai_runs(id) ON DELETE CASCADE,
    type TEXT NOT NULL, task_id TEXT, agent_id TEXT, attempt_id TEXT, at TEXT NOT NULL, data_json TEXT NOT NULL);
  CREATE TABLE ai_artifacts (run_id TEXT NOT NULL REFERENCES ai_runs(id) ON DELETE CASCADE, task_id TEXT, path TEXT NOT NULL, sha256 TEXT NOT NULL,
    bytes INTEGER NOT NULL, updated_at TEXT NOT NULL, PRIMARY KEY (run_id, path));
  `,
  `
  CREATE TABLE ai_contracts (run_id TEXT PRIMARY KEY REFERENCES ai_runs(id) ON DELETE CASCADE, contract_json TEXT NOT NULL, created_at TEXT NOT NULL);
  CREATE TRIGGER ai_contracts_immutable BEFORE UPDATE ON ai_contracts BEGIN SELECT RAISE(ABORT, 'the requirement contract is immutable'); END;
  CREATE TABLE ai_progress (seq INTEGER PRIMARY KEY AUTOINCREMENT, run_id TEXT NOT NULL REFERENCES ai_runs(id) ON DELETE CASCADE, at TEXT NOT NULL, data_json TEXT NOT NULL);
  `,
  `
  CREATE TABLE ai_memory (id INTEGER PRIMARY KEY AUTOINCREMENT, run_id TEXT NOT NULL REFERENCES ai_runs(id) ON DELETE CASCADE, workspace_id TEXT NOT NULL,
    fingerprint TEXT NOT NULL, category TEXT NOT NULL, context TEXT NOT NULL, agent_id TEXT NOT NULL, strategy TEXT NOT NULL, outcome TEXT NOT NULL,
    resolved INTEGER NOT NULL, change_sha TEXT, attempt INTEGER NOT NULL, requirements_json TEXT NOT NULL, evidence TEXT NOT NULL, at TEXT NOT NULL);
  CREATE INDEX ai_memory_lookup ON ai_memory (workspace_id, fingerprint);
  CREATE TABLE ai_checkpoints (seq INTEGER PRIMARY KEY AUTOINCREMENT, run_id TEXT NOT NULL REFERENCES ai_runs(id) ON DELETE CASCADE, at TEXT NOT NULL,
    reason TEXT NOT NULL, score_json TEXT NOT NULL, files_json TEXT NOT NULL);
  `,
  `
  ALTER TABLE ai_usage ADD COLUMN provider TEXT NOT NULL DEFAULT 'ollama';
  ALTER TABLE ai_usage ADD COLUMN cache_read_tokens INTEGER;
  ALTER TABLE ai_usage ADD COLUMN cache_creation_tokens INTEGER;
  ALTER TABLE ai_usage ADD COLUMN cost_usd REAL;
  ALTER TABLE ai_usage ADD COLUMN turns INTEGER;
  ALTER TABLE ai_usage ADD COLUMN session_id TEXT;
  ALTER TABLE ai_usage ADD COLUMN tool_count INTEGER;
  `,
];

export interface RunRow extends RunInfo { workspaceId: string; paramsJson: string; activeMs: number }
export interface TaskRow extends TaskView { qaSha: string | null }
export interface AttemptRow { id: string; n: number; status: string; patchHash: string | null; errorSignature: string | null; feedback: string | null }
export interface UsageRecord {
  requestId: string; runId: string; taskId: string | null; agentId: string; model: string; workspaceId: string; status: "ok" | "failed" | "cancelled";
  inputTokens: number | null; outputTokens: number | null; estimatedInput: number; estimatedOutput: number;
  promptEvalMs: number | null; evalMs: number | null; loadMs: number | null; totalMs: number | null; ttftMs: number | null;
  provider?: string; cacheReadTokens?: number | null; cacheCreationTokens?: number | null; reportedCostUsd?: number | null; turns?: number | null; sessionId?: string | null; toolCalls?: number;
}

export interface MemoryEntry {
  runId: string; workspaceId: string; fingerprint: string; category: string; context: string; agentId: string; strategy: string; outcome: string;
  resolved: boolean; changeSha: string | null; attempt: number; requirements: string[]; evidence: string;
}
export interface Checkpoint { at: string; reason: string; score: number[]; files: Record<string, string> }

type Row = Record<string, SQLInputValue>;
const s = (v: SQLInputValue) => (v === null || v === undefined ? null : String(v));

export class Store {
  db: DatabaseSync;
  constructor(path: string) {
    if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
    this.db = new DatabaseSync(path);
    this.db.exec("PRAGMA foreign_keys = ON; PRAGMA journal_mode = WAL;");
    this.migrate(path);
    if (path !== ":memory:") chmodSync(path, 0o600);
  }

  private migrate(path: string) {
    const current = Number((this.db.prepare("PRAGMA user_version").get() as Row).user_version);
    if (current > SCHEMA_VERSION) throw new Error("ai.sqlite was written by a newer version of MateIDE.");
    if (current > 0 && current < SCHEMA_VERSION && existsSync(path)) copyFileSync(path, `${path}.pre-migration`);
    for (let v = current; v < SCHEMA_VERSION; v++) {
      this.tx(() => {
        this.db.exec(MIGRATIONS[v]);
        this.db.exec(`PRAGMA user_version = ${v + 1}`);
      });
    }
  }

  tx<T>(fn: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const out = fn();
      this.db.exec("COMMIT");
      return out;
    } catch (e) {
      this.db.exec("ROLLBACK");
      throw e;
    }
  }

  private all(sql: string, ...p: SQLInputValue[]): Row[] {
    return this.db.prepare(sql).all(...p) as Row[];
  }
  private one(sql: string, ...p: SQLInputValue[]): Row | undefined {
    return this.db.prepare(sql).get(...p) as Row | undefined;
  }
  run(sql: string, ...p: SQLInputValue[]): number {
    return Number(this.db.prepare(sql).run(...p).changes);
  }

  saveProfiles(profiles: readonly AgentProfile[]) {
    for (const p of profiles) this.run("INSERT INTO ai_agent_profiles (id, definition_json, updated_at) VALUES (?,?,?) ON CONFLICT(id) DO UPDATE SET definition_json = excluded.definition_json, updated_at = excluded.updated_at", p.id, JSON.stringify(p), nowIso());
  }

  // ---- runs

  createRun(r: { id: string; workspaceId: string; workspacePath: string; prompt: string; model: string; paramsJson: string }) {
    this.run("INSERT INTO ai_runs (id, workspace_id, workspace_path, prompt, model, params_json, status, created_at) VALUES (?,?,?,?,?,?,'created',?)", r.id, r.workspaceId, r.workspacePath, r.prompt, r.model, r.paramsJson, nowIso());
  }
  private toRun(r: Row): RunRow {
    return {
      id: String(r.id), workspaceId: String(r.workspace_id), workspacePath: String(r.workspace_path), prompt: String(r.prompt), model: String(r.model), paramsJson: String(r.params_json), provider: (JSON.parse(String(r.params_json)) as { provider?: ProviderId }).provider ?? "ollama",
      status: String(r.status) as RunStatus, reason: s(r.reason), createdAt: String(r.created_at), endedAt: s(r.ended_at), activeMs: Number(r.active_ms),
      summary: r.summary_json ? (JSON.parse(String(r.summary_json)) as RunSummary) : null,
    };
  }
  getRun(id: string): RunRow | null {
    const r = this.one("SELECT * FROM ai_runs WHERE id = ?", id);
    return r ? this.toRun(r) : null;
  }
  listRuns(limit = 50): RunRow[] {
    return this.all("SELECT * FROM ai_runs ORDER BY created_at DESC LIMIT ?", limit).map((r) => this.toRun(r));
  }
  activeRuns(): RunRow[] {
    return this.all(`SELECT * FROM ai_runs WHERE status IN (${ACTIVE})`).map((r) => this.toRun(r));
  }
  setRunStatus(id: string, to: RunStatus, reason: string | null = null) {
    this.tx(() => {
      const from = this.getRun(id)!.status;
      assertRunTransition(from, to);
      const ended = ["completed", "failed", "blocked", "cancelled"].includes(to) ? nowIso() : null;
      this.run("UPDATE ai_runs SET status = ?, reason = ?, ended_at = ? WHERE id = ?", to, reason, ended, id);
    });
  }
  saveRunProgress(id: string, activeMs: number, summary: RunSummary | null) {
    this.run("UPDATE ai_runs SET active_ms = ?, summary_json = COALESCE(?, summary_json) WHERE id = ?", Math.round(activeMs), summary ? JSON.stringify(summary) : null, id);
  }

  // ---- requirement contract and progress

  /** Written once per run; a second write fails. */
  saveContract(runId: string, contract: unknown) {
    this.run("INSERT INTO ai_contracts (run_id, contract_json, created_at) VALUES (?,?,?)", runId, JSON.stringify(contract), nowIso());
  }
  contract<T>(runId: string): T | null {
    const r = this.one("SELECT contract_json FROM ai_contracts WHERE run_id = ?", runId);
    return r ? (JSON.parse(String(r.contract_json)) as T) : null;
  }
  addProgress(runId: string, data: unknown) {
    this.run("INSERT INTO ai_progress (run_id, at, data_json) VALUES (?,?,?)", runId, nowIso(), JSON.stringify(data));
  }
  progress<T>(runId: string): T[] {
    return this.all("SELECT data_json FROM ai_progress WHERE run_id = ? ORDER BY seq", runId).map((r) => JSON.parse(String(r.data_json)) as T);
  }

  // ---- error memory and checkpoints (per project folder; nothing crosses folders)

  remember(m: MemoryEntry) {
    this.run("INSERT INTO ai_memory (run_id, workspace_id, fingerprint, category, context, agent_id, strategy, outcome, resolved, change_sha, attempt, requirements_json, evidence, at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
      m.runId, m.workspaceId, m.fingerprint, m.category, m.context.slice(0, 600), m.agentId, m.strategy, m.outcome, m.resolved ? 1 : 0, m.changeSha, m.attempt, JSON.stringify(m.requirements), m.evidence.slice(0, 600), nowIso());
  }
  recall(workspaceId: string, fingerprint: string): MemoryEntry[] {
    return this.all("SELECT * FROM ai_memory WHERE workspace_id = ? AND fingerprint = ? ORDER BY id", workspaceId, fingerprint).map((r) => ({
      runId: String(r.run_id), workspaceId: String(r.workspace_id), fingerprint: String(r.fingerprint), category: String(r.category), context: String(r.context), agentId: String(r.agent_id),
      strategy: String(r.strategy), outcome: String(r.outcome), resolved: !!Number(r.resolved), changeSha: s(r.change_sha), attempt: Number(r.attempt), requirements: JSON.parse(String(r.requirements_json)) as string[], evidence: String(r.evidence),
    }));
  }
  saveCheckpoint(runId: string, reason: string, score: number[], files: Record<string, string>) {
    this.run("INSERT INTO ai_checkpoints (run_id, at, reason, score_json, files_json) VALUES (?,?,?,?,?)", runId, nowIso(), reason, JSON.stringify(score), JSON.stringify(files));
  }
  checkpoints(runId: string): Checkpoint[] {
    return this.all("SELECT * FROM ai_checkpoints WHERE run_id = ? ORDER BY seq", runId).map((r) => ({ at: String(r.at), reason: String(r.reason), score: JSON.parse(String(r.score_json)) as number[], files: JSON.parse(String(r.files_json)) as Record<string, string> }));
  }

  // ---- tasks and attempts

  addTasks(runId: string, tasks: { key: string; title: string; description: string; dependsOn: string[]; acceptanceCriteria: string[]; expectedFiles: string[] }[]) {
    this.tx(() => {
      const base = Number(this.one("SELECT COUNT(*) AS n FROM ai_tasks WHERE run_id = ?", runId)!.n);
      tasks.forEach((t, i) =>
        this.run("INSERT INTO ai_tasks (id, run_id, task_key, position, title, description, depends_json, criteria_json, files_json, status) VALUES (?,?,?,?,?,?,?,?,?,'pending')",
          randomUUID(), runId, t.key, base + i, t.title, t.description, JSON.stringify(t.dependsOn), JSON.stringify(t.acceptanceCriteria), JSON.stringify(t.expectedFiles)),
      );
    });
  }
  tasks(runId: string): TaskRow[] {
    return this.all("SELECT * FROM ai_tasks WHERE run_id = ? ORDER BY position", runId).map((r) => ({
      id: String(r.id), key: String(r.task_key), title: String(r.title), description: String(r.description),
      dependsOn: JSON.parse(String(r.depends_json)) as string[], acceptanceCriteria: JSON.parse(String(r.criteria_json)) as string[], expectedFiles: JSON.parse(String(r.files_json)) as string[],
      status: String(r.status) as TaskStatus, attempts: Number(r.attempts), qaSha: s(r.qa_sha),
    }));
  }
  setTaskStatus(taskId: string, to: TaskStatus) {
    this.tx(() => {
      const from = String(this.one("SELECT status FROM ai_tasks WHERE id = ?", taskId)!.status) as TaskStatus;
      assertTaskTransition(from, to);
      this.run("UPDATE ai_tasks SET status = ? WHERE id = ?", to, taskId);
    });
  }
  setQaSha(taskId: string, sha: string | null) {
    this.run("UPDATE ai_tasks SET qa_sha = ? WHERE id = ?", sha, taskId);
  }
  startAttempt(taskId: string): { id: string; n: number } {
    return this.tx(() => {
      this.run("UPDATE ai_tasks SET attempts = attempts + 1 WHERE id = ?", taskId);
      const n = Number(this.one("SELECT attempts FROM ai_tasks WHERE id = ?", taskId)!.attempts);
      const id = randomUUID();
      this.run("INSERT INTO ai_task_attempts (id, task_id, n, status, started_at) VALUES (?,?,?,'running',?)", id, taskId, n, nowIso());
      return { id, n };
    });
  }
  endAttempt(id: string, status: "passed" | "failed", d: { patchHash?: string; errorSignature?: string; evidence?: unknown; feedback?: string } = {}) {
    this.run("UPDATE ai_task_attempts SET status = ?, patch_hash = ?, error_signature = ?, evidence_json = ?, feedback = ?, ended_at = ? WHERE id = ?",
      status, d.patchHash ?? null, d.errorSignature ?? null, d.evidence ? JSON.stringify(d.evidence) : null, d.feedback ?? null, nowIso(), id);
  }
  attempts(taskId: string): AttemptRow[] {
    return this.all("SELECT * FROM ai_task_attempts WHERE task_id = ? ORDER BY n, started_at", taskId).map((r) => ({ id: String(r.id), n: Number(r.n), status: String(r.status), patchHash: s(r.patch_hash), errorSignature: s(r.error_signature), feedback: s(r.feedback) }));
  }

  // ---- recovery after the application stopped midway

  recover(): string[] {
    const stale = this.activeRuns().map((r) => r.id);
    for (const id of stale) {
      this.tx(() => {
        this.run("UPDATE ai_runs SET status = 'interrupted' WHERE id = ?", id);
        // Outcome unknown: kept for inspection, never replayed.
        this.run("UPDATE ai_tool_executions SET status = 'unknown', ended_at = ? WHERE run_id = ? AND status = 'started'", nowIso(), id);
        this.run("UPDATE ai_permissions SET revoked_at = ? WHERE run_id = ? AND persistence_scope != 'workspace' AND revoked_at IS NULL", nowIso(), id);
      });
    }
    return stale;
  }
  /** The only state change outside the machine: unfinished tasks of an interrupted run go back to the queue, without charging the lost attempt. */
  requeueInterrupted(runId: string) {
    this.tx(() => {
      const open = "('assigned','running','waiting_permission','awaiting_qa','retrying')";
      this.run(`UPDATE ai_task_attempts SET status = 'failed', ended_at = ? WHERE status = 'running' AND task_id IN (SELECT id FROM ai_tasks WHERE run_id = ?)`, nowIso(), runId);
      this.run(`UPDATE ai_tasks SET status = 'pending', attempts = MAX(attempts - 1, 0) WHERE run_id = ? AND status IN ${open}`, runId);
      this.run("UPDATE ai_tasks SET status = 'pending' WHERE run_id = ? AND status = 'ready'", runId);
    });
  }

  // ---- messages, tools, artifacts, events

  addMessage(runId: string, taskId: string | null, agentId: string, kind: string, content: string) {
    this.run("INSERT INTO ai_messages (id, run_id, task_id, agent_id, kind, content, created_at) VALUES (?,?,?,?,?,?,?)", randomUUID(), runId, taskId, agentId, kind, content.slice(0, 2000), nowIso());
  }
  startTool(t: { runId: string; taskId: string | null; attemptId: string | null; agentId: string; tool: string; args: unknown }): string {
    const id = randomUUID();
    this.run("INSERT INTO ai_tool_executions (id, run_id, task_id, attempt_id, agent_id, tool, args_json, status, started_at) VALUES (?,?,?,?,?,?,?,'started',?)", id, t.runId, t.taskId, t.attemptId, t.agentId, t.tool, JSON.stringify(t.args), nowIso());
    return id;
  }
  endTool(id: string, status: "ok" | "failed" | "denied", result: unknown) {
    this.run("UPDATE ai_tool_executions SET status = ?, result_json = ?, ended_at = ? WHERE id = ?", status, JSON.stringify(result).slice(0, 4000), nowIso(), id);
  }
  toolCount(runId: string): number {
    return Number(this.one("SELECT COUNT(*) AS n FROM ai_tool_executions WHERE run_id = ?", runId)!.n);
  }
  saveArtifact(runId: string, taskId: string | null, path: string, sha: string, bytes: number) {
    this.run("INSERT INTO ai_artifacts (run_id, task_id, path, sha256, bytes, updated_at) VALUES (?,?,?,?,?,?) ON CONFLICT(run_id, path) DO UPDATE SET task_id = excluded.task_id, sha256 = excluded.sha256, bytes = excluded.bytes, updated_at = excluded.updated_at", runId, taskId, path, sha, bytes, nowIso());
  }
  /** Files any run has written in a workspace. */
  workspaceArtifacts(wsId: string): string[] {
    return this.all("SELECT DISTINCT a.path FROM ai_artifacts a JOIN ai_runs r ON r.id = a.run_id WHERE r.workspace_id = ?", wsId).map((r) => String(r.path));
  }
  artifacts(runId: string): string[] {
    return this.all("SELECT path FROM ai_artifacts WHERE run_id = ? ORDER BY path", runId).map((r) => String(r.path));
  }
  addEvent(e: { type: EventType; runId: string; taskId: string | null; agentId: string | null; attemptId: string | null; data: RunEvent["data"] }): RunEvent {
    const eventId = randomUUID();
    const timestamp = nowIso();
    const res = this.db.prepare("INSERT INTO ai_run_events (id, run_id, type, task_id, agent_id, attempt_id, at, data_json) VALUES (?,?,?,?,?,?,?,?)").run(eventId, e.runId, e.type, e.taskId, e.agentId, e.attemptId, timestamp, JSON.stringify(e.data));
    return { ...e, eventId, seq: Number(res.lastInsertRowid), timestamp };
  }
  events(runId: string, limit = 500): RunEvent[] {
    return this.all("SELECT * FROM (SELECT * FROM ai_run_events WHERE run_id = ? ORDER BY seq DESC LIMIT ?) ORDER BY seq", runId, limit).map((r) => ({
      eventId: String(r.id), seq: Number(r.seq), type: String(r.type) as EventType, runId: String(r.run_id), taskId: s(r.task_id), agentId: s(r.agent_id), attemptId: s(r.attempt_id), timestamp: String(r.at), data: JSON.parse(String(r.data_json)) as RunEvent["data"],
    }));
  }

  // ---- usage

  /** One row per model request; recording the same request again changes nothing. */
  addUsage(u: UsageRecord) {
    this.run("INSERT OR IGNORE INTO ai_usage (request_id, run_id, task_id, agent_id, model, workspace_id, status, at, input_tokens, output_tokens, estimated_input, estimated_output, prompt_eval_ms, eval_ms, load_ms, total_ms, ttft_ms, provider, cache_read_tokens, cache_creation_tokens, cost_usd, turns, session_id, tool_count) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
      u.requestId, u.runId, u.taskId, u.agentId, u.model, u.workspaceId, u.status, nowIso(), u.inputTokens, u.outputTokens, u.estimatedInput, u.estimatedOutput, u.promptEvalMs, u.evalMs, u.loadMs, u.totalMs, u.ttftMs,
      u.provider ?? "ollama", u.cacheReadTokens ?? null, u.cacheCreationTokens ?? null, u.reportedCostUsd ?? null, u.turns ?? null, u.sessionId ?? null, u.toolCalls ?? null);
  }
  usage(runId: string, groupBy?: "agent_id" | "task_id" | "model" | "workspace_id"): Record<string, UsageTotals> {
    const key = groupBy ?? "run_id";
    const rows = this.all(`SELECT ${key} AS k, COUNT(*) AS requests,
      SUM(COALESCE(input_tokens, estimated_input)) AS input, SUM(COALESCE(output_tokens, estimated_output)) AS output,
      SUM(CASE WHEN input_tokens IS NULL THEN estimated_input ELSE 0 END + CASE WHEN output_tokens IS NULL THEN estimated_output ELSE 0 END) AS estimated,
      SUM(eval_ms) AS eval_ms, SUM(CASE WHEN eval_ms > 0 THEN output_tokens END) AS timed_output, SUM(total_ms) AS total_ms,
      SUM(cache_read_tokens) AS cache_read, SUM(cache_creation_tokens) AS cache_creation, SUM(cost_usd) AS cost, SUM(turns) AS turns, SUM(tool_count) AS tools
      FROM ai_usage WHERE run_id = ? GROUP BY k`, runId);
    return Object.fromEntries(rows.map((r) => {
      const input = Number(r.input);
      const output = Number(r.output);
      const evalMs = Number(r.eval_ms ?? 0);
      return [String(r.k ?? ""), { requests: Number(r.requests), inputTokens: input, outputTokens: output, totalTokens: input + output, estimatedTokens: Number(r.estimated), cacheReadTokens: Number(r.cache_read ?? 0), cacheCreationTokens: Number(r.cache_creation ?? 0), reportedCostUsd: r.cost === null ? null : Number(r.cost), turns: Number(r.turns ?? 0), toolCalls: Number(r.tools ?? 0), evalMs, totalMs: Number(r.total_ms ?? 0), tokensPerSecond: evalMs > 0 && r.timed_output ? Math.round((Number(r.timed_output) / evalMs) * 10000) / 10 : null }];
    }));
  }
  totals(runId: string): UsageTotals {
    return this.usage(runId)[runId] ?? { requests: 0, inputTokens: 0, outputTokens: 0, totalTokens: 0, estimatedTokens: 0, evalMs: 0, totalMs: 0, tokensPerSecond: null };
  }

  close() {
    this.db.close();
  }
}
