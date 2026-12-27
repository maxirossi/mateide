// Deterministic workflow engine and orchestrator. Models propose plans, files and tests; only this code changes state,
// runs tools, charges budgets and decides success. One run and one inference at a time.
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { catalogAgent } from "../project/catalog.ts";
import type { ProjectRecord } from "../project/registry.ts";
import { AGENTS, agentByRole, DEVELOPER_FILE_PROMPT } from "./agents.ts";
import { buildMessages, ContextOverflowError, estimateTokens, type ContextParts } from "./context.ts";
import { ProviderError, type ChatResult, type InferenceProvider } from "./ollama.ts";
import { graphError } from "./machine.ts";
import { PermissionManager } from "./permissions.ts";
import type { Sandbox } from "./sandbox.ts";
import { developerFormat, developerSchema, parseJson, parsePlan, planSchema, parseQaTests, qaReviewSchema, qaTestsFormat, type DeveloperReply, type Parsed, type Plan, type PlanTask, type QaReview, type QaTests, type Schema } from "./schema.ts";
import { Store, type RunRow, type TaskRow } from "./store.ts";
import { IsolationError, ToolRegistry, type ToolContext, type ToolResult } from "./tools.ts";
import {
  DEFAULT_LIMITS, DEFAULT_PARAMS, type AgentProfile, type Capability, type EventType, type InferenceParams, type PermissionChoice, type PermissionRequest,
  type RunDetail, type RunEvent, type RunLimits, type RunStatus, type RunSummary, type StartRunRequest, type TaskView, type TestEvidence,
} from "./types.ts";
import { isProtected, listFiles, readFileIn, safePath, sha256, validateWorkspace, workspaceId } from "./workspace.ts";

const MAX_PROMPT = 4000;
const MAX_QA_REGENERATIONS = 2;

export interface EngineDeps {
  store: Store;
  provider: InferenceProvider;
  sandbox: Sandbox;
  /** App-owned folder for QA tests; never inside a workspace. */
  dataDir: string;
  /** Folders that can never be a workspace (MateIDE's source and data). */
  forbidden?: string[];
  limits?: Partial<RunLimits>;
  params?: Partial<InferenceParams>;
  onEvent?: (e: RunEvent) => void;
  home?: string;
  /** MateIDE's own record of the projects it created. Project files alone are never trusted. */
  projects?: (root: string) => ProjectRecord | null;
}

class Stop extends Error {
  status: "failed" | "blocked" | "cancelled";
  reason: string;
  constructor(status: Stop["status"], reason: string, detail = "") {
    super(detail || reason);
    this.status = status;
    this.reason = reason;
  }
}

interface Active {
  runId: string;
  root: string;
  wsId: string;
  model: string;
  requirement: string;
  params: InferenceParams;
  testsDir: string;
  controller: AbortController;
  since: number;
  previousMs: number;
  waitMs: number;
  pausedMs: number;
  paused: boolean;
  wake: (() => void) | null;
  pending: { request: PermissionRequest; resolve: (c: PermissionChoice) => void } | null;
  invalid: number;
  taskId: string | null;
  evidence: TestEvidence | null;
  interrupting: boolean;
  done: Promise<void>;
  limits: RunLimits;
  /** Set when the run works on a project MateIDE created. */
  project: ProjectRecord | null;
}

interface Verdict { ok: boolean; feedback: string; signature: string; evidence: TestEvidence | null }

const short = (text: string, max: number) => (text.length > max ? `${text.slice(0, max)}…` : text);
const numbered = (list: string[]) => list.map((c, i) => `${i + 1}. ${c}`).join("\n");

/** Public names a module defines at its top level. */
export function definedNames(source: string): string[] {
  return [...source.matchAll(/^(?:(?:async\s+)?def|class)\s+([A-Za-z]\w*)|^([A-Za-z]\w*)\s*=/gm)].map((m) => m[1] ?? m[2]);
}

/** unittest file from the cases. Everything but the two expressions is ours. */
export function assembleTests(reply: QaTests, modules: string[] = []): string {
  const imports = modules.filter((m) => /^[A-Za-z_]\w*$/.test(m)).flatMap((m) => [`import ${m}`, `from ${m} import *`]);
  const methods = reply.tests.map((t, i) => {
    const body = t.raises ? `        with self.assertRaises(${t.raises}):\n            ${t.call}` : `        self.assertEqual(${t.call}, ${t.expected})`;
    return `    def test_c${t.criterion}_${i + 1}(self):\n${body}`;
  });
  return ["import io, os, subprocess, sys, unittest", ...imports, "", "", "class QaTests(unittest.TestCase):", methods.join("\n\n"), ""].join("\n");
}

