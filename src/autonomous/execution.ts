// The state of an execution. Only this module changes it, only along the transitions listed here, and COMPLETED only
// through complete(), which evaluates the gates from the database. Nothing an agent writes is a transition.
import { randomUUID } from "node:crypto";
import { closeSync, constants, openSync, readFileSync, realpathSync } from "node:fs";
import { join, sep } from "node:path";
import { looksSensitive, redact } from "../decisions/redact.ts";
import { sha256 } from "./content.ts";
import { Retention } from "./retention.ts";
import type { ReviewDeclared } from "./contracts.ts";
import { SMOKE_LEVELS, TEST_LEVELS, unsupportedReason, type SandboxCapabilities, type SmokeLevel } from "./capabilities.ts";
import { FindingRegistry } from "./findings.ts";
import { evaluateGates, smokeReport, type Budget, type Criterion, type GateEvidence, type Verdict } from "./gatePolicy.ts";
import { clean, Ledger } from "./ledger.ts";
import { graphError } from "./machine.ts";
import { compare, type Revision } from "./revision.ts";
import { check, type Schema } from "./schema.ts";
import { analyzeRequirement, NEEDS, resolveContract, smokeFor, unsupportedRequirements, VALIDATION_LEVELS, type Needs, type ValidationContract } from "./validation.ts";
import { nowIso, type Store } from "./store.ts";
import type { Suite, SuiteResult } from "./testing.ts";
import type { RunStatus, TestEvidence } from "./types.ts";

export const STATES = ["CREATED", "PLANNING", "READY", "RUNNING", "TESTING", "REVIEWING", "FIXING", "QA", "VALIDATING", "PAUSED", "BLOCKED", "FAILED", "CANCELLED", "COMPLETED"] as const;
export type State = (typeof STATES)[number];
export const FINAL: readonly State[] = ["FAILED", "CANCELLED", "COMPLETED"];
const ACTIVE: State[] = ["CREATED", "PLANNING", "READY", "RUNNING", "TESTING", "REVIEWING", "FIXING", "QA", "VALIDATING"];

const FORWARD: Record<State, State[]> = {
  CREATED: ["PLANNING"], PLANNING: ["READY"], READY: ["RUNNING"], RUNNING: ["TESTING"], TESTING: ["RUNNING", "FIXING", "REVIEWING"],
  REVIEWING: ["FIXING", "QA"], FIXING: ["TESTING"], QA: ["FIXING", "VALIDATING"], VALIDATING: ["FIXING", "COMPLETED"],
  PAUSED: [], BLOCKED: [], FAILED: [], CANCELLED: [], COMPLETED: [],
};

/** Nothing has been built yet in these, so there is nothing to test again. */
const EARLY: State[] = ["CREATED", "PLANNING", "READY"];

export function canMove(from: State, to: State, resumeTo: State | null = null): boolean {
  if (FINAL.includes(from)) return false;
  if (to === "CANCELLED" || to === "FAILED") return true;
  if (from === "PAUSED" || from === "BLOCKED") return to === resumeTo || (to === "TESTING" && !!resumeTo && !EARLY.includes(resumeTo));
  if (to === "PAUSED" || to === "BLOCKED") return true;
  return FORWARD[from].includes(to);
}

/** How the older history and screens see each state. */
export const legacyStatus = (s: State): RunStatus =>
  ({ CREATED: "created", PLANNING: "planning", READY: "running", RUNNING: "running", FIXING: "running", TESTING: "validating", REVIEWING: "validating", QA: "validating", VALIDATING: "validating", PAUSED: "paused", BLOCKED: "paused", FAILED: "failed", CANCELLED: "cancelled", COMPLETED: "completed" } as const)[s];

export interface PlanTask { id: string; title: string; dependsOn: string[]; criteria: string[]; files: string[]; /** Higher goes first among the tasks that are ready. */ priority?: number; /** The specialist it asks for. */ agent?: string }
const UNKEPT = "[requirement not kept:";
export interface Plan { criteria: Criterion[]; tasks: PlanTask[]; suites: Suite[] }

const str: Schema = { type: "string", minLength: 1, maxLength: 1000 };
const strings: Schema = { type: "array", items: str, maxItems: 100 };
const object = (properties: Record<string, Schema>, required: string[] = Object.keys(properties)): Schema => ({ type: "object", properties, required });
export const planSchema: Schema = object({
  criteria: { type: "array", minItems: 1, maxItems: 60, items: object({ id: str, text: str, verification: { type: "string", enum: ["test", "review", "human"] }, mandatory: { type: "boolean" } }) },
  tasks: { type: "array", minItems: 1, maxItems: 40, items: object({ id: str, title: str, dependsOn: strings, criteria: strings, files: strings, priority: { type: "integer" }, agent: str }, ["id", "title", "dependsOn", "criteria", "files"]) },
  suites: { type: "array", maxItems: 60, items: object({ id: str, module: str, level: { type: "string", enum: [...TEST_LEVELS] }, runner: { type: "string", enum: ["unittest", "node"] }, mandatory: { type: "boolean" }, criteria: strings, protected: { type: "boolean" }, smoke: { type: "boolean" } }, ["id", "module", "level", "runner", "mandatory", "criteria"]) },
});

