// Deterministic workflow engine and orchestrator. Models propose plans, files and tests; only this code changes state,
// runs tools, charges budgets and decides success. One run and one inference at a time.
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { catalogAgent } from "../project/catalog.ts";
import type { ProjectRecord } from "../project/registry.ts";
import { AGENTS, agentByRole, DEVELOPER_PROMPTS } from "./agents.ts";
import { template as findTemplate, TEMPLATES } from "../project/templates.ts";
import { buildContract, coverageGaps, gracefulOnly, testable, type Requirement, type RequirementContract, type RequirementStatus } from "./contract.ts";
import { buildMessages, ContextOverflowError, estimateTokens, type ContextParts } from "./context.ts";
import { ANALYSIS_SCRIPT, documentedCommands, entryPoint, executionProblem, finding, fingerprint, type FileAnalysis, type Finding } from "./gates.ts";
import { ProviderError, type ChatResult, type InferenceProvider } from "./ollama.ts";
import { graphError } from "./machine.ts";
import { PermissionManager } from "./permissions.ts";
import type { Sandbox } from "./sandbox.ts";
import { developerFormat, developerSchema, parseJson, parsePlan, planSchema, parseQaTests, qaTestsFormat, cliSchema, reviewSchema, type CliExpectation, type DeveloperReply, type Parsed, type Plan, type PlanTask, type QaTests, type Review, type Schema } from "./schema.ts";
import { Store, type RunRow, type TaskRow } from "./store.ts";
import { IsolationError, ToolRegistry, type ToolContext, type ToolResult } from "./tools.ts";
import {
  DEFAULT_LIMITS, DEFAULT_PARAMS, type AgentProfile, type Capability, type EventType, type InferenceParams, type PermissionChoice, type PermissionRequest,
  type RunDetail, type RunEvent, type RunLimits, type RunStatus, type RunSummary, type StartRunRequest, type TaskView, type TestEvidence,
} from "./types.ts";
import { isProtected, listFiles, readFileIn, safePath, sha256, validateWorkspace, workspaceId } from "./workspace.ts";

const MAX_PROMPT = 4000;
const MAX_QA_REGENERATIONS = 2;
const MAX_REVIEW_ROUNDS = 2;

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
  contract: RequirementContract;
  /** Implemented tasks, in the order their work was done. */
  order: string[];
  state: RunState;
  /** Hash of every file as this run last saw it: a change made by someone else is never overwritten. */
  known: Map<string, string>;
  interrupting: boolean;
  done: Promise<void>;
  limits: RunLimits;
  /** Set when the run works on a project MateIDE created. */
  project: ProjectRecord | null;
}

/** Persisted after every validation, so a resumed run keeps its history. */
interface RunState {
  qaSha: string | null;
  corrections: number;
  reviewRounds: number;
  /** Per problem: how many attempts did not improve anything, and what was tried. */
  stuck: Record<string, { n: number; history: string[] }>;
  /** Content hashes each file has had, to detect going back and forth. */
  versions: Record<string, string[]>;
  cli: Record<string, CliExpectation>;
  requirements: Record<string, { status: RequirementStatus; evidence: string | null }>;
}

interface Report {
  findings: Finding[];
  analysis: Record<string, FileAnalysis>;
  requirements: RunState["requirements"];
  syntaxErrors: number;
  testsPassed: number;
  testsFailed: number;
}

const freshState = (): RunState => ({ qaSha: null, corrections: 0, reviewRounds: 0, stuck: {}, versions: {}, cli: {}, requirements: {} });
const STRATEGIES = ["targeted correction", "rewrite of the affected function", "rewrite of the module", "decomposed requirement", "new plan"];
/** Higher is better, compared in order. Changes that move none of these are not progress. */
const score = (r: Report) => [-r.syntaxErrors, Object.values(r.requirements).filter((x) => x.status === "passed").length, r.testsPassed, -r.findings.length];
const compare = (x: number[], y: number[]) => x.reduce((d, v, i) => d || v - y[i], 0);
const isTestFile = (f: string) => /(^|\/)(tests?\/|test_[^/]*\.py$)/.test(f);
const TEMPLATE_SOURCES = new Set(TEMPLATES.flatMap((t) => Object.entries(t.files).filter(([p]) => p.endsWith(".py")).map(([, c]) => c)));

const short = (text: string, max: number) => (text.length > max ? `${text.slice(0, max)}…` : text);
const numbered = (list: string[]) => list.map((c, i) => `${i + 1}. ${c}`).join("\n");

/** Public names a module defines at its top level. */
export function definedNames(source: string): string[] {
  return [...source.matchAll(/^(?:(?:async\s+)?def|class)\s+([A-Za-z]\w*)|^([A-Za-z]\w*)\s*=/gm)].map((m) => m[1] ?? m[2]);
}

/** unittest file from the cases. Everything but the two expressions is ours. */
export function assembleTests(reply: QaTests, modules: string[] = [], graceful: Set<number> = new Set()): string {
  const imports = modules.filter((m) => /^[A-Za-z_]\w*$/.test(m)).flatMap((m) => [`import ${m}`, `from ${m} import *`]);
  const methods = reply.tests.map((t, i) => {
    // Handling an error gracefully: a deliberate exception or a normal return are fine, a raw crash is not.
    const body = graceful.has(t.criterion)
      ? `        try:\n            ${t.call}\n        except ValueError:\n            pass\n        except Exception as e:\n            if type(e).__module__ == "builtins":\n                self.fail(f"not handled: {type(e).__name__}: {e}")`
      : t.raises ? `        with self.assertRaises(${t.raises}):\n            ${t.call}` : `        self.assertEqual(${t.call}, ${t.expected})`;
    return `    def test_c${t.criterion}_${i + 1}(self):\n${body}`;
  });
  return ["import io, os, subprocess, sys, unittest", ...imports, "", "", "class QaTests(unittest.TestCase):", methods.join("\n\n"), ""].join("\n");
}

