// The autonomous loop. MateIDE decides what happens next from what is recorded; a provider only does the one job it is
// asked for, through the executor. Nothing here needs a window, and every step can be taken again after a crash.
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import type { SandboxCapabilities, SmokeLevel } from "./capabilities.ts";
import { HumanControl, person } from "./checkpoints.ts";
import { sha256 } from "./content.ts";
import { FINAL, planError, type ExecutionController, type Plan, type PlanTask, type State } from "./execution.ts";
import type { Budget } from "./gatePolicy.ts";
import type { EvidenceStore, NewEvidence } from "./governance/evidence.ts";
import { candidateHash, completionBlockers, DEFAULT_AGENT, history, incrementProblem, missingConsultant, missingGate, pendingConditions, referable, supersededCriteria, type Blocker, type GovernanceConfig, type IncrementRecord } from "./governance/govern.ts";
import { ResourceManager, type Want } from "./governance/resources.ts";
import { contractOf, participation, preflight, ROSTER_HASH, ROSTER_VERSION, selectTeam, type ConsultPhase, type Participant } from "./governance/roster.ts";
import { metrics, traceMatrix, weakenings, type Metrics, type TraceRow } from "./governance/trace.ts";
import type { AgentExecutor, InvokeRequest, InvokeResult } from "./executor.ts";
import type { AgentRole } from "./context-builder.ts";
import { ruling, type Verdict } from "./expectations.ts";
import type { Finding } from "./findings.ts";
import { clean, type Invocation } from "./ledger.ts";
import { lineage, rows } from "./lineage.ts";
import { TechnicalDecisions, type DecisionInput } from "./registry.ts";
import { snapshot, type Revision } from "./revision.ts";
import { doneTasks, schedule, withDependents } from "./scheduler.ts";
import { Retention } from "./retention.ts";
import { nowIso } from "./store.ts";
import { checkSyntax, runSuite, type Suite, type SuiteResult, type SuiteRun } from "./testing.ts";
import type { Sandbox } from "./sandbox.ts";

export interface TestRunner {
  syntax(o: { workspace: string; files: string[]; signal?: AbortSignal }): Promise<{ ok: boolean; checked: number; detail: string }>;
  suite(s: Suite, o: { workspace: string; protectedDir: string; signal?: AbortSignal }): Promise<SuiteResult>;
}
/** The engine runs the tests itself, inside the sandbox. */
export const sandboxRunner = (sandbox: Sandbox, capabilities: SandboxCapabilities): TestRunner => {
  const run = (o: { workspace: string; protectedDir?: string; signal?: AbortSignal }): SuiteRun => ({ sandbox, capabilities, ...o });
  return { syntax: (o) => checkSyntax(run(o), o.files), suite: (s, o) => runSuite(s, run(o)) };
};

export interface WorkflowConfig {
  /** "auto" skips analysis and architecture for a small, plain request. */
  sdd: "full" | "light" | "auto";
  /** Which catalog agent answers for a role, when not the default one. */
  agents?: Partial<Record<AgentRole, string>>;
  /** Further tries after a failed or unusable answer. */
  maxRetries: number;
  /** Rounds of correction for one problem: the developer first, then the debugger. */
  maxCorrectionRounds: number;
  /** Rounds without fewer open problems than ever before. */
  maxStalled: number;
  /** Increment gates, team participation, traceability and sealed evidence. Off unless asked for. */
  governance?: GovernanceConfig;
}
const DEFAULTS: WorkflowConfig = { sdd: "auto", maxRetries: 2, maxCorrectionRounds: 2, maxStalled: 3 };
type Stored = WorkflowConfig & { protectedDir: string };

export type Action =
  | { kind: "start_planning" }
  | { kind: "invoke"; role: AgentRole; agentId?: string; requestId: string; taskId?: string; attempt?: number; findingIds?: string[]; brief?: InvokeRequest["brief"]; reason: string }
  | { kind: "apply"; role: AgentRole; agentId?: string; invocationId: string; taskId?: string; findingIds?: string[]; reason: string }
  | { kind: "run_tasks" }
  | { kind: "deliver"; reason: string }
  | { kind: "test"; reason: string }
  | { kind: "complete" }
  | { kind: "block"; code: string; detail: string }
  | { kind: "stop"; detail: string };

export interface RunStatus {
  executionId: string;
  state: State;
  /** What a person should read: a request is not the same as its effect. */
  condition: "RUNNING" | "IDLE" | "INTERRUPTED" | "PAUSE_REQUESTED" | "PAUSED" | "CANCEL_REQUESTED" | "CANCELLED" | "BLOCKED" | "COMPLETED" | "FAILED";
  reason: string | null;
  activeInvocation: { id: string; role: string; taskId: string | null } | null;
  /** A provider told to stop that has not confirmed it. */
  providerStillRunning: boolean;
  tasks: { done: string[]; pending: string[]; blocked: { id: string; waitsFor: string[] }[] };
}

export interface Impact { decisionId: string | null; newDecisionId: string | null; affectedTasks: string[]; preservedTasks: string[] }
export interface Correction { instructions: string; newDecision?: DecisionInput; rejectDecisionId?: string; affectedTasks?: string[]; createdBy: string }

type Step = { seq: number; kind: string; key: string | null; revision: string | null; invocationId: string | null; at: string; data: Record<string, unknown> };
const OPEN = ["DETECTED", "INVESTIGATING", "UNRESOLVED"];
const CLOSED = ["VERIFIED", "ACCEPTED", "FALSE_POSITIVE"];

export class WorkflowLoop {
  c: ExecutionController;
  executor: AgentExecutor;
  control: HumanControl;
  decisions: TechnicalDecisions;
  private runner: TestRunner;
  private capabilities: SandboxCapabilities;
  private dataDir: string;
  readonly owner: string;
  private leaseMs: number;
  evidenceStore: EvidenceStore | null;
  resources: ResourceManager;

  constructor(o: { controller: ExecutionController; executor: AgentExecutor; runner: TestRunner; capabilities: SandboxCapabilities; /** Outside every workspace. */ dataDir: string; owner?: string; leaseMs?: number; /** Outside every workspace; required for governed executions. */ evidence?: EvidenceStore }) {
    this.c = o.controller;
    this.executor = o.executor;
    this.control = new HumanControl(o.controller);
    this.decisions = new TechnicalDecisions(o.controller.store);
    this.runner = o.runner;
    this.capabilities = o.capabilities;
    this.dataDir = resolve(o.dataDir);
    this.owner = o.owner ?? randomUUID();
    this.leaseMs = o.leaseMs ?? 15_000;
    this.evidenceStore = o.evidence ?? null;
    this.resources = new ResourceManager(o.controller.store, o.controller.clock);
  }

  // ---- records

  private steps(id: string, kind?: string, key?: string): Step[] {
    return rows(this.c.store, `SELECT * FROM ai_workflow_steps WHERE run_id = ? ${kind ? "AND kind = ?" : ""} ${key !== undefined ? "AND key = ?" : ""} ORDER BY seq`, ...[id, kind, key].filter((x): x is string => x !== undefined))
      .map((r) => ({ seq: Number(r.seq), kind: String(r.kind), key: r.key as string | null, revision: r.revision_id as string | null, invocationId: r.invocation_id as string | null, at: String(r.at), data: JSON.parse(String(r.data_json)) as Record<string, unknown> }));
  }
  private note(id: string, kind: string, key: string | null, data: Record<string, unknown> = {}, invocationId: string | null = null) {
    this.c.store.run("INSERT INTO ai_workflow_steps (run_id, kind, key, revision_id, invocation_id, data_json, at) VALUES (?,?,?,?,?,?,?)", id, kind, key, this.c.view(id).head, invocationId, JSON.stringify(data), nowIso());
  }
  config(id: string): Stored {
    const r = rows(this.c.store, "SELECT config_json FROM ai_workflows WHERE run_id = ?", id)[0];
    if (!r) throw new Error("That execution has no workflow.");
    return JSON.parse(String(r.config_json)) as Stored;
  }
  /** What happened, in order: every transition and every step of the engine. */
  timeline(id: string): { at: string; text: string }[] {
    return this.c.store.events(id, 5000).flatMap((e) => {
      const d = e.data as Record<string, unknown>;
      if (e.type === "state.changed") return [{ at: e.timestamp, seq: e.seq, text: `state ${d.from ?? "-"} -> ${d.to}${d.reason ? ` (${d.reason})` : ""}` }];
      if (e.type === "invocation.started") return [{ at: e.timestamp, seq: e.seq, text: `invoke ${d.role} [${e.agentId}]${e.taskId ? ` task ${e.taskId}` : ""}` }];
      if (/^invocation\.(completed|failed|cancelled|rate_limited|unknown)$/.test(e.type)) return [{ at: e.timestamp, seq: e.seq, text: `  ${e.type.slice(11)}${d.code ? ` ${d.code}` : ""}${(d.changedFiles as string[] | undefined)?.length ? `: ${(d.changedFiles as string[]).join(", ")}` : ""}` }];
      if (e.type === "decision.recorded") return [{ at: e.timestamp, seq: e.seq, text: `  decision recorded (${d.category})` }];
      if (e.type === "workflow.step") return [{ at: e.timestamp, seq: e.seq, text: `engine: ${d.text}` }];
      return [];
    }).sort((a, b) => a.seq - b.seq).map(({ at, text }) => ({ at, text }));
  }
  private say(id: string, text: string) {
    this.c.store.addEvent({ type: "workflow.step", runId: id, taskId: null, agentId: null, attemptId: null, data: { text: clean(text, 600) } });
  }

  // ---- starting