export function planError(plan: unknown): string | null {
  const shape = check(plan, planSchema);
  if (shape) return shape;
  const p = plan as Plan;
  const ids = new Set(p.criteria.map((c) => c.id));
  if (ids.size !== p.criteria.length) return "duplicate criterion id";
  if (new Set(p.suites.map((s) => s.id)).size !== p.suites.length) return "duplicate suite id";
  const graph = graphError(p.tasks);
  if (graph) return graph;
  if (!p.suites.some((s) => s.smoke && s.mandatory)) return "there is no mandatory smoke suite";
  const bare = p.criteria.find((c) => c.mandatory && c.verification === "test" && !p.suites.some((s) => s.protected && s.mandatory && s.criteria.includes(c.id)));
  if (bare) return `no mandatory protected suite covers ${bare.id}`;
  const unknown = [...p.tasks, ...p.suites].flatMap((x) => x.criteria).find((c) => !ids.has(c));
  if (unknown) return `unknown criterion ${unknown}`;
  const orphan = p.criteria.find((c) => c.mandatory && !p.tasks.some((t) => t.criteria.includes(c.id)));
  return orphan ? `no task covers ${orphan.id}` : null;
}

/** A handler answering in memory is enough unless the requirement or the contract ask for more. It is reported as such. */
export const DEFAULT_SMOKE: SmokeLevel = "IN_PROCESS";
export interface Timing { elapsedMs: number; activeMs: number; pausedMs: number; blockedMs: number; providerMs: number; testingMs: number }
const kindOf = (s: State) => (s === "PAUSED" ? "paused" : s === "BLOCKED" ? "blocked" : FINAL.includes(s) ? null : "active");

export const DEFAULT_BUDGET: Budget = { maxInvocations: 40, maxCorrections: 8, maxMinutes: 60, maxTokens: 6_000_000 };

export interface ExecutionView { id: string; state: State; reason: string | null; resumeTo: State | null; resetsAt: string | null; head: string | null; base: string | null }
type Row = Record<string, string | number | null>;

/** Small regular files of the workspace only; a link is never followed. */
function readInside(root: string, rel: string): string | null {
  const full = join(realpathSync(root), rel);
  if (!realpathSync(full).startsWith(realpathSync(root) + sep)) return null;
  const fd = openSync(full, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const data = readFileSync(fd);
    return data.length > 200_000 || data.includes(0) ? null : data.toString("utf8");
  } finally {
    closeSync(fd);
  }
}

export class ExecutionController {
  store: Store;
  ledger: Ledger;
  findings: FindingRegistry;
  clock: () => number;
  constructor(store: Store, clock: () => number = Date.now) {
    this.store = store;
    this.clock = clock;
    this.ledger = new Ledger(store, clock);
    this.findings = new FindingRegistry(this.ledger);
  }
  /** What the sandbox can demonstrate. Without being told, nothing beyond the current backend is assumed. */
  smokeAvailable: Record<SmokeLevel, boolean> = { MODULE_IMPORT: true, IN_PROCESS: true, APPLICATION_START: false, HTTP_LOOPBACK: false, USER_JOURNEY: false };
  private rows(sql: string, ...p: (string | number | null)[]): Row[] {
    return this.store.db.prepare(sql).all(...p) as Row[];
  }