/** Why the QA reply cannot be used, or null. Guards against cases that would prove nothing. */
export function qaReplyError(reply: QaTests, criteria: number, modules: Map<string, string>, graceful: Map<number, string> = new Map()): string | null {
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
    const handled = graceful.get(t.criterion);
    if (handled !== undefined) {
      if (/\b(zero|cero)\b/i.test(handled) && !/(?<![\w.])0(?![\w.])/.test(t.call)) return `the call for criterion ${t.criterion} must use 0 as the value that cannot be used`;
      continue;
    }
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
      controller: new AbortController(), since: Date.now(), previousMs: run.activeMs, waitMs: 0, pausedMs: 0, paused: false, wake: null, pending: null, invalid: 0, taskId: null, evidence: null, interrupting: false, contract: this.store.contract<RequirementContract>(run.id) ?? buildContract(run.prompt), state: this.store.progress<{ state: RunState }>(run.id).at(-1)?.state ?? freshState(), known: new Map(), order: [],
      done: Promise.resolve(), limits: this.limits, project: this.projectAt(run.workspacePath),
    };
    if (a.project?.profile === "extended") a.limits = { ...this.limits, maxCorrections: 16, maxLlmRequests: 60, tokenBudget: 100_000 };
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
      this.fixContract(a);
      for (const file of this.safeFiles(a)) a.known.set(file, this.hashOf(a, file));
      if (!hasTasks) {
        if (this.existingSources(a).length) this.adopt(a);
        else await this.plan(a);
        this.store.setRunStatus(a.runId, "running");
      }
      for (let task = this.nextTask(a); task; task = this.nextTask(a)) await this.implement(a, task.id);
      await this.converge(a);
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
      requirements: a.contract.requirements.map((r) => ({ id: r.id, description: r.description, status: a.state.requirements[r.id]?.status ?? "pending" })),
      tasksPassed: tasks.filter((t) => t.status === "passed").length, tasksTotal: tasks.length,
      testsRun: a.evidence?.testsRun ?? 0, testsPassed: a.evidence?.passed ?? 0,
      corrections: a.state.corrections,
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

  // ---- contract

  /** The contract is fixed before any agent works. It comes from the prompt alone and cannot be changed later. */
  private fixContract(a: Active) {
    if (this.store.contract(a.runId)) return;
    const gaps = coverageGaps(a.contract);
    if (gaps.length || !a.contract.requirements.length) throw new Stop("failed", "requirement_coverage", `No requirement covers: ${gaps.join(" | ") || "the whole prompt"}`);
    this.store.saveContract(a.runId, a.contract);
    this.emit("contract.created", a.runId, { requirements: a.contract.requirements.map((r) => `${r.id} ${r.category}: ${short(r.description, 120)}`) }, { agentId: "mate-orchestrator" });
  }

  private requirementList(a: Active): string {
    return a.contract.requirements.map((r) => `${r.id}: ${r.description}`).join("\n");
  }

  /** Python code of a MateIDE project that is not just a template: there is something to validate before writing. */
  private existingSources(a: Active): string[] {
    if (!a.project) return [];
    return this.safeFiles(a).filter((f) => f.endsWith(".py") && !isTestFile(f) && !TEMPLATE_SOURCES.has(readFileSync(join(a.root, f), "utf8")));
  }

  private artifacts(a: Active): string[] {
    return [...new Set(a.contract.requirements.flatMap((r) => r.expectedArtifacts))];
  }

  private adopt(a: Active) {
    const files = [...new Set([...this.existingSources(a), ...this.artifacts(a)])];
    this.store.addTasks(a.runId, [{ key: "existing", title: "Validate the existing implementation", description: "Check the code already in the project against the requirements.", dependsOn: [], acceptanceCriteria: a.contract.requirements.map((r) => r.description), expectedFiles: files }]);
    for (const t of this.store.tasks(a.runId)) this.emit("task.created", a.runId, { title: t.title, files: t.expectedFiles, dependsOn: [] }, { taskId: t.id, agentId: "mate-orchestrator" });
  }

  // ---- planning

  private async plan(a: Active) {
    const agent = agentByRole("planner");
    const max = a.limits.maxTasks;
    const plan = await this.ask<Plan>(a, agent, null, { system: agent.systemPrompt, required: [`Requirement:\n${a.requirement}`, `Every one of these must be covered:\n${this.requirementList(a)}`, `Return at most ${max} tasks.`, ...(a.project ? [`The project already has these files. Change them or add to them; do not duplicate them: ${listFiles(a.root).filter((f) => !isProtected(f)).join(", ")}`] : [])] }, planSchema(max), (text) => {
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
    for (const t of tasks) if (!t.acceptanceCriteria.length) t.acceptanceCriteria = [t.title];
    const planned = tasks.flatMap((t) => t.expectedFiles.map((f) => f.toLowerCase()));
    // What the contract asks for is delivered whether or not the plan mentions it.
    tasks[tasks.length - 1].expectedFiles.push(...this.artifacts(a).filter((f) => !isProtected(f) && !planned.includes(f.toLowerCase())));
    this.store.addTasks(a.runId, tasks);
    this.store.addMessage(a.runId, null, agent.id, "plan", plan.summary);
    for (const t of this.store.tasks(a.runId)) this.emit("task.created", a.runId, { title: t.title, files: t.expectedFiles, dependsOn: t.dependsOn }, { taskId: t.id, agentId: agent.id });
  }

  private nextTask(a: Active): TaskRow | null {
    const tasks = this.store.tasks(a.runId);
    const done = new Set(tasks.filter((t) => t.status === "passed" || t.status === "awaiting_qa").map((t) => t.key));
    const next = tasks.find((t) => !t.key.startsWith("fix-") && t.status === "pending" && t.dependsOn.every((d) => done.has(d)));
    if (!next) return null;
    this.store.setTaskStatus(next.id, "ready");
    return next;
  }

  // ---- implementation

  /** Built-in specialist guidance for the project type. The text comes from the catalog, never from project files. */
  private withSpecialists(a: Active, developer: AgentProfile): AgentProfile {
    const relevant = ["mate-python", "mate-gamedev", "mate-backend", "mate-database"];
    const extra = (a.project?.agents ?? []).filter((id) => relevant.includes(id) && (id !== "mate-gamedev" || a.project?.template === "python-game")).map((id) => catalogAgent(id)?.prompt).filter(Boolean);
    return extra.length ? { ...developer, systemPrompt: `${developer.systemPrompt}\n${extra.join("\n")}` } : developer;
  }

  /** First version of a task. Whether it works is decided later, by the gates, for the whole project. */
  private async implement(a: Active, taskId: string) {
    a.taskId = taskId;
    const developer = this.withSpecialists(a, agentByRole("developer"));
    const attempt = this.store.startAttempt(taskId);
    const ids = { taskId, attemptId: attempt.id };
    this.store.setTaskStatus(taskId, "assigned");
    const task = this.store.tasks(a.runId).find((t) => t.id === taskId)!;
    this.emit("task.assigned", a.runId, { title: task.title, attempt: attempt.n }, { ...ids, agentId: developer.id });
    this.store.setTaskStatus(taskId, "running");
    if (task.key !== "existing") {
      const reply = await this.develop(a, developer, task, ids);
      this.store.addMessage(a.runId, taskId, developer.id, "implementation", reply.summary);
      for (const action of new Map(reply.actions.map((x) => [JSON.stringify(x), x])).values()) {
        await this.act(a, developer, action.tool, action.arguments, ids, `Implement: ${task.title}`);
      }
    }
    this.store.setTaskStatus(taskId, "awaiting_qa");
    this.store.endAttempt(attempt.id, "passed");
    a.order.push(taskId);
    a.taskId = null;
  }

  private hashOf(a: Active, file: string): string {
    try {
      return sha256(readFileSync(join(a.root, file), "utf8"));
    } catch {
      return "";
    }
  }

  /** A writing tool call. Files changed by someone else since the run last saw them stop the run. */
  private async act(a: Active, developer: AgentProfile, name: string, args: Record<string, unknown>, ids: { taskId: string; attemptId: string }, reason: string): Promise<boolean> {
    const path = String(args.path ?? "").replace(/^\.\//, "");
    const before = this.hashOf(a, path);
    if (before && a.known.has(path) && a.known.get(path) !== before) throw new Stop("failed", "workspace_changed", `${path} was changed outside this run; it will not be overwritten.`);
    const result = await this.tool(a, developer, name, args, ids, reason);
    if (result.denied) throw new Stop("blocked", "permission_denied", `${developer.displayName} needs ${result.denied} and it was denied.`);
    for (const file of result.affectedFiles) {
      a.known.set(file, this.hashOf(a, file));
      (a.state.versions[file] ??= []).push(...[before, this.hashOf(a, file)].filter((h) => h && !a.state.versions[file].includes(h)));
    }
    return result.success;
  }

  private async read(a: Active, agent: AgentProfile, path: string, ids: { taskId: string | null; attemptId: string | null }, reason: string): Promise<string | null> {
    const r = await this.tool(a, agent, "read_file", { path }, ids, reason);
    if (r.denied) throw new Stop("blocked", "permission_denied", `${agent.displayName} needs ${r.denied} and it was denied.`);
    return r.success ? r.output : null;
  }

  private async develop(a: Active, developer: AgentProfile, task: TaskRow, ids: { taskId: string; attemptId: string }): Promise<DeveloperReply> {
    const existing = this.safeFiles(a);
    const files: { path: string; content: string }[] = [];
    const ordered = [...existing].sort((x, y) => Number(task.expectedFiles.includes(y)) - Number(task.expectedFiles.includes(x)));
    for (const path of ordered.slice(0, 4)) {
      const content = await this.read(a, developer, path, ids, `Read existing code for: ${task.title}`);
      if (content !== null) files.push({ path, content });
    }
    const required = [
      `Requirement:\n${a.requirement}`,
      `All requirements of the project:\n${this.requirementList(a)}`,
      `Your task: ${task.title}\n${task.description}`,
      `Files to produce: ${task.expectedFiles.join(", ") || "as needed"}`,
    ];
    if (a.contract.requirements.some((r) => r.category === "cli")) required.push("The command line program takes its values from command line arguments (never input()), and the README shows an example command with concrete values.");
    try {
      return await this.ask<DeveloperReply>(a, developer, task.id, { system: developer.systemPrompt, required, files }, developerFormat, (text) => {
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
      });
    } catch (e) {
      // Code that does not survive JSON is asked for again as plain files. Forbidden actions are not.
      if (!(e instanceof Stop && e.reason === "invalid_model_responses" && /valid JSON|cut off|is empty|did not write/.test(e.message))) throw e;
      a.invalid = 0;
      return this.developByFile(a, developer, task, required, files);
    }
  }

  /** Fallback without JSON: one plain file per request, turned into the same validated write_file actions. */
  private async developByFile(a: Active, developer: AgentProfile, task: TaskRow, required: string[], files: { path: string; content: string }[]): Promise<DeveloperReply> {
    const actions: DeveloperReply["actions"] = [];
    for (const path of task.expectedFiles) {
      const system = path.endsWith(".md") ? DEVELOPER_PROMPTS.documentation : DEVELOPER_PROMPTS.implement;
      const content = await this.askFile(a, developer, task.id, path, { system, required: [...required, `Write the file ${path} now.`], files: files.filter((f) => f.path === path) }, 0);
      actions.push({ tool: "write_file", arguments: { path, content } });
    }
    return { status: "action_required", summary: `Wrote ${task.expectedFiles.join(", ")}`, actions };
  }

  private askFile(a: Active, developer: AgentProfile, taskId: string, path: string, parts: ContextParts, warmth: number): Promise<string> {
    return this.ask<string>(a, developer, taskId, parts, undefined, (text) => {
      // A README has code blocks of its own: an answer that is already Markdown is taken whole.
      const found = /\.md$/i.test(path) && text.trimStart().startsWith("#") ? `${text.trim()}\n` : fencedContent(text);
      return found ? { ok: true, value: found } : { ok: false, error: "answer with one code block containing the whole file" };
    }, warmth);
  }

  // ---- deterministic validation

  private missingFiles(a: Active, files: string[]): string[] {
    return files.filter((f) => {
      try {
        return statSync(safePath(a.root, f)).size === 0;
      } catch {
        return true;
      }
    });
  }

  private async analyse(a: Active, files: string[]): Promise<Record<string, FileAnalysis>> {
    if (!files.length) return {};
    const r = await this.deps.sandbox.python({ cwd: a.root, readOnly: [a.root], args: ["-c", ANALYSIS_SCRIPT, ...files], timeoutMs: a.limits.maxCommandMs, signal: a.controller.signal });
    if (r.unavailable) throw new IsolationError(r.unavailable);
    a.controller.signal.throwIfAborted();
    if (r.exitCode !== 0) throw new Stop("failed", "analysis_failed", short(r.stderr, 600));
    return JSON.parse(r.stdout) as Record<string, FileAnalysis>;
  }

  /** The README MateIDE generated, when the project has one: keeping it is not documenting anything. */
  private isBoilerplate(a: Active, readme: string): boolean {
    if (a.project && a.project.manifest["README.md"] === sha256(readme)) return true;
    const generic = findTemplate(a.project?.template ?? "")?.files["README.md"];
    return !!generic && readme.replace(/\s+/g, "") === generic.replace(/\s+/g, "");
  }

  /** Every gate, from scratch. Only this decides whether the requirements are met. */
  private async validate(a: Active, ids: { taskId: string | null; attemptId: string | null }): Promise<Report> {
    await this.gate(a);
    const reqs = a.contract.requirements;
    const of = (...categories: Requirement["category"][]) => reqs.filter((r) => categories.includes(r.category));
    const report: Report = { findings: [], analysis: {}, requirements: Object.fromEntries(reqs.map((r) => [r.id, { status: "pending", evidence: null }])), syntaxErrors: 0, testsPassed: 0, testsFailed: 0 };
    const add = (f: Finding) => report.findings.push(f);
    const mark = (r: Requirement, status: RequirementStatus, evidence: string) => (report.requirements[r.id] = { status, evidence: short(evidence, 300) });
    const sources = this.safeFiles(a).filter((f) => f.endsWith(".py") && !isTestFile(f));
    const named = this.artifacts(a).filter((f) => f.endsWith(".py"));

    // Gate 1: files. A README is judged by gate 6.
    const expected = [...new Set([...this.store.tasks(a.runId).filter((t) => !t.key.startsWith("fix-")).flatMap((t) => t.expectedFiles), ...this.artifacts(a)])];
    for (const file of this.missingFiles(a, expected.filter((f) => !/^readme\.md$/i.test(f)))) {
      add(finding({ gate: 1, code: "missing_file", file, message: `${file} is missing or empty.`, requirementIds: reqs.filter((r) => r.expectedArtifacts.includes(file)).map((r) => r.id) }));
    }
    for (const r of of("artifact")) if (!this.missingFiles(a, r.expectedArtifacts).length) mark(r, "passed", `${r.expectedArtifacts.join(", ")} exists`);

    // Gate 2: syntax. Nothing after it means anything while a file does not parse.
    report.analysis = await this.analyse(a, sources);
    for (const [file, info] of Object.entries(report.analysis)) {
      if (!info.error) continue;
      report.syntaxErrors++;
      add(finding({ gate: 2, code: "syntax", file, line: info.error.line, message: `line ${info.error.line}: ${info.error.msg}` }));
    }
    if (!report.syntaxErrors) {
      // Gate 3: code that is there but does nothing.
      for (const [file, info] of Object.entries(report.analysis)) {
        for (const fn of info.functions.filter((f) => f.stub)) add(finding({ gate: 3, code: "stub", file, line: fn.start, symbol: fn.name, message: `${fn.name}() has no implementation.` }));
        if (info.guard?.trivial) add(finding({ gate: 3, code: "empty_entry_point", file, line: info.guard.line, message: `The "if __name__ == '__main__'" block does nothing.`, requirementIds: of("cli").map((r) => r.id) }));
      }
      const external = Object.entries(report.analysis).flatMap(([file, info]) => info.external.map((name) => ({ file, name })));
      for (const r of of("constraint")) {
        for (const x of external) add(finding({ gate: 3, code: "external_import", file: x.file, message: `It imports "${x.name}", which is not in the standard library.`, requirementIds: [r.id] }));
        if (!external.length && sources.length) mark(r, "passed", `no third-party imports in ${sources.length} file(s)`);
      }
      await this.validateBehaviour(a, ids, report);
      await this.validateProgram(a, ids, report, entryPoint(report.analysis, named), sources);
    }
    for (const f of report.findings) for (const id of f.requirementIds) if (report.requirements[id]) report.requirements[id] = { status: "failed", evidence: short(f.message, 300) };
    report.findings.sort((x, y) => x.gate - y.gate);
    return report;
  }

  /** Gate 4: independent tests of each behaviour, written without seeing the function bodies. */
  private async validateBehaviour(a: Active, ids: { taskId: string | null; attemptId: string | null }, report: Report) {
    const reqs = testable(a.contract);
    if (!reqs.length) return;
    const sources = Object.keys(report.analysis);
    const fallback = this.artifacts(a).find((f) => f.endsWith(".py")) ?? sources[0] ?? "main.py";
    // Behaviour can only be checked through something callable.
    if (!sources.some((f) => report.analysis[f].functions.length || /^(class\s|[A-Za-z_]\w*\s*=)/m.test(readFileSync(join(a.root, f), "utf8")))) {
      report.findings.push(finding({ gate: 4, code: "no_code", file: fallback, message: "No function implements the requirement. Put each behaviour in a function that returns its result.", requirementIds: reqs.map((r) => r.id) }));
      return;
    }
    if (report.findings.some((f) => f.code === "stub")) return; // tests of empty functions would only repeat that
    const qa = agentByRole("qa");
    const testFile = join(a.testsDir, "test_contract.py");
    let evidence: TestEvidence;
    for (let regeneration = 0; ; regeneration++) {
      if (!a.state.qaSha || !existsSync(testFile) || regeneration > 0) await this.writeTests(a, qa, reqs, report.analysis, ids, testFile, regeneration > 0);
      evidence = await this.runTests(a, qa, ids);
      if (!isTestDefect(evidence, a.testsDir) || regeneration >= MAX_QA_REGENERATIONS) break;
    }
    a.evidence = evidence;
    report.testsPassed = evidence.passed;
    report.testsFailed = evidence.failed + evidence.errors;
    const ran = evidence.exitCode === 0 && !evidence.timedOut && evidence.testsRun > 0;
    const code = readFileSync(testFile, "utf8");
    reqs.forEach((r, i) => {
      const problem = evidence.problems.find((p) => !ran || new RegExp(`test_c${i + 1}_`).test(p.test));
      if (ran && !problem) {
        report.requirements[r.id] = { status: "passed", evidence: `test c${i + 1} passed` };
        return;
      }
      const body = new RegExp(`def test_c${i + 1}_\\d+\\(self\\):\\n([\\s\\S]*?)(?=\\n\\n|$)`).exec(code)?.[1].replace(/^ {8}/gm, "") ?? "";
      const error = problem?.detail.trim().split("\n").slice(-3).join("\n") ?? "the test did not run";
      const target = Object.entries(report.analysis).flatMap(([file, info]) => info.functions.map((fn) => ({ file, fn }))).find(({ fn }) => new RegExp(`\\b${fn.name}\\(`).test(body));
      const lastFile = [...error.matchAll(/File "([^"]+)"/g)].at(-1)?.[1];
      const file = target?.file ?? sources.find((f) => lastFile?.endsWith(f)) ?? fallback;
      report.findings.push(finding({ gate: 4, code: `test_c${i + 1}`, file, symbol: target?.fn.name ?? null, message: `This test fails:\n${short(body, 300)}\n${short(error, 400)}`, requirementIds: [r.id] }));
    });
  }

  /** Gates 5 and 6: the program runs as its own documentation says, and the documentation is about this project. */
  private async validateProgram(a: Active, ids: { taskId: string | null; attemptId: string | null }, report: Report, entry: string | null, sources: string[]) {
    const reqs = a.contract.requirements;
    const cli = reqs.filter((r) => r.category === "cli");
    const docs = reqs.filter((r) => r.category === "documentation" || r.category === "usage_docs");
    if (!cli.length && !docs.length) return;
    const add = (f: Finding) => report.findings.push(f);
    const qa = agentByRole("qa");
    const program = entry ?? this.artifacts(a).find((f) => f.endsWith(".py")) ?? sources.find((f) => !f.includes("/")) ?? sources[0] ?? "main.py";
    if (cli.length && !entry) add(finding({ gate: 5, code: "no_entry_point", file: program, message: `No file has a working "if __name__ == '__main__'" entry point.`, requirementIds: cli.map((r) => r.id) }));

    let readme = "";
    try {
      readme = readFileIn(a.root, "README.md");
    } catch {
      /* missing */
    }
    const needsCommand = cli.length > 0 || docs.some((r) => r.category === "usage_docs");
    const readmeFinding = (code: string, message: string) => add(finding({ gate: 6, code, file: "README.md", message, requirementIds: (code === "no_command" && !docs.length ? cli : docs).map((r) => r.id) }));
    if (docs.length && !readme.trim()) return readmeFinding("readme_missing", "README.md is missing or empty.");
    if (docs.length && this.isBoilerplate(a, readme)) return readmeFinding("readme_template", "README.md is still the generic template: it does not describe this project.");
    if (!needsCommand) {
      for (const r of docs) report.requirements[r.id] = { status: "passed", evidence: "README.md is specific to the project" };
      return;
    }
    const commands = documentedCommands(readme);
    const unknown = commands.find((c) => this.missingFiles(a, [c.file]).length);
    if (unknown) return readmeFinding("unknown_file", `README.md runs ${unknown.file}, which does not exist. The program is ${program}.`);
    const example = commands.find((c) => c.args.some((x) => !x.startsWith("-"))) ?? null;
    if (!example) return readmeFinding("no_command", `README.md needs a command that runs ${program} with example values, such as: python3 ${program} <real arguments>.`);
    if (cli.length && !entry) return;

    const runs = [example, ...commands.filter((c) => c !== example)].slice(0, 3);
    for (const [i, command] of runs.entries()) {
      const line = `python3 ${command.file} ${command.args.join(" ")}`.trim();
      // What the main command must print is decided from the requirement, not from the code.
      const expectation = i === 0 && cli.length ? await this.expectation(a, qa, line, command.args) : { expected: "", stdin: "" };
      const r = await this.tool(a, qa, "run_python", { path: command.file, args: command.args, stdin: expectation.stdin }, ids, `Run the documented command: ${line}`);
      if (r.denied) throw new Stop("blocked", "permission_denied", `${qa.displayName} needs ${r.denied} and it was denied.`);
      const execution = { exitCode: r.exitCode, stdout: r.output, stderr: r.error && r.error !== "timed out" ? r.error : "", timedOut: r.error === "timed out" };
      const problem = executionProblem(execution, expectation.expected || null);
      if (!problem) continue;
      // Wrong arguments are a documentation mistake; anything else is the program's.
      if (/^usage:/m.test(execution.stderr) && !/Traceback/.test(execution.stderr)) readmeFinding("bad_command", `The documented command \`${line}\` is rejected by the program: ${short(execution.stderr.trim(), 300)}`);
      else add(finding({ gate: 5, code: "command_failed", file: command.file, message: `Running \`${line}\`, ${short(problem, 500)}`, requirementIds: (cli.length ? cli : docs).map((x) => x.id) }));
      return;
    }
    const evidence = `\`python3 ${example.file} ${example.args.join(" ")}\` ran successfully`;
    for (const r of [...cli, ...docs]) report.requirements[r.id] = { status: "passed", evidence };
  }

  private async expectation(a: Active, qa: AgentProfile, line: string, args: string[]): Promise<CliExpectation> {
    const cached = a.state.cli[line];
    if (cached) return cached;
    const answer = await this.ask<CliExpectation>(a, qa, null, {
      system: "You are Mate QA. Say what a correct program must print for a command. Answer only with JSON.",
      required: [`Requirement:\n${a.requirement}`, `Command:\n${line}`, 'In "expected" give only the result value a correct program prints for this command (for example 5), or "" if there is no single value. Leave "stdin" empty unless the command reads text from standard input.'],
    }, cliSchema, (text) => parseJson<CliExpectation>(text, cliSchema));
    // A value that only repeats an argument would prove nothing.
    const expected = args.includes(answer.expected.trim()) ? "" : answer.expected.trim();
    return (a.state.cli[line] = { expected, stdin: answer.stdin });
  }

  private async writeTests(a: Active, qa: AgentProfile, reqs: Requirement[], analysis: Record<string, FileAnalysis>, ids: { taskId: string | null; attemptId: string | null }, testFile: string, repairing: boolean) {
    const modules = new Map<string, string>();
    for (const path of Object.keys(analysis).slice(0, 6)) {
      const content = await this.read(a, qa, path, ids, "Read the names of the code to test");
      if (content !== null) modules.set(path, content);
    }
    const signatures = Object.entries(analysis).flatMap(([file, info]) => info.functions.filter((f) => !f.name.startsWith("_")).map((f) => `${file}: ${f.signature}`));
    const graceful = new Map(reqs.flatMap((r, i) => (gracefulOnly(r) ? [[i + 1, r.description] as [number, string]] : [])));
    const required = [
      `Requirement:\n${a.requirement}`,
      `Write one test for EACH numbered acceptance criterion and set "criterion" to its number:\n${numbered(reqs.map((r, i) => `${r.description}${graceful.has(i + 1) ? " [handled: give only the call that triggers it]" : ""}`))}`,
      `Already imported for you, call them directly. Do not write imports. Available:\n${signatures.join("\n") || "(no functions are defined)"}`,
    ];
    if (repairing) required.push("Your previous test file was itself broken (undefined name or syntax error). Check every name.");
    const source = await this.ask<string>(a, qa, null, { system: qa.systemPrompt, required }, qaTestsFormat(reqs.length), async (text) => {
      const parsed = parseQaTests(text, reqs.length);
      if (!parsed.ok) return parsed;
      const why = qaReplyError(parsed.value, reqs.length, modules, graceful);
      if (why) return { ok: false, error: why };
      const names = [...modules.keys()].filter((f) => /^(src\/)?[^/]+\.py$/.test(f)).map((f) => f.replace(/^src\//, "").slice(0, -3));
      const code = assembleTests(parsed.value, names, new Set(graceful.keys()));
      const candidate = `${testFile}.candidate`;
      writeFileSync(candidate, code, { mode: 0o600 });
      const syntax = await this.testSyntax(a, candidate);
      rmSync(candidate, { force: true });
      return syntax ? { ok: false, error: `a call or expected value is not valid Python: ${syntax}` } : { ok: true, value: code };
    });
    writeFileSync(testFile, source, { mode: 0o600 });
    a.state.qaSha = sha256(source);
    this.saveState(a);
  }

  private async testSyntax(a: Active, file: string): Promise<string> {
    const script = "import ast,sys\ntry: ast.parse(open(sys.argv[1]).read())\nexcept (SyntaxError,ValueError) as e: print(getattr(e,'msg',e), (getattr(e,'text','') or '').strip())";
    const r = await this.deps.sandbox.python({ cwd: a.root, readOnly: [a.root, a.testsDir], args: ["-c", script, file], timeoutMs: a.limits.maxCommandMs, signal: a.controller.signal });
    if (r.unavailable) throw new IsolationError(r.unavailable);
    return r.exitCode === 0 ? r.stdout.trim() : "the syntax check failed";
  }

  private async runTests(a: Active, qa: AgentProfile, ids: { taskId: string | null; attemptId: string | null }): Promise<TestEvidence> {
    this.verifyTests(a);
    const result = await this.tool(a, qa, "run_tests", {}, ids, "Run the independent tests in the isolated sandbox");
    if (result.denied) throw new Stop("blocked", "permission_denied", `${qa.displayName} needs ${result.denied} and it was denied.`);
    return result.evidence ?? { exitCode: result.exitCode, timedOut: false, testsRun: 0, passed: 0, failed: 0, errors: 1, skipped: 0, problems: [{ test: "run_tests", detail: result.error ?? "the tests did not run" }] };
  }

  /** The tests must be exactly the ones QA wrote. */
  private verifyTests(a: Active) {
    const found = readdirSync(a.testsDir).filter((f) => f.endsWith(".py"));
    if (found.length !== 1 || found[0] !== "test_contract.py" || sha256(readFileSync(join(a.testsDir, found[0]), "utf8")) !== a.state.qaSha) {
      throw new Stop("failed", "qa_tests_tampered", "The QA tests changed outside the engine.");
    }
  }

  // ---- self-healing

  private saveState(a: Active, report?: Report) {
    if (report) a.state.requirements = report.requirements;
    const hashes = Object.fromEntries(this.safeFiles(a).map((f) => [f, this.hashOf(a, f)]));
    this.store.addProgress(a.runId, {
      state: a.state,
      hashes,
      ...(report && { findings: report.findings.map((f) => ({ fingerprint: fingerprint(f), gate: f.gate, code: f.code, file: f.file })), syntaxErrors: report.syntaxErrors, testsPassed: report.testsPassed, testsFailed: report.testsFailed }),
    });
  }

  private announce(a: Active, report: Report) {
    this.saveState(a, report);
    const passed = Object.values(report.requirements).filter((r) => r.status === "passed").length;
    const detail = `${passed}/${a.contract.requirements.length} requirements`;
    if (!report.findings.length) this.emit("qa.passed", a.runId, { detail, tests: report.testsPassed }, { agentId: "mate-qa" });
    else this.emit("qa.failed", a.runId, { detail: short(`gate ${report.findings[0].gate} ${report.findings[0].file}: ${report.findings[0].message}`, 300), requirements: detail, problems: report.findings.length }, { agentId: "mate-qa" });
  }

  /** Validate, correct one problem, validate again, until everything passes or nothing improves. */
  private async converge(a: Active) {
    this.store.setRunStatus(a.runId, "validating");
    let report = await this.validate(a, { taskId: null, attemptId: null });
    this.announce(a, report);
    for (;;) {
      let next = report.findings[0];
      if (!next) {
        const rejected = await this.independentReview(a, report);
        if (!rejected) break;
        if (a.state.reviewRounds > MAX_REVIEW_ROUNDS) throw new Stop("failed", "review_rejected", rejected.message);
        next = rejected;
      }
      report = await this.correct(a, report, next);
    }
    // Gate 7: the final state is validated once more from the files on disk.
    this.store.setRunStatus(a.runId, "validating");
    const final = await this.validate(a, { taskId: null, attemptId: null });
    this.announce(a, final);
    const unmet = a.contract.requirements.filter((r) => final.requirements[r.id].status !== "passed");
    if (final.findings.length || unmet.length) throw new Stop("failed", "final_regression_failed", final.findings[0]?.message ?? `Not proven: ${unmet.map((r) => r.id).join(", ")}`);
    const rank = (t: TaskRow) => (a.order.indexOf(t.id) + 1 || a.order.length + 1);
    for (const t of this.store.tasks(a.runId).sort((x, y) => rank(x) - rank(y))) this.close(a, t);
  }

  /** Marks a task whose work has been verified. */
  private close(a: Active, task: TaskRow) {
    if (task.status === "passed") return;
    const path = { pending: ["ready", "assigned", "running", "awaiting_qa"], ready: ["assigned", "running", "awaiting_qa"], retrying: ["assigned", "running", "awaiting_qa"], assigned: ["running", "awaiting_qa"], running: ["awaiting_qa"] } as const;
    for (const status of path[task.status as keyof typeof path] ?? []) this.store.setTaskStatus(task.id, status);
    this.store.setTaskStatus(task.id, "passed");
    this.emit("task.completed", a.runId, { title: task.title }, { taskId: task.id, agentId: "mate-orchestrator" });
  }

  private correctiveTask(a: Active, problem: Finding): TaskRow {
    const key = `fix-${sha256(`${problem.code}|${problem.file}`).slice(0, 10)}`;
    const found = () => this.store.tasks(a.runId).find((t) => t.key === key);
    if (!found()) {
      const reqs = a.contract.requirements.filter((r) => problem.requirementIds.includes(r.id));
      this.store.addTasks(a.runId, [{ key, title: short(`Fix ${reqs.map((r) => r.id).join(", ") || problem.code}: ${problem.file}`, 120), description: problem.message, dependsOn: [], acceptanceCriteria: reqs.length ? reqs.map((r) => r.description) : [problem.message], expectedFiles: [problem.file] }]);
      this.emit("task.created", a.runId, { title: found()!.title, files: [problem.file], dependsOn: [] }, { taskId: found()!.id, agentId: "mate-orchestrator" });
    }
    return found()!;
  }

  private async correct(a: Active, before: Report, problem: Finding): Promise<Report> {
    const print = fingerprint(problem);
    const stuck = (a.state.stuck[print] ??= { n: 0, history: [] });
    const exhausted = stuck.n >= a.limits.maxAttemptsPerTask;
    if (exhausted || a.state.corrections >= a.limits.maxCorrections) {
      const reason = problem.code === "no_code" ? "no_tests_executed" : exhausted ? "no_progress" : "retries_exhausted";
      a.taskId = this.correctiveTask(a, problem).id;
      throw new Stop("failed", reason, `${problem.file} still fails after ${exhausted ? stuck.n : a.state.corrections} corrections.\n${problem.message}`);
    }
    const developer = this.withSpecialists(a, agentByRole("developer"));
    let task = this.correctiveTask(a, problem);
    this.store.setRunStatus(a.runId, "running");
    if (task.status === "passed" || task.status === "awaiting_qa") this.store.setTaskStatus(task.id, "retrying");
    if (task.status === "pending") this.store.setTaskStatus(task.id, "ready");
    const attempt = this.store.startAttempt(task.id);
    const ids = { taskId: task.id, attemptId: attempt.id };
    a.taskId = task.id;
    this.store.setTaskStatus(task.id, "assigned");
    task = this.store.tasks(a.runId).find((t) => t.id === task.id)!;
    if (attempt.n > 1) this.emit("task.retrying", a.runId, { title: task.title, attempt: attempt.n }, { ...ids, agentId: developer.id });
    this.emit("task.assigned", a.runId, { title: task.title, attempt: attempt.n }, { ...ids, agentId: developer.id });
    this.store.setTaskStatus(task.id, "running");
    a.state.corrections++;

    const strategy = Math.min(stuck.n, STRATEGIES.length - 1);
    const previous = this.safeFiles(a).includes(problem.file) ? await this.read(a, developer, problem.file, ids, "Read the file to correct") : null;
    const candidate = await this.propose(a, developer, task, problem, before, previous, strategy, stuck.history);
    const seen = (a.state.versions[problem.file] ??= previous === null ? [] : [sha256(previous)]);
    let outcome: string;
    let after = before;
    if (seen.includes(sha256(candidate))) {
      outcome = "returned a version that was already tried";
    } else {
      await this.act(a, developer, "write_file", { path: problem.file, content: candidate }, ids, `Fix ${problem.file}`);
      this.store.setTaskStatus(task.id, "awaiting_qa");
      this.store.setRunStatus(a.runId, "validating");
      after = await this.validate(a, ids);
      const gain = compare(score(after), score(before));
      const passedBefore = Object.values(before.requirements).filter((r) => r.status === "passed").length;
      const passedAfter = Object.values(after.requirements).filter((r) => r.status === "passed").length;
      const regressed = after.syntaxErrors > before.syntaxErrors || passedAfter < passedBefore;
      if (regressed && previous !== null) {
        // Keep the best known version: the worse one is remembered so it is not proposed again.
        this.store.setRunStatus(a.runId, "running");
        await this.act(a, developer, "write_file", { path: problem.file, content: previous }, ids, `Restore ${problem.file}: the correction made things worse`);
        this.store.setRunStatus(a.runId, "validating");
        after = before;
        outcome = "made things worse and was undone";
      } else {
        const solved = !after.findings.some((f) => fingerprint(f) === print);
        outcome = solved || gain > 0 ? "" : "did not fix the problem";
      }
    }
    const current = this.store.tasks(a.runId).find((t) => t.id === task.id)!;
    if (outcome) {
      stuck.n++;
      stuck.history.push(`${STRATEGIES[strategy]} ${outcome}`);
      this.store.endAttempt(attempt.id, "failed", { patchHash: sha256(candidate), errorSignature: print, feedback: outcome });
      if (current.status === "running") this.store.setTaskStatus(task.id, "awaiting_qa");
      this.store.setTaskStatus(task.id, "retrying");
    } else {
      this.store.endAttempt(attempt.id, "passed", { patchHash: sha256(candidate), errorSignature: print });
      this.close(a, current);
    }
    a.taskId = null;
    this.announce(a, after);
    return after;
  }

  /** One focused inference that returns the new content of one file. */
  private async propose(a: Active, developer: AgentProfile, task: TaskRow, problem: Finding, report: Report, previous: string | null, strategy: number, history: string[]): Promise<string> {
    const file = problem.file;
    const reqs = a.contract.requirements.filter((r) => problem.requirementIds.includes(r.id));
    const info = report.analysis[file];
    const symbol = info?.functions.find((f) => f.name === problem.symbol) ?? null;
    const byFunction = strategy === 1 && !!symbol && previous !== null;
    const readme = /\.md$/i.test(file);
    const system = readme ? DEVELOPER_PROMPTS.documentation : byFunction ? DEVELOPER_PROMPTS.function : problem.gate === 2 ? DEVELOPER_PROMPTS.syntax
      : problem.gate === 5 || problem.code === "empty_entry_point" ? DEVELOPER_PROMPTS.cli : previous === null ? DEVELOPER_PROMPTS.implement : DEVELOPER_PROMPTS.functional;
    const required = [
      `Requirement:\n${reqs.length ? reqs.map((r) => `${r.id}: ${r.description}`).join("\n") : a.requirement}`,
      `Problem in ${file}:\n${strategy >= 3 ? problem.message.split("\n").slice(0, 4).join("\n") : problem.message}`,
    ];
    const others = Object.entries(report.analysis).filter(([path]) => path !== file).flatMap(([path, x]) => x.functions.map((f) => `${path}: ${f.signature}`));
    if (others.length) required.push(`Functions in other files:\n${others.slice(0, 12).join("\n")}`);
    if (history.length) required.push(`Earlier attempts, do something different:\n${history.slice(-3).join("\n")}`);
    if (strategy === 3) required.push("Solve only this problem, in the simplest possible way, and leave the rest as it is.");
    if (strategy >= 4) {
      const planner = agentByRole("planner");
      const plan = await this.ask<Plan>(a, planner, task.id, { system: planner.systemPrompt, required: [...required, "Make ONE task whose description says, in concrete steps, a different way to solve it."] }, planSchema(1), (text) => parsePlan(text, 1));
      required.push(`Follow this approach:\n${plan.tasks[0].description}`);
    }
    const files: ContextParts["files"] = [];
    if (readme) {
      const program = entryPoint(report.analysis, this.artifacts(a)) ?? Object.keys(report.analysis)[0];
      if (program) files.push({ path: program, content: (await this.read(a, developer, program, { taskId: task.id, attemptId: null }, "Read the program to document")) ?? "", essential: true });
    }
    // A module rewrite starts clean: showing the broken version again tends to get it back.
    if (previous !== null && !(strategy === 2 && problem.gate !== 5 && !readme)) files.push({ path: file, content: previous, essential: true });
    required.push(byFunction ? `Write only the function ${symbol.name}.` : `Write the file ${file} now.`);
    const content = await this.askFile(a, developer, task.id, file, { system, required, files }, 0.15 * strategy);
    if (!byFunction) return content;
    // Only the lines of that function are replaced.
    const lines = previous.split("\n");
    const indent = /^\s*/.exec(lines[symbol.start - 1])![0];
    const body = content.trimEnd().split("\n");
    const own = /^\s*/.exec(body[0])![0];
    lines.splice(symbol.start - 1, symbol.end - symbol.start + 1, ...body.map((l) => (l.trim() ? indent + l.slice(own.length) : l)));
    return lines.join("\n");
  }

  /** A second opinion once everything deterministic passes. It can ask for a fix with evidence, never waive a check. */
  private async independentReview(a: Active, report: Report): Promise<Finding | null> {
    const reviewer = agentByRole("reviewer");
    const sources = new Map<string, string>();
    for (const path of this.safeFiles(a).filter((f) => (f.endsWith(".py") && !isTestFile(f)) || /^readme\.md$/i.test(f)).slice(0, 5)) {
      const content = await this.read(a, reviewer, path, { taskId: null, attemptId: null }, "Review the implementation");
      if (content !== null) sources.set(path, content);
    }
    const review = await this.ask<Review>(a, reviewer, null, {
      system: reviewer.systemPrompt,
      required: [
        `Original request:\n${a.requirement}`,
        `Requirements and the evidence that each one passed:\n${a.contract.requirements.map((r) => `${r.id}: ${r.description} -> ${report.requirements[r.id].evidence}`).join("\n")}`,
        `Project files: ${this.safeFiles(a).join(", ")}${a.project ? ` (template ${a.project.template})` : ""}. No open findings.`,
      ],
      files: [...sources].map(([path, content]) => ({ path, content })),
    }, reviewSchema, (text) => parseJson<Review>(text, reviewSchema));
    a.state.reviewRounds++;
    if (review.approved) {
      this.emit("qa.passed", a.runId, { detail: "independent review approved", tests: report.testsPassed }, { agentId: reviewer.id });
      return null;
    }
    for (const rejected of review.requirements.filter((r) => r.status === "failed")) {
      const requirement = a.contract.requirements.find((r) => r.id === rejected.id);
      const change = review.correctiveTasks.find((t) => t.requirementId === rejected.id);
      const quote = rejected.evidence.trim();
      const where = quote.length >= 8 ? [...sources].find(([, content]) => content.includes(quote))?.[0] : undefined;
      if (!requirement || !change || !where) continue;
      this.emit("qa.failed", a.runId, { detail: short(`review ${requirement.id}: ${change.description}`, 300) }, { agentId: reviewer.id });
      return finding({ gate: 6, code: `review_${requirement.id}`, file: where, message: `A reviewer says ${requirement.id} is not met: ${change.description}\n${rejected.reason}\nLine: ${quote}`, requirementIds: [requirement.id] });
    }
    // A rejection that points at nothing real cannot be acted on and does not overturn the executed checks.
    this.emit("qa.passed", a.runId, { detail: "review raised no verifiable problem", tests: report.testsPassed }, { agentId: reviewer.id });
    return null;
  }
}