  startRun(r: { workspaceId: string; workspacePath: string; requirement: string; model: string; provider: string; budget?: Budget; smoke?: SmokeLevel; config?: Partial<WorkflowConfig> }): string {
    this.simulatedOnly(r.provider);
    if (r.config?.governance) this.check(r.config, r.workspacePath);
    const id = this.c.create({ workspaceId: r.workspaceId, workspacePath: r.workspacePath, prompt: r.requirement, model: r.model, provider: r.provider, budget: r.budget, smoke: r.smoke });
    this.attach(id, r.config ?? {}, join(this.dataDir, "protected", id));
    return id;
  }
  /** Refuses to start, saying why, when a selected agent could not do its part. */
  private check(config: Partial<WorkflowConfig>, workspacePath: string) {
    if (!this.evidenceStore) throw new Error("PREFLIGHT_FAILED: a governed execution needs an evidence store.");
    const ws = resolve(workspacePath);
    const root = this.evidenceStore.root;
    if (root === ws || root.startsWith(ws + sep) || ws.startsWith(root + sep)) throw new Error("PREFLIGHT_FAILED: the evidence store must be outside the workspace.");
    const g = config.governance!;
    const issues = preflight({ selected: selectTeam(g.profile, g.extra), profiles: this.executor.agentProfiles(), agents: config.agents });
    if (issues.length) throw new Error(`PREFLIGHT_FAILED: ${issues.map((i) => `${i.agentId} ${i.code}: ${i.detail}`).join(" | ")}`);
  }
  private attach(id: string, config: Partial<WorkflowConfig>, protectedDir: string) {
    mkdirSync(protectedDir, { recursive: true, mode: 0o700 });
    this.c.store.run("INSERT INTO ai_workflows (run_id, config_json) VALUES (?,?)", id, JSON.stringify({ ...DEFAULTS, ...config, protectedDir }));
  }
  /** Real providers stay switched off for the loop until what they may be sent and written is settled. */
  private simulatedOnly(provider: string) {
    if ([provider, ...this.executor.overriddenProviders()].some((p) => this.executor.providerOf(p) !== "fake")) throw new Error("REAL_PROVIDERS_DISABLED: the workflow loop only runs with simulated providers.");
  }

  // ---- one controller at a time

  private lease(id: string): boolean {
    const now = this.c.clock();
    return this.c.store.run("UPDATE ai_workflows SET owner = ?, lease_until = ? WHERE run_id = ? AND (owner IS NULL OR owner = ? OR lease_until < ?)", this.owner, now + this.leaseMs, id, this.owner, now) === 1;
  }
  private release(id: string) {
    this.c.store.run("UPDATE ai_workflows SET owner = NULL, lease_until = NULL WHERE run_id = ? AND owner = ?", id, this.owner);
  }
  private holder(id: string): { owner: string | null; live: boolean; request: "PAUSE" | "CANCEL" | null; now: boolean } {
    const r = rows(this.c.store, "SELECT owner, lease_until, request, request_now FROM ai_workflows WHERE run_id = ?", id)[0];
    return { owner: r.owner as string | null, live: !!r.owner && Number(r.lease_until) >= this.c.clock(), request: r.request as "PAUSE" | "CANCEL" | null, now: !!r.request_now };
  }

  /** Takes steps until the execution finishes, stops for a reason, or `maxSteps` is reached. */
  async run(id: string, o: { maxSteps?: number; onStep?: (action: Action) => void } = {}): Promise<RunStatus & { busy?: boolean }> {
    this.simulatedOnly(this.c.store.getRun(id)!.provider!);
    if (!this.lease(id)) return { ...this.getRunStatus(id), busy: true };
    const beat = setInterval(() => this.lease(id), Math.max(10, this.leaseMs / 3));
    try {
      // A hard limit on top of every other one.
      for (let n = 0; n < (o.maxSteps ?? 500); n++) {
        if (!this.lease(id)) break;
        if (this.obey(id)) break;
        const action = this.next(id);
        o.onStep?.(action);
        if (action.kind === "stop") break;
        if (!(await this.act(id, action))) break;
      }
      this.obey(id);
    } finally {
      clearInterval(beat);
      this.release(id);
    }
    return this.getRunStatus(id);
  }

  /** A pause or a cancellation asked for takes effect here, between steps. */
  private obey(id: string): boolean {
    const { request } = this.holder(id);
    if (!request) return false;
    const { state } = this.c.view(id);
    this.c.store.run("UPDATE ai_workflows SET request = NULL, request_now = 0 WHERE run_id = ?", id);
    if (FINAL.includes(state)) return true;
    if (request === "CANCEL") this.c.cancel(id);
    else if (state !== "PAUSED" && state !== "BLOCKED") {
      this.checkpoint(id);
      this.c.pause(id, "user");
    }
    return true;
  }

  // ---- what comes next (reads only)

  /** The next action, from what is recorded. Asking twice gives the same answer. */
  next(id: string): Action {
    const v = this.c.view(id);
    switch (v.state) {
      case "CREATED": return { kind: "start_planning" };
      case "PLANNING": return this.planning(id);
      case "READY": return this.writeTests(id) ?? { kind: "run_tasks" };
      case "RUNNING": return this.running(id);
      case "TESTING": return { kind: "test", reason: "the engine runs the suites of this revision" };
      case "REVIEWING": return this.judging(id, "reviewer");
      case "QA": return this.judging(id, "qa");
      case "FIXING": return this.fixing(id);
      case "VALIDATING": return this.validating(id);
      default: return { kind: "stop", detail: v.reason ?? v.state };
    }
  }

  private requirementText(id: string): string | null {
    try {
      return this.c.requirement(id);
    } catch {
      return null;
    }
  }
  private replans(id: string): number {
    return this.control.interventions(id).filter((i) => i.action === "REPLAN").length;
  }
  private invocationsOf(id: string, base: string): (Invocation & { key: string })[] {
    const keys = new Map(rows(this.c.store, "SELECT id, request_key FROM ai_invocations WHERE run_id = ? AND request_key IS NOT NULL", id).map((r) => [String(r.id), String(r.request_key)]));
    return this.c.ledger.invocations(id).flatMap((i) => (keys.get(i.invocationId)?.startsWith(`${base}#`) ? [{ ...i, key: keys.get(i.invocationId)! }] : []));
  }
  /** The kept answer of a completed invocation that was not rejected afterwards. */
  private answer(id: string, base: string): { invocationId: string; output: Record<string, unknown> } | null {
    const rejected = new Set(this.steps(id, "rejected").map((s) => s.invocationId));
    for (const i of this.invocationsOf(id, base).reverse()) {
      if (i.status !== "COMPLETED" || rejected.has(i.invocationId)) continue;
      const saved = rows(this.c.store, "SELECT result_json FROM ai_invocation_results WHERE invocation_id = ?", i.invocationId)[0];
      // A project that keeps no responses still has them in this process; after a restart the question is asked again.
      const held = this.c.store.vault.get(`out:${i.invocationId}`);
      const output = held ? (JSON.parse(held) as Record<string, unknown>) : saved && (JSON.parse(String(saved.result_json)) as InvokeResult).output;
      if (output) return { invocationId: i.invocationId, output };
    }
    return null;
  }
  /** One more try of the same work, or the reason there are none left. A new try always has a new id. */
  private ask(id: string, base: string, action: Omit<Extract<Action, { kind: "invoke" }>, "kind" | "requestId">): Action {
    const rejected = this.steps(id, "rejected");
    const before = this.invocationsOf(id, base);
    const bad = before.filter((i) => i.status === "FAILED" || rejected.some((r) => r.invocationId === i.invocationId));
    // Tries made before the person last stepped in do not count against the new attempt.
    const since = this.lastPersonMark(id);
    const counted = bad.filter((i) => i.startedAt > since);
    if (counted.length > this.config(id).maxRetries) {
      const why = rejected.filter((r) => counted.some((i) => i.invocationId === r.invocationId)).at(-1)?.data.why ?? counted.at(-1)!.error;
      return { kind: "block", code: "RETRIES_EXHAUSTED", detail: `${action.role} did not give a usable answer in ${counted.length} tries: ${why ?? "no detail"}` };
    }
    const why = rejected.filter((r) => before.some((i) => i.invocationId === r.invocationId)).at(-1)?.data.why;
    const brief = [...(action.brief ?? []), ...(why ? [{ name: "rejection", text: `The previous answer was rejected: ${why}` }] : [])];
    return { kind: "invoke", ...action, brief, requestId: `${base}#${before.length + 1}` };
  }
  private lastPersonMark(id: string): string {
    const stepped = this.steps(id, "person").at(-1)?.at ?? "";
    const said = this.control.interventions(id).filter((i) => i.action !== "PAUSE" && i.action !== "RESUME").at(-1)?.createdAt ?? "";
    return stepped > said ? stepped : said;
  }

  private trivial(id: string): boolean {
    const text = this.requirementText(id) ?? "";
    return text.length <= 200 && text.split(/[.;\n]+/).filter((s) => s.trim()).length <= 2;
  }
  private planning(id: string): Action {
    const cfg = this.config(id);
    const round = this.replans(id);
    const full = cfg.sdd === "full" || (!!cfg.governance && cfg.governance.profile !== "MINIMAL") || (cfg.sdd === "auto" && !this.trivial(id));
    if (full) {
      const spec = this.spec(id);
      if (!spec || spec.round !== round) {
        const said = this.answer(id, `analyst:${round}`);
        return said ? { kind: "apply", role: "analyst", invocationId: said.invocationId, reason: "record the specification" } : this.ask(id, `analyst:${round}`, { role: "analyst", reason: "analyse and specify the requirement" });
      }
      const blocking = spec.questions.filter((q) => q.blocking);
      if (blocking.length) return { kind: "block", code: "AMBIGUOUS_REQUIREMENT", detail: blocking.map((q) => q.text).join(" | ") };
      if (!this.answer(id, `architect:${round}`)) return this.ask(id, `architect:${round}`, { role: "architect", brief: this.specBrief(id), reason: "decide the architecture" });
    }
    const consult = this.consultation(id, "planning");
    if (consult) return consult;
    const base = `planner:${round}`;
    const said = this.answer(id, base);
    return said ? { kind: "apply", role: "planner", invocationId: said.invocationId, reason: "check and accept the plan" } : this.ask(id, base, { role: "planner", brief: [...this.specBrief(id), ...this.concerns(id)], reason: "plan the work" });
  }