  create(r: { workspaceId: string; workspacePath: string; prompt: string; model: string; budget?: Budget; provider?: string; /** e.g. "IN_PROCESS" authorises a smoke test without starting the application. */ smoke?: SmokeLevel }): string {
    if (!r.prompt.trim()) throw new Error("The requirement is empty.");
    const id = randomUUID();
    if (r.smoke && !SMOKE_LEVELS.includes(r.smoke)) throw new Error("Unknown smoke level.");
    this.store.tx(() => {
      this.store.createRun({ id, workspaceId: r.workspaceId, workspacePath: r.workspacePath, prompt: r.prompt, model: r.model, paramsJson: JSON.stringify({ budget: r.budget ?? DEFAULT_BUDGET, smoke: r.smoke ?? DEFAULT_SMOKE, ...(r.provider && { provider: r.provider }) }) });
      // The requirement is stored the way the project keeps text. What it asks to be validated is read now, from the original.
      const mode = new Retention(this.store).policy(r.workspaceId).mode;
      const kept = mode === "FULL_REDACTED" ? redact(r.prompt) : `${UNKEPT} ${mode}]`;
      const analysis = analyzeRequirement(r.prompt);
      if (mode !== "FULL_REDACTED") {
        analysis.evidence = {};
        analysis.conflicts = analysis.conflicts.map((c) => ({ level: c.level, detail: "the requirement is contradictory about it" }));
      }
      if (kept !== r.prompt) this.store.vault.set(`req:${id}`, r.prompt);
      this.store.run("UPDATE ai_runs SET state = 'CREATED', prompt = ?, requirement_hash = ?, validation_json = ? WHERE id = ?", kept, sha256(r.prompt), JSON.stringify(analysis), id);
      this.ledger.open(id, "active");
      this.ledger.touch(id);
      this.event(id, null, "CREATED", null);
    });
    return id;
  }
  view(id: string): ExecutionView {
    const r = this.rows("SELECT * FROM ai_runs WHERE id = ? AND state IS NOT NULL", id)[0];
    if (!r) throw new Error("Unknown execution.");
    return { id, state: r.state as State, reason: r.state_reason as string | null, resumeTo: r.resume_to as State | null, resetsAt: r.resets_at as string | null, head: r.head_revision as string | null, base: r.base_revision as string | null };
  }
  private event(id: string, from: State | null, to: State, reason: string | null) {
    this.store.addEvent({ type: "state.changed", runId: id, taskId: null, agentId: null, attemptId: null, data: { from, to, reason } });
  }
  /** State and event in one transaction, before anything acts on the new state. */
  private write(v: ExecutionView, to: State, reason: string | null, resumeTo: State | null, resetsAt: string | null) {
    this.store.run("UPDATE ai_runs SET state = ?, state_reason = ?, resume_to = ?, resets_at = ?, status = ?, reason = ?, ended_at = ? WHERE id = ?",
      to, reason ? clean(reason) : null, resumeTo, resetsAt, legacyStatus(to), reason ? clean(reason) : null, FINAL.includes(to) ? nowIso() : null, v.id);
    this.event(v.id, v.state, to, reason ? clean(reason, 400) : null);
    if (kindOf(v.state) !== kindOf(to)) {
      this.ledger.close(v.id, ["active", "paused", "blocked"]);
      const kind = kindOf(to);
      if (kind) this.ledger.open(v.id, kind);
      else this.ledger.close(v.id, ["provider", "testing"]);
    }
    this.ledger.touch(v.id);
  }
  private go(id: string, to: State, reason: string | null = null, resetsAt: string | null = null) {
    this.store.tx(() => {
      const v = this.view(id);
      if (!canMove(v.state, to, v.resumeTo)) throw new Error(`Invalid state transition: ${v.state} -> ${to}`);
      const held = to === "PAUSED" || to === "BLOCKED";
      this.write(v, to, reason, held ? (v.state === "PAUSED" || v.state === "BLOCKED" ? v.resumeTo : v.state) : null, resetsAt);
    });
  }

  contract(id: string): { budget: Budget; smoke: SmokeLevel } {
    const p = JSON.parse(this.store.getRun(id)!.paramsJson) as { budget?: Budget; smoke?: SmokeLevel };
    // What the validation contract requires can only raise the level asked for when the execution was created.
    const asked = p.smoke ?? DEFAULT_SMOKE;
    const needed = smokeFor(this.validation(id));
    return { budget: p.budget ?? DEFAULT_BUDGET, smoke: needed && SMOKE_LEVELS.indexOf(needed) > SMOKE_LEVELS.indexOf(asked) ? needed : asked };
  }

  // ---- the requirement

  /** The requirement as the person wrote it, when this process has it or the project keeps it. */
  requirement(id: string): string {
    const text = this.store.vault.get(`req:${id}`) ?? this.store.getRun(id)!.prompt;
    if (text.startsWith(UNKEPT)) throw new Error("TEXT_UNAVAILABLE: this project does not keep the requirement. Supply it again.");
    return text;
  }
  /** Gives back a requirement that was not kept. It has to be the very same text. */
  supply(id: string, text: string) {
    const expected = this.rows("SELECT requirement_hash FROM ai_runs WHERE id = ?", id)[0]?.requirement_hash;
    if (sha256(text) !== expected) throw new Error("That is not the requirement of this execution.");
    this.store.vault.set(`req:${id}`, text);
  }

  // ---- what has to be validated

