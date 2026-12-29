// The only place the autonomous engine calls an agent. It checks everything that must hold before, records what is sent,
// runs the provider in a copy of the workspace, and brings back only the changes the agent was allowed to make. It never
// moves the state of the execution: that belongs to the controller and the gates.
import { randomUUID } from "node:crypto";
import { chmodSync, copyFileSync, existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import { agentByRole, AGENTS } from "./agents.ts";
import type { SandboxCapabilities } from "./capabilities.ts";
import { estimateTokens } from "./context.ts";
import { verdictSchema } from "./expectations.ts";
import { agentSchema, parseDeclared, qaSchema, reviewSchema, type AgentDeclared, type QaDeclared, type ReviewDeclared } from "./contracts.ts";
import { buildContext, isSensitive, WRITERS, type AgentRole, type Section } from "./context-builder.ts";
import { scrub, sha256 } from "./content.ts";
import type { ExecutionController, PlanTask, State } from "./execution.ts";
import type { ExecutorProvider } from "./executor-providers.ts";
import { composeInstructions } from "./instructions.ts";
import type { InvocationStatus, TokenUsage } from "./ledger.ts";
import { clean } from "./ledger.ts";
import { lineage, rows } from "./lineage.ts";
import type { PermissionManager } from "./permissions.ts";
import { Provenance, type RetentionMode, type SentRequest } from "./provenance.ts";
import type { AgentExecutionEvent } from "./providers/types.ts";
import { CATEGORIES, TechnicalDecisions, type DecisionInput } from "./registry.ts";
import { Retention } from "./retention.ts";
import { compare, PRODUCT, snapshot, type Revision } from "./revision.ts";
import { diagnosisSchema, type Schema } from "./schema.ts";
import { doneTasks } from "./scheduler.ts";
import type { ThermalMonitor } from "./thermal.ts";
import type { AgentProfile, EventType } from "./types.ts";
import { NEEDS, VALIDATION_LEVELS, type Needs } from "./validation.ts";

/** The state each role may be called in. */
const STATE: Record<AgentRole, State[]> = {
  analyst: ["PLANNING"], planner: ["PLANNING"], architect: ["PLANNING"], test_author: ["READY", "FIXING"], developer: ["RUNNING", "FIXING"],
  validator: ["FIXING"], diagnostician: ["FIXING"], debugger: ["FIXING"], reviewer: ["REVIEWING"], qa: ["QA"],
  specialist: ["PLANNING", "REVIEWING"], increment_review: ["RUNNING", "REVIEWING"], increment_qa: ["RUNNING", "REVIEWING"],
};
/** The catalog role that answers for each engine role. */
const CATALOG: Record<AgentRole, AgentProfile["role"]> = {
  analyst: "planner", planner: "planner", architect: "architect", test_author: "qa", developer: "developer",
  validator: "validator", diagnostician: "debugger", debugger: "debugger", reviewer: "reviewer", qa: "qa",
  // A consultation is always asked of a named agent.
  specialist: "orchestrator", increment_review: "reviewer", increment_qa: "qa",
};
const READ_TOOLS = ["Read", "Glob", "Grep"];
const WRITE_TOOLS = [...READ_TOOLS, "Edit", "Write"];
const DEPENDENCIES = /(^|\/)(node_modules|\.?venv|vendor)(\/|$)/;

// ---- what each role may answer
const str = (maxLength: number, minLength = 1): Schema => ({ type: "string", minLength, maxLength });
const list = (items: Schema, maxItems = 50): Schema => ({ type: "array", items, maxItems });
const object = (properties: Record<string, Schema>, optional: string[] = []): Schema => ({ type: "object", properties, required: Object.keys(properties).filter((k) => !optional.includes(k)) });
const decisions = list(object({ category: { type: "string", enum: [...CATEGORIES] }, title: str(200), decision: str(2000), rationale: str(2000), alternatives: list(str(500)), consequences: str(2000, 0), affectedFiles: list(str(400)), affectedTasks: list(str(64)), supersedesDecisionId: str(64) }, ["alternatives", "consequences", "affectedFiles", "affectedTasks", "supersedesDecisionId"]), 20);
const withDecisions = (s: Schema, more: Record<string, Schema> = {}, optional: string[] = []): Schema =>
  ({ type: "object", properties: { ...s.properties, ...more, decisions }, required: [...(s.required ?? []), ...Object.keys(more).filter((k) => !optional.includes(k))] });
const needs: Schema = object(Object.fromEntries(VALIDATION_LEVELS.map((l) => [l, { type: "string", enum: [...NEEDS] } as Schema])), [...VALIDATION_LEVELS]);
const increment = (more: Record<string, Schema>) => object({
  verdicts: list(object({ criterion: str(64), met: { type: "boolean" }, evidence: str(1000, 0), ...more }), 60),
  conditions: list(str(500), 10), conditionsMet: list(str(500), 20),
});
export const OUTPUT: Record<AgentRole, Schema> = {
  specialist: withDecisions(object({ summary: str(2000), references: list(str(400), 30), concerns: list(object({ severity: { type: "string", enum: ["critical", "high", "medium", "low", "info"] }, message: str(500), file: str(400, 0) }), 10) })),
  increment_review: increment({}),
  increment_qa: increment({ tests: list(str(400), 30) }),
  analyst: withDecisions(object({
    statements: list(object({ id: str(40), text: str(1000), kind: { type: "string", enum: ["EXPLICIT", "INFERRED", "ASSUMPTION", "CONSTRAINT"] }, quote: str(1000, 0), mandatory: { type: "boolean" } }), 60),
    questions: list(object({ text: str(500), blocking: { type: "boolean" } }), 10),
  })),
  test_author: object({ tests: list(object({ module: str(200), content: str(100_000) }), 40) }),
  validator: verdictSchema,
  diagnostician: diagnosisSchema,
  // The plan itself is validated by the controller when it is accepted.
  planner: withDecisions({ type: "object", properties: {}, required: [] }, { plan: { type: "object", properties: {
    criteria: list({ type: "object" }, 60), tasks: list({ type: "object" }, 40), suites: list({ type: "object" }, 60) }, required: ["criteria", "tasks", "suites"] }, validation: needs }, ["validation"]),
  architect: withDecisions({ type: "object", properties: { summary: str(4000) }, required: ["summary"] }),
  developer: withDecisions(agentSchema),
  debugger: withDecisions(agentSchema),
  reviewer: withDecisions(reviewSchema),
  qa: withDecisions(qaSchema),
};
/** A provider with no file tools answers with the files it wants written. */
const filesSchema: Schema = list(object({ path: str(400), content: str(200_000, 0) }), 30);

/** Strict at the top level too for the two shapes whose members are free. */
function parseOutput(role: AgentRole, value: unknown, pasted: boolean): { ok: true; value: Record<string, unknown> } | { ok: false; error: string } {
  const schema: Schema = pasted && WRITERS.includes(role) ? { ...OUTPUT[role], properties: { ...OUTPUT[role].properties, files: filesSchema }, required: [...(OUTPUT[role].required ?? []), "files"] } : OUTPUT[role];
  if (role !== "planner") return parseDeclared(value, schema);
  let data = value;
  if (typeof data === "string") {
    try {
      data = JSON.parse(data);
    } catch {
      return { ok: false, error: "the response is not valid JSON" };
    }
  }
  const { plan, ...rest } = (data ?? {}) as Record<string, unknown>;
  const outer = parseDeclared(rest, { type: "object", properties: { validation: needs, decisions }, required: [] });
  if (!outer.ok) return outer;
  return plan && typeof plan === "object" ? { ok: true, value: data as Record<string, unknown> } : { ok: false, error: "$.plan is missing" };
}

export interface InvokeRequest {
  executionId: string;
  role: AgentRole;
  /** The same id never calls the provider twice. */
  requestId: string;
  taskId?: string | null;
  agentId?: string;
  attempt?: number;
  findingIds?: string[];
  brief?: { name: string; text: string }[];
  signal?: AbortSignal;
  timeoutMs?: number;
  maxContextTokens?: number;
}
export type ResultStatus = Exclude<InvocationStatus, "PENDING" | "RUNNING"> | "REFUSED";
export interface InvokeResult {
  status: ResultStatus;
  code: string | null;
  detail: string;
  invocationId: string | null;
  /** The validated reply; null when it failed or the project does not keep responses. */
  output: Record<string, unknown> | null;
  changedFiles: string[];
  violations: string[];
  decisionIds: string[];
  resetsAt: string | null;
  /** Where the copy the agent worked in was left, when its changes were not applied. */
  stagingPath: string | null;
  reused: boolean;
  context?: { requiredTokens: number; limitTokens: number; sections: Section[] };
}

export interface ExecutorOptions {
  controller: ExecutionController;
  providers: Partial<Record<string, ExecutorProvider>>;
  permissions: PermissionManager;
  capabilities: SandboxCapabilities;
  /** The CPU guard is not optional. */
  thermal: Pick<ThermalMonitor, "sample" | "watch">;
  /** Outside every workspace. */
  stagingRoot: string;
  agents?: readonly AgentProfile[];
  /** Per agent; everyone else inherits the execution's provider and model. */
  overrides?: Record<string, { provider: string; model: string }>;
  /** The revision policy the caller hashes workspaces with. */
  revisionPolicy?: unknown;
  maxContextTokens?: number;
  /** How long a stopped provider is given to confirm it has stopped. */
  stopGraceMs?: number;
}

interface Outcome {
  status: Exclude<InvocationStatus, "PENDING" | "RUNNING" | "UNKNOWN">;
  code: string | null;
  detail: string;
  output: Record<string, unknown> | null;
  changedFiles: string[];
  violations: string[];
  resetsAt: string | null;
}

class Refused extends Error {
  code: string;
  context?: InvokeResult["context"];
  constructor(code: string, detail: string, context?: InvokeResult["context"]) {
    super(detail);
    this.code = code;
    this.context = context;
  }
}

const inside = (root: string, path: string) => path === root || path.startsWith(root + sep);
const covers = (allowed: string[], path: string) => allowed.some((a) => a === path || (a.endsWith("/") && path.startsWith(a)));

/** A path inside `root` whose parents are real folders, not links. */
function safeTarget(root: string, path: string): string {
  const full = resolve(root, path);
  if (!inside(root, full) || full === root || path.includes("\0")) throw new Error(`Unsafe path: ${path}`);
  for (let at = dirname(full); at !== root; at = dirname(at)) {
    if (existsSync(at) && (lstatSync(at).isSymbolicLink() || !lstatSync(at).isDirectory())) throw new Error(`Unsafe path: ${path}`);
  }
  if (existsSync(full) && !lstatSync(full).isFile()) throw new Error(`Unsafe path: ${path}`);
  return full;
}

export class AgentExecutor {
  private o: ExecutorOptions;
  private c: ExecutionController;
  private provenance: Provenance;
  private busy = new Set<string>();
  /** Provider calls that were told to stop and have not confirmed it. */
  private stopping = new Map<string, string>();
  /** Test seam: called after each file is brought back into the workspace. */
  onApply: (path: string) => void = () => {};

  constructor(options: ExecutorOptions) {
    this.o = options;
    this.c = options.controller;
    this.provenance = new Provenance(options.controller);
  }

  private emit(type: EventType, x: { executionId: string; taskId?: string | null; agentId: string; invocationId: string }, data: Record<string, unknown> = {}) {
    this.c.store.addEvent({ type, runId: x.executionId, taskId: x.taskId ?? null, agentId: x.agentId, attemptId: x.invocationId, data: data as never });
  }

  /**
   * After a restart. An invocation that never reached the provider failed; one that did has an unknown result, stays on
   * record and is not repeated.
   */
  recover(only?: string[]): { unknown: string[]; notSent: string[] } {
    const open = rows(this.c.store, "SELECT i.id, i.status, i.run_id, i.agent_id, COALESCE(i.plan_task_id, i.task_id) AS task FROM ai_invocations i JOIN ai_runs r ON r.id = i.run_id WHERE r.state IS NOT NULL AND i.status IN ('PENDING','RUNNING')").filter((i) => !only || only.includes(String(i.run_id)));
    const out = { unknown: [] as string[], notSent: [] as string[] };
    for (const i of open) {
      const id = String(i.id);
      const sent = i.status === "RUNNING";
      this.c.store.tx(() => {
        this.c.store.run("UPDATE ai_invocations SET status = ?, error = ? WHERE id = ?", sent ? "UNKNOWN" : "FAILED", sent ? "interrupted before the result was saved" : "interrupted before the provider was called", id);
        this.c.store.run("UPDATE ai_invocation_snapshots SET outcome = ? WHERE invocation_id = ? AND outcome IS NULL", sent ? "UNKNOWN" : "FAILED", id);
        this.c.store.run("UPDATE ai_intervals SET ended_ms = MAX(started_ms, COALESCE((SELECT last_seen_ms FROM ai_runs WHERE id = run_id), started_ms)) WHERE ref = ? AND ended_ms IS NULL", id);
      });
      this.emit(sent ? "invocation.unknown" : "invocation.failed", { executionId: String(i.run_id), taskId: i.task as string | null, agentId: String(i.agent_id), invocationId: id }, { code: sent ? "INTERRUPTED" : "NOT_SENT" });
      out[sent ? "unknown" : "notSent"].push(id);
    }
    this.c.recover(only);
    return out;
  }

  /** Whether a provider of this execution may still be working although it was told to stop. */
  stillRunning(executionId: string): boolean {
    return [...this.stopping.values()].includes(executionId);
  }
  /** What answers for a provider name: the engine that runs a workflow only accepts simulated ones. */
  providerOf(name: string): string | null {
    return this.o.providers[name]?.id ?? null;
  }
  overriddenProviders(): string[] {
    return Object.values(this.o.overrides ?? {}).map((o) => o.provider);
  }
  agentProfiles(): readonly AgentProfile[] {
    return this.o.agents ?? AGENTS;
  }

  async invoke(request: InvokeRequest): Promise<InvokeResult> {
    const base: InvokeResult = { status: "REFUSED", code: null, detail: "", invocationId: null, output: null, changedFiles: [], violations: [], decisionIds: [], resetsAt: null, stagingPath: null, reused: false };
    const refuse = (code: string, detail: string, context?: InvokeResult["context"]): InvokeResult => ({ ...base, code, detail, ...(context && { context }) });
    if (!request.requestId?.trim()) return refuse("REQUEST_ID", "An invocation needs a request id.");
    const before = this.previous(request);
    if (before) return before;
    if (this.busy.has(request.executionId)) return refuse("BUSY", "Another invocation of this execution is in progress.");
    this.busy.add(request.executionId);
    try {
      return await this.perform(request, base);
    } catch (e) {
      if (e instanceof Refused) return refuse(e.code, e.message, e.context);
      throw e;
    } finally {
      this.busy.delete(request.executionId);
    }
  }

  private previous(r: InvokeRequest): InvokeResult | null {
    const i = rows(this.c.store, "SELECT id, status, role, COALESCE(plan_task_id, task_id) AS task FROM ai_invocations WHERE run_id = ? AND request_key = ?", r.executionId, r.requestId)[0];
    if (!i) return null;
    const empty: InvokeResult = { status: "REFUSED", code: null, detail: "", invocationId: String(i.id), output: null, changedFiles: [], violations: [], decisionIds: [], resetsAt: null, stagingPath: null, reused: true };
    if (i.role !== r.role || (i.task ?? null) !== (r.taskId ?? null)) return { ...empty, code: "DUPLICATE", detail: "That request id was used for other work." };
    if (i.status === "PENDING" || i.status === "RUNNING") return { ...empty, code: "DUPLICATE", detail: "That invocation is still in progress." };
    const saved = rows(this.c.store, "SELECT result_json FROM ai_invocation_results WHERE invocation_id = ?", String(i.id))[0];
    const result = saved ? (JSON.parse(String(saved.result_json)) as Partial<InvokeResult>) : {};
    return { ...empty, ...result, status: i.status as ResultStatus, invocationId: String(i.id), reused: true };
  }

  private async perform(r: InvokeRequest, base: InvokeResult): Promise<InvokeResult> {
    const { c, o } = this;
    const id = r.executionId;
    // 1-2. state and task
    const view = c.view(id);
    if (!STATE[r.role].includes(view.state)) throw new Refused("INVALID_STATE", `A ${r.role} is called while ${STATE[r.role].join(" or ")}, not ${view.state}.`);
    if (this.stillRunning(id)) throw new Refused("STILL_RUNNING", "A stopped provider call has not confirmed it stopped.");
    const invocations = c.ledger.invocations(id);
    if (invocations.some((i) => i.status === "PENDING" || i.status === "RUNNING")) throw new Refused("BUSY", "An invocation is still open.");
    if (invocations.some((i) => i.status === "UNKNOWN" && !i.reconciledAt)) throw new Refused("UNKNOWN_PENDING", "An invocation has an unknown result. Resume the execution to reconcile it; it is not repeated on its own.");
    const plan = c.plan(id);
    const task: PlanTask | null = r.taskId ? (plan?.tasks.find((t) => t.id === r.taskId) ?? null) : null;
    if (r.taskId && !task) throw new Refused("UNKNOWN_TASK", `The plan has no task ${r.taskId}.`);
    if (r.role === "developer" && !task) throw new Refused("UNKNOWN_TASK", "A developer works on a task.");
    const done = doneTasks(c, id);
    const waiting = task?.dependsOn.filter((d) => !done.has(d)) ?? [];
    if (r.role === "developer" && waiting.length) throw new Refused("TASK_BLOCKED", `It depends on ${waiting.join(", ")}.`);
    // 3-6. agent, provider, model, capabilities
    const agents = o.agents ?? AGENTS;
    let agent: AgentProfile | undefined;
    try {
      agent = r.agentId ? agents.find((a) => a.id === r.agentId) : o.agents ? agents.find((a) => a.role === CATALOG[r.role] && a.enabled) : agentByRole(CATALOG[r.role]);
    } catch {
      agent = undefined;
    }
    if (!agent?.enabled) throw new Refused("UNKNOWN_AGENT", `No enabled agent for ${r.agentId ?? r.role}.`);
    const run = c.store.getRun(id)!;
    const override = o.overrides?.[agent.id];
    const providerId = override?.provider ?? run.provider!;
    const model = override?.model ?? agent.model ?? run.model;
    const provider = o.providers[providerId];
    if (!provider) throw new Refused("PROVIDER_UNAVAILABLE", `${providerId} is not available. No other provider is used instead.`);
    if (!provider.capabilities.structuredOutput) throw new Refused("CAPABILITY", `${providerId} cannot answer in the structured form this role needs.`);
    const pasted = !provider.capabilities.nativeFileTools;
    // 6. permissions
    const root = realpathSync(run.workspacePath);
    const staging = resolve(o.stagingRoot);
    if (inside(root, staging) || inside(staging, root)) throw new Refused("STAGING", "The staging folder must be outside the workspace.");
    for (const capability of ["filesystem.read", ...(WRITERS.includes(r.role) ? ["filesystem.write"] : [])]) {
      if (o.permissions.check({ workspaceId: run.workspaceId, agentId: agent.id, capability, resourceScope: root, runId: id }) !== "allow") throw new Refused("PERMISSION", `${agent.id} has no permission for ${capability} on this workspace.`);
    }
    // 7-8. budget, heat, billing
    const limit = c.mayInvoke(id, r.role, r.role === "debugger" || (r.role === "developer" && (r.attempt ?? 1) > 1));
    if (limit) throw new Refused("BUDGET", `Not invoked: ${limit}.`);
    const { used, budget } = c.evidence(id);
    if (used.tokens >= budget.maxTokens) throw new Refused("BUDGET", `Not invoked: ${used.tokens} observed tokens reach the limit of ${budget.maxTokens}.`);
    const reading = o.thermal.sample();
    if (reading.level === "stop" || reading.level === "pause") throw new Refused("THERMAL", reading.temperature === null ? "The CPU temperature cannot be read." : `The CPU is at ${reading.temperature} °C.`);
    const ready = await provider.preflight({ model, workspace: root });
    if (!ready.ok) throw new Refused(ready.code ?? "PROVIDER_UNAVAILABLE", ready.detail ?? "The provider is not ready.");
    // 9. revision
    const current = () => {
      const now = snapshot(root, o.revisionPolicy ?? null);
      const head = c.ledger.revision(id, c.view(id).head!)!;
      // The same content is the same revision, whatever policy hashed it first.
      return now.sourceHash === head.sourceHash && now.testHash === head.testHash && now.configurationHash === head.configurationHash ? head : now;
    };
    const head = current();
    if (head.revisionId !== view.head) throw new Refused("REVISION_CHANGED", "The workspace is not at the recorded revision. Resume the execution to take the change in.");
    // 10-12. context, instructions, prompt
    const findings = c.findings.list(id).filter((f) => (r.findingIds ? r.findingIds.includes(f.id) : ["reviewer", "debugger", "diagnostician", "validator"].includes(r.role) && !["VERIFIED", "ACCEPTED", "FALSE_POSITIVE"].includes(f.status)));
    const retention: RetentionMode = new Retention(c.store).policy(run.workspaceId).mode;
    let human: ReturnType<typeof composeInstructions>;
    try {
      human = composeInstructions(c.store, id, { taskId: r.taskId ?? null, phase: view.state });
      c.requirement(id);
    } catch (e) {
      throw new Refused("TEXT_UNAVAILABLE", e instanceof Error ? e.message : String(e));
    }
    const limitTokens = r.maxContextTokens ?? o.maxContextTokens ?? provider.maxInputTokens;
    // A finding's file is what a model wrote: it only counts when the plan already names it.
    const planned = plan?.tasks.flatMap((t) => t.files) ?? [];
    const writable = WRITERS.includes(r.role) ? [...new Set([...(task?.files ?? []), ...(r.role === "debugger" ? findings.flatMap((f) => (f.file && covers(planned, f.file) ? [f.file] : [])) : [])])] : [];
    const context = buildContext({ brief: r.brief, writable, controller: c, executionId: id, role: r.role, task, findings, head, capabilities: o.capabilities, system: agent.systemPrompt, instructions: human.block, limitTokens: Math.min(limitTokens, provider.maxInputTokens), pasteFiles: pasted, external: provider.external });
    if (!context.ok) throw new Refused(context.code, context.detail, { requiredTokens: context.requiredTokens, limitTokens: context.limitTokens, sections: context.sections });

    // ---- from here on there is an invocation on record
    const ids = { executionId: id, taskId: r.taskId ?? null, agentId: agent.id, invocationId: "" };
    const tools = provider.capabilities.nativeFileTools ? (WRITERS.includes(r.role) ? WRITE_TOOLS : READ_TOOLS) : [];
    const stage = join(staging, id, sha256(r.requestId).slice(0, 16));
    const timeoutMs = r.timeoutMs ?? Math.max(1, Math.min(agent.timeoutMs, Math.floor((budget.maxMinutes - used.minutes) * 60_000)));
    let outcome: Outcome | null = null;
    let failure: unknown = null;
    try {
      await this.provenance.invoke(
        { executionId: id, taskId: r.taskId ?? null, agent, agentId: agent.id, role: r.role, provider: providerId, model, attempt: r.attempt ?? 1, inputRevision: view.head!, requestKey: r.requestId },
        {
          system: agent.systemPrompt, template: null, prompt: context.prompt, files: context.files, context: { sections: context.sections, estimatedTokens: context.estimatedTokens, limitTokens },
          tools: [...tools], params: provider.params(), permissions: { read: true, write: writable }, providerConfig: { provider: providerId, external: provider.external, ...provider.capabilities },
          sharedContract: null, retention,
        },
        async (sent) => {
          ids.invocationId = sent.invocationId;
          this.emit("invocation.started", ids, { role: r.role, provider: providerId, model, attempt: r.attempt ?? 1 });
          this.emit("context.prepared", ids, { sections: context.sections, limitTokens });
          this.emit("prompt.prepared", ids, { promptHash: sha256(sent.prompt), characters: sent.prompt.length, estimatedTokens: estimateTokens(sent.prompt), source: "estimated", retention });
          const reply = await this.execute({ request: r, provider, model, sent, ids, root, stage, head, writable, pasted, timeoutMs, retention, current });
          outcome = reply.outcome;
          return {
            response: reply.text, usage: reply.usage, sessionId: reply.sessionId, modelVersion: reply.modelVersion,
            status: reply.outcome.status, error: reply.outcome.status === "COMPLETED" ? null : retention === "FULL_REDACTED" ? `${reply.outcome.code}: ${reply.outcome.detail}` : reply.outcome.code,
            declared: retention === "FULL_REDACTED" && reply.outcome.status === "COMPLETED" ? reply.outcome.output : undefined,
          };
        },
        current,
      );
    } catch (e) {
      // Another request with the same id got there first.
      if (!ids.invocationId && /UNIQUE/.test(String(e))) return this.previous(r)!;
      failure = e;
    }
    const invocation = ids.invocationId ? c.ledger.invocation(ids.invocationId) : null;
    if (!invocation) throw failure;
    const settled = outcome as Outcome | null;
    // The result could not be saved. What happened is not known to the record, and it says so.
    if (failure || !settled || invocation.status === "RUNNING" || invocation.status === "PENDING") {
      if (invocation.status === "RUNNING") {
        c.store.tx(() => {
          c.store.run("UPDATE ai_invocations SET status = 'UNKNOWN', error = ? WHERE id = ?", "the result could not be saved", invocation.invocationId);
          c.store.run("UPDATE ai_invocation_snapshots SET outcome = 'UNKNOWN' WHERE invocation_id = ? AND outcome IS NULL", invocation.invocationId);
          c.store.run("UPDATE ai_intervals SET ended_ms = MAX(started_ms, ?) WHERE ref = ? AND ended_ms IS NULL", c.clock(), invocation.invocationId);
        });
      }
      this.emit("invocation.unknown", ids, { code: "PERSISTENCE" });
      return { ...base, status: "UNKNOWN", code: "PERSISTENCE", detail: "The invocation ran and its result could not be saved.", invocationId: invocation.invocationId, stagingPath: existsSync(stage) ? stage : null };
    }

    // 20-23. decisions, evidence, result, events
    const result: InvokeResult = { ...base, ...settled, status: settled.status, invocationId: invocation.invocationId, decisionIds: [], stagingPath: settled.status !== "COMPLETED" && existsSync(stage) ? stage : null };
    if (settled.status === "COMPLETED") this.accept(r, ids, settled, result);
    else rmSync(join(stage, "originals"), { recursive: true, force: true });
    const stored = retention === "FULL_REDACTED" ? result : { ...result, output: null, detail: result.code ?? "" };
    // Masked value by value, so that what is kept is still JSON.
    const kept = scrub({ code: stored.code, detail: stored.detail, output: stored.output, changedFiles: stored.changedFiles, violations: stored.violations, decisionIds: stored.decisionIds, resetsAt: stored.resetsAt, stagingPath: stored.stagingPath });
    c.store.run("INSERT INTO ai_invocation_results (invocation_id, run_id, result_json, created_at) VALUES (?,?,?,?)", invocation.invocationId, id, JSON.stringify(kept), new Date().toISOString());
    if (settled.status === "COMPLETED") rmSync(stage, { recursive: true, force: true });
    const end = ({ COMPLETED: "invocation.completed", FAILED: "invocation.failed", CANCELLED: "invocation.cancelled", RATE_LIMITED: "invocation.rate_limited" } as const)[settled.status];
    this.emit(end, ids, { code: settled.code, changedFiles: settled.changedFiles, violations: settled.violations, resetsAt: settled.resetsAt });
    return result;
  }

  /** What a completed reply adds to the record. A claim is only ever a claim. */
  private accept(r: InvokeRequest, ids: { executionId: string; taskId: string | null; agentId: string; invocationId: string }, outcome: Outcome, result: InvokeResult) {
    const output = outcome.output!;
    const registry = new TechnicalDecisions(this.c.store);
    const problems: string[] = [];
    for (const d of (output.decisions ?? []) as DecisionInput[]) {
      try {
        const made = registry.propose(ids.invocationId, d);
        result.decisionIds.push(made.id);
        this.emit("decision.recorded", ids, { decisionId: made.id, category: made.category, status: made.status });
      } catch (e) {
        problems.push(`decision: ${e instanceof Error ? e.message : String(e)}`);
      }
    }
    try {
      if (r.role === "reviewer") {
        const { decisions: _, ...review } = output;
        this.c.ledger.recordReview(ids.invocationId, review as unknown as ReviewDeclared);
      }
      if (r.role === "qa") this.c.ledger.recordQa(ids.invocationId, { cases: output.cases } as QaDeclared);
      if (r.role === "planner" && output.validation) this.c.proposeValidation(ids.executionId, output.validation as Needs, ids.agentId);
      if ((r.role === "debugger" || r.role === "developer") && outcome.changedFiles.length) {
        for (const f of r.findingIds ?? []) if (["DETECTED", "INVESTIGATING", "UNRESOLVED"].includes(this.c.findings.get(f)?.status ?? "")) this.c.findings.claimCorrected(f, ids.invocationId);
      }
    } catch (e) {
      problems.push(e instanceof Error ? e.message : String(e));
    }
    // The call itself succeeded; what could not be recorded as evidence is said, not hidden.
    if (problems.length) {
      result.code = "EVIDENCE_REJECTED";
      result.detail = clean(problems.join("; "), 600);
    }
  }

  /** A copy of the product files. Links and, for external providers, files that may hold secrets are left out. */
  private prepareStage(stage: string, root: string, head: Revision, external: boolean): Set<string> {
    rmSync(stage, { recursive: true, force: true });
    mkdirSync(join(stage, "work"), { recursive: true, mode: 0o700 });
    const omitted = new Set<string>();
    for (const e of head.entries) {
      if (!PRODUCT.includes(e.category)) continue;
      const full = join(root, e.path);
      if (e.type !== "file" || DEPENDENCIES.test(e.path) || (external && isSensitive(e.path, lstatSync(full).size > 1_000_000 ? null : readFileSync(full, "utf8")))) {
        omitted.add(e.path);
        continue;
      }
      const to = join(stage, "work", e.path);
      mkdirSync(dirname(to), { recursive: true });
      copyFileSync(full, to);
      if (e.executable) chmodSync(to, 0o755);
    }
    return omitted;
  }

  /** Copies the allowed changes back, keeping what was there so a half-done copy can be undone. */
  private apply(stage: string, root: string, changed: string[], deleted: string[]) {
    const originals = join(stage, "originals");
    const done: { path: string; existed: boolean }[] = [];
    const temporaries: string[] = [];
    const targets = [...changed, ...deleted].map((path) => ({ path, full: safeTarget(root, path) }));
    try {
      for (const { path, full } of targets) {
        const existed = existsSync(full);
        if (existed) {
          mkdirSync(dirname(join(originals, path)), { recursive: true });
          copyFileSync(full, join(originals, path));
        }
        done.push({ path, existed });
        if (deleted.includes(path)) rmSync(full, { force: true });
        else {
          mkdirSync(dirname(full), { recursive: true });
          const temporary = `${full}.${randomUUID()}.mate-tmp`;
          temporaries.push(temporary);
          writeFileSync(temporary, readFileSync(join(stage, "work", path)), { flag: "wx", mode: lstatSync(join(stage, "work", path)).mode });
          renameSync(temporary, full);
        }
        this.onApply(path);
      }
    } catch (e) {
      for (const temporary of temporaries) rmSync(temporary, { force: true });
      for (const { path, existed } of done.reverse()) {
        const full = join(root, path);
        if (existed) copyFileSync(join(originals, path), full);
        else rmSync(full, { force: true });
      }
      throw e;
    }
  }

  private async execute(x: {
    request: InvokeRequest; provider: ExecutorProvider; model: string; sent: SentRequest; ids: { executionId: string; taskId: string | null; agentId: string; invocationId: string };
    root: string; stage: string; head: Revision; writable: string[]; pasted: boolean; timeoutMs: number; retention: RetentionMode; current: () => Revision;
  }): Promise<{ outcome: Outcome; text: string | null; usage: TokenUsage | null; sessionId: string | null; modelVersion: string | null }> {
    const { request: r, provider, ids, stage, root } = x;
    const outcome: Outcome = { status: "FAILED", code: null, detail: "", output: null, changedFiles: [], violations: [], resetsAt: null };
    let text: string | null = null;
    let usage: TokenUsage | null = null;
    let sessionId: string | null = null;
    let modelVersion: string | null = null;
    const done = () => ({ outcome, text, usage, sessionId, modelVersion });
    const fail = (code: string, detail: string, status: Outcome["status"] = "FAILED") => {
      Object.assign(outcome, { status, code, detail: clean(detail, 300), output: null });
      return done();
    };
    const stop = new AbortController();
    const timer = setTimeout(() => stop.abort("TIMEOUT"), x.timeoutMs);
    const user = () => stop.abort("USER");
    r.signal?.addEventListener("abort", user, { once: true });
    if (r.signal?.aborted) stop.abort("USER");
    // At the critical temperature the call is cut, whoever is running it; a local model already at the pause level.
    const unwatch = this.o.thermal.watch((reading) => (reading.level === "stop" || (reading.level === "pause" && !provider.external)) && stop.abort("THERMAL"));
    // A long silent call still counts as time worked if the application dies.
    const beat = setInterval(() => this.c.heartbeat(ids.executionId), 5000);
    try {
      if (stop.signal.aborted) return fail("CANCELLED", "Cancelled before the provider was called.", "CANCELLED");
      const omitted = this.prepareStage(stage, root, x.head, provider.external);
      const work = join(stage, "work");
      const staged = snapshot(work, null);
      this.emit("provider.started", ids, { provider: provider.id, external: provider.external });
      let last: AgentExecutionEvent | null = null;
      const events = provider.execute({
        runId: ids.executionId, taskId: ids.taskId, agentId: ids.agentId, attemptId: ids.invocationId, cwd: work, system: x.sent.system ?? "", prompt: x.sent.prompt,
        model: x.model, tools: x.sent.tools ?? [], schema: OUTPUT[r.role], maxTurns: Number(x.sent.params?.maxTurns ?? 12),
      }, stop.signal)[Symbol.asyncIterator]();
      // A provider that ignores the signal must not keep the executor waiting.
      const aborted = new Promise<null>((resolveAbort) => (stop.signal.aborted ? resolveAbort(null) : stop.signal.addEventListener("abort", () => resolveAbort(null), { once: true })));
      for (;;) {
        const next = await Promise.race([events.next(), aborted]);
        if (!next || next.done) break;
        const e = (last = next.value);
        this.c.heartbeat(ids.executionId);
        const p = e.payload;
        if (e.type === "execution.message") this.emit("provider.progress", ids, { characters: p.detail?.length ?? 0 });
        else if (e.type === "execution.permission_required") this.emit("provider.progress", ids, { denied: p.tool ?? null });
        else if (e.type === "execution.tool_requested") this.emit("tool.started", ids, { tool: p.tool ?? null, target: clean(p.target ?? "", 200) });
        else if (e.type === "execution.tool_completed") this.emit("tool.completed", ids, { tool: p.tool ?? null, failed: p.detail === "failed" });
        if (p.usage) {
          usage = { input: p.usage.inputTokens, output: p.usage.outputTokens, cacheRead: p.usage.cacheReadTokens, cacheWrite: p.usage.cacheCreationTokens, turns: p.usage.turns };
          sessionId = p.usage.sessionId;
          modelVersion = p.usage.model && p.usage.model !== x.model ? p.usage.model : null;
        }
        if (p.usage || p.quota) this.emit("usage.updated", ids, { source: "observed", ...(p.usage && { inputTokens: p.usage.inputTokens, outputTokens: p.usage.outputTokens, cacheReadTokens: p.usage.cacheReadTokens }), ...(p.quota && { quota: p.quota }) });
      }
      if (stop.signal.aborted && events.return) {
        // Stopped is only what has confirmed it: until then the call counts as running.
        this.stopping.set(ids.invocationId, ids.executionId);
        const confirmed = events.return().then(() => true, () => true).then((v) => (this.stopping.delete(ids.invocationId), v));
        let grace: ReturnType<typeof setTimeout> | undefined;
        if (!(await Promise.race([confirmed, new Promise<boolean>((done_) => (grace = setTimeout(() => done_(false), this.o.stopGraceMs ?? 2000)))]))) this.emit("provider.progress", ids, { stopConfirmed: false });
        clearTimeout(grace);
      }
      if (!usage) this.emit("usage.updated", ids, { source: "unknown", estimatedInput: estimateTokens(x.sent.prompt) });
      // Whatever arrived after a stop does not count.
      if (stop.signal.aborted) {
        const why = String(stop.signal.reason);
        return why === "TIMEOUT" ? fail("TIMEOUT", `No answer in ${x.timeoutMs} ms.`) : fail(why === "THERMAL" ? "THERMAL" : "CANCELLED", why === "THERMAL" ? "The CPU got too hot." : "Cancelled by the person.", "CANCELLED");
      }
      if (last?.type === "execution.rate_limited") {
        outcome.resetsAt = last.payload.resetsAt ?? null;
        return fail("RATE_LIMITED", last.payload.detail ?? "Usage limit reached.", "RATE_LIMITED");
      }
      if (last?.type === "execution.cancelled") return fail("CANCELLED", "The provider cancelled the call.", "CANCELLED");
      if (last?.type !== "execution.completed") return fail(last?.payload.code === "billing" ? "BILLING" : "PROVIDER_ERROR", last?.payload.detail ?? "The provider ended without a result.");
      const structured = last.payload.structured ?? last.payload.text ?? "";
      text = typeof structured === "string" ? structured : JSON.stringify(structured);
      const parsed = parseOutput(r.role, structured, x.pasted);
      if (!parsed.ok) return fail("INVALID_RESPONSE", parsed.error);
      let output = parsed.value;
      // Files sent as part of the answer are written into the copy, never into the workspace directly.
      if (x.pasted && output.files) {
        const { files, ...rest } = output as { files: { path: string; content: string }[] };
        for (const f of files) {
          const target = safeTarget(realpathSync(work), f.path);
          mkdirSync(dirname(target), { recursive: true });
          writeFileSync(target, f.content);
        }
        output = rest;
      }
      const after = snapshot(work, null);
      const diff = compare(staged, after);
      const product = new Set(after.entries.concat(staged.entries).filter((e) => PRODUCT.includes(e.category)).map((e) => e.path));
      const changed = [...diff.added, ...diff.modified].filter((p) => product.has(p));
      const deleted = diff.deleted.filter((p) => product.has(p));
      const bad = [...changed, ...deleted].filter((p) => !covers(x.writable, p) || omitted.has(p) || after.entries.some((e) => e.path === p && e.type !== "file"));
      if (bad.length) {
        outcome.violations = bad;
        return fail(WRITERS.includes(r.role) ? "OUT_OF_SCOPE" : "READ_ONLY_VIOLATION", `Changed without being allowed to: ${bad.join(", ")}. Nothing was applied.`);
      }
      if (x.current().revisionId !== x.head.revisionId) return fail("WORKSPACE_CHANGED", "The workspace changed while the agent worked. Nothing was applied.");
      this.apply(stage, root, changed, deleted);
      outcome.changedFiles = [...changed, ...deleted].sort();
      for (const path of changed) this.emit("artifact.changed", ids, { path, change: diff.added.includes(path) ? "added" : "modified" });
      for (const path of deleted) this.emit("artifact.changed", ids, { path, change: "deleted" });
      Object.assign(outcome, { status: "COMPLETED", code: null, detail: "", output });
      return done();
    } catch (e) {
      return fail("EXECUTION_ERROR", e instanceof Error ? e.message : String(e));
    } finally {
      clearTimeout(timer);
      clearInterval(beat);
      unwatch();
      r.signal?.removeEventListener("abort", user);
    }
  }
}