  spec(id: string): { round: number; statements: { id: string; text: string; kind: string; mandatory: boolean }[]; questions: { text: string; blocking: boolean }[] } | null {
    for (const l of lineage(this.c.store, id)) {
      const s = this.steps(l.executionId, "spec").at(-1);
      if (!s) continue;
      const held = this.c.store.vault.get(`spec:${s.invocationId}`);
      if (held) return JSON.parse(held) as never;
      // Not kept and not in memory: it is analysed again.
      return s.data.kept === false ? null : (s.data as never);
    }
    return null;
  }
  private specBrief(id: string): NonNullable<InvokeRequest["brief"]> {
    const spec = this.spec(id);
    if (!spec) return [];
    return [{ name: "specification", text: `Specification (only EXPLICIT and CONSTRAINT come from the request; the rest is inferred and yields to the person):\n${spec.statements.map((s) => `${s.id} [${s.kind}${s.mandatory ? ", mandatory" : ""}] ${s.text}`).join("\n")}` }];
  }

  /** What consultants raised before planning reaches the planner; it is advice, not a requirement. */
  private concerns(id: string): NonNullable<InvokeRequest["brief"]> {
    const said = this.steps(id, "consulted").flatMap((s) => ((s.data.said as string[] | undefined) ?? []).map((x) => `${s.key}: ${x}`));
    return said.length ? [{ name: "concerns", text: `Concerns raised by consulted specialists:\n${said.join("\n")}` }] : [];
  }
  private protectedPath(dir: string, module: string): string {
    const full = resolve(dir, `${module.replaceAll(".", "/")}.py`);
    if (!/^[A-Za-z_]\w*(\.[A-Za-z_]\w*)*$/.test(module) || !full.startsWith(dir + sep)) throw new Error(`Bad suite module: ${module}`);
    return full;
  }
  private missingTests(id: string): Suite[] {
    const dir = this.config(id).protectedDir;
    return (this.c.plan(id)?.suites ?? []).filter((s) => s.protected && !existsSync(this.protectedPath(dir, s.module)));
  }
  /** Protected tests are written by QA before anyone implements, and kept where no developer can reach them. */
  private writeTests(id: string): Action | null {
    const missing = this.missingTests(id);
    if (!missing.length) return null;
    // A rewrite asked for by the person is new work, not the earlier answer again.
    const base = `tests:${this.replans(id)}.${this.steps(id, "person", "expectation").length}:${missing.map((s) => s.id).join(",")}`;
    const said = this.answer(id, base);
    if (said) return { kind: "apply", role: "test_author", invocationId: said.invocationId, reason: "store the protected tests" };
    return this.ask(id, base, { role: "test_author", brief: [{ name: "suites", text: `Write these protected test modules:\n${missing.map((s) => `${s.module} (suite ${s.id}, criteria ${s.criteria.join(", ")}${s.smoke ? ", smoke" : ""})`).join("\n")}` }], reason: "independent QA writes the acceptance tests" });
  }

  private running(id: string): Action {
    const plan = this.c.plan(id)!;
    const done = doneTasks(this.c, id);
    const head = this.c.view(id).head!;
    // Finished work is tested before more is built on it, also when the process died in between.
    if (done.size && !this.steps(id, "tested").some((s) => s.revision === head && s.data.done === [...done].sort().join()) && this.runnable(plan, done).length) return { kind: "deliver", reason: "test what was delivered" };
    const gate = this.increment(id);
    if (gate) return gate;
    const s = schedule(plan, done);
    if (!s.pending.length) return { kind: "deliver", reason: "every task is done" };
    if (!s.next) return { kind: "block", code: "NO_PROGRESS_POSSIBLE", detail: s.blocked.map((b) => `${b.task.id} waits for ${b.waitsFor.join(", ")}`).join("; ") };
    return this.develop(id, s.next);
  }
  private develop(id: string, task: PlanTask): Action {
    const agent = task.agent ?? this.config(id).agents?.developer;
    const sentBack = this.config(id).governance ? this.steps(id, "increment_rejected", task.id).at(-1) : undefined;
    if (agent && !this.executor.agentProfiles().some((a) => a.id === agent && a.enabled && a.role === "developer")) return { kind: "block", code: "NO_COMPATIBLE_AGENT", detail: `Task ${task.id} needs ${agent}, which is not an enabled developer.` };
    const redo = this.steps(id, "redo", task.id).length;
    const stuck = this.stuck(id, task.id);
    if (stuck) return stuck;
    const interrupted = this.c.ledger.invocations(id).some((i) => i.role === "developer" && i.taskId === task.id && i.status === "UNKNOWN");
    const brief = [
      ...(redo ? [{ name: "redo", text: "This task was done before and is sent back because of a new instruction of the person." }] : []),
      ...(sentBack ? [{ name: "increment rejection", text: `The independent check of this task did not pass:\n${(sentBack.data.reasons as string[]).join("\n")}` }] : []),
      ...(interrupted ? [{ name: "interrupted", text: "A previous attempt was interrupted: the files may be partly written. Check them." }] : []),
    ];
    return this.ask(id, `dev:${task.id}:${this.replans(id)}.${redo}`, { role: "developer", taskId: task.id, attempt: sentBack ? 2 : 1, brief, reason: `task ${task.id}: ${task.title}` });
  }

  /** While tasks remain, only the suites whose criteria are completely built are expected to pass. */
  private runnable(plan: Plan, done: ReadonlySet<string>): Suite[] {
    if (plan.tasks.every((t) => done.has(t.id))) return plan.suites;
    const built = (criterion: string) => plan.tasks.filter((t) => t.criteria.includes(criterion)).every((t) => done.has(t.id));
    return plan.suites.filter((s) => s.criteria.length && s.criteria.every(built));
  }

  private judging(id: string, role: "reviewer" | "qa"): Action {
    if (role === "reviewer") {
      const first = this.increment(id) ?? this.consultation(id, "review");
      if (first) return first;
    }
    const head = this.c.view(id).head!;
    const current = role === "reviewer" ? this.c.review(id) : this.c.qa(id);
    const base = `${role}:${head}`;
    const incomplete = this.steps(id, "incomplete").filter((s) => s.revision === head && s.key === role);
    const invocations = this.invocationsOf(id, base).filter((i) => i.status === "COMPLETED");
    const last = invocations.at(-1);
    if (current && last && !incomplete.some((s) => s.invocationId === last.invocationId)) return { kind: "apply", role, invocationId: last.invocationId, reason: `apply the ${role} answer` };
    if (incomplete.length >= 2) return { kind: "block", code: "UNRESOLVED", detail: `The ${role} left mandatory points without a verdict twice.` };
    return this.ask(id, base, { role, brief: this.specBrief(id), reason: role === "reviewer" ? "independent review" : "independent validation" });
  }

  private validating(id: string): Action {
    const v = this.c.view(id);
    const after = this.steps(id, "person").at(-1)?.seq ?? 0;
    const failed = this.steps(id, "not_validated").filter((s) => s.revision === v.head && s.seq > after);
    if (failed.length) return { kind: "block", code: "VALIDATION_UNRESOLVED", detail: String(failed.at(-1)!.data.detail) };
    const pending = schedule(this.c.plan(id)!, doneTasks(this.c, id)).pending;
    if (pending.length) return { kind: "block", code: "TASKS_PENDING", detail: pending.map((t) => t.id).join(", ") };
    const conflicts = this.decisionConflicts(id);
    if (conflicts.length) return { kind: "block", code: "DECISION_PENDING", detail: conflicts.join("; ") };
    const [blocker] = this.blockers(id);
    if (blocker) return { kind: "block", code: blocker.code, detail: blocker.detail };
    return { kind: "complete" };
  }
  /** An agent's proposal about something a person already decided waits for that person. */
  private decisionConflicts(id: string): string[] {
    const all = this.decisions.list(id);
    const human = all.filter((d) => d.status === "HUMAN_APPROVED");
    return all.filter((d) => d.status === "PROPOSED" && human.some((h) => h.category === d.category && h.title.toLowerCase() === d.title.toLowerCase() && h.decision !== d.decision)).map((d) => `${d.title}: an agent proposes "${d.decision}" against a decision of the person`);
  }

  // ---- correcting

  private detail(id: string, f: Finding): string {
    const binding = this.c.findings.testBinding(f.id);
    const result = binding && this.c.results(id, this.c.view(id).head!).find((r) => r.suiteId === binding.suiteId);
    return result?.detail ?? f.message;
  }
  /** The task a finding belongs to: by the file it names, or by the criteria of the suite that found it. */
  private taskOf(id: string, f: Finding): PlanTask {
    const plan = this.c.plan(id)!;
    const binding = this.c.findings.testBinding(f.id);
    const criteria = binding ? (plan.suites.find((s) => s.id === binding.suiteId)?.criteria ?? []) : f.criterion ? [f.criterion] : [];
    const done = doneTasks(this.c, id);
    return plan.tasks.find((t) => f.file && t.files.includes(f.file)) ?? [...plan.tasks].reverse().find((t) => done.has(t.id) && t.criteria.some((k) => criteria.includes(k))) ?? plan.tasks.find((t) => t.criteria.some((k) => criteria.includes(k))) ?? plan.tasks.at(-1)!;
  }
  /** Corrections made since the person last stepped in. */
  private corrections(id: string): Step[] {
    const after = this.steps(id, "person").at(-1)?.seq ?? 0;
    return this.steps(id, "correction").filter((s) => s.seq > after);
  }