  /** The requirement's own words, the planner's proposal and the person's corrections, in that order of weight. */
  validation(id: string): ValidationContract {
    const latest = (source: string) => {
      const r = this.rows("SELECT levels_json FROM ai_validation_contracts WHERE run_id = ? AND source = ? ORDER BY seq", id, source);
      // Corrections add up: a later one replaces only the levels it names.
      return r.reduce<Needs>((all, row) => ({ ...all, ...(JSON.parse(String(row.levels_json)) as Needs) }), {});
    };
    const stored = this.rows("SELECT validation_json FROM ai_runs WHERE id = ?", id)[0]?.validation_json;
    const analysis = stored ? (JSON.parse(String(stored)) as ReturnType<typeof analyzeRequirement>) : analyzeRequirement(this.requirement(id));
    return resolveContract(analysis, latest("planner"), latest("person"));
  }
  private addValidation(id: string, source: "planner" | "person", levels: Needs, author: string, reason: string | null) {
    const bad = Object.entries(levels).find(([l, n]) => !(VALIDATION_LEVELS as readonly string[]).includes(l) || !NEEDS.includes(n!));
    if (bad) throw new Error(`Unknown validation entry: ${bad.join(" ")}`);
    this.store.run("INSERT INTO ai_validation_contracts (run_id, source, levels_json, author, reason, at) VALUES (?,?,?,?,?,?)", id, source, JSON.stringify(levels), author, reason && clean(reason), nowIso());
  }
  proposeValidation(id: string, levels: Needs, agentId: string) {
    if (this.view(id).state !== "PLANNING") throw new Error("The contract is proposed while planning.");
    this.addValidation(id, "planner", levels, `agent:${agentId}`, null);
  }
  correctValidation(id: string, levels: Needs, createdBy: string, reason: string) {
    if (!createdBy?.trim() || /^(agent:|mate-)/.test(createdBy)) throw new Error("Only a person can correct the validation contract.");
    if (!reason?.trim()) throw new Error("Say why.");
    if (FINAL.includes(this.view(id).state)) throw new Error("The execution is finished.");
    this.addValidation(id, "person", levels, `person:${createdBy}`, reason);
  }

  // ---- time

  /** Called while work is going on; a crash loses at most what came after the last call. */
  heartbeat(id: string) {
    this.ledger.touch(id);
  }
  /** Runs the tests and counts how long they took. */
  async testing<T>(id: string, work: () => Promise<T>): Promise<T> {
    this.ledger.open(id, "testing");
    this.ledger.touch(id);
    try {
      return await work();
    } finally {
      this.ledger.close(id, ["testing"]);
      this.ledger.touch(id);
    }
  }
  timing(id: string): Timing {
    const now = this.clock();
    const rows = this.rows("SELECT kind, started_ms, ended_ms FROM ai_intervals WHERE run_id = ?", id);
    const sum = (kind: string) => rows.filter((r) => r.kind === kind).reduce((n, r) => n + Math.max(0, Number(r.ended_ms ?? now) - Number(r.started_ms)), 0);
    const states = rows.filter((r) => ["active", "paused", "blocked"].includes(String(r.kind)));
    const open = states.some((r) => r.ended_ms === null);
    const elapsedMs = states.length ? (open ? now : Math.max(...states.map((r) => Number(r.ended_ms)))) - Math.min(...states.map((r) => Number(r.started_ms))) : 0;
    return { elapsedMs, activeMs: sum("active"), pausedMs: sum("paused"), blockedMs: sum("blocked"), providerMs: sum("provider"), testingMs: sum("testing") };
  }

  // ---- what each step needs before it can happen

