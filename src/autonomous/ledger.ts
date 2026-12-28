// What an execution did and on which revision: invocations, official results and gates. Identity, hashes, times and
// outcomes are written here by the engine; an agent's words are stored only as what it declared.
import { randomUUID } from "node:crypto";
import { redact } from "../decisions/redact.ts";
import type { QaDeclared, ReviewDeclared } from "./contracts.ts";
import type { CaseOutcome, SuiteOutcome } from "./testing.ts";
import type { SmokeLevel, TestLevel } from "./capabilities.ts";
import type { Revision } from "./revision.ts";
import { scrub } from "./content.ts";
import { nowIso, type Store } from "./store.ts";
import type { ProviderId, TestEvidence } from "./types.ts";

export type InvocationStatus = "PENDING" | "RUNNING" | "COMPLETED" | "FAILED" | "CANCELLED" | "RATE_LIMITED" | "UNKNOWN";
export type Role = "planner" | "developer" | "debugger" | "reviewer" | "qa" | "validator" | (string & {});

const NEXT: Record<InvocationStatus, InvocationStatus[]> = {
  PENDING: ["RUNNING", "FAILED", "CANCELLED", "UNKNOWN"],
  RUNNING: ["COMPLETED", "FAILED", "CANCELLED", "RATE_LIMITED", "UNKNOWN"],
  COMPLETED: [], FAILED: [], CANCELLED: [], RATE_LIMITED: [], UNKNOWN: [],
};

export interface NewInvocation { executionId: string; taskId?: string | null; agentId: string; role: Role; provider: ProviderId | string; model: string; inputRevision: string; attempt?: number; /** Idempotency: a second invocation with the same one is refused by the database. */ requestKey?: string }
export interface TokenUsage { input: number | null; output: number | null; cacheRead: number | null; cacheWrite: number | null; turns: number | null }
export interface Outcome { status: "COMPLETED" | "FAILED" | "CANCELLED" | "RATE_LIMITED"; outputRevision?: string | null; sessionId?: string | null; usage?: TokenUsage | null; error?: string | null; declared?: unknown }
export interface Invocation extends Required<Omit<NewInvocation, "taskId" | "requestKey">> {
  invocationId: string; taskId: string | null; status: InvocationStatus; outputRevision: string | null; sessionId: string | null;
  startedAt: string; endedAt: string | null; usage: TokenUsage | null; error: string | null; reconciledAt: string | null;
}

/** Secrets are masked and the length bounded before anything a process or a model wrote is stored. */
export const clean = (text: string, max = 2000): string => redact(text).slice(0, max);
export interface SuiteRecord { suiteId: string; level: TestLevel; outcome: SuiteOutcome; mandatory: boolean; detail: string; identity: string; cases: Record<string, CaseOutcome>; demonstrated: SmokeLevel | null }
/** Verdicts are read back as evidence: masked, never cut in the middle. */
const evidenceJson = (value: unknown) => {
  // Value by value: masking the whole text could break the JSON that is read back.
  const text = JSON.stringify(scrub(value));
  if (text.length > 400_000) throw new Error("The reply is too large to keep as evidence.");
  return text;
};
const cleanJson = (value: unknown) => (value === undefined || value === null ? null : clean(JSON.stringify(value), 20_000));

type Row = Record<string, string | number | null>;

export class Ledger {
  store: Store;
  clock: () => number;
  constructor(store: Store, clock: () => number = Date.now) {
    this.store = store;
    this.clock = clock;
  }
  /** Proof of life: after a crash, time is only counted up to the last one. */
  touch(executionId: string) {
    this.store.run("UPDATE ai_runs SET last_seen_ms = ? WHERE id = ?", this.clock(), executionId);
  }
  open(executionId: string, kind: "active" | "paused" | "blocked" | "provider" | "testing", ref: string | null = null, at = this.clock()) {
    this.store.run("INSERT INTO ai_intervals (run_id, kind, ref, started_ms) VALUES (?,?,?,?)", executionId, kind, ref, at);
  }
  close(executionId: string, kinds: string[], at = this.clock()) {
    this.store.run(`UPDATE ai_intervals SET ended_ms = MAX(started_ms, ?) WHERE run_id = ? AND ended_ms IS NULL AND kind IN (${kinds.map(() => "?").join(",")})`, at, executionId, ...kinds);
  }
  private all(sql: string, ...p: (string | number | null)[]): Row[] {
    return this.store.db.prepare(sql).all(...p) as Row[];
  }