  private fixing(id: string): Action {
    const tests = this.writeTests(id);
    if (tests) return tests;
    if (this.config(id).governance) {
      const done = doneTasks(this.c, id);
      const back = this.c.plan(id)!.tasks.find((t) => !done.has(t.id) && this.steps(id, "increment_rejected", t.id).length);
      if (back) return this.develop(id, back);
    }
    const head = this.c.view(id).head!;
    const open = this.c.findings.list(id).filter((f) => f.blocking && OPEN.includes(f.status));
    if (!open.length) {
      if (this.steps(id, "retest").filter((s) => s.revision === head).length >= 2) return { kind: "block", code: "UNRESOLVED", detail: "Nothing is left to correct and the work still does not pass." };
      return { kind: "deliver", reason: "nothing to correct: test again" };
    }
    const task = this.taskOf(id, open[0]);
    const group = open.filter((f) => this.taskOf(id, f).id === task.id).slice(0, 10);
    const corrections = this.corrections(id);
    const rounds = Math.max(...group.map((f) => corrections.filter((s) => s.key === f.fingerprint).length));
    const cfg = this.config(id);
    if (rounds >= cfg.maxCorrectionRounds) return { kind: "block", code: "NO_PROGRESS", detail: `Still failing after ${rounds} corrections with two strategies: ${group.map((f) => f.message).join(" | ")}` };
    // Over the whole execution: fixing one thing and breaking another is not progress.
    const counts = [...new Map(corrections.map((s) => [s.data.round as string, s.data.open as number])).values()];
    const best = counts.length ? Math.min(...counts.slice(0, -cfg.maxStalled)) : Infinity;
    if (counts.length > cfg.maxStalled && Math.min(...counts.slice(-cfg.maxStalled), open.length) >= best) return { kind: "block", code: "NO_PROGRESS", detail: `${cfg.maxStalled} rounds without fewer open problems (${counts.join(", ")}, now ${open.length}).` };

    // 1. what kind of failure it is
    for (const f of group) {
      if (!this.c.findings.testBinding(f.id) || this.steps(id, "class", f.fingerprint).some((s) => s.seq > (this.steps(id, "person").at(-1)?.seq ?? 0))) continue;
      const detail = this.detail(id, f);
      // A crash of the product needs no opinion. A wrong value does: the code or the expectation can be at fault.
      if (!/AssertionError/.test(detail)) continue;
      const base = `validate:${f.fingerprint}:${this.replans(id)}`;
      const said = this.answer(id, base);
      if (said) return { kind: "apply", role: "validator", invocationId: said.invocationId, findingIds: [f.id], reason: "record the classification" };
      return this.ask(id, base, { role: "validator", findingIds: [f.id], brief: this.testBrief(id, f), reason: "classify the failure" });
    }
    const classes = new Map(this.steps(id, "class").map((s) => [s.key!, s.data.class as string]));
    for (const f of group) {
      const kind = classes.get(f.fingerprint);
      if (kind === "EXPECTATION") return { kind: "block", code: "EXPECTATION_DISPUTED", detail: `The expectation of ${f.message} looks wrong. A person decides; the developer is not asked to satisfy it.` };
      if (kind === "ARCHITECTURE") return { kind: "block", code: "ARCHITECTURE_ERROR", detail: `The failure comes from the design: ${f.message}. It needs a new plan.` };
      if (kind === "INSUFFICIENT_EVIDENCE") return { kind: "block", code: "INSUFFICIENT_EVIDENCE", detail: `It cannot be told whether the code or the expectation is wrong: ${f.message}` };
    }

    // 2. diagnose, 3. correct. A second round changes who corrects.
    const signature = sha256(group.map((f) => f.fingerprint).sort().join()).slice(0, 12);
    const round = `${signature}:${rounds}`;
    const ids = group.map((f) => f.id);
    const fix = `fix:${round}:${this.replans(id)}`;
    if (this.answer(id, fix)) return { kind: "apply", role: rounds ? "debugger" : "developer", invocationId: this.answer(id, fix)!.invocationId, findingIds: ids, reason: "test the correction" };
    if (rounds > 0) {
      const history = corrections.filter((s) => group.some((f) => f.fingerprint === s.key)).map((s) => `- ${s.data.strategy}: ${s.data.instructions}`);
      return this.ask(id, fix, { role: "debugger", taskId: task.id, findingIds: ids, brief: [{ name: "history", text: `Already tried without success:\n${[...new Set(history)].join("\n")}` }], reason: "change of strategy: the debugger corrects" });
    }
    const diagnosis = this.answer(id, `diagnose:${round}`);
    if (!diagnosis) return this.ask(id, `diagnose:${round}`, { role: "diagnostician", findingIds: ids, brief: this.testBrief(id, group[0]), reason: "find the cause" });
    const d = diagnosis.output as { cause: string; instructions: string; check: string };
    return this.ask(id, fix, { role: "developer", taskId: task.id, attempt: 2, findingIds: ids, brief: [{ name: "corrective task", text: `Corrective task.\nCause: ${d.cause}\nDo: ${d.instructions}\nCheck: ${d.check}` }], reason: `corrective task for ${task.id}` });
  }
  private testBrief(id: string, f: Finding): NonNullable<InvokeRequest["brief"]> {
    const binding = this.c.findings.testBinding(f.id);
    const suite = binding && this.c.plan(id)!.suites.find((s) => s.id === binding.suiteId);
    return suite ? [{ name: "failure", text: `Failing test ${binding!.testCaseId ?? suite.id} (suite ${suite.id}${suite.protected ? ", written by QA" : ""}): ${this.detail(id, f)}` }] : [];
  }

  // ---- doing it

  /** false = stop taking steps. */
  private async act(id: string, a: Action): Promise<boolean> {
    const workspace = this.c.store.getRun(id)!.workspacePath;
    switch (a.kind) {
      case "start_planning":
        this.c.startPlanning(id, this.hash(id));
        return true;
      case "block":
        this.say(id, `blocked: ${a.code}. ${a.detail}`);
        this.c.block(id, `${a.code}: ${a.detail}`);
        return false;
      case "run_tasks":
        if (await this.testsCompile(id)) this.c.run(id);
        return true;
      case "invoke": return this.invoke(id, a);
      case "apply":
        this.apply(id, a);
        return true;
      case "deliver": {
        this.say(id, a.reason);
        if (this.c.view(id).state === "FIXING") {
          if (!this.c.findings.list(id).some((f) => f.blocking && OPEN.includes(f.status))) this.note(id, "retest", null);
          this.c.fixDelivered(id, this.hash(id));
        } else this.c.delivered(id, this.hash(id));
        this.checkpoint(id);
        return true;
      }
      case "test":
        await this.test(id, workspace);
        return true;
      case "complete": {
        if (this.config(id).governance) this.seal(id, { type: "traceability", category: "reports", name: "traceability.json", content: { trace: this.trace(id), roster: this.roster(id), metrics: this.metrics(id), rosterVersion: ROSTER_VERSION, rosterHash: ROSTER_HASH }, attemptId: `complete-${this.c.view(id).head!.slice(0, 12)}`, invocationId: null, taskId: null, author: "engine", agentId: null });
        const verdict = this.c.complete(id, this.hash(id));
        if (verdict.passed) this.say(id, `verified: ${verdict.gates.length} gates pass; smoke ${verdict.smoke.smokeLevel ?? "none"}`);
        else {
          const detail = verdict.gates.filter((g) => g.status !== "pass").map((g) => `${g.gate}: ${g.detail.join("; ")}`).join(" | ");
          // A changed workspace is new work to validate, not a failed validation of it.
          if (!verdict.warnings.includes("workspace changed")) this.note(id, "not_validated", null, { detail: clean(detail, 800) });
          this.say(id, `gates did not pass: ${detail || verdict.warnings.join("; ")}`);
        }
        return !verdict.passed;
      }
      default:
        return false;
    }
  }

  /** A test that does not even compile is QA's error: it is written again, and no developer is asked to satisfy it. */
  private async testsCompile(id: string): Promise<boolean> {
    const dir = this.config(id).protectedDir;
    const suites = this.c.plan(id)!.suites.filter((s) => s.protected);
    const files = suites.map((s) => this.protectedPath(dir, s.module).slice(dir.length + 1));
    if (!files.length) return true;
    const checked = await this.runner.syntax({ workspace: dir, files });
    if (checked.ok) return true;
    for (const s of suites) rmSync(this.protectedPath(dir, s.module), { force: true });
    const author = this.c.ledger.invocations(id).filter((i) => i.role === "test_author" && i.status === "COMPLETED").at(-1);
    if (!author) {
      this.c.block(id, `VALIDATION_ERROR: the protected tests do not compile. ${checked.detail}`);
      return false;
    }
    this.note(id, "rejected", null, { why: clean(`the test does not compile: ${checked.detail}`, 600) }, author.invocationId);
    this.say(id, `rejected the protected tests, they do not compile: ${checked.detail}`);
    return false;
  }

  private hash(id: string): Revision {
    const now = snapshot(this.c.store.getRun(id)!.workspacePath, null);
    const head = this.c.view(id).head;
    const known = head ? this.c.ledger.revision(id, head) : null;
    return known && known.sourceHash === now.sourceHash && known.testHash === now.testHash && known.configurationHash === now.configurationHash ? known : now;
  }