  startPlanning(id: string, head: Revision) {
    this.ledger.recordRevision(id, head);
    this.go(id, "PLANNING");
  }
  /** A valid plan leads to READY. One that needs what this machine cannot do stops here, saying what. */
  acceptPlan(id: string, plan: unknown, capabilities: SandboxCapabilities): State {
    if (this.view(id).state !== "PLANNING") throw new Error("A plan is only accepted while planning.");
    const error = planError(plan);
    if (error) throw new Error(`Invalid plan: ${error}`);
    const p = plan as Plan;
    const impossible = p.suites.filter((s) => s.mandatory).flatMap((s) => {
      const why = unsupportedReason(capabilities, s.level, s.runner);
      return why ? [`${s.id} (${s.level}, ${s.runner}): ${why}`] : [];
    });
    const validation = this.validation(id);
    impossible.push(...validation.conflicts.map((c) => `VALIDATION_UNRESOLVED ${c.level}: ${c.detail}`));
    impossible.push(...unsupportedRequirements(validation, capabilities));
    if (!impossible.length) {
      // What is required and can run here needs a mandatory suite that runs it.
      const missing = VALIDATION_LEVELS.filter((l) => l !== "APPLICATION_START" && validation.levels[l].need === "REQUIRED" && !p.suites.some((s) => s.mandatory && s.level === l));
      if (missing.length) throw new Error(`Invalid plan: no mandatory suite at the required level ${missing.join(", ")}`);
    }
    const level = this.contract(id).smoke;
    if (!capabilities.smoke[level]) impossible.push(`smoke test (the contract requires ${level}, which this sandbox cannot demonstrate)`);
    this.smokeAvailable = capabilities.smoke;
    this.store.run("INSERT INTO ai_plans (run_id, version, plan_json, created_at) VALUES (?, (SELECT COALESCE(MAX(version), 0) + 1 FROM ai_plans WHERE run_id = ?), ?, ?)", id, id, JSON.stringify(p), nowIso());
    if (impossible.length) this.go(id, "BLOCKED", `UNSUPPORTED_ENVIRONMENT — mandatory tests cannot run here: ${impossible.join("; ")}`);
    else this.go(id, "READY");
    return this.view(id).state;
  }
  /** The review and the QA answer that count now: this revision, and not voided since. */
  review(id: string) {
    return this.latestReview(id);
  }
  qa(id: string) {
    return this.latestQa(id);
  }
  plan(id: string): Plan | null {
    const r = this.rows("SELECT plan_json FROM ai_plans WHERE run_id = ? ORDER BY version DESC LIMIT 1", id)[0];
    return r ? (JSON.parse(String(r.plan_json)) as Plan) : null;
  }
  run(id: string) {
    this.go(id, "RUNNING");
  }
  private idle(id: string) {
    if (this.ledger.invocations(id).some((i) => i.status === "PENDING" || i.status === "RUNNING")) throw new Error("An invocation is still open.");
  }
  delivered(id: string, head: Revision) {
    this.idle(id);
    this.ledger.recordRevision(id, head);
    this.go(id, "TESTING");
  }
  /** After the tests: where to go follows from the results, not from the caller. */
  tested(id: string, pendingTasks: boolean): State {
    const head = this.view(id).head!;
    const plan = this.plan(id)!;
    const results = new Map(this.results(id, head).map((r) => [r.suiteId, r]));
    const mandatory = plan.suites.filter((s) => s.mandatory);
    // While tasks remain, a suite that does not exist yet is not a failure.
    const failed = mandatory.filter((s) => results.get(s.id)?.outcome === "FAILED" || (!pendingTasks && results.get(s.id)?.outcome !== "PASSED" && results.get(s.id)?.outcome !== "UNSUPPORTED_ENVIRONMENT"));
    const unsupported = mandatory.filter((s) => results.get(s.id)?.outcome === "UNSUPPORTED_ENVIRONMENT");
    for (const s of failed) {
      const r = results.get(s.id);
      const red = r ? Object.entries(r.cases).filter(([, o]) => o === "failed" || o === "error").slice(0, 20).map(([c]) => c) : [];
      for (const caseId of red.length ? red : [null]) {
        this.findings.report({ executionId: id, source: "test", severity: "high", code: `suite:${s.id}${caseId ? `::${caseId}` : ""}`, message: `${caseId ?? `The suite ${s.id}`} does not pass. ${r?.detail ?? "It did not run."}`, foundAtRevision: head, testResultId: r?.resultId, testCaseId: caseId });
      }
    }
    this.verifyByTests(id, head);
    if (failed.length) this.go(id, "FIXING", `Tests did not pass: ${failed.map((s) => s.id).join(", ")}`);
    else if (pendingTasks) this.go(id, "RUNNING");
    else if (unsupported.length) this.go(id, "BLOCKED", `UNSUPPORTED_ENVIRONMENT — ${unsupported.map((s) => `${s.id}: ${results.get(s.id)!.detail}`).join("; ")}`);
    else if (![...results.values()].some((r) => r.passed > 0)) this.go(id, "FIXING", "No test passed.");
    else this.go(id, "REVIEWING");
    return this.view(id).state;
  }
  /**
   * A review that leaves a mandatory criterion or an earlier finding without a verdict is incomplete: the execution
   * stays in REVIEWING and nothing is closed by omission.
   */
  reviewed(id: string): State {
    const review = this.latestReview(id);
    if (!review) throw new Error("There is no review of this revision.");
    const head = this.view(id).head!;
    const judged = new Map((review.findingVerdicts ?? []).map((v) => [v.findingId, v.verdict]));
    const pending = this.findings.list(id).filter((f) => !this.findings.testBinding(f.id) && f.foundAtRevision !== head && !["VERIFIED", "ACCEPTED", "FALSE_POSITIVE"].includes(f.status));
    for (const f of pending) {
      if (judged.get(f.id) === "RESOLVED") this.findings.verify(f.id, { kind: "review", reviewId: review.id });
      else if (judged.get(f.id) === "STILL_PRESENT") this.findings.reopen(f.id, "the review says it is still there", head);
    }
    for (const f of review.findings) this.findings.report({ executionId: id, source: "review", severity: f.severity, message: f.message, file: f.file, criterion: f.criterion, foundAtRevision: head });
    const silent = this.plan(id)!.criteria.filter((c) => c.mandatory && c.verification !== "human" && !review.verdicts.some((v) => v.criterion === c.id));
    const unsure = pending.filter((f) => f.blocking && (judged.get(f.id) ?? "INCONCLUSIVE") === "INCONCLUSIVE");
    const rejected = !review.approved || review.verdicts.some((v) => !v.met);
    if (rejected) this.go(id, "FIXING", "The review did not approve.");
    else if (!silent.length && !unsure.length) this.go(id, "QA");
    return this.view(id).state;
  }
  /** An independent check of one increment did not approve while the whole was being reviewed. */
  sendBack(id: string, reason: string) {
    this.go(id, "FIXING", reason);
  }
  qaDone(id: string) {
    if (!this.latestQa(id)) throw new Error("There is no QA result for this revision.");
    this.go(id, "VALIDATING");
  }
  fixDelivered(id: string, head: Revision) {
    this.delivered(id, head);
  }