  // ---- revisions

  /** Stores the revision and makes it the current one of the execution. */
  recordRevision(executionId: string, r: Revision): string {
    this.store.tx(() => {
      this.store.run("INSERT OR IGNORE INTO ai_revisions (run_id, id, source_hash, test_hash, configuration_hash, policy_hash, entries_json, created_at) VALUES (?,?,?,?,?,?,?,?)",
        executionId, r.revisionId, r.sourceHash, r.testHash, r.configurationHash, r.validationPolicyHash, JSON.stringify(r.entries), r.createdAt);
      this.store.run("UPDATE ai_runs SET base_revision = COALESCE(base_revision, ?), head_revision = ? WHERE id = ?", r.revisionId, r.revisionId, executionId);
    });
    return r.revisionId;
  }
  revision(executionId: string, id: string): Revision | null {
    const r = this.all("SELECT * FROM ai_revisions WHERE run_id = ? AND id = ?", executionId, id)[0];
    return r ? { revisionId: String(r.id), sourceHash: String(r.source_hash), testHash: String(r.test_hash), configurationHash: String(r.configuration_hash), validationPolicyHash: String(r.policy_hash), createdAt: String(r.created_at), entries: JSON.parse(String(r.entries_json)) } : null;
  }
  head(executionId: string): string | null {
    return (this.all("SELECT head_revision FROM ai_runs WHERE id = ?", executionId)[0]?.head_revision as string) ?? null;
  }

  // ---- invocations

  /** Written before the provider starts. Refused while an earlier one for the same work has an unknown result. */
  begin(n: NewInvocation): string {
    const id = randomUUID();
    this.store.tx(() => {
      const unknown = this.all("SELECT id FROM ai_invocations WHERE run_id = ? AND COALESCE(plan_task_id, task_id) IS ? AND role = ? AND status = 'UNKNOWN' AND reconciled_at IS NULL", n.executionId, n.taskId ?? null, n.role)[0];
      if (unknown) throw new Error(`Invocation ${unknown.id} has an unknown result; reconcile it before repeating the work.`);
      this.store.run("INSERT INTO ai_invocations (id, run_id, task_id, plan_task_id, request_key, agent_id, role, provider, model, attempt, status, input_revision, started_at) VALUES (?,?,?,?,?,?,?,?,?,?,'PENDING',?,?)",
        id, n.executionId,
        // The old engine keeps its tasks in ai_tasks; a plan task is only named.
        this.all("SELECT id FROM ai_tasks WHERE id = ? AND run_id = ?", n.taskId ?? null, n.executionId)[0] ? n.taskId! : null, n.taskId ?? null, n.requestKey ?? null, n.agentId, n.role, n.provider, n.model, n.attempt ?? 1, n.inputRevision, nowIso());
      this.open(n.executionId, "provider", id);
      this.touch(n.executionId);
    });
    return id;
  }
  private move(id: string, to: InvocationStatus) {
    const from = this.invocation(id)?.status;
    if (!from || !NEXT[from].includes(to)) throw new Error(`Invalid invocation transition: ${from ?? "missing"} -> ${to}`);
    this.store.run("UPDATE ai_invocations SET status = ? WHERE id = ?", to, id);
    if (to !== "RUNNING" && to !== "PENDING") {
      this.store.run("UPDATE ai_intervals SET ended_ms = MAX(started_ms, ?) WHERE ref = ? AND ended_ms IS NULL", this.clock(), id);
      this.touch(this.invocation(id)!.executionId);
    }
  }
  running(id: string) {
    this.store.tx(() => this.move(id, "RUNNING"));
  }
  end(id: string, o: Outcome) {
    this.store.tx(() => {
      this.move(id, o.status);
      this.store.run("UPDATE ai_invocations SET ended_at = ?, output_revision = ?, session_id = ?, usage_json = ?, error = ?, declared_json = ? WHERE id = ?",
        nowIso(), o.outputRevision ?? null, o.sessionId ?? null, o.usage ? JSON.stringify(o.usage) : null, o.error ? clean(o.error) : null, cleanJson(o.declared), id);
    });
  }
  /**
   * Records the invocation, runs the call, records how it ended. The workspace is hashed again whatever happens, so
   * partial writes of a failed call are seen.
   */
  async invoke<T extends { sessionId?: string | null; usage?: TokenUsage | null; declared?: unknown; /** A call that answered and still failed keeps its usage. */ status?: Outcome["status"]; error?: string | null }>(n: NewInvocation, call: (invocationId: string) => Promise<T>, after: () => Revision, statusOf: (e: unknown) => Outcome["status"] = () => "FAILED"): Promise<T & { invocationId: string }> {
    const id = this.begin(n);
    this.running(id);
    // If the workspace cannot be hashed afterwards, nobody knows what the call left behind.
    const left = () => {
      try {
        return this.recordRevision(n.executionId, after());
      } catch (e) {
        this.store.tx(() => this.move(id, "UNKNOWN"));
        throw e;
      }
    };
    let result: T;
    try {
      result = await call(id);
    } catch (e) {
      this.end(id, { status: statusOf(e), outputRevision: left(), error: e instanceof Error ? e.message : String(e) });
      throw e;
    }
    this.end(id, { status: result.status ?? "COMPLETED", outputRevision: left(), sessionId: result.sessionId, usage: result.usage, error: result.error, declared: result.declared });
    return { ...result, invocationId: id };
  }
  /** After a restart: what is on disk now is compared with what the lost invocation started from. */
  reconcile(id: string, current: Revision): { changed: boolean } {
    const inv = this.invocation(id);
    if (inv?.status !== "UNKNOWN") throw new Error("Only an invocation with an unknown result is reconciled.");
    this.recordRevision(inv.executionId, current);
    this.store.run("UPDATE ai_invocations SET output_revision = ?, reconciled_at = ? WHERE id = ?", current.revisionId, nowIso(), id);
    return { changed: current.revisionId !== inv.inputRevision };
  }
  invocations(executionId: string): Invocation[] {
    return this.all("SELECT * FROM ai_invocations WHERE run_id = ? ORDER BY started_at, rowid", executionId).map(toInvocation);
  }
  invocation(id: string): Invocation | null {
    const r = this.all("SELECT * FROM ai_invocations WHERE id = ?", id)[0];
    return r ? toInvocation(r) : null;
  }