  private checkpoint(id: string) {
    const current = this.hash(id);
    if (current.revisionId !== this.c.view(id).head) return;
    const done = [...doneTasks(this.c, id)].filter((t) => this.c.plan(id)?.tasks.some((p) => p.id === t));
    const cp = this.control.checkpoint(id, current, { completedTasks: done, protectedDir: this.config(id).protectedDir });
    this.note(id, "checkpoint", done.at(-1) ?? null, { checkpointId: cp.id, done });
  }

  /** Runs the executor, watching for a request to stop, and turns what comes back into the next state. */
  private async invoke(id: string, a: Extract<Action, { kind: "invoke" }>): Promise<boolean> {
    const stop = new AbortController();
    const watch = setInterval(() => {
      try {
        const h = this.holder(id);
        if (h.request === "CANCEL" || (h.request === "PAUSE" && h.now)) stop.abort();
      } catch {
        stop.abort(); // the records cannot be read any more
      }
    }, 20);
    this.say(id, a.reason);
    let r: InvokeResult;
    try {
      const { kind: _, reason: __, ...request } = a;
      const cfg = this.config(id);
      const task = a.taskId ? this.c.plan(id)!.tasks.find((t) => t.id === a.taskId) : undefined;
      const agentId = a.agentId ?? (a.role === "developer" ? task?.agent : undefined) ?? cfg.agents?.[a.role] ?? (cfg.governance ? DEFAULT_AGENT[a.role] : undefined);
      // Only writers need their files to themselves; readers work on a copy.
      const wants: Want[] = cfg.governance && task && (a.role === "developer" || a.role === "debugger")
        ? task.files.map((f) => ({ kind: "path", name: join(this.c.store.getRun(id)!.workspacePath, f), mode: "write" })) : [];
      const contract = cfg.governance && agentId ? contractOf(agentId) : undefined;
      const lock = this.locked(id, wants, stop);
      if (!lock.ok) {
        this.say(id, `paused (interrupted): ${lock.detail}`);
        this.c.pause(id, "interrupted");
        return false;
      }
      try {
        r = await this.executor.invoke({ ...request, executionId: id, agentId, signal: stop.signal, ...(contract?.contextBudget && { maxContextTokens: contract.contextBudget }) });
      } finally {
        lock.release();
      }
      if (cfg.governance && r.invocationId) this.record(id, a, r, agentId!);
    } finally {
      clearInterval(watch);
    }
    return this.settle(id, a, r);
  }

  private settle(id: string, a: Extract<Action, { kind: "invoke" }>, r: InvokeResult): boolean {
    const pause = (reason: "user" | "usage_limit" | "thermal" | "interrupted", detail: string, resetsAt: string | null = null) => {
      this.say(id, `paused (${reason}): ${detail}`);
      this.c.pause(id, reason, resetsAt);
      return false;
    };
    const block = (detail: string) => {
      this.say(id, `blocked: ${r.code}. ${detail}`);
      this.c.block(id, `${r.code}: ${detail}`);
      return false;
    };
    switch (r.status) {
      case "COMPLETED":
        if (r.output) this.c.store.vault.set(`out:${r.invocationId}`, JSON.stringify(r.output));
        if (r.code === "EVIDENCE_REJECTED") {
          this.note(id, "rejected", null, { why: r.detail }, r.invocationId);
          return true;
        }
        this.apply(id, { kind: "apply", role: a.role, agentId: a.agentId, invocationId: r.invocationId!, taskId: a.taskId, findingIds: a.findingIds, reason: a.reason }, r.output);
        return true;
      case "RATE_LIMITED": return pause("usage_limit", r.detail, r.resetsAt);
      case "UNKNOWN": return pause("interrupted", "the result of an invocation is unknown; it is not repeated on its own");
      case "CANCELLED":
        if (this.holder(id).request) return false; // taken up between steps
        return pause(r.code === "THERMAL" ? "thermal" : "interrupted", r.detail);
      case "FAILED": return true; // the next step retries with a new id, up to the limit
      case "REFUSED":
        if (r.code === "DUPLICATE" || r.code === "BUSY") return false;
        if (r.code === "THERMAL") return pause("thermal", r.detail);
        if (r.code === "UNKNOWN_PENDING" || r.code === "REVISION_CHANGED" || r.code === "STILL_RUNNING") return pause("interrupted", r.detail);
        return block(r.detail);
    }
  }

  /** What an accepted answer changes. Each branch can be repeated after a crash. */
  private apply(id: string, a: Extract<Action, { kind: "apply" }>, live?: Record<string, unknown> | null) {
    const saved = rows(this.c.store, "SELECT result_json FROM ai_invocation_results WHERE invocation_id = ?", a.invocationId)[0];
    const output = (live ?? (saved && (JSON.parse(String(saved.result_json)) as InvokeResult).output) ?? {}) as Record<string, unknown>;
    const reject = (why: string) => {
      this.note(id, "rejected", null, { why: clean(why, 600) }, a.invocationId);
      this.say(id, `rejected the ${a.role} answer: ${why}`);
    };
    for (const d of this.decisions.list(id).filter((d) => d.invocationId === a.invocationId && d.status === "PROPOSED")) {
      // A proposal never steps over what a person decided about the same thing.
      const against = this.decisions.list(id).some((h) => h.status === "HUMAN_APPROVED" && h.category === d.category && h.title.toLowerCase() === d.title.toLowerCase() && h.decision !== d.decision);
      if (against) this.say(id, `the proposal "${d.title}: ${d.decision}" contradicts a decision of the person and is not adopted`);
      else this.decisions.autoApprove(id, d.id);
    }
    switch (a.role) {
      case "analyst": {
        const text = `${this.requirementText(id) ?? ""}`.toLowerCase().replace(/\s+/g, " ");
        const statements = (output.statements as { id: string; text: string; kind: string; quote: string; mandatory: boolean }[]).map((s) => {
          // "Explicit" is only what can be found in the request.
          const quoted = !!s.quote.trim() && text.includes(s.quote.toLowerCase().replace(/\s+/g, " ").trim());
          const kind = (s.kind === "EXPLICIT" || s.kind === "CONSTRAINT") && !quoted ? "INFERRED" : s.kind;
          return { id: s.id, text: clean(s.text), kind, mandatory: s.mandatory && (kind === "EXPLICIT" || kind === "CONSTRAINT") };
        });
        const questions = (output.questions as { text: string; blocking: boolean }[]).map((q) => ({ text: clean(q.text), blocking: q.blocking }));
        const spec = { round: this.replans(id), statements, questions };
        const mode = new Retention(this.c.store).policy(this.c.store.getRun(id)!.workspaceId).mode;
        if (mode === "FULL_REDACTED") this.note(id, "spec", null, spec, a.invocationId);
        else {
          // Its words repeat the requirement: only its shape is kept.
          this.c.store.vault.set(`spec:${a.invocationId}`, JSON.stringify(spec));
          this.note(id, "spec", null, { ...spec, kept: false, statements: statements.map((s) => ({ ...s, text: `[not kept: ${mode}]` })), questions: questions.map((q) => ({ ...q, text: `[not kept: ${mode}]` })) }, a.invocationId);
        }
        return;
      }
      case "planner": {
        const plan = output.plan as Plan;
        const missing = (this.spec(id)?.statements ?? []).filter((s) => s.mandatory && !plan.criteria?.some((c) => c.id === s.id && c.mandatory)).map((s) => s.id);
        const known = this.executor.agentProfiles();
        const error = planError(plan) ?? (missing.length ? `every mandatory requirement needs a mandatory criterion with its id; missing ${missing.join(", ")}` : null);
        if (error) return reject(error);
        const stranger = plan.tasks.find((t) => t.agent && !known.some((k) => k.id === t.agent && k.enabled && k.role === "developer"));
        if (stranger) {
          this.say(id, `blocked: no compatible agent for ${stranger.id}`);
          return this.c.block(id, `NO_COMPATIBLE_AGENT: task ${stranger.id} needs ${stranger.agent}, which is not an enabled developer.`);
        }
        try {
          const before = this.c.plan(id);
          const done = before ? doneTasks(this.c, id) : new Set<string>();
          this.c.acceptPlan(id, plan, this.capabilities);
          if (before) this.voidChanged(id, before, plan, done);
          this.say(id, `plan accepted: ${plan.tasks.length} task(s), ${plan.criteria.length} criteria, ${plan.suites.length} suite(s)`);
        } catch (e) {
          reject(e instanceof Error ? e.message : String(e));
        }
        return;
      }
      case "test_author": {
        const dir = this.config(id).protectedDir;
        const missing = this.missingTests(id);
        const tests = output.tests as { module: string; content: string }[];
        const lacking = missing.filter((s) => !tests.some((t) => t.module === s.module && t.content.trim()));
        if (lacking.length) return reject(`no test was given for ${lacking.map((s) => s.module).join(", ")}`);
        for (const s of missing) {
          const file = this.protectedPath(dir, s.module);
          mkdirSync(dirname(file), { recursive: true });
          writeFileSync(file, tests.find((t) => t.module === s.module)!.content);
        }
        this.say(id, `protected tests written: ${missing.map((s) => s.module).join(", ")}`);
        return;
      }
      case "validator": {
        const f = this.c.findings.get(a.findingIds![0])!;
        const v = output as unknown as Verdict;
        const said = ruling(v);
        const kind = v.classification === "ENVIRONMENT_ERROR" ? "ENVIRONMENT" : v.classification === "ARCHITECTURE_ERROR" ? "ARCHITECTURE" : said === "test" ? "EXPECTATION" : said === "code" ? "IMPLEMENTATION" : "INSUFFICIENT_EVIDENCE";
        this.note(id, "class", f.fingerprint, { class: kind, evidence: clean(v.evidence, 400) }, a.invocationId);
        this.say(id, `failure classified as ${kind}: ${f.message}`);
        if (kind === "ENVIRONMENT") this.c.block(id, `ENVIRONMENT_ERROR: ${v.evidence}`);
        return;
      }
      case "developer":
      case "debugger": {
        if (this.c.view(id).state !== "FIXING") {
          // A finished task: test it now.
          if (this.c.view(id).state === "RUNNING") {
            this.c.delivered(id, this.hash(id));
            this.checkpoint(id);
          }
          return;
        }
        const open = this.c.findings.list(id).filter((f) => f.blocking && !CLOSED.includes(f.status)).length;
        const round = `${a.invocationId}`;
        const targets = (a.findingIds ?? []).map((f) => this.c.findings.get(f)!);
        const instructions = a.role === "debugger" ? "the debugger corrected it" : String(this.answerFor(id, "diagnose:", targets)?.instructions ?? "developer correction");
        this.c.store.tx(() => {
          for (const f of targets) this.note(id, "correction", f.fingerprint, { round, open, strategy: a.role, instructions: clean(instructions) }, a.invocationId);
          this.c.fixDelivered(id, this.hash(id));
        });
        this.checkpoint(id);
        return;
      }
      case "specialist": {
        const said = output as { summary: string; references: string[]; concerns: { severity: Finding["severity"]; message: string; file: string }[] };
        const known = referable(this.c, id, (this.spec(id)?.statements ?? []).map((s) => s.id));
        const invented = said.references.filter((x) => !known.has(x));
        if (!said.references.length || invented.length) return reject(invented.length ? `it refers to things that do not exist: ${invented.join(", ")}` : "it refers to nothing verifiable");
        if (this.c.view(id).state === "REVIEWING") for (const k of said.concerns.filter((k) => k.severity === "critical" || k.severity === "high")) this.c.findings.report({ executionId: id, source: "agent", severity: k.severity, message: k.message, file: k.file || null, foundAtRevision: this.c.view(id).head! });
        const keep = new Retention(this.c.store).policy(this.c.store.getRun(id)!.workspaceId).mode === "FULL_REDACTED";
        this.note(id, "consulted", a.agentId!, { concerns: said.concerns.length, references: said.references, ...(keep && { said: said.concerns.map((k) => clean(`[${k.severity}] ${k.message}`, 500)) }) }, a.invocationId);
        return;
      }
      case "increment_review":
      case "increment_qa":
        return this.applyIncrement(id, a, output as never, reject);
      case "reviewer": {
        if (this.c.view(id).state !== "REVIEWING") return;
        const state = this.c.reviewed(id);
        const review = this.c.review(id)!;
        for (const v of review.verdicts.filter((v) => !v.met)) this.c.findings.report({ executionId: id, source: "review", severity: "high", criterion: v.criterion, message: `The review says ${v.criterion} is not met.`, foundAtRevision: this.c.view(id).head! });
        if (state === "REVIEWING") {
          this.note(id, "incomplete", "reviewer", {}, a.invocationId);
          this.say(id, "the review is incomplete");
        }
        return;
      }
      case "qa":
        if (this.c.view(id).state === "QA") this.c.qaDone(id);
        return;
      default:
        return;
    }
  }
  /** After a new plan, what changed is built and tested again; an identical task stays done. */
  private voidChanged(id: string, before: Plan, after: Plan, done: ReadonlySet<string>) {
    const meaning = (p: Plan, t: PlanTask) => JSON.stringify([t.title, t.files, t.dependsOn, t.criteria.map((k) => p.criteria.find((c) => c.id === k)?.text)]);
    const changed = after.tasks.filter((t) => done.has(t.id) && before.tasks.some((b) => b.id === t.id && meaning(before, b) !== meaning(after, t))).map((t) => t.id);
    const mark = Number(rows(this.c.store, "SELECT COALESCE(MAX(rowid), 0) AS n FROM ai_invocations")[0].n);
    for (const t of withDependents(after, changed).filter((t) => done.has(t))) this.note(id, "redo", t, { mark });
    const texts = (p: Plan, s: Suite) => JSON.stringify(s.criteria.map((k) => p.criteria.find((c) => c.id === k)?.text));
    for (const s of after.suites.filter((s) => s.protected)) {
      const old = before.suites.find((b) => b.id === s.id);
      if (old && texts(before, old) !== texts(after, s)) rmSync(this.protectedPath(this.config(id).protectedDir, s.module), { force: true });
    }
  }
  private answerFor(id: string, prefix: string, targets: Finding[]): Record<string, unknown> | null {
    const signature = sha256(targets.map((f) => f.fingerprint).sort().join()).slice(0, 12);
    const rounds = Math.max(0, ...targets.map((f) => this.corrections(id).filter((s) => s.key === f.fingerprint).length));
    return this.answer(id, `${prefix}${signature}:${rounds}`)?.output ?? null;
  }