/** Why the QA reply cannot be used, or null. Guards against cases that would prove nothing. */
export function qaReplyError(reply: QaTests, criteria: number, modules: Map<string, string>): string | null {
  const covered = new Set(reply.tests.map((t) => t.criterion));
  const missing = Array.from({ length: criteria }, (_, i) => i + 1).filter((n) => !covered.has(n));
  if (missing.length) return `no test for acceptance criteria ${missing.join(", ")}`;
  if (reply.tests.some((t) => t.criterion < 1 || t.criterion > criteria)) return "a test refers to a criterion that does not exist";
  const defined = [...modules].flatMap(([path, source]) => (path.endsWith(".py") ? definedNames(source) : []));
  const names = defined.length ? defined : [...modules.keys()].filter((f) => f.endsWith(".py")).map((f) => f.replace(/\.py$/, ""));
  const usesCode = new RegExp(`\\b(${[...names, "open", "subprocess"].join("|")})\\b`);
  for (const t of reply.tests) {
    if ([t.call, t.expected, t.raises].some((x) => /[\n\r;#]/.test(x))) return "call, expected and raises are single Python expressions";
    if (!usesCode.test(t.call)) return `every "call" must use the code under test (${names.slice(0, 8).join(", ")})`;
    if (t.raises && !/^[A-Za-z_]\w*(Error|Exception|Exit|Warning)$|^Exception$/.test(t.raises)) return `"raises" must be an exception name or empty, not ${t.raises}`;
    if (!t.raises && (!t.expected.trim() || t.expected.trim() === t.call.trim() || usesCode.test(t.expected))) return `"expected" must be a literal value for ${t.call}`;
  }
  return null;
}

/**
 * Files a task must produce. Folders and test files are not deliverables, and when the requirement names its own Python
 * files, modules the planner made up stay optional.
 */
export function requiredFiles(planned: string[], requirement: string): string[] {
  const named = filesNamedIn(requirement).map((f) => f.toLowerCase());
  const namesCode = named.some((f) => f.endsWith(".py"));
  return [...new Set(planned.map((f) => f.replace(/^\.\//, "")))].filter((f) => {
    const base = f.slice(f.lastIndexOf("/") + 1).toLowerCase();
    if (isProtected(f) || !/\.[A-Za-z0-9]+$/.test(base) || /^(test_.*|__init__)\.py$/.test(base)) return false;
    if (base !== f.toLowerCase() && named.includes(base)) return false;
    return !(namesCode && base.endsWith(".py") && !named.includes(base));
  });
}

/** Whether files exist is checked by the engine itself; a criterion about that would only produce useless tests. */
const aboutFiles = (c: string) => /\bos\.(listdir|path)\b|\bexists?\b|\bdirectory\b|\bfolder\b|file structure/i.test(c);

/** The sentences of the requirement that ask for behaviour: the person's own acceptance criteria. */
export function requirementCriteria(requirement: string): string[] {
  return requirement
    .split(/(?<=[.!?])\s+|\n+/)
    .map((s) => s.trim())
    .filter((s) => s.length > 12 && !/readme|standard library|how to run|\b[\w-]+\.(py|md|txt|json)\b/i.test(s))
    .slice(0, 4)
    .map((s) => s.slice(0, 300));
}

/** Small models split one file into many steps ("write tests", "run them"…). Keep one task per set of files. */
export function normalizePlan(tasks: PlanTask[]): PlanTask[] {
  const producing = tasks.filter((t) => t.expectedFiles.length);
  const groups: PlanTask[][] = [];
  for (const task of producing.length ? producing : tasks) {
    const files = new Set(task.expectedFiles.map((f) => f.toLowerCase()));
    const touching = groups.filter((g) => g.some((t) => t.expectedFiles.some((f) => files.has(f.toLowerCase()))));
    if (!touching.length) groups.push([task]);
    else {
      touching[0].push(...touching.slice(1).flat(), task);
      for (const g of touching.slice(1)) groups.splice(groups.indexOf(g), 1);
    }
  }
  const isCode = (g: PlanTask[]) => g.some((t) => t.expectedFiles.some((f) => f.endsWith(".py")));
  const code = groups.filter(isCode);
  if (code.length) {
    // Documentation on its own cannot be tested first: it travels with the last code task.
    code[code.length - 1].push(...groups.filter((g) => !isCode(g)).flat());
  }
  const kept = code.length ? code : groups.length ? groups : [tasks];
  const groupOf = new Map(kept.flatMap((g) => g.map((t) => [t.id, g[0].id] as const)));
  const merge = (g: PlanTask[]): PlanTask => {
    const criteria: string[] = [];
    // Round robin, so each merged step keeps at least one criterion within the limit.
    for (let i = 0; i < 6; i++) for (const t of g) if (t.acceptanceCriteria[i] && !criteria.includes(t.acceptanceCriteria[i])) criteria.push(t.acceptanceCriteria[i]);
    return {
      id: g[0].id,
      title: g[0].title,
      description: [...new Set(g.map((t) => t.description))].join("\n").slice(0, 1000),
      dependsOn: [...new Set(g.flatMap((t) => t.dependsOn).map((d) => groupOf.get(d)).filter((d): d is string => !!d && d !== g[0].id))],
      acceptanceCriteria: criteria.slice(0, 5),
      expectedFiles: [...new Set(g.flatMap((t) => t.expectedFiles))],
    };
  };
  const merged = kept.map(merge);
  return graphError(merged) ? [{ ...merge(kept.flat()), dependsOn: [] }] : merged;
}

/** The content between the first and the last fence, so a README with its own code blocks stays whole. */
export function fencedContent(text: string): string | null {
  const lines = text.split("\n");
  const fences = lines.flatMap((l, i) => (l.trimStart().startsWith("```") ? [i] : []));
  if (fences.length < 2) return null;
  const content = lines.slice(fences[0] + 1, fences[fences.length - 1]).join("\n");
  return content.trim() ? `${content.trimEnd()}\n` : null;
}

/** A failure that comes from the test file itself, not from the code under test. */
export function isTestDefect(evidence: TestEvidence, testsDir: string): boolean {
  return evidence.problems.some((p) => {
    const lines = p.detail.trim().split("\n");
    const lastFile = [...lines].reverse().find((l) => l.trim().startsWith('File "'));
    return !!lastFile && lastFile.includes(testsDir) && /^(NameError|SyntaxError|IndentationError):/.test(lines[lines.length - 1]);
  });
}

/** Files the requirement names explicitly must exist, whether or not the plan mentions them. */
export function filesNamedIn(requirement: string): string[] {
  const named = new Set((requirement.match(/\b[\w-]+\.(?:py|md|txt|json)\b/g) ?? []).filter((f) => !/^test_/.test(f)));
  if (/\breadme\b/i.test(requirement) && ![...named].some((f) => /^readme\./i.test(f))) named.add("README.md");
  return [...named];
}

export class Engine {
  deps: EngineDeps;
  store: Store;
  permissions: PermissionManager;
  registry = new ToolRegistry();
  limits: RunLimits;
  private active: Active | null = null;

  constructor(deps: EngineDeps) {
    this.deps = deps;
    this.store = deps.store;
    this.permissions = new PermissionManager(deps.store);
    this.limits = { ...DEFAULT_LIMITS, ...deps.limits };
    this.store.saveProfiles(AGENTS);
  }

  /** Call once at application start: nothing is resumed or replayed on its own. */
  recover(): string[] {
    const stale = this.store.recover();
    for (const runId of stale) this.emit("run.interrupted", runId, {});
    return stale;
  }

  // ---- public controls

  start(req: StartRunRequest): { ok: true; runId: string } | { ok: false; error: string } {
    if (this.active) return { ok: false, error: "Another run is already in progress." };
    const prompt = typeof req.prompt === "string" ? req.prompt.trim() : "";
    if (!prompt || prompt.length > MAX_PROMPT) return { ok: false, error: `The requirement must have between 1 and ${MAX_PROMPT} characters.` };
    if (typeof req.model !== "string" || !/^[\w./:-]{1,120}$/.test(req.model)) return { ok: false, error: "Select a model." };
    const ws = validateWorkspace(req.workspace, this.forbidden(), false, this.deps.home);
    if (!ws.ok) return ws;
    const mode = this.workspaceMode(ws.root);
    if (!mode.ok) return mode;
    const wsId = workspaceId(ws.root);
    const params: InferenceParams = { ...DEFAULT_PARAMS, ...this.deps.params };
    if (Number.isInteger(req.numCtx)) params.numCtx = Math.min(32_768, Math.max(2048, req.numCtx!));
    params.numPredict = Math.min(params.numPredict, Math.floor(params.numCtx / 2));
    const runId = randomUUID();
    try {
      this.store.createRun({ id: runId, workspaceId: wsId, workspacePath: ws.root, prompt, model: req.model, paramsJson: JSON.stringify(params) });
    } catch {
      return { ok: false, error: "This workspace already has an unfinished run." };
    }
    this.emit("run.created", runId, { workspace: ws.root, model: req.model, mode: mode.mode });
    this.launch(this.store.getRun(runId)!);
    return { ok: true, runId };
  }

  /** Empty folders and projects MateIDE created itself. Other repositories are not modified. */
  workspaceMode(root: string): { ok: true; mode: "NEW_EMPTY_WORKSPACE" | "MATEIDE_INITIALIZED_WORKSPACE" } | { ok: false; error: string } {
    if (!readdirSync(root).length) return { ok: true, mode: "NEW_EMPTY_WORKSPACE" };
    const project = this.projectAt(root);
    if (!project) return { ok: false, error: "The destination folder must be empty, or a project created with MateIDE." };
    if (project.template === "static-web") return { ok: false, error: "Autonomous Mode only builds Python projects for now." };
    const known = new Set([...Object.keys(project.manifest), ...this.store.workspaceArtifacts(workspaceId(root))]);
    const foreign = listFiles(root).filter((f) => !known.has(f));
    if (foreign.length) return { ok: false, error: `The project has files MateIDE did not create (${foreign.slice(0, 3).join(", ")}): the destination folder must be empty or a new project.` };
    return { ok: true, mode: "MATEIDE_INITIALIZED_WORKSPACE" };
  }

  private projectAt(root: string): ProjectRecord | null {
    const record = this.deps.projects?.(root) ?? null;
    if (!record) return null;
    try {
      return (JSON.parse(readFileSync(join(root, ".mateide", "project.json"), "utf8")) as { id?: string }).id === record.id ? record : null;
    } catch {
      return null;
    }
  }

  /** Unpauses the current run, or continues an interrupted one from what was already persisted. */
  resume(runId: string): { ok: true } | { ok: false; error: string } {
    const a = this.active;
    if (a) {
      if (a.runId !== runId || !a.paused) return { ok: false, error: "Another run is already in progress." };
      a.paused = false;
      a.wake?.();
      return { ok: true };
    }
    const run = this.store.getRun(runId);
    if (!run || run.status !== "interrupted") return { ok: false, error: "Only interrupted or paused runs can be resumed." };
    const ws = validateWorkspace(run.workspacePath, this.forbidden(), false, this.deps.home);
    if (!ws.ok || ws.root !== run.workspacePath) return { ok: false, error: "The workspace of the run is no longer available." };
    this.store.requeueInterrupted(runId);
    this.launch(run);
    return { ok: true };
  }

  pause(runId: string): boolean {
    if (this.active?.runId !== runId) return false;
    this.active.paused = true; // takes effect at the next safe point
    return true;
  }

  cancel(runId: string): boolean {
    const a = this.active;
    if (a?.runId === runId) {
      a.controller.abort();
      a.wake?.();
      return true;
    }
    if (this.store.getRun(runId)?.status !== "interrupted") return false;
    this.store.setRunStatus(runId, "cancelled", "cancelled_by_user");
    this.emit("run.cancelled", runId, {});
    return true;
  }

  decide(requestId: string, choice: PermissionChoice): boolean {
    const pending = this.active?.pending;
    if (!pending || pending.request.id !== requestId) return false;
    this.active!.pending = null;
    pending.resolve(choice);
    return true;
  }

  pendingPermission(): PermissionRequest | null {
    return this.active?.pending?.request ?? null;
  }

  get activeRunId(): string | null {
    return this.active?.runId ?? null;
  }

  /** Resolves when the current run stops. */
  async wait(): Promise<void> {
    await this.active?.done;
  }

  /** Application exit: stop inference and processes, leave the run resumable. */
  async shutdown(): Promise<void> {
    const a = this.active;
    if (!a) return;
    a.interrupting = true;
    a.controller.abort();
    a.wake?.();
    await a.done;
  }

  detail(runId: string): RunDetail | null {
    const run = this.store.getRun(runId);
    if (!run) return null;
    const { workspaceId: _w, paramsJson: _p, activeMs: _a, ...info } = run;
    return {
      run: info,
      tasks: this.store.tasks(runId).map(({ qaSha: _q, ...t }): TaskView => t),
      events: this.store.events(runId),
      usage: { total: this.store.totals(runId), byAgent: this.store.usage(runId, "agent_id"), byTask: this.store.usage(runId, "task_id") },
      pending: this.active?.runId === runId ? this.pendingPermission() : null,
      tokenBudget: this.limits.tokenBudget,
    };
  }

  private forbidden(): string[] {
    return [this.deps.dataDir, ...(this.deps.forbidden ?? [])];
  }

  private emit(type: EventType, runId: string, data: RunEvent["data"], ids: { taskId?: string | null; agentId?: string | null; attemptId?: string | null } = {}) {
    const event = this.store.addEvent({ type, runId, data, taskId: ids.taskId ?? null, agentId: ids.agentId ?? null, attemptId: ids.attemptId ?? null });
    try {
      this.deps.onEvent?.(event);
    } catch {
      /* a UI listener must never stop a run */
    }
  }

  // ---- run lifecycle

  private launch(run: RunRow) {
    const testsDir = join(this.deps.dataDir, "runs", run.id, "qa");
    mkdirSync(testsDir, { recursive: true, mode: 0o700 });
    const a: Active = {
      runId: run.id, root: run.workspacePath, wsId: run.workspaceId, model: run.model, requirement: run.prompt, params: JSON.parse(run.paramsJson) as InferenceParams, testsDir,
      controller: new AbortController(), since: Date.now(), previousMs: run.activeMs, waitMs: 0, pausedMs: 0, paused: false, wake: null, pending: null, invalid: 0, taskId: null, evidence: null, interrupting: false,
      done: Promise.resolve(), limits: this.limits, project: this.projectAt(run.workspacePath),
    };
    if (a.project?.profile === "extended") a.limits = { ...this.limits, maxAttemptsPerTask: 5, maxLlmRequests: 60, tokenBudget: 100_000 };
    this.active = a;
    // Deferred, so the caller gets the run id before the first event of the run.
    a.done = new Promise<void>((resolve) => setImmediate(resolve)).then(() => this.drive(a)).finally(() => {
      if (this.active === a) this.active = null;
    });
  }

  private async drive(a: Active) {
    try {
      const hasTasks = this.store.tasks(a.runId).length > 0;
      this.store.setRunStatus(a.runId, hasTasks ? "running" : "planning");
      this.emit("run.started", a.runId, { resumed: hasTasks }, { agentId: "mate-orchestrator" });
      const isolation = await this.deps.sandbox.probe();
      if (!isolation.ok) throw new Stop("blocked", "isolation_unavailable", isolation.error);
      try {
        await this.deps.provider.assertLocalModel(a.model, a.controller.signal);
      } catch (e) {
        if (e instanceof ProviderError) throw new Stop("blocked", e.code === "cloud_model" ? "cloud_model" : "model_unavailable", e.message);
        throw e;
      }
      if (!hasTasks) {
        await this.plan(a);
        this.store.setRunStatus(a.runId, "running");
      }
      for (let task = this.nextTask(a); task; task = this.nextTask(a)) await this.runTask(a, task.id, "");
      await this.finalValidation(a);
      this.finish(a, "completed", null, "");
    } catch (e) {
      if (a.interrupting) return this.interrupt(a);
      if (a.controller.signal.aborted) return this.finish(a, "cancelled", "cancelled_by_user", "");
      if (e instanceof Stop) return this.finish(a, e.status, e.reason, e.message);
      if (e instanceof IsolationError) return this.finish(a, "blocked", "isolation_unavailable", e.message);
      if (e instanceof ContextOverflowError) return this.finish(a, "failed", "context_overflow", e.message);
      this.finish(a, "failed", "internal_error", e instanceof Error ? e.message : String(e));
    }
  }

  private interrupt(a: Active) {
    this.store.saveRunProgress(a.runId, this.activeMs(a), null);
    this.store.recover();
    this.emit("run.interrupted", a.runId, {});
  }

  private finish(a: Active, status: "completed" | "failed" | "blocked" | "cancelled", reason: string | null, detail: string) {
    a.pending = null;
    const open = ["pending", "ready", "assigned", "running", "waiting_permission", "awaiting_qa", "retrying"];
    for (const t of this.store.tasks(a.runId)) {
      if (!open.includes(t.status)) continue;
      const current = t.id === a.taskId && !["pending", "ready"].includes(t.status);
      this.store.setTaskStatus(t.id, status === "cancelled" ? "cancelled" : current && status === "failed" ? "failed" : "blocked");
      if (current && status === "failed") this.emit("task.failed", a.runId, { title: t.title, reason }, { taskId: t.id });
    }
    this.permissions.endRun(a.runId);
    const tasks = this.store.tasks(a.runId);
    const total = this.store.totals(a.runId);
    const activeMs = this.activeMs(a);
    const summary: RunSummary = {
      status, reason, detail: detail ? short(detail, 1200) : null, files: this.safeFiles(a),
      tasksPassed: tasks.filter((t) => t.status === "passed").length, tasksTotal: tasks.length,
      testsRun: a.evidence?.testsRun ?? 0, testsPassed: a.evidence?.passed ?? 0,
      corrections: tasks.reduce((n, t) => n + Math.max(0, t.attempts - 1), 0),
      totalTokens: total.totalTokens, durationMs: Math.round(activeMs), permissionWaitMs: Math.round(a.waitMs),
      errors: status === "completed" ? [] : [...(a.evidence?.problems.map((p) => `${p.test}: ${p.detail.trim().split("\n").pop()}`) ?? []), ...(detail ? [short(detail, 300)] : [])].slice(0, 8),
    };
    this.store.saveRunProgress(a.runId, activeMs, summary);
    this.store.setRunStatus(a.runId, status, reason);
    this.store.addMessage(a.runId, null, "mate-orchestrator", "summary", `${status}: ${summary.tasksPassed}/${summary.tasksTotal} tasks, ${summary.testsPassed}/${summary.testsRun} tests`);
    this.emit(`run.${status}` as EventType, a.runId, { reason, detail: summary.detail, tasks: `${summary.tasksPassed}/${summary.tasksTotal}`, tests: `${summary.testsPassed}/${summary.testsRun}`, tokens: summary.totalTokens }, { agentId: "mate-orchestrator" });
  }

  private safeFiles(a: Active): string[] {
    try {
      return listFiles(a.root);
    } catch {
      return [];
    }
  }

  private activeMs(a: Active): number {
    return a.previousMs + Date.now() - a.since - a.waitMs - a.pausedMs;
  }

  /** Safe point between steps: cancellation, pause and the time limit are honoured here. */
  private async gate(a: Active) {
    a.controller.signal.throwIfAborted();
    if (a.paused) {
      const previous = this.store.getRun(a.runId)!.status;
      const since = Date.now();
      this.store.setRunStatus(a.runId, "paused");
      this.emit("run.paused", a.runId, {});
      await new Promise<void>((resolve) => (a.wake = resolve));
      a.wake = null;
      a.pausedMs += Date.now() - since;
      a.controller.signal.throwIfAborted();
      this.store.setRunStatus(a.runId, previous);
      this.emit("run.resumed", a.runId, {});
    }
    if (this.activeMs(a) >= a.limits.maxRunMs) throw new Stop("failed", "time_limit", "The run exceeded its execution time.");
  }

  // ---- permissions and tools

  private async authorize(a: Active, agent: AgentProfile, capability: Capability, taskId: string | null, action: string, reason: string): Promise<boolean> {
    const key = { workspaceId: a.wsId, agentId: agent.id, capability, resourceScope: a.root, runId: a.runId };
    const verdict = this.permissions.check(key);
    if (verdict === "allow") return true;
    if (verdict === "deny") {
      this.emit("permission.denied", a.runId, { capability, standing: true }, { taskId, agentId: agent.id });
      return false;
    }
    const request: PermissionRequest = { id: randomUUID(), runId: a.runId, taskId, agentId: agent.id, capability, resourceScope: a.root, action, reason };
    const before = this.store.getRun(a.runId)!.status;
    const task = taskId ? this.store.tasks(a.runId).find((t) => t.id === taskId) : null;
    const since = Date.now();
    const answer = new Promise<PermissionChoice>((resolve, reject) => {
      a.pending = { request, resolve };
      a.controller.signal.addEventListener("abort", () => reject(new Stop("cancelled", "cancelled_by_user")), { once: true });
    });
    this.store.setRunStatus(a.runId, "waiting_permission");
    if (task && (task.status === "running" || task.status === "awaiting_qa")) this.store.setTaskStatus(task.id, "waiting_permission");
    this.emit("permission.requested", a.runId, { requestId: request.id, capability, scope: a.root, action, reason }, { taskId, agentId: agent.id });
    let choice: PermissionChoice;
    try {
      choice = await answer;
    } finally {
      a.waitMs += Date.now() - since;
    }
    a.controller.signal.throwIfAborted();
    this.store.setRunStatus(a.runId, before);
    if (task && (task.status === "running" || task.status === "awaiting_qa")) this.store.setTaskStatus(task.id, task.status);
    const granted = this.permissions.decide(key, choice);
    this.emit(granted ? "permission.granted" : "permission.denied", a.runId, { capability, choice }, { taskId, agentId: agent.id });
    return granted;
  }

  private async tool(a: Active, agent: AgentProfile, name: string, args: Record<string, unknown>, ids: { taskId: string | null; attemptId: string | null }, reason: string): Promise<ToolResult & { denied?: Capability }> {
    await this.gate(a);
    if (this.store.toolCount(a.runId) >= a.limits.maxToolCalls) throw new Stop("failed", "tool_call_limit", `More than ${a.limits.maxToolCalls} tool calls.`);
    const tool = this.registry.tools.get(name);
    const audit = tool && !this.registry.invalid(agent, name, args) ? tool.audit(args) : {};
    const label = audit.path ? `${name} ${audit.path}` : name;
    const executionId = this.store.startTool({ runId: a.runId, ...ids, agentId: agent.id, tool: name.slice(0, 60), args: audit });
    const who = { ...ids, agentId: agent.id };
    this.emit("tool.requested", a.runId, { tool: name, target: audit.path ?? "" }, who);
    const context: ToolContext = {
      root: a.root, testsDir: a.testsDir, signal: a.controller.signal, sandbox: this.deps.sandbox, commandTimeoutMs: Math.min(a.limits.maxCommandMs, tool?.timeoutMs ?? a.limits.maxCommandMs),
      taskStatus: () => this.store.tasks(a.runId).map((t) => `${t.key}: ${t.status}`).join("\n"),
      report: (summary) => this.store.addMessage(a.runId, ids.taskId, agent.id, "report", summary),
    };
    let announced = false;
    let result: ToolResult & { denied?: Capability };
    try {
      result = await this.registry.execute(agent, name, args, context, (capability) => this.authorize(a, agent, capability, ids.taskId, label, reason));
      announced = true;
    } finally {
      if (!announced) this.store.endTool(executionId, "failed", { error: "interrupted" });
    }
    this.store.endTool(executionId, result.denied ? "denied" : result.success ? "ok" : "failed", { success: result.success, exitCode: result.exitCode, affectedFiles: result.affectedFiles, error: result.error ? short(result.error, 500) : null, durationMs: result.durationMs });
    for (const file of result.affectedFiles) {
      const content = readFileIn(a.root, file);
      this.store.saveArtifact(a.runId, ids.taskId, file, sha256(content), Buffer.byteLength(content));
    }
    this.emit(result.success ? "tool.completed" : "tool.failed", a.runId, { tool: name, target: audit.path ?? "", files: result.affectedFiles, output: name === "run_tests" ? result.output : "", error: result.success ? null : short(result.error ?? "", 200), durationMs: result.durationMs }, who);
    return result;
  }

  // ---- model requests

  /** One structured request, retried while the answer is unusable. Every attempt is budgeted and accounted. */
  private async ask<T>(a: Active, agent: AgentProfile, taskId: string | null, parts: ContextParts, format: Schema | undefined, parse: (text: string) => Parsed<T> | Promise<Parsed<T>>, warmth = 0): Promise<T> {
    let complaint = "";
    for (;;) {
      await this.gate(a);
      const totals = this.store.totals(a.runId);
      if (totals.requests >= a.limits.maxLlmRequests) throw new Stop("failed", "llm_request_limit", `More than ${a.limits.maxLlmRequests} model requests.`);
      const built = buildMessages({ ...parts, required: complaint ? [...parts.required, `Your previous answer was rejected: ${complaint}. Answer again.`] : parts.required }, a.params);
      const schemaCost = format ? estimateTokens(JSON.stringify(format)) : 0;
      const estimatedInput = built.estimatedTokens + schemaCost;
      const budget = Math.min(a.limits.tokenBudget - totals.totalTokens, agent.tokenBudget === null ? Infinity : agent.tokenBudget - (this.store.usage(a.runId, "agent_id")[agent.id]?.totalTokens ?? 0));
      if (estimatedInput >= budget) throw new Stop("failed", "token_budget_exhausted", `The token budget is exhausted (${totals.totalTokens} used).`);
      const requestId = randomUUID();
      const timeout = AbortSignal.timeout(Math.max(1, Math.min(agent.timeoutMs, a.limits.maxRunMs - this.activeMs(a))));
      const usage = { requestId, runId: a.runId, taskId, agentId: agent.id, model: agent.model ?? a.model, workspaceId: a.wsId, estimatedInput };
      this.emit("agent.started", a.runId, { model: usage.model }, { taskId, agentId: agent.id });
      let reply: ChatResult;
      try {
        // A retry at the same temperature would repeat the same unusable answer.
        const params = { ...a.params, numCtx: agent.contextWindow ?? a.params.numCtx, temperature: Math.min(0.8, a.params.temperature + warmth + 0.3 * a.invalid) };
        reply = await this.deps.provider.chat({ model: usage.model, messages: built.messages, format, params, signal: AbortSignal.any([a.controller.signal, timeout]) });
      } catch (e) {
        const partial = e instanceof ProviderError ? e.partial : "";
        this.store.addUsage({ ...usage, status: a.controller.signal.aborted ? "cancelled" : "failed", inputTokens: null, outputTokens: null, estimatedOutput: estimateTokens(partial), promptEvalMs: null, evalMs: null, loadMs: null, totalMs: null, ttftMs: null });
        this.emit("usage.updated", a.runId, { totalTokens: this.store.totals(a.runId).totalTokens }, { taskId, agentId: agent.id });
        if (a.controller.signal.aborted) throw e;
        if (timeout.aborted) throw new Stop("failed", "timeout", `${agent.displayName} did not answer in time.`);
        if (!(e instanceof ProviderError)) throw e;
        if (e.code === "context_overflow") throw new ContextOverflowError(e.message);
        if (e.code !== "incomplete") throw new Stop("blocked", e.code === "cloud_model" ? "cloud_model" : "model_unavailable", e.message);
        complaint = this.invalidAnswer(a, agent, e.message);
        continue;
      }
      this.store.addUsage({ ...usage, status: "ok", ...reply.metrics, estimatedOutput: estimateTokens(reply.content) });
      this.emit("usage.updated", a.runId, { totalTokens: this.store.totals(a.runId).totalTokens, inputTokens: reply.metrics.inputTokens, outputTokens: reply.metrics.outputTokens }, { taskId, agentId: agent.id });
      const parsed: Parsed<T> = reply.doneReason === "length" ? { ok: false, error: "the answer was cut off; answer with shorter content" } : await parse(reply.content);
      this.emit("agent.completed", a.runId, { valid: parsed.ok, error: parsed.ok ? null : short(parsed.error, 200) }, { taskId, agentId: agent.id });
      if (parsed.ok) {
        a.invalid = 0;
        return parsed.value;
      }
      complaint = this.invalidAnswer(a, agent, parsed.error);
    }
  }

  private invalidAnswer(a: Active, agent: AgentProfile, error: string): string {
    a.invalid++;
    if (a.invalid >= a.limits.maxInvalidResponses) throw new Stop("failed", "invalid_model_responses", `${agent.displayName} gave ${a.invalid} unusable answers in a row. Last: ${error}`);
    return short(error, 300);
  }

  // ---- planning

  private async plan(a: Active) {
    const agent = agentByRole("planner");
    const max = a.limits.maxTasks;
    const plan = await this.ask<Plan>(a, agent, null, { system: agent.systemPrompt, required: [`Requirement:\n${a.requirement}`, `Return at most ${max} tasks.`, ...(a.project ? [`The project already has these files. Change them or add to them; do not duplicate them: ${listFiles(a.root).filter((f) => !isProtected(f)).join(", ")}`] : [])] }, planSchema(max), (text) => {
      const parsed = parsePlan(text, max);
      if (!parsed.ok) return parsed;
      try {
        for (const t of parsed.value.tasks) for (const f of t.expectedFiles) safePath(a.root, f);
      } catch {
        return { ok: false, error: "expectedFiles must be relative paths inside the project" };
      }
      return parsed;
    });
    const withoutTests = plan.tasks.map((t) => ({ ...t, expectedFiles: requiredFiles(t.expectedFiles, a.requirement) }));
    const tasks = normalizePlan(withoutTests).map(({ id, ...t }) => ({ key: id, ...t, acceptanceCriteria: t.acceptanceCriteria.filter((c) => !aboutFiles(c)) }));
    // The last task carries what the person actually asked for, ahead of the planner's wording.
    const last = tasks[tasks.length - 1];
    last.acceptanceCriteria = [...new Set([...requirementCriteria(a.requirement), ...last.acceptanceCriteria])].slice(0, 5);
    for (const t of tasks) if (!t.acceptanceCriteria.length) t.acceptanceCriteria = [t.title];
    const planned = tasks.flatMap((t) => t.expectedFiles.map((f) => f.toLowerCase()));
    tasks[tasks.length - 1].expectedFiles.push(...filesNamedIn(a.requirement).filter((f) => !isProtected(f) && !planned.includes(f.toLowerCase())));
    this.store.addTasks(a.runId, tasks);
    this.store.addMessage(a.runId, null, agent.id, "plan", plan.summary);
    for (const t of this.store.tasks(a.runId)) this.emit("task.created", a.runId, { title: t.title, files: t.expectedFiles, dependsOn: t.dependsOn }, { taskId: t.id, agentId: agent.id });
  }

  private nextTask(a: Active): TaskRow | null {
    const tasks = this.store.tasks(a.runId);
    const passed = new Set(tasks.filter((t) => t.status === "passed").map((t) => t.key));
    const next = tasks.find((t) => t.status === "pending" && t.dependsOn.every((d) => passed.has(d)));
    if (!next) return null;
    this.store.setTaskStatus(next.id, "ready");
    return next;
  }

  // ---- development loop

  /** Built-in specialist guidance for the project type. The text comes from the catalog, never from project files. */
  private withSpecialists(a: Active, developer: AgentProfile): AgentProfile {
    const relevant = ["mate-python", "mate-gamedev", "mate-backend", "mate-database"];
    const extra = (a.project?.agents ?? []).filter((id) => relevant.includes(id) && (id !== "mate-gamedev" || a.project?.template === "python-game")).map((id) => catalogAgent(id)?.prompt).filter(Boolean);
    return extra.length ? { ...developer, systemPrompt: `${developer.systemPrompt}\n${extra.join("\n")}` } : developer;
  }

  private async runTask(a: Active, taskId: string, firstFeedback: string) {
    a.taskId = taskId;
    const developer = this.withSpecialists(a, agentByRole("developer"));
    const load = () => this.store.tasks(a.runId).find((t) => t.id === taskId)!;
    let feedback = firstFeedback || [...this.store.attempts(taskId)].reverse().find((x) => x.feedback)?.feedback || "";
    const max = a.project?.profile === "extended" ? a.limits.maxAttemptsPerTask : Math.min(a.limits.maxAttemptsPerTask, developer.maxIterations);
    while (load().attempts < max) {
      await this.gate(a);
      const attempt = this.store.startAttempt(taskId);
      const ids = { taskId, attemptId: attempt.id };
      this.store.setTaskStatus(taskId, "assigned");
      const task = load();
      if (attempt.n > 1) this.emit("task.retrying", a.runId, { title: task.title, attempt: attempt.n }, { ...ids, agentId: developer.id });
      this.emit("task.assigned", a.runId, { title: task.title, attempt: attempt.n }, { ...ids, agentId: developer.id });
      this.store.setTaskStatus(taskId, "running");

      const reply = await this.develop(a, developer, task, ids, feedback);
      this.store.addMessage(a.runId, taskId, developer.id, "implementation", reply.summary);
      const errors: string[] = [];
      for (const action of new Map(reply.actions.map((x) => [JSON.stringify(x), x])).values()) {
        const result = await this.tool(a, developer, action.tool, action.arguments, ids, `Implement: ${task.title}`);
        if (result.denied) {
          this.store.endAttempt(attempt.id, "failed", { feedback: result.error ?? "" });
          throw new Stop("blocked", "permission_denied", `${developer.displayName} needs ${result.denied} and it was denied.`);
        }
        if (!result.success) errors.push(`${action.tool}: ${result.error}`);
      }
      this.store.setTaskStatus(taskId, "awaiting_qa");

      const patchHash = sha256(this.safeFiles(a).map((f) => `${f}\0${sha256(readFileSync(join(a.root, f), "utf8"))}`).join("\n"));
      const previous = this.store.attempts(taskId).filter((x) => x.id !== attempt.id && x.status === "failed");
      if (previous.some((x) => x.patchHash === patchHash)) {
        this.store.endAttempt(attempt.id, "failed", { patchHash, feedback });
        throw new Stop("failed", "no_progress", "The developer produced the same files as a previous failed attempt.");
      }

      const verdict = await this.validate(a, load(), ids, errors);
      if (verdict.ok) {
        this.store.endAttempt(attempt.id, "passed", { patchHash, evidence: verdict.evidence });
        this.store.setTaskStatus(taskId, "passed");
        this.emit("task.completed", a.runId, { title: task.title }, { ...ids, agentId: "mate-orchestrator" });
        a.taskId = null;
        return;
      }
      this.store.endAttempt(attempt.id, "failed", { patchHash, errorSignature: verdict.signature, evidence: verdict.evidence, feedback: verdict.feedback });
      const repeats = this.store.attempts(taskId).filter((x) => x.errorSignature === verdict.signature).length;
      if (repeats >= 3) throw new Stop("failed", "no_progress", "The same failure repeated three times.");
      feedback = verdict.feedback;
      this.store.setTaskStatus(taskId, "retrying");
    }
    throw new Stop("failed", "retries_exhausted", `"${load().title}" still fails after ${max} attempts.\n${feedback}`);
  }

  private async develop(a: Active, developer: AgentProfile, task: TaskRow, ids: { taskId: string; attemptId: string }, feedback: string): Promise<DeveloperReply> {
    const existing = this.safeFiles(a);
    const files: { path: string; content: string; essential?: boolean }[] = [];
    const ordered = [...existing].sort((x, y) => Number(task.expectedFiles.includes(y)) - Number(task.expectedFiles.includes(x)));
    for (const path of ordered.slice(0, 6)) {
      const r = await this.tool(a, developer, "read_file", { path }, ids, `Read existing code for: ${task.title}`);
      if (r.denied) throw new Stop("blocked", "permission_denied", `${developer.displayName} needs ${r.denied} and it was denied.`);
      // When fixing, the developer must see the whole file it is about to rewrite.
      if (r.success) files.push({ path, content: r.output, essential: !!feedback && task.expectedFiles.includes(path) && path.endsWith(".py") });
    }
    const required = [
      `Requirement:\n${a.requirement}`,
      `Your task: ${task.title}\n${task.description}`,
      `Acceptance criteria:\n${numbered(task.acceptanceCriteria)}`,
      `Files to produce: ${task.expectedFiles.join(", ") || "as needed"}`,
    ];
    if (feedback) required.push(`The previous attempt failed. Fix the implementation.\n${feedback}`);
    if (feedback.startsWith("Syntax errors") && task.expectedFiles.length) return this.developByFile(a, developer, task, required, files);
    return this.ask<DeveloperReply>(a, developer, task.id, { system: developer.systemPrompt, required, files }, developerFormat, (text) => {
      const parsed = parseJson<DeveloperReply>(text, developerSchema);
      if (!parsed.ok) return parsed;
      for (const action of parsed.value.actions) {
        const why = this.registry.invalid(developer, action.tool, action.arguments);
        if (why) return { ok: false, error: why };
        if (action.tool === "write_file" && !String(action.arguments.content).trim() && !String(action.arguments.path).endsWith("__init__.py")) {
          return { ok: false, error: `the content of ${String(action.arguments.path)} is empty; write the whole file` };
        }
      }
      const written = new Set(parsed.value.actions.map((x) => String(x.arguments.path ?? "").replace(/^\.\//, "")));
      const absent = this.missingFiles(a, task.expectedFiles).filter((f) => !written.has(f));
      if (absent.length) return { ok: false, error: `you did not write ${absent.join(", ")}; include one write_file action for each` };
      return parsed;
    }, 0.2 * (task.attempts - 1));
  }

  /** Fallback without JSON: one plain file per request, turned into the same validated write_file actions. */
  private async developByFile(a: Active, developer: AgentProfile, task: TaskRow, required: string[], files: { path: string; content: string }[]): Promise<DeveloperReply> {
    const missing = this.missingFiles(a, task.expectedFiles);
    const targets = task.expectedFiles.filter((f) => f.endsWith(".py") || missing.includes(f));
    const actions: DeveloperReply["actions"] = [];
    for (const path of targets) {
      const content = await this.ask<string>(a, developer, task.id, { system: DEVELOPER_FILE_PROMPT, required: [...required, `Write the file ${path} now.`], files: files.filter((f) => f.path === path) }, undefined, (text) => {
        const found = fencedContent(text);
        return found ? { ok: true, value: found } : { ok: false, error: "answer with one code block containing the whole file" };
      }, 0.2 * (task.attempts - 1));
      actions.push({ tool: "write_file", arguments: { path, content } });
    }
    return { status: "action_required", summary: `Rewrote ${targets.join(", ")}`, actions };
  }

  // ---- independent validation

  private async syntaxErrors(a: Active, files: string[]): Promise<string> {
    if (!files.length) return "";
    const script = "import ast,sys\nfor p in sys.argv[1:]:\n try: ast.parse(open(p,encoding='utf-8').read(),p)\n except (SyntaxError,ValueError) as e: print(f'{p}: line {getattr(e,\"lineno\",0)}: {getattr(e,\"msg\",e)}')";
    const r = await this.deps.sandbox.python({ cwd: a.root, readOnly: [a.root, a.testsDir], args: ["-c", script, ...files], timeoutMs: a.limits.maxCommandMs, signal: a.controller.signal });
    if (r.unavailable) throw new IsolationError(r.unavailable);
    return r.exitCode === 0 ? r.stdout.trim() : r.stderr.trim() || "the syntax check failed";
  }

  private missingFiles(a: Active, files: string[]): string[] {
    return files.filter((f) => {
      try {
        return statSync(safePath(a.root, f)).size === 0;
      } catch {
        return true;
      }
    });
  }

  private async validate(a: Active, task: TaskRow, ids: { taskId: string; attemptId: string }, toolErrors: string[]): Promise<Verdict> {
    const qa = agentByRole("qa");
    const fail = (feedback: string, signature = feedback, evidence: TestEvidence | null = null): Verdict => {
      this.emit("qa.failed", a.runId, { detail: short(feedback, 300), passed: evidence?.passed ?? 0, failed: (evidence?.failed ?? 0) + (evidence?.errors ?? 0) }, { ...ids, agentId: qa.id });
      return { ok: false, feedback: short(feedback, 1500), signature: sha256(signature), evidence };
    };
    const missing = this.missingFiles(a, task.expectedFiles);
    if (missing.length) return fail(`Required files are missing or empty: ${missing.join(", ")}.${toolErrors.length ? ` Errors: ${toolErrors.join("; ")}` : ""}`);
    if (toolErrors.length) return fail(`Some actions failed: ${toolErrors.join("; ")}`);
    const sources = this.safeFiles(a).filter((f) => f.endsWith(".py"));
    const syntax = await this.syntaxErrors(a, sources);
    if (syntax) return fail(`Syntax errors:\n${syntax}`);
    if (!sources.length) {
      // Documentation-only step: the files exist; the run still needs executed tests to finish.
      this.emit("qa.passed", a.runId, { detail: "required files present", tests: 0 }, { ...ids, agentId: qa.id });
      return { ok: true, feedback: "", signature: "", evidence: null };
    }

    const testFile = join(a.testsDir, `test_t${this.store.tasks(a.runId).findIndex((t) => t.id === task.id) + 1}.py`);
    for (let regeneration = 0; ; regeneration++) {
      if (!task.qaSha || !existsSync(testFile) || regeneration > 0) task.qaSha = await this.writeTests(a, qa, task, ids, testFile, regeneration > 0);
      const evidence = await this.runTests(a, qa, ids);
      a.evidence = evidence;
      if (evidence.exitCode === 0 && !evidence.timedOut && evidence.testsRun > 0 && evidence.passed > 0 && !evidence.failed && !evidence.errors && !evidence.skipped) {
        this.emit("qa.passed", a.runId, { detail: `${evidence.passed}/${evidence.testsRun} tests passed`, tests: evidence.testsRun }, { ...ids, agentId: qa.id });
        return { ok: true, feedback: "", signature: "", evidence };
      }
      if (isTestDefect(evidence, a.testsDir) && regeneration < MAX_QA_REGENERATIONS) continue;
      const problems = evidence.problems.slice(0, 3).map((p) => `${p.test}\n${short(p.detail.trim().split("\n").slice(-6).join("\n"), 400)}`).join("\n\n") || `${evidence.testsRun} tests ran, ${evidence.passed} passed.`;
      const signature = evidence.problems.map((p) => `${p.test}:${p.detail.trim().split("\n").pop()}`).join("|") || "no-tests";
      const advice = await this.review(a, agentByRole("reviewer"), task, problems);
      return fail(`Test results: ${evidence.passed} passed, ${evidence.failed} failed, ${evidence.errors} errors.\n${problems}${advice ? `\nQA advice: ${advice}` : ""}`, signature, evidence);
    }
  }

  private async writeTests(a: Active, qa: AgentProfile, task: TaskRow, ids: { taskId: string; attemptId: string }, testFile: string, repairing: boolean): Promise<string> {
    const modules = new Map<string, string>();
    const files: { path: string; content: string }[] = [];
    for (const path of this.safeFiles(a).filter((f) => f.endsWith(".py") || /\.md$/i.test(f)).sort((x, y) => Number(y.endsWith(".py")) - Number(x.endsWith(".py"))).slice(0, 6)) {
      const r = await this.tool(a, qa, "read_file", { path }, ids, `Read the implementation to test: ${task.title}`);
      if (r.denied) throw new Stop("blocked", "permission_denied", `${qa.displayName} needs ${r.denied} and it was denied.`);
      if (r.success) {
        files.push({ path, content: r.output });
        modules.set(path, r.output);
      }
    }
    const required = [
      `Requirement:\n${a.requirement}`,
      `Task under test: ${task.title}`,
      `Write at least one test for EACH numbered acceptance criterion and set "criterion" to its number:\n${numbered(task.acceptanceCriteria)}`,
      `Already imported for you, call them directly: ${[...modules].flatMap(([path, source]) => (path.endsWith(".py") ? definedNames(source) : [])).join(", ") || "(nothing is defined)"}. Do not write imports. Tests run with the project folder as current directory.`,
    ];
    if (repairing) required.push("Your previous test file was itself broken (undefined name or syntax error). Check every import.");
    const source = await this.ask<string>(a, qa, task.id, { system: qa.systemPrompt, required, files }, qaTestsFormat(task.acceptanceCriteria.length), async (text) => {
      const parsed = parseQaTests(text, task.acceptanceCriteria.length);
      if (!parsed.ok) return parsed;
      const why = qaReplyError(parsed.value, task.acceptanceCriteria.length, modules);
      if (why) return { ok: false, error: why };
      const code = assembleTests(parsed.value, [...modules.keys()].filter((f) => /^(src\/)?[^/]+\.py$/.test(f)).map((f) => f.replace(/^src\//, "").slice(0, -3)));
      const candidate = `${testFile}.candidate`;
      writeFileSync(candidate, code, { mode: 0o600 });
      const syntax = await this.syntaxErrors(a, [candidate]);
      rmSync(candidate, { force: true });
      if (!syntax) return { ok: true, value: code };
      const line = code.split("\n")[Number(/line (\d+)/.exec(syntax)?.[1]) - 1]?.trim() ?? "";
      return { ok: false, error: `syntax error (${syntax.split(": ").slice(1).join(": ")}) in this line of a body: ${line}` };
    });
    writeFileSync(testFile, source, { mode: 0o600 });
    const sha = sha256(source);
    this.store.setQaSha(task.id, sha);
    return sha;
  }

  private async runTests(a: Active, qa: AgentProfile, ids: { taskId: string | null; attemptId: string | null }): Promise<TestEvidence> {
    this.verifyTests(a);
    const result = await this.tool(a, qa, "run_tests", {}, ids, "Run the independent tests in the isolated sandbox");
    if (result.denied) throw new Stop("blocked", "permission_denied", `${qa.displayName} needs ${result.denied} and it was denied.`);
    return result.evidence ?? { exitCode: result.exitCode, timedOut: false, testsRun: 0, passed: 0, failed: 0, errors: 1, skipped: 0, problems: [{ test: "run_tests", detail: result.error ?? "the tests did not run" }] };
  }

  /** The tests must be exactly the ones QA wrote. */
  private verifyTests(a: Active) {
    const expected = new Map(this.store.tasks(a.runId).flatMap((t, i) => (t.qaSha ? [[`test_t${i + 1}.py`, t.qaSha] as [string, string]] : [])));
    const found = readdirSync(a.testsDir).filter((f) => f.endsWith(".py"));
    if (found.length !== expected.size || found.some((f) => expected.get(f) !== sha256(readFileSync(join(a.testsDir, f), "utf8")))) {
      throw new Stop("failed", "qa_tests_tampered", "The QA tests changed outside the engine.");
    }
  }

  /** The model's opinion only helps the developer fix things; it never decides the result. */
  private async review(a: Active, reviewer: AgentProfile, task: TaskRow, problems: string): Promise<string> {
    try {
      const review = await this.ask<QaReview>(a, reviewer, task.id, { system: reviewer.systemPrompt, required: [`Acceptance criteria:\n${numbered(task.acceptanceCriteria)}`, `These tests failed:\n${problems}`, "Say what is wrong and how the implementation should be fixed."] }, qaReviewSchema, (text) => parseJson<QaReview>(text, qaReviewSchema));
      return short(review.recommendedFix, 300);
    } catch (e) {
      if (e instanceof ContextOverflowError) return "";
      throw e;
    }
  }

  // ---- final regression

  private async finalValidation(a: Active) {
    for (;;) {
      await this.gate(a);
      const tasks = this.store.tasks(a.runId);
      if (tasks.some((t) => t.status !== "passed")) throw new Stop("failed", "unfinished_tasks", "Some tasks could not be scheduled or did not pass.");
      this.store.setRunStatus(a.runId, "validating");
      const missing = this.missingFiles(a, tasks.flatMap((t) => t.expectedFiles));
      if (!tasks.some((t) => t.qaSha)) throw new Stop("failed", "no_tests_executed", "No test was executed, so success cannot be verified.");
      const evidence = missing.length ? null : await this.runTests(a, agentByRole("qa"), { taskId: null, attemptId: null });
      if (evidence) a.evidence = evidence;
      if (evidence && evidence.exitCode === 0 && evidence.testsRun > 0 && evidence.passed > 0 && !evidence.failed && !evidence.errors && !evidence.skipped) {
        this.emit("qa.passed", a.runId, { detail: `final regression: ${evidence.passed}/${evidence.testsRun}`, tests: evidence.testsRun }, { agentId: "mate-qa" });
        return;
      }
      const failing = /test_t(\d+)/.exec(evidence?.problems[0]?.test ?? "");
      const broken = missing.length ? tasks.find((t) => t.expectedFiles.some((f) => missing.includes(f))) : failing ? tasks[Number(failing[1]) - 1] : undefined;
      const feedback = missing.length ? `Required files are missing: ${missing.join(", ")}` : `Final regression failed: ${short(evidence?.problems[0]?.detail ?? "", 600)}`;
      this.emit("qa.failed", a.runId, { detail: short(feedback, 300) }, { agentId: "mate-qa", taskId: broken?.id ?? null });
      if (!broken) throw new Stop("failed", "final_regression_failed", feedback);
      this.store.setRunStatus(a.runId, "running");
      this.store.setTaskStatus(broken.id, "retrying");
      await this.runTask(a, broken.id, feedback);
    }
  }
}