  // ---- official results

  /** Only for tests MateIDE ran itself. */
  recordTest(executionId: string, revision: string, runner: "unittest" | "node", command: string[], e: TestEvidence, suite?: SuiteRecord): string {
    const id = randomUUID();
    this.store.run("INSERT INTO ai_test_results (id, run_id, revision_id, runner, command_json, exit_code, total, passed, failed, errors, skipped, timed_out, created_at, suite_id, level, outcome, mandatory, detail, identity, cases_json, demonstrated) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
      id, executionId, revision, runner, cleanJson(command), e.exitCode, e.testsRun, e.passed, e.failed, e.errors, e.skipped, e.timedOut ? 1 : 0, nowIso(),
      suite?.suiteId ?? null, suite?.level ?? null, suite?.outcome ?? null, suite ? (suite.mandatory ? 1 : 0) : null, suite ? clean(suite.detail, 600) : null, suite?.identity ?? null, suite ? JSON.stringify(suite.cases) : null, suite?.demonstrated ?? null);
    return id;
  }
  /** Green means something actually passed, on that revision. */
  testPassed(executionId: string, testResultId: string, revision: string): boolean {
    return !!this.all("SELECT 1 FROM ai_test_results WHERE id = ? AND run_id = ? AND revision_id = ? AND exit_code = 0 AND timed_out = 0 AND passed > 0 AND failed = 0 AND errors = 0 AND (outcome IS NULL OR outcome = 'PASSED')", testResultId, executionId, revision)[0];
  }
  /** What a review of this revision, still valid, said about one finding. */
  findingVerdict(executionId: string, reviewId: string, revision: string, findingId: string): string | null {
    const r = this.all("SELECT v.declared_json FROM ai_review_results v JOIN ai_runs r ON r.id = v.run_id AND r.evidence_epoch = v.epoch WHERE v.id = ? AND v.run_id = ? AND v.revision_id = ?", reviewId, executionId, revision)[0];
    if (!r) return null;
    return (JSON.parse(String(r.declared_json)) as ReviewDeclared).findingVerdicts?.find((v) => v.findingId === findingId)?.verdict ?? null;
  }