  private async test(id: string, workspace: string) {
    const plan = this.c.plan(id)!;
    const head = this.c.view(id).head!;
    const dir = this.config(id).protectedDir;
    const green = new Set(rows(this.c.store, "SELECT cases_json FROM ai_test_results WHERE run_id = ? AND revision_id != ?", id, head)
      .flatMap((r) => Object.entries(JSON.parse(String(r.cases_json ?? "{}")) as Record<string, string>).filter(([, o]) => o === "passed").map(([c]) => c)));
    const current = this.hash(id);
    // Evidence is only ever recorded against what is on disk.
    if (current.revisionId !== head) {
      this.c.pause(id, "interrupted");
      return;
    }
    const governed = !!this.config(id).governance;
    const lock = this.locked(id, governed ? [{ kind: "testenv", name: workspace, mode: "exclusive" }] : []);
    if (!lock.ok) {
      this.say(id, `paused (interrupted): ${lock.detail}`);
      this.c.pause(id, "interrupted");
      return;
    }
    try {
    await this.c.testing(id, async () => {
      const files = current.entries.filter((e) => e.type === "file").map((e) => e.path);
      this.c.recordSyntax(id, head, await this.runner.syntax({ workspace, files }));
      // A task whose developer was cut off after writing: if its suites pass on what is there, it is done. A red one is
      // not recorded, so the task is simply built again.
      const before = doneTasks(this.c, id);
      const cut = new Set(this.c.ledger.invocations(id).filter((i) => i.status === "UNKNOWN" && i.reconciledAt && i.taskId && !before.has(i.taskId)).map((i) => i.taskId!));
      const probe = cut.size ? this.runnable(plan, new Set([...before, ...cut])).filter((s) => !this.runnable(plan, before).includes(s)) : [];
      for (const s of probe) {
        const result = await this.runner.suite(s, { workspace, protectedDir: dir });
        if (result.outcome === "PASSED") this.c.recordResult(id, head, result);
      }
      const recorded = new Set(this.c.results(id, head).map((r) => r.suiteId));
      for (const s of this.runnable(plan, doneTasks(this.c, id))) if (!probe.includes(s) || !recorded.has(s.id)) this.c.recordResult(id, head, await this.runner.suite(s, { workspace, protectedDir: dir }));
    });
    } finally {
      lock.release();
    }
    const done = doneTasks(this.c, id);
    const pending = plan.tasks.some((t) => !done.has(t.id));
    const results = this.c.results(id, head);
    // Every run of every suite is its own piece of evidence: a later one never replaces it.
    if (governed) for (const r of results) if (r.resultId) this.seal(id, { type: "test-result", category: "tests", name: `${r.suiteId}.json`, content: r, attemptId: r.resultId, invocationId: null, taskId: null, author: "engine", agentId: null });
    this.say(id, `tests: ${results.map((r) => `${r.suiteId} ${r.outcome} ${r.passed}/${r.total}`).join(", ") || "no suite is due yet"}`);
    const regressions = results.flatMap((r) => Object.entries(r.cases).filter(([c, o]) => (o === "failed" || o === "error") && green.has(c)).map(([c]) => c));
    if (regressions.length) {
      this.note(id, "regression", null, { cases: regressions });
      this.say(id, `regression: ${regressions.join(", ")} passed before`);
    }
    this.note(id, "tested", null, { done: [...done].sort().join() });
    this.c.tested(id, pending);
  }

  // ---- governance