  /** Each finding is checked against the latest result of its own suite, and of no other. */
  private verifyByTests(id: string, head: string) {
    const latest = new Map(this.results(id, head).map((r) => [r.suiteId, r]));
    for (const f of this.findings.list(id)) {
      const binding = this.findings.testBinding(f.id);
      if (!binding || ["VERIFIED", "ACCEPTED", "FALSE_POSITIVE"].includes(f.status) || binding.failedRevision === head) continue;
      const now = latest.get(binding.suiteId);
      const green = binding.testCaseId ? now?.cases[binding.testCaseId] === "passed" : now?.outcome === "PASSED";
      if (!green || now!.identity !== binding.suiteIdentity) continue;
      try {
        this.findings.verify(f.id, { kind: "test", testResultId: now!.resultId! });
      } catch {
        /* the evidence is not enough: it stays open */
      }
    }
  }

  /** Asked before every invocation: the hard limits are refused here, not noticed afterwards. */
  mayInvoke(id: string, role: string, correction = role === "debugger"): string | null {
    const { budget, used } = this.evidence(id);
    if (used.invocations >= budget.maxInvocations) return `the limit of ${budget.maxInvocations} invocations was reached`;
    if (correction && used.corrections >= budget.maxCorrections) return `the limit of ${budget.maxCorrections} corrections was reached`;
    if (used.minutes >= budget.maxMinutes) return `the limit of ${budget.maxMinutes} minutes was reached`;
    return null;
  }

  // ---- evidence

  recordResult(id: string, revision: string, r: SuiteResult): string {
    const resultId = this.ledger.recordTest(id, revision, r.runner, [r.suiteId], { exitCode: r.exitCode, testsRun: r.total, passed: r.passed, failed: r.failed, errors: r.errors, skipped: r.skipped, timedOut: r.timedOut } as TestEvidence, r);
    this.ledger.touch(id);
    return resultId;
  }
  results(id: string, revision: string): SuiteResult[] {
    const latest = new Map<string, SuiteResult>();
    for (const r of this.rows("SELECT v.* FROM ai_test_results v JOIN ai_runs r ON r.id = v.run_id AND r.evidence_epoch = v.epoch WHERE v.run_id = ? AND v.revision_id = ? AND v.suite_id IS NOT NULL ORDER BY v.rowid", id, revision)) {
      latest.set(String(r.suite_id), { suiteId: String(r.suite_id), level: r.level as SuiteResult["level"], runner: r.runner as SuiteResult["runner"], mandatory: !!r.mandatory, outcome: r.outcome as SuiteResult["outcome"], total: Number(r.total), passed: Number(r.passed), failed: Number(r.failed), errors: Number(r.errors), skipped: Number(r.skipped), unsupported: 0, notRun: 0, exitCode: r.exit_code as number | null, timedOut: !!r.timed_out, detail: String(r.detail ?? ""), identity: String(r.identity ?? ""), cases: JSON.parse(String(r.cases_json ?? "{}")) as SuiteResult["cases"], demonstrated: r.demonstrated as SmokeLevel | null, resultId: String(r.id), executionId: id, revisionId: revision });
    }
    return [...latest.values()];
  }
  recordSyntax(id: string, revision: string, s: NonNullable<GateEvidence["syntax"]>) {
    this.ledger.recordGate(id, revision, "syntax", s.ok, [String(s.checked), s.detail]);
  }
  /** A person accepts a criterion only a person can judge. */
  approve(id: string, criterion: string, authority: { kind: "human"; reason: string }) {
    if (authority?.kind !== "human" || !authority.reason?.trim()) throw new Error("Only a person, with a reason, can accept a criterion.");
    this.store.run("INSERT INTO ai_approvals (run_id, revision_id, criterion, reason, at) VALUES (?,?,?,?,?)", id, this.view(id).head, criterion, clean(authority.reason), nowIso());
  }
  private latestReview(id: string) {
    const r = this.rows("SELECT v.id, v.approved, v.declared_json FROM ai_review_results v JOIN ai_runs x ON x.id = v.run_id AND x.evidence_epoch = v.epoch WHERE v.run_id = ? AND v.revision_id = ? ORDER BY v.rowid DESC LIMIT 1", id, this.view(id).head)[0];
    return r ? { id: String(r.id), approved: !!r.approved, ...(JSON.parse(String(r.declared_json)) as ReviewDeclared) } : null;
  }
  private latestQa(id: string) {
    const r = this.rows("SELECT v.declared_json FROM ai_qa_results v JOIN ai_runs x ON x.id = v.run_id AND x.evidence_epoch = v.epoch WHERE v.run_id = ? AND v.revision_id = ? ORDER BY v.rowid DESC LIMIT 1", id, this.view(id).head)[0];
    return r ? (JSON.parse(String(r.declared_json)) as NonNullable<GateEvidence["qa"]>) : null;
  }