  /** A reviewer or QA invocation may only judge work that is not its own, and must not have changed anything. */
  private judge(invocationId: string, role: "reviewer" | "qa"): Invocation {
    const inv = this.invocation(invocationId);
    if (!inv || inv.role !== role || inv.status !== "COMPLETED") throw new Error(`A completed ${role} invocation is required.`);
    if (inv.outputRevision !== inv.inputRevision) throw new Error(`The workspace changed while the ${role} ran.`);
    const authored = this.invocations(inv.executionId).some((o) => o.invocationId !== inv.invocationId && o.outputRevision !== o.inputRevision &&
      (o.agentId === inv.agentId || (!!inv.sessionId && o.sessionId === inv.sessionId)));
    if (authored) throw new Error(`${inv.agentId} wrote part of this work and cannot approve it.`);
    return inv;
  }
  /** Approval is derived from the verdicts; there is no field where the agent can state it. */
  recordReview(invocationId: string, d: ReviewDeclared): { id: string; approved: boolean } {
    const inv = this.judge(invocationId, "reviewer");
    const id = randomUUID();
    const judged = d.findingVerdicts ?? [];
    const files = new Set(this.revision(inv.executionId, inv.inputRevision)?.entries.map((e) => e.path));
    for (const v of judged) {
      if (!this.all("SELECT 1 FROM ai_findings WHERE id = ? AND run_id = ?", v.findingId, inv.executionId)[0]) throw new Error("A verdict names a finding that is not of this execution.");
      if (!v.evidence.trim() || !files.has(v.file)) throw new Error("A finding verdict needs evidence in a file of the reviewed revision.");
    }
    if (new Set(judged.map((v) => v.findingId)).size !== judged.length) throw new Error("A finding has more than one verdict.");
    const approved = !judged.some((v) => v.verdict === "STILL_PRESENT") && d.verdicts.length > 0 && d.verdicts.every((v) => v.met) && !d.findings.some((f) => f.severity === "critical" || f.severity === "high" || f.severity === "medium");
    this.store.run("INSERT INTO ai_review_results (id, run_id, invocation_id, revision_id, approved, declared_json, created_at) VALUES (?,?,?,?,?,?,?)",
      id, inv.executionId, inv.invocationId, inv.inputRevision, approved ? 1 : 0, evidenceJson(d), nowIso());
    return { id, approved };
  }
  recordQa(invocationId: string, d: QaDeclared): string {
    const inv = this.judge(invocationId, "qa");
    const id = randomUUID();
    this.store.run("INSERT INTO ai_qa_results (id, run_id, invocation_id, revision_id, declared_json, created_at) VALUES (?,?,?,?,?,?)",
      id, inv.executionId, inv.invocationId, inv.inputRevision, evidenceJson(d), nowIso());
    return id;
  }

  /** Gate evaluation arrives in M4.2; this is where only the engine writes its outcome. */
  recordGate(executionId: string, revision: string, gate: string, passed: boolean, evidence: string[]): string {
    const id = randomUUID();
    this.store.run("INSERT INTO ai_gate_results (id, run_id, revision_id, gate, passed, evidence_json, evaluated_at) VALUES (?,?,?,?,?,?,?)",
      id, executionId, revision, gate, passed ? 1 : 0, cleanJson(evidence), nowIso());
    return id;
  }
}

function toInvocation(r: Row): Invocation {
  const s = (v: string | number | null) => (v === null ? null : String(v));
  return {
    invocationId: String(r.id), executionId: String(r.run_id), taskId: s(r.plan_task_id ?? r.task_id), agentId: String(r.agent_id), role: String(r.role), provider: String(r.provider), model: String(r.model),
    attempt: Number(r.attempt), status: String(r.status) as InvocationStatus, inputRevision: String(r.input_revision), outputRevision: s(r.output_revision), sessionId: s(r.session_id),
    startedAt: String(r.started_at), endedAt: s(r.ended_at), usage: r.usage_json ? (JSON.parse(String(r.usage_json)) as TokenUsage) : null, error: s(r.error), reconciledAt: s(r.reconciled_at),
  };
}