  private records(id: string): (taskId: string) => IncrementRecord[] {
    return (taskId) => this.steps(id, "increment", taskId).map((s) => s.data as unknown as IncrementRecord);
  }
  private selected(id: string): string[] {
    const g = this.config(id).governance;
    return g ? selectTeam(g.profile, g.extra) : [];
  }
  private increment(id: string): Action | null {
    if (!this.config(id).governance) return null;
    const m = missingGate(this.c, id, this.records(id));
    if (!m) return null;
    const stuck = this.stuck(id, m.task.id);
    if (stuck) return stuck;
    const base = `${m.gate}:${m.task.id}:${m.candidate.slice(0, 16)}:${this.replans(id)}.${this.steps(id, "redo", m.task.id).length}`;
    const said = this.answer(id, base);
    if (said && !this.steps(id, "increment", m.task.id).some((s) => s.invocationId === said.invocationId)) return { kind: "apply", role: m.gate, invocationId: said.invocationId, taskId: m.task.id, reason: `apply the ${m.gate} of ${m.task.id}` };
    // QA is given the criteria and the candidate, never what the reviewer concluded.
    const open = m.gate === "increment_review" ? pendingConditions(this.records(id)(m.task.id)) : [];
    const brief = open.length ? [{ name: "conditions", text: `Conditions of an earlier review, still open:\n${open.join("\n")}` }] : [];
    return this.ask(id, base, { role: m.gate, taskId: m.task.id, brief, reason: `${m.gate} of ${m.task.id}` });
  }
  /** An increment rejected more times than corrections are allowed. A person stepping in gives it new chances. */
  private stuck(id: string, taskId: string): Action | null {
    if (!this.config(id).governance) return null;
    const rejected = this.steps(id, "increment_rejected", taskId).filter((s) => s.seq > (this.steps(id, "person").at(-1)?.seq ?? 0));
    if (rejected.length <= this.config(id).maxCorrectionRounds) return null;
    return { kind: "block", code: "INCREMENT_UNRESOLVED", detail: `${taskId} was rejected ${rejected.length} times: ${(rejected.at(-1)!.data.reasons as string[]).join(" | ")}` };
  }
  private applyIncrement(id: string, a: Extract<Action, { kind: "apply" }>, output: { verdicts: { criterion: string; met: boolean; evidence: string; tests?: string[] }[]; conditions: string[]; conditionsMet: string[] }, reject: (why: string) => void) {
    const task = this.c.plan(id)!.tasks.find((t) => t.id === a.taskId)!;
    const gate = a.role as "increment_review" | "increment_qa";
    const inv = this.c.ledger.invocation(a.invocationId)!;
    if (inv.outputRevision !== this.c.view(id).head) return reject("it judged another version of the work");
    if (this.c.ledger.invocations(id).some((i) => i.outputRevision && i.outputRevision !== i.inputRevision && i.agentId === inv.agentId)) return reject(`${inv.agentId} wrote part of this work and cannot approve it`);
    const problem = incrementProblem(this.c, id, task, gate, output);
    if (problem) return reject(problem);
    const unmet = output.verdicts.filter((v) => !v.met).map((v) => `${v.criterion}: ${clean(v.evidence || "not met", 400)}`);
    const record: IncrementRecord = { gate, candidate: candidateHash(this.c, id, this.c.plan(id)!, task), approved: !unmet.length, agentId: inv.agentId, conditions: output.conditions.map((x) => clean(x, 400)), conditionsMet: output.conditionsMet.map((x) => clean(x, 400)), reasons: unmet };
    this.c.store.tx(() => {
      this.note(id, "increment", task.id, record as unknown as Record<string, unknown>, a.invocationId);
      const open = pendingConditions(this.records(id)(task.id));
      const reasons = [...unmet, ...(gate === "increment_review" ? open.map((x) => `condition: ${x}`) : [])];
      if (!reasons.length) return;
      this.note(id, "increment_rejected", task.id, { gate, reasons }, a.invocationId);
      this.note(id, "redo", task.id, { mark: Number(rows(this.c.store, "SELECT COALESCE(MAX(rowid), 0) AS n FROM ai_invocations")[0].n) });
      // While reviewing the whole, sending a task back reopens the execution.
      if (this.c.view(id).state === "REVIEWING") this.c.sendBack(id, `${gate} did not approve ${task.id}`);
    });
    this.say(id, `${gate} of ${task.id}: ${unmet.length ? "rejected" : record.conditions.length ? "approved with conditions, pending" : "approved"}`);
  }
  private consultation(id: string, phase: ConsultPhase): Action | null {
    if (!this.config(id).governance) return null;
    const consulted = new Set(this.steps(id, "consulted").map((s) => s.key!));
    const agentId = missingConsultant(this.c, id, this.selected(id), phase, consulted);
    if (!agentId) return null;
    const base = `consult:${agentId}:${phase}.${this.replans(id)}`;
    const said = this.answer(id, base);
    if (said) return { kind: "apply", role: "specialist", agentId, invocationId: said.invocationId, reason: `record what ${agentId} said` };
    const known = referable(this.c, id, (this.spec(id)?.statements ?? []).map((s) => s.id));
    return this.ask(id, base, { role: "specialist", agentId, brief: [...this.specBrief(id), { name: "responsibility", text: `Your responsibility: ${contractOf(agentId)!.purpose}\nYou may refer to: ${[...known].join(", ")}` }], reason: `consult ${agentId}` });
  }

  private locked(id: string, wants: Want[], stop?: AbortController): { ok: true; release: () => void } | { ok: false; detail: string } {
    if (!wants.length) return { ok: true, release: () => {} };
    const owner = `${this.owner}:${id}`;
    const grant = this.resources.acquire(owner, wants, this.leaseMs);
    if (!grant.ok) return { ok: false, detail: `RESOURCE_CONFLICT: ${grant.conflicts.map((x) => `${x.kind} ${x.name} is held by ${x.heldBy}`).join("; ")}` };
    const beat = setInterval(() => {
      // A lock that expired is not taken back: the work is cut.
      if (!this.resources.heartbeat(owner, grant.fence, this.leaseMs)) stop?.abort();
    }, Math.max(10, this.leaseMs / 3));
    return { ok: true, release: () => { clearInterval(beat); this.resources.release(owner, grant.fence); } };
  }