  evidence(id: string): GateEvidence {
    const v = this.view(id);
    const plan = this.plan(id);
    const head = this.ledger.revision(id, v.head!)!;
    const base = this.ledger.revision(id, v.base!)!;
    const run = this.store.getRun(id)!;
    const changes = compare(base, head);
    const earlier: Record<string, { total: number }> = {};
    for (const r of this.rows("SELECT suite_id, MAX(total) AS total FROM ai_test_results WHERE run_id = ? AND suite_id IS NOT NULL AND revision_id != ? GROUP BY suite_id", id, v.head)) earlier[String(r.suite_id)] = { total: Number(r.total) };
    const syntax = this.rows("SELECT v.passed, v.evidence_json FROM ai_gate_results v JOIN ai_runs x ON x.id = v.run_id AND x.evidence_epoch = v.epoch WHERE v.run_id = ? AND v.revision_id = ? AND v.gate = 'syntax' ORDER BY v.rowid DESC LIMIT 1", id, v.head)[0];
    const invocations = this.ledger.invocations(id);
    const tokens = invocations.reduce((n, i) => n + (i.usage ? (i.usage.input ?? 0) + (i.usage.output ?? 0) + (i.usage.cacheRead ?? 0) + (i.usage.cacheWrite ?? 0) : 0), 0);
    const changed = [...changes.added, ...changes.modified];
    const review = this.latestReview(id);
    const qa = this.latestQa(id);
    const bound = { executionId: id, revisionId: v.head! };
    const contract = this.contract(id);
    return {
      ...bound,
      smoke: { required: contract.smoke, available: this.smokeAvailable },
      criteria: plan?.criteria ?? [],
      suites: plan?.suites ?? [],
      results: this.results(id, v.head!),
      earlier,
      syntax: syntax ? { ok: !!syntax.passed, checked: Number((JSON.parse(String(syntax.evidence_json)) as string[])[0]), detail: (JSON.parse(String(syntax.evidence_json)) as string[])[1] } : null,
      review: review && { ...bound, ...review },
      qa: qa && { ...bound, ...qa },
      findings: this.findings.list(id),
      approvals: this.rows("SELECT v.criterion FROM ai_approvals v JOIN ai_runs x ON x.id = v.run_id AND x.evidence_epoch = v.epoch WHERE v.run_id = ? AND v.revision_id = ?", id, v.head).map((r) => ({ criterion: String(r.criterion) })),
      changes,
      declaredFiles: plan?.tasks.flatMap((t) => t.files) ?? [],
      secretFiles: this.secrets(run.workspacePath, changed),
      testFiles: head.entries.filter((e) => e.category === "test").map((e) => e.path),
      dependencyChanges: changed.filter((f) => /(^|\/)(package\.json|requirements[^/]*\.txt|pyproject\.toml|[^/]*lock[^/]*)$|(^|\/)(node_modules|vendor|\.?venv)\//.test(f)),
      budget: contract.budget,
      used: { invocations: invocations.length, corrections: invocations.filter((i) => i.role === "debugger" || (i.role === "developer" && i.attempt > 1)).length, minutes: this.timing(id).activeMs / 60_000, tokens },
    };
  }
  private secrets(root: string, files: string[]): string[] {
    return files.filter((f) => {
      try {
        const text = readInside(root, f);
        return text !== null && looksSensitive(text);
      } catch {
        return false;
      }
    });
  }

  /** The only way to COMPLETED. `current` is the workspace as it is now: a validation of anything else is worth nothing. */
  complete(id: string, current: Revision): Verdict {
    const v = this.view(id);
    if (v.state !== "VALIDATING") throw new Error("Only a validating execution can be completed.");
    if (current.revisionId !== v.head) {
      this.ledger.recordRevision(id, current);
      this.go(id, "FIXING", "The workspace changed after it was validated.");
      return { passed: false, blocked: false, gates: [], pending: [], warnings: ["workspace changed"], smoke: smokeReport(null) };
    }
    this.idle(id);
    const verdict = evaluateGates(this.evidence(id));
    for (const g of verdict.gates) this.ledger.recordGate(id, v.head, g.gate, g.status === "pass", g.gate === "G10 smoke" ? [...g.detail, JSON.stringify(verdict.smoke)] : g.detail);
    const bad = verdict.gates.filter((g) => g.status !== "pass").map((g) => `${g.gate}: ${g.detail.join("; ")}`).join(" | ");
    if (verdict.passed) {
      this.store.tx(() => this.write(v, "COMPLETED", null, null, null));
    } else {
      // Out of budget is for the person to decide: another correction would only spend more.
      const exhausted = verdict.gates.some((g) => g.gate === "G9 budget" && g.status === "fail");
      this.go(id, verdict.blocked || exhausted ? "BLOCKED" : "FIXING", bad);
    }
    return verdict;
  }

  // ---- stopping and going on

  pause(id: string, reason: "user" | "usage_limit" | "thermal" | "interrupted", resetsAt: string | null = null) {
    this.go(id, "PAUSED", reason, resetsAt);
  }
  block(id: string, reason: string) {
    this.go(id, "BLOCKED", reason);
  }
  cancel(id: string) {
    this.go(id, "CANCELLED", "cancelled by the person");
  }
  fail(id: string, reason: string) {
    this.go(id, "FAILED", reason);
  }
  /** At startup: nothing is running, so whatever looked active was interrupted. */
  recover(only?: string[]): string[] {
    this.store.recover(only);
    const wanted = (id: unknown) => !only || only.includes(String(id));
    const open = this.rows("SELECT DISTINCT r.id, r.state, r.last_seen_ms FROM ai_runs r JOIN ai_intervals i ON i.run_id = r.id WHERE r.state IS NOT NULL AND i.ended_ms IS NULL AND i.kind IN ('active','provider','testing')").filter((r) => wanted(r.id));
    const stale = this.rows(`SELECT id FROM ai_runs WHERE state IN (${ACTIVE.map(() => "?").join(",")})`, ...ACTIVE).map((r) => String(r.id)).filter(wanted);
    this.store.tx(() => {
      for (const r of open) {
        const seen = Number(r.last_seen_ms ?? 0);
        const id = String(r.id);
        this.ledger.close(id, ["provider", "testing"], seen);
        // The time the application was closed counts as paused.
        if (ACTIVE.includes(r.state as State)) {
          this.ledger.close(id, ["active"], seen);
          this.ledger.open(id, "paused", null, seen);
        }
      }
      for (const id of stale) {
        const v = this.view(id);
        this.store.run("UPDATE ai_runs SET state = 'PAUSED', state_reason = 'interrupted', resume_to = ?, status = 'paused', reason = 'interrupted' WHERE id = ?", v.state, id);
        this.event(id, v.state, "PAUSED", "interrupted");
      }
    });
    return stale;
  }
  /**
   * Compares the workspace with what was last known before going on. If anything changed, or an invocation was lost,
   * the work on disk is tested again; nothing is repeated on the assumption that it did not happen.
   */
  resume(id: string, current: Revision): { state: State; changed: boolean; reconciled: number } {
    const v = this.view(id);
    if (v.state !== "PAUSED" && v.state !== "BLOCKED") throw new Error("Only a paused or blocked execution can be resumed.");
    const lost = this.ledger.invocations(id).filter((i) => i.status === "UNKNOWN" && !i.reconciledAt);
    const partial = lost.map((i) => this.ledger.reconcile(i.invocationId, current)).some((r) => r.changed);
    const changed = current.revisionId !== v.head || partial;
    // New human instructions since the pause make the earlier evidence void.
    const retest = !!this.rows("SELECT retest FROM ai_runs WHERE id = ?", id)[0].retest;
    this.store.run("UPDATE ai_runs SET retest = 0 WHERE id = ?", id);
    this.ledger.recordRevision(id, current);
    this.go(id, (changed || retest) && !EARLY.includes(v.resumeTo!) ? "TESTING" : v.resumeTo!);
    return { state: this.view(id).state, changed, reconciled: lost.length };
  }
}