  private seal(id: string, e: Pick<NewEvidence, "type" | "category" | "name" | "content" | "attemptId" | "invocationId" | "taskId" | "author" | "agentId">) {
    const store = this.evidenceStore!;
    const run = this.c.store.getRun(id)!;
    const root = lineage(this.c.store, id).at(-1)!.executionId;
    if (store.list(root).some((r) => r.attemptId === e.attemptId && r.name === e.name && r.branchId === id)) return;
    const mode = new Retention(this.c.store).policy(run.workspaceId).mode;
    store.publish({ ...e, projectId: run.workspaceId, runId: root, branchId: id, milestoneId: `plan-${this.replans(id)}`, agentVersion: e.agentId ? String(ROSTER_VERSION) : null, revision: this.c.view(id).head!, requirements: (e.taskId && this.c.plan(id)?.tasks.find((t) => t.id === e.taskId)?.criteria) || [], retention: mode });
  }
  /** Seals what the invocation answered, and notes any weaker guarantee it states. */
  private record(id: string, a: Extract<Action, { kind: "invoke" }>, r: InvokeResult, agentId: string) {
    this.seal(id, { type: `invocation:${a.role}`, category: "evidence", name: "result.json", content: { status: r.status, code: r.code, detail: r.detail, output: r.output, changedFiles: r.changedFiles, violations: r.violations }, attemptId: r.invocationId!, invocationId: r.invocationId, taskId: a.taskId ?? null, author: agentId, agentId });
    if (r.output) this.noteWeakenings(id, a.role, JSON.stringify(r.output, (_, v) => v, 1).replace(/[{}\[\]"]/g, " "), r.invocationId);
  }
  private noteWeakenings(id: string, source: string, text: string, invocationId: string | null = null) {
    const criteria = this.c.plan(id)?.criteria ?? [];
    const found = weakenings(criteria, [{ source, text }]);
    const known = new Set(this.steps(id, "weakened").map((s) => s.key));
    for (const w of found) if (!known.has(w.criterion)) {
      known.add(w.criterion);
      this.note(id, "weakened", w.criterion, { ...w }, invocationId);
      this.say(id, `${w.criterion} asks for "${w.asked}" and ${w.source} offers "${w.offered}"`);
    }
  }

  trace(id: string): TraceRow[] {
    const plan = this.c.plan(id);
    if (!plan) return [];
    // Decisions and the request itself are compared too: a plan can be where the guarantee was lowered. Nothing is written here.
    const decided = weakenings(plan.criteria, [{ source: "a decision", text: this.decisions.list(id).filter((d) => d.status !== "REJECTED" && d.status !== "SUPERSEDED").map((d) => `${d.title}. ${d.decision}. ${d.consequences}`).join("\n") }]);
    const lowered = weakenings((this.requirementText(id) ?? "").split(/(?<=[.;])\s+|\n+/).map((text, i) => ({ id: `R${i + 1}`, text })), plan.criteria.map((k) => ({ source: k.id, text: k.text })));
    const weakened = new Set([...this.steps(id, "weakened").map((s) => s.key!), ...decided.map((w) => w.criterion), ...lowered.map((w) => w.source)]);
    const accepted = new Set(this.steps(id, "accepted_risk").map((s) => s.key!));
    return traceMatrix(this.c, id, { weakened, accepted, superseded: supersededCriteria(this.c, id) });
  }
  roster(id: string): Participant[] {
    return participation({ selected: this.selected(id), profiles: this.executor.agentProfiles(), invocations: history(this.c, id), finished: FINAL.includes(this.c.view(id).state) });
  }
  metrics(id: string): Metrics {
    const contexts = this.c.store.events(id, 5000).filter((e) => e.type === "context.prepared").map((e) => {
      const d = e.data as unknown as { sections: { reason?: string; included: boolean; tokens: number }[]; limitTokens: number };
      const sections = Array.isArray(d.sections) ? d.sections : [];
      return { sections, limitTokens: d.limitTokens, estimatedTokens: sections.filter((s) => s.included).reduce((n, s) => n + s.tokens, 0) };
    });
    return metrics(this.c.ledger.invocations(id), contexts);
  }
  /** Everything that stands between this execution and being complete, apart from the engine's own gates. */
  blockers(id: string): Blocker[] {
    if (!this.config(id).governance) return [];
    const root = lineage(this.c.store, id).at(-1)!.executionId;
    return completionBlockers({ c: this.c, id, selected: this.selected(id), records: this.records(id), trace: this.trace(id), integrity: this.evidenceStore!.verify(root) });
  }
  /** A person, and nobody else, accepts that a criterion is delivered with less than it asks. */
  acceptRisk(id: string, criterion: string, createdBy: string, reason: string) {
    person(createdBy);
    if (!reason.trim() || !this.c.plan(id)?.criteria.some((k) => k.id === criterion)) throw new Error("Name a criterion of the plan and give a reason.");
    this.note(id, "accepted_risk", criterion, { by: createdBy, reason: clean(reason, 600) });
    this.note(id, "person", "risk", { criterion });
  }

  // ---- what a person and a caller can do

  /** Asks for a pause. It is effective at once only when nobody is running the execution. `now` cuts the current call. */
  pauseRun(id: string, o: { now?: boolean } = {}): RunStatus {
    this.request(id, "PAUSE", !!o.now);
    return this.getRunStatus(id);
  }
  cancelRun(id: string): RunStatus {
    this.request(id, "CANCEL", true);
    return this.getRunStatus(id);
  }
  private request(id: string, what: "PAUSE" | "CANCEL", now: boolean) {
    if (FINAL.includes(this.c.view(id).state)) throw new Error("The execution is finished.");
    this.c.store.run("UPDATE ai_workflows SET request = ?, request_now = ? WHERE run_id = ? AND (request IS NULL OR ? = 'CANCEL')", what, now ? 1 : 0, id, what);
    if (!this.holder(id).live && this.lease(id)) {
      this.obey(id);
      this.release(id);
    }
  }

  /** Takes in what changed on disk and goes on from where it stopped. */
  async resumeRun(id: string, o: { requirement?: string; maxSteps?: number } = {}): Promise<RunStatus> {
    if (o.requirement) this.c.supply(id, o.requirement);
    this.c.requirement(id);
    const v = this.c.view(id);
    if (v.state === "PAUSED" || v.state === "BLOCKED") {
      // Going on after a pause is not a new chance; unblocking is a decision of the person.
      if (v.state === "BLOCKED") this.note(id, "person", "resume");
      this.c.resume(id, this.hash(id));
    }
    return this.run(id, { maxSteps: o.maxSteps });
  }

  getRunStatus(id: string): RunStatus {
    const v = this.c.view(id);
    const h = this.holder(id);
    const open = this.c.ledger.invocations(id).find((i) => i.status === "PENDING" || i.status === "RUNNING");
    const plan = this.c.plan(id);
    const done = plan ? doneTasks(this.c, id) : new Set<string>();
    const s = plan ? schedule(plan, done) : null;
    const stopped = ["PAUSED", "BLOCKED", "CANCELLED", "COMPLETED", "FAILED"].includes(v.state);
    const condition: RunStatus["condition"] = h.request === "CANCEL" ? "CANCEL_REQUESTED" : h.request === "PAUSE" ? "PAUSE_REQUESTED"
      : stopped ? (v.state as RunStatus["condition"]) : h.live ? "RUNNING" : open || h.owner ? "INTERRUPTED" : "IDLE";
    return {
      executionId: id, state: v.state, condition, reason: v.reason,
      activeInvocation: open ? { id: open.invocationId, role: open.role, taskId: open.taskId } : null,
      providerStillRunning: this.executor.stillRunning(id),
      tasks: { done: [...done], pending: s?.pending.map((t) => t.id) ?? [], blocked: s?.blocked.map((b) => ({ id: b.task.id, waitsFor: b.waitsFor })) ?? [] },
    };
  }
  /** What is happening, or what would happen next. */
  getCurrentStep(id: string): { active: RunStatus["activeInvocation"]; next: Action } {
    return { active: this.getRunStatus(id).activeInvocation, next: this.next(id) };
  }
  getPendingTasks(id: string): string[] {
    return this.getRunStatus(id).tasks.pending;
  }
  getBlockedTasks(id: string): RunStatus["tasks"]["blocked"] {
    return this.getRunStatus(id).tasks.blocked;
  }

  /** After a restart: only executions nobody is running are touched. Nothing is repeated here. */
  recover(): string[] {
    const stale = rows(this.c.store, "SELECT run_id FROM ai_workflows WHERE owner IS NULL OR lease_until < ?", this.c.clock()).map((r) => String(r.run_id))
      .filter((id) => !FINAL.includes(this.c.view(id).state));
    const interrupted = stale.filter((id) => this.holder(id).owner || this.c.ledger.invocations(id).some((i) => i.status === "PENDING" || i.status === "RUNNING"));
    if (!interrupted.length) return [];
    this.executor.recover(interrupted);
    // Its writer is gone: a half written piece of evidence is set aside.
    for (const id of interrupted) if (this.config(id).governance) this.evidenceStore?.recover(lineage(this.c.store, id).at(-1)!.executionId);
    for (const id of interrupted) this.c.store.run("UPDATE ai_workflows SET owner = NULL, lease_until = NULL WHERE run_id = ?", id);
    return interrupted;
  }

  // ---- stepping in

  /** Which tasks a change of one decision reaches, and which stay as they are. */
  impact(id: string, decisionId: string | null, also: string[] = []): { affectedTasks: string[]; preservedTasks: string[] } {
    const plan = this.c.plan(id);
    if (!plan) return { affectedTasks: [], preservedTasks: [] };
    const d = decisionId ? this.decisions.get(id, decisionId) : null;
    const direct = new Set(also);
    for (const t of plan.tasks) if (d && (d.affectedTasks.includes(t.id) || d.taskId === t.id || d.affectedFiles.some((f) => t.files.includes(f)))) direct.add(t.id);
    const affected = withDependents(plan, direct);
    const done = doneTasks(this.c, id);
    return { affectedTasks: affected.filter((t) => done.has(t)), preservedTasks: [...done].filter((t) => !affected.includes(t)) };
  }

  private correct(id: string, c: Correction, impact: ReturnType<WorkflowLoop["impact"]>): Impact {
    let newDecisionId: string | null = null;
    if (c.newDecision) newDecisionId = this.decisions.decide(id, { ...c.newDecision, supersedesDecisionId: c.rejectDecisionId ?? null }, { createdBy: c.createdBy, reason: c.instructions }).id;
    else if (c.rejectDecisionId) this.decisions.reject(id, c.rejectDecisionId, c.createdBy, c.instructions);
    const mark = Number(rows(this.c.store, "SELECT COALESCE(MAX(rowid), 0) AS n FROM ai_invocations")[0].n);
    for (const t of impact.affectedTasks) this.note(id, "redo", t, { mark });
    this.note(id, "person", "intervention", { decisionId: c.rejectDecisionId ?? null, affected: impact.affectedTasks });
    this.say(id, `the person steps in: redo ${impact.affectedTasks.join(", ") || "nothing"}; keep ${impact.preservedTasks.join(", ") || "nothing"}`);
    return { decisionId: c.rejectDecisionId ?? null, newDecisionId, ...impact };
  }

  /** Changes course in the same execution. It has to be stopped; earlier evidence is void and is earned again. */
  intervene(id: string, c: Correction): Impact {
    person(c.createdBy);
    if (this.holder(id).live || this.executor.stillRunning(id)) throw new Error("Pause the execution and wait for it to stop.");
    return this.c.store.tx(() => {
      const impact = this.impact(id, c.rejectDecisionId ?? null, c.affectedTasks);
      this.control.intervene({ executionId: id, action: "REJECT", createdBy: c.createdBy, instructions: c.instructions });
      return this.correct(id, c, impact);
    });
  }

  /** The same, in a copy: the original execution and its folder stay as they are. */
  branch(id: string, c: Correction & { name: string; workspaceId: string; workspacePath: string; checkpointId?: string }): Impact & { executionId: string } {
    person(c.createdBy);
    if (this.holder(id).live) throw new Error("Pause the execution and wait for it to stop.");
    const checkpointId = c.checkpointId ?? (this.steps(id, "checkpoint").at(-1)?.data.checkpointId as string | undefined);
    if (!checkpointId) throw new Error("There is no checkpoint yet.");
    const protectedDir = join(this.dataDir, "protected", `branch-${randomUUID()}`);
    mkdirSync(protectedDir, { recursive: true, mode: 0o700 });
    const plan = this.c.plan(id);
    if (!plan) throw new Error("There is no plan to continue from yet.");
    const impact = this.impact(id, c.rejectDecisionId ?? null, c.affectedTasks);
    let child: string;
    try {
      child = this.control.fork({ executionId: id, checkpointId, name: c.name, reason: c.instructions, createdBy: c.createdBy, workspaceId: c.workspaceId, workspacePath: c.workspacePath, protectedDir }).executionId;
    } catch (e) {
      rmSync(protectedDir, { recursive: true, force: true });
      throw e;
    }
    const { protectedDir: _, ...config } = this.config(id);
    this.attach(child, config, protectedDir);
    this.c.startPlanning(child, this.hash(child));
    this.c.acceptPlan(child, plan, this.capabilities);
    // What the checkpoint had not finished yet is pending in the copy anyway.
    const done = doneTasks(this.c, child);
    const reached = { affectedTasks: impact.affectedTasks.filter((t) => done.has(t)), preservedTasks: [...done].filter((t) => !impact.affectedTasks.includes(t)) };
    return { executionId: child, ...this.correct(child, c, reached) };
  }

  /** The person settles a disputed expectation: the test is written again, and the finding is closed by that person. */
  disputeExpectation(id: string, findingId: string, createdBy: string, reason: string) {
    person(createdBy);
    const binding = this.c.findings.testBinding(findingId);
    const suite = binding && this.c.plan(id)!.suites.find((s) => s.id === binding.suiteId);
    if (!suite?.protected || this.c.findings.get(findingId)?.executionId !== id) throw new Error("Name a finding of a protected test of this execution.");
    this.c.store.tx(() => {
      this.c.findings.dismiss(findingId, "FALSE_POSITIVE", { kind: "human", reason });
      this.note(id, "person", "expectation", { suite: suite.id });
    });
    rmSync(this.protectedPath(this.config(id).protectedDir, suite.module), { force: true });
  }
}
