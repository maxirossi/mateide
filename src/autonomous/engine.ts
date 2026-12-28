// Deterministic workflow engine and orchestrator. Models propose plans, files and tests; only this code changes state,
// runs tools, charges budgets and decides success. One run and one inference at a time.
import { randomUUID } from "node:crypto";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { catalogAgent } from "../project/catalog.ts";
import type { ProjectRecord } from "../project/registry.ts";
import { AGENTS, agentByRole, DEVELOPER_PROMPTS } from "./agents.ts";
import { template as findTemplate, TEMPLATES } from "../project/templates.ts";
import { buildContract, coverageGaps, gracefulOnly, testable, type Requirement, type RequirementContract, type RequirementStatus } from "./contract.ts";
import { buildMessages, ContextOverflowError, estimateTokens, type ContextParts } from "./context.ts";
import { ANALYSIS_SCRIPT, documentedCommands, entryPoint, executionProblem, finding, fingerprint, isRuntimeData, verifiedResult, type FileAnalysis, type Finding } from "./gates.ts";
import { ProviderError, type ChatResult, type InferenceProvider } from "./ollama.ts";
import { graphError } from "./machine.ts";
import { PermissionManager } from "./permissions.ts";
import { finalEvent, metricsOf, WRITE_TOOLS } from "./providers/claude-cli.ts";
import { EXTERNAL_PROVIDERS, PROVIDER_IDS, PROVIDER_NAMES, sanitizeOverrides, type AgentOverride } from "./providers/config.ts";
import type { AgentExecutionEvent } from "./providers/types.ts";
import type { Sandbox } from "./sandbox.ts";
import { capabilityBrief, detectCapabilities, type SandboxCapabilities } from "./capabilities.ts";
import { developerFormat, developerSchema, parseJson, parsePlan, planSchema, parseQaTests, qaTestsFormat, diagnosisSchema, reviewSchema, type Diagnosis, type DeveloperReply, type Parsed, type Plan, type PlanTask, type QaCase, type QaTests, type Review, type Schema } from "./schema.ts";
import { nowIso, Store, type RunRow, type TaskRow } from "./store.ts";
import { IsolationError, ToolRegistry, type ToolContext, type ToolResult } from "./tools.ts";
import {
  DEFAULT_LIMITS, DEFAULT_PARAMS, type AgentProfile, type Capability, type EventType, type InferenceParams, type ProviderId, type PermissionChoice, type PermissionRequest,
  type LiveState, type RunDetail, type RunEvent, type RunLimits, type RunStatus, type RunSummary, type StartRunRequest, type TaskView, type TestEvidence,
} from "./types.ts";
import { startWebApp } from "./webhost.ts";
import {
  buildOrder, describeArchitecture, isWebRequest, needsApiTest, parseApiTest, parseArchitecture, runApiTest, serverFindings, staticFindings, apiTestSchema, architectureSchema, QA_API_PROMPT, WEB_AGENT_TIMEOUT, WEB_LIMITS, WEB_PARAMS, WEB_PROMPTS,
  type ApiTest, type Architecture, type Owner,
} from "./web.ts";
import { addressFinding, probeRoutes } from "./web.ts";
import { environmentProblem, runPreflight } from "./preflight.ts";
import { buildSharedContract, fetchFindings, fragment, type SharedContract } from "./shared-contract.ts";
import type { ThermalMonitor, ThermalReading } from "./thermal.ts";
import { assess, classifyFinding, classifyStop, ineffective, inventedTexts, observedValue, ruling, verdictSchema, type Verdict } from "./expectations.ts";
import { isProtected, listFiles, readFileIn, safePath, sha256, validateWorkspace, workspaceId, writeFileIn } from "./workspace.ts";

const MAX_PROMPT = 12_000;
const MAX_QA_REGENERATIONS = 2;
const MAX_REVIEW_ROUNDS = 2;

export interface EngineDeps {
  store: Store;
  /** The local (Ollama) provider. */
  provider: InferenceProvider;
  /** The other providers. A run never moves from one to another on its own. */
  providers?: Partial<Record<ProviderId, InferenceProvider>>;
  /** True only if the person authorized sending this folder to that external provider. */
  authorized?: (provider: ProviderId, root: string) => boolean;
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
  /** CPU protection. Without it nothing is measured: every real run passes one. */
  thermal?: ThermalMonitor | null;
  preflight?: typeof runPreflight;
}

interface ExternalLimits { maxTurns: number }
/** What params_json holds. Runs recorded before providers existed have none of the last three. */
type StoredParams = InferenceParams & { provider?: ProviderId; overrides?: Record<string, AgentOverride>; external?: ExternalLimits & { tokenBudget: number } };

/** Agent runtimes send their own long instructions with every request, so budgets are far larger than a local model's. */
const EXTERNAL_DEFAULTS = { maxTurns: 20, tokenBudget: 600_000 };
const EXTERNAL_PARAMS = { numCtx: 100_000, numPredict: 16_000 };
const clamp = (value: unknown, fallback: number, min: number, max: number) => (typeof value === "number" && Number.isFinite(value) ? Math.min(max, Math.max(min, Math.round(value))) : fallback);

const RESUMABLE: readonly RunStatus[] = ["interrupted", "paused_usage_limit"];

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
  /** This attempt is a resume after running out of quota. */
  fromQuota?: boolean;
  lastAgent?: AgentProfile["id"];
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
  /** Where code runs during one validation. */
  execRoot: string | null;
  web: boolean;
  interrupting: boolean;
  /** Set by the thermal guard when it cuts the run. */
  overheat: { temperature: number | null } | null;
  provider: ProviderId;
  overrides: Record<string, AgentOverride>;
  external: ExternalLimits;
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
  stalled?: number;
  /** Active time of the last functional improvement, the best score seen and the problems ever solved. */
  progressAt?: number;
  best?: number[];
  solved?: string[];
  shared?: SharedContract;
  /** Content hashes each file has had, to detect going back and forth. */
  versions: Record<string, string[]>;
  /** Test calls that passed, with their values: the only source of expected command output. */
  verified: { call: string; expected: string }[];
  /** For the person watching: what is being tried and what went wrong last. */
  strategy: string | null;
  lastError: string | null;
  lastCheckpoint: string | null;
  testsPassed: number;
  testsFailed: number;
  requirements: Record<string, { status: RequirementStatus; evidence: string | null }>;
  /** The cases QA wrote, so one can be rewritten without touching the others. */
  cases: QaCase[];
  /** Criterion numbers whose expectation was already rewritten once, and validator verdicts by case. */
  rewritten: number[];
  verdicts: Record<string, Verdict | null>;
  /** Web applications only. */
  architecture?: Architecture;
  apiTests?: Record<string, ApiTest>;
}

interface Report {
  findings: Finding[];
  analysis: Record<string, FileAnalysis>;
  requirements: RunState["requirements"];
  syntaxErrors: number;
  testsPassed: number;
  testsFailed: number;
}

const freshState = (): RunState => ({ qaSha: null, cases: [], rewritten: [], verdicts: {}, corrections: 0, reviewRounds: 0, stuck: {}, versions: {}, verified: [], strategy: null, lastError: null, lastCheckpoint: null, testsPassed: 0, testsFailed: 0, requirements: {} });
const STRATEGIES = ["targeted correction", "rewrite of the affected function", "rewrite of the module", "decomposed requirement", "new plan"];
/** Higher is better, compared in order. Changes that move none of these are not progress. */
const score = (r: Report) => [-r.syntaxErrors, Object.values(r.requirements).filter((x) => x.status === "passed").length, r.testsPassed, -r.findings.length];
const compare = (x: number[], y: number[]) => x.reduce((d, v, i) => d || v - y[i], 0);
type Phase = "database" | "backend" | "html" | "javascript";
const phaseOf = (path: string): Phase | null => (path === "app.py" ? "backend" : path.endsWith(".py") ? "database" : path.endsWith(".html") ? "html" : path.endsWith(".js") ? "javascript" : null);

/** What a finding means for whoever has to fix it. */
function routeKind(problem: Finding, target: string): [string, string] {
  if (problem.code === "missing_elements") return target.endsWith(".html") ? ["MISSING_DOM_ELEMENTS", "ADD_REQUIRED_HTML_ELEMENTS"] : ["UNKNOWN_DOM_REFERENCE", "FIX_SCRIPT_REFERENCE"];
  if (problem.code === "route_contract" || /^route_/.test(problem.code)) return ["API_CONTRACT_MISMATCH", "IMPLEMENT_CONTRACT_ROUTES"];
  if (problem.code === "missing_import") return ["MISSING_IMPORT", "ADD_IMPORT"];
  return [classifyFinding(problem), "FIX_IMPLEMENTATION"];
}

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
  const names = modules.filter((m) => /^[A-Za-z_]\w*$/.test(m));
  return ["import importlib, io, os, subprocess, sys, unittest", ...imports, "", isolation(names), "", "class QaTests(unittest.TestCase):", "    def setUp(self):", "        _restore()", "", methods.join("\n\n"), ""].join("\n");
}

const SCRATCH_MARKER = ".mateide-scratch";

/** Every case starts from the same files and module state. It only acts inside a throwaway copy. */
const isolation = (modules: string[]) => `
def _snapshot():
    found = {}
    for root, dirs, files in os.walk("."):
        dirs[:] = [d for d in dirs if d not in (".git", "__pycache__")]
        for name in files:
            path = os.path.join(root, name)
            if os.path.isfile(path) and os.path.getsize(path) <= 1000000:
                with open(path, "rb") as handle:
                    found[path] = handle.read()
    return found


_START = _snapshot()


def _restore():
    if not os.path.exists("${SCRATCH_MARKER}"):
        return
    now = _snapshot()
    for path in now:
        if path not in _START:
            os.remove(path)
    for path, data in _START.items():
        if now.get(path) != data:
            with open(path, "wb") as handle:
                handle.write(data)
    for name in ${JSON.stringify(modules)}:
        module = importlib.reload(sys.modules[name])
        globals().update({k: v for k, v in vars(module).items() if not k.startswith("_")})
`;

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
    if (!graceful.has(t.criterion) && !t.raises && ineffective(t.call)) return `"call" must be a plain call whose value is compared, not ${t.call}`;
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

const TEST_DESIGNERS = ["mate-planner", "mate-architect", "mate-qa"];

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
    if (typeof req.model !== "string" || !/^[\w./:\[\]-]{1,120}$/.test(req.model)) return { ok: false, error: "Select a model." };
    const provider = req.provider ?? "ollama";
    if (!PROVIDER_IDS.includes(provider)) return { ok: false, error: "Unknown AI provider." };
    const overrides = sanitizeOverrides(req.overrides);
    const ws = validateWorkspace(req.workspace, this.forbidden(), false, this.deps.home);
    if (!ws.ok) return ws;
    const mode = this.workspaceMode(ws.root);
    if (!mode.ok) return mode;
    const wsId = workspaceId(ws.root);
    for (const id of new Set([provider, ...Object.values(overrides).map((o) => o.provider)])) {
      if (EXTERNAL_PROVIDERS.includes(id) && !this.deps.authorized?.(id, ws.root)) {
        return { ok: false, error: `${PROVIDER_NAMES[id]} is an external service and this folder is not authorized to be sent to it.` };
      }
    }
    const external = { maxTurns: clamp(req.maxTurns, EXTERNAL_DEFAULTS.maxTurns, 2, 60), tokenBudget: clamp(req.tokenBudget, EXTERNAL_DEFAULTS.tokenBudget, 10_000, 10_000_000) };
    const params: InferenceParams = { ...DEFAULT_PARAMS, ...this.deps.params };
    if (Number.isInteger(req.numCtx)) params.numCtx = Math.min(32_768, Math.max(2048, req.numCtx!));
    if (isWebRequest(prompt)) Object.assign(params, WEB_PARAMS);
    params.numPredict = Math.min(params.numPredict, Math.floor(params.numCtx / 2));
    const runId = randomUUID();
    try {
      this.store.createRun({ id: runId, workspaceId: wsId, workspacePath: ws.root, prompt, model: req.model, paramsJson: JSON.stringify({ ...params, provider, overrides, external } satisfies StoredParams) });
    } catch {
      return { ok: false, error: "This workspace already has an unfinished run." };
    }
    this.emit("run.created", runId, { workspace: ws.root, model: req.model, provider, mode: mode.mode });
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

  /** Explicit action by the person on a finished run: files go back to its best checkpoint, unless someone changed them since. */
  restore(runId: string): { ok: true; files: string[] } | { ok: false; error: string } {
    if (this.active) return { ok: false, error: "Another run is already in progress." };
    const run = this.store.getRun(runId);
    const points = this.store.checkpoints(runId);
    if (!run || !points.length) return { ok: false, error: "This run has no checkpoint." };
    const best = points.reduce((top, c) => (compare(c.score, top.score) >= 0 ? c : top));
    const last = this.store.progress<{ hashes: Record<string, string> }>(runId).at(-1)?.hashes ?? {};
    const current = (file: string) => (existsSync(safePath(run.workspacePath, file)) ? sha256(readFileSync(safePath(run.workspacePath, file), "utf8")) : "");
    const changed = Object.keys(best.files).filter((f) => current(f) !== sha256(best.files[f]));
    const foreign = changed.filter((f) => current(f) && current(f) !== last[f]);
    if (foreign.length) return { ok: false, error: `Changed after the run, not overwritten: ${foreign.join(", ")}` };
    for (const file of changed) writeFileIn(run.workspacePath, file, best.files[file]);
    this.emit("checkpoint.restored", runId, { detail: best.reason, files: changed });
    return { ok: true, files: changed };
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
    if (!run || this.store.hasState(runId) || !RESUMABLE.includes(run.status)) return { ok: false, error: "Only interrupted or paused runs can be resumed." };
    const ws = validateWorkspace(run.workspacePath, this.forbidden(), false, this.deps.home);
    if (!ws.ok || ws.root !== run.workspacePath) return { ok: false, error: "The workspace of the run is no longer available." };
    this.store.requeueInterrupted(runId);
    this.launch(run);
    this.active!.fromQuota = run.status === "paused_usage_limit";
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
    if (!RESUMABLE.includes(this.store.getRun(runId)?.status as RunStatus)) return false;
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

  /** The budget this run really has: an external provider has its own, chosen when it started. */
  private budgetOf(run: RunRow): number {
    if (this.active?.runId === run.id) return this.active.limits.tokenBudget;
    const { external, provider, overrides } = JSON.parse(run.paramsJson) as StoredParams;
    const usesExternal = [provider ?? "ollama", ...Object.values(overrides ?? {}).map((o) => o.provider)].some((id) => EXTERNAL_PROVIDERS.includes(id));
    return usesExternal && external ? external.tokenBudget : this.limits.tokenBudget;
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
      tokenBudget: this.budgetOf(run),
      live: this.live(runId),
    };
  }

  private live(runId: string): LiveState | null {
    const state = this.store.progress<{ state: RunState }>(runId).at(-1)?.state;
    if (!state) return null;
    const a = this.active?.runId === runId ? this.active : null;
    const limits = a?.limits ?? this.limits;
    const totals = this.store.totals(runId);
    const task = this.store.tasks(runId).find((t) => t.id === a?.taskId) ?? null;
    const requirements = Object.values(a?.state.requirements ?? state.requirements);
    const now = a?.state ?? state;
    return {
      task: task?.title ?? null, iteration: task?.attempts ?? 0, strategy: now.strategy,
      requirementsPassed: requirements.filter((r) => r.status === "passed").length, requirementsTotal: this.store.contract<RequirementContract>(runId)?.requirements.length ?? 0,
      testsPassed: now.testsPassed, testsFailed: now.testsFailed, corrections: now.corrections,
      remainingRequests: Math.max(0, limits.maxLlmRequests - totals.requests), remainingTokens: Math.max(0, this.budgetOf(this.store.getRun(runId)!) - totals.totalTokens),
      elapsedMs: a ? Math.round(this.activeMs(a)) : (this.store.getRun(runId)?.activeMs ?? 0), tokens: totals.totalTokens,
      lastError: now.lastError, lastCheckpoint: now.lastCheckpoint,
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
    const { provider, overrides, external, ...params } = JSON.parse(run.paramsJson) as StoredParams;
    const testsDir = join(this.deps.dataDir, "runs", run.id, "qa");
    mkdirSync(testsDir, { recursive: true, mode: 0o700 });
    const a: Active = {
      runId: run.id, root: run.workspacePath, wsId: run.workspaceId, model: run.model, requirement: run.prompt, params, provider: provider ?? "ollama", overrides: overrides ?? {}, testsDir,
      controller: new AbortController(), since: Date.now(), previousMs: run.activeMs, waitMs: 0, pausedMs: 0, paused: false, wake: null, pending: null, invalid: 0, taskId: null, evidence: null, interrupting: false, contract: this.store.contract<RequirementContract>(run.id) ?? buildContract(run.prompt), state: this.store.progress<{ state: RunState }>(run.id).at(-1)?.state ?? freshState(), known: new Map(), order: [], execRoot: null, overheat: null, external: { maxTurns: external?.maxTurns ?? EXTERNAL_DEFAULTS.maxTurns }, web: isWebRequest(run.prompt),
      done: Promise.resolve(), limits: this.limits, project: this.projectAt(run.workspacePath),
    };
    if (a.project?.profile === "extended") a.limits = { ...this.limits, maxCorrections: 16, maxLlmRequests: 60, tokenBudget: 100_000 };
    if (a.web) a.limits = { ...this.limits, ...WEB_LIMITS, ...this.deps.limits };
    if (external && [a.provider, ...Object.values(a.overrides).map((o) => o.provider)].some((id) => EXTERNAL_PROVIDERS.includes(id))) a.limits = { ...a.limits, tokenBudget: external.tokenBudget };
    this.active = a;
    // Deferred, so the caller gets the run id before the first event of the run.
    a.done = new Promise<void>((resolve) => setImmediate(resolve)).then(() => this.drive(a)).finally(() => {
      if (this.active === a) this.active = null;
    });
  }

  /** Watches the CPU during the whole run, not only while a model answers: tests and builds heat it too. */
  private guard(a: Active): (() => void) | undefined {
    return this.deps.thermal?.watch((reading) => {
      if (reading.level !== "stop" || a.overheat || a.controller.signal.aborted) return;
      a.overheat = { temperature: reading.temperature };
      this.thermalRecord(a, { ...reading, record: true });
      this.emit("thermal.critical", a.runId, { temperature: reading.temperature }, { agentId: "mate-orchestrator" });
      // Aborting kills the sandbox and CLI process groups. A local model keeps computing until it is unloaded.
      a.controller.abort();
      a.wake?.();
      if (a.provider !== "ollama" && !Object.values(a.overrides).some((o) => o.provider === "ollama")) return;
      void this.deps.provider.unload?.(Object.values(a.overrides).find((o) => o.provider === "ollama")?.model ?? a.model).catch((error: unknown) => this.emit("thermal.warning", a.runId, { detail: `The model could not be unloaded: ${error instanceof Error ? error.message : String(error)}` }, { agentId: "mate-orchestrator" }));
    });
  }

  private async drive(a: Active) {
    const stopGuard = this.guard(a);
    try {
      const hasTasks = this.store.tasks(a.runId).length > 0;
      this.store.setRunStatus(a.runId, hasTasks ? "running" : "planning");
      this.emit("run.started", a.runId, { resumed: hasTasks }, { agentId: "mate-orchestrator" });
      const isolation = await this.deps.sandbox.probe();
      if (!isolation.ok) throw new Stop("blocked", "isolation_unavailable", isolation.error);
      // Every provider this run may call is checked before anything is planned.
      const wanted = [{ id: a.provider, model: a.model }, ...Object.values(a.overrides).map((o) => ({ id: o.provider, model: o.model }))];
      for (const { id, model } of new Map(wanted.map((w) => [`${w.id} ${w.model}`, w])).values()) {
        try {
          await this.providerFor(id).assertLocalModel(model, a.controller.signal);
        } catch (e) {
          if (e instanceof ProviderError) throw new Stop("blocked", e.code === "cloud_model" ? "cloud_model" : e.code === "billing" ? "billing_blocked" : "model_unavailable", e.message);
          throw e;
        }
      }
      this.fixContract(a);
      if (a.web) await this.checkEnvironment(a);
      for (const file of this.safeFiles(a)) a.known.set(file, this.hashOf(a, file));
      if (!hasTasks) {
        if (a.web) await this.planWeb(a);
        else if (this.existingSources(a).length) this.adopt(a);
        else await this.plan(a);
        this.store.setRunStatus(a.runId, "running");
      }
      for (let task = this.nextTask(a); task; task = this.nextTask(a)) {
        await this.implement(a, task.id);
        if (a.web) await this.phase(a, this.store.tasks(a.runId).find((t) => t.id === task!.id)!.expectedFiles[0]);
      }
      await this.converge(a);
      this.finish(a, "completed", null, "");
    } catch (e) {
      if (a.overheat) return this.finish(a, "blocked", "thermal_critical", a.overheat.temperature === null ? "The CPU temperature cannot be read." : `The CPU reached ${a.overheat.temperature} °C. Check the cooling before starting again.`);
      if (a.interrupting) return this.interrupt(a);
      if (a.controller.signal.aborted) return this.finish(a, "cancelled", "cancelled_by_user", "");
      // Out of quota is not an end: the run waits, whole, until the person resumes it. So does a resume the billing policy refuses.
      if (e instanceof Stop && (e.reason === "rate_limited" || (e.reason === "billing_blocked" && a.fromQuota))) return this.pauseForQuota(a, e.message);
      if (e instanceof Stop) return this.finish(a, e.status, e.reason, e.message);
      if (e instanceof IsolationError) return this.finish(a, "blocked", "isolation_unavailable", e.message);
      if (e instanceof ContextOverflowError) return this.finish(a, "failed", "context_overflow", e.message);
      this.finish(a, "failed", "internal_error", e instanceof Error ? e.message : String(e));
    } finally {
      stopGuard?.();
    }
  }

  private interrupt(a: Active) {
    this.store.saveRunProgress(a.runId, this.activeMs(a), null);
    this.store.recover();
    this.emit("run.interrupted", a.runId, {});
  }

  private pauseForQuota(a: Active, detail: string) {
    a.pending = null;
    this.permissions.endRun(a.runId);
    this.store.saveRunProgress(a.runId, this.activeMs(a), null);
    const tasks = this.store.tasks(a.runId);
    const waiting = tasks.filter((t) => t.status !== "passed").map((t) => t.title);
    this.store.setRunStatus(a.runId, "paused_usage_limit", "rate_limited");
    this.store.addMessage(a.runId, a.taskId, "mate-orchestrator", "summary", `paused_usage_limit (${a.lastAgent ?? "mate-orchestrator"}): ${short(detail, 300)} Pending: ${waiting.join(", ") || "planning"}`);
    this.emit("run.paused_usage_limit", a.runId, { detail: short(detail, 400), lastAgent: a.lastAgent ?? null, pending: waiting.length, tasks: `${tasks.length - waiting.length}/${tasks.length}` }, { agentId: "mate-orchestrator" });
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
    this.emit(`run.${status}` as EventType, a.runId, { reason, ...(status !== "completed" && { classification: classifyStop(reason) }), detail: summary.detail, tasks: `${summary.tasksPassed}/${summary.tasksTotal}`, tests: `${summary.testsPassed}/${summary.testsRun}`, tokens: summary.totalTokens }, { agentId: "mate-orchestrator" });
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
      root: a.root, execRoot: a.execRoot ?? undefined, testsDir: a.testsDir, signal: a.controller.signal, sandbox: this.deps.sandbox, commandTimeoutMs: Math.min(a.limits.maxCommandMs, tool?.timeoutMs ?? a.limits.maxCommandMs),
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

  private providerFor(id: ProviderId): InferenceProvider {
    const provider = this.deps.providers?.[id] ?? (id === "ollama" ? this.deps.provider : undefined);
    if (!provider) throw new Stop("blocked", "provider_unavailable", `${PROVIDER_NAMES[id]} is not available. MateIDE never switches provider on its own.`);
    return provider;
  }

  /** An agent with its own setting uses it; every other one inherits the run's. */
  private route(a: Active, agent: AgentProfile): { id: ProviderId; provider: InferenceProvider; model: string } {
    const own = a.overrides[agent.id];
    const id = own?.provider ?? a.provider;
    return { id, provider: this.providerFor(id), model: own?.model ?? agent.model ?? a.model };
  }

  private executionEvent(a: Active, e: AgentExecutionEvent) {
    const u = e.payload.usage;
    this.emit(e.type, a.runId, {
      providerId: e.providerId, detail: short(e.payload.detail ?? "", 200), tool: e.payload.tool ?? null, target: short(e.payload.target ?? "", 200),
      ...(e.payload.quota && { quotaUsed: e.payload.quota.utilization, quotaWindow: e.payload.quota.window }),
      ...(u && { inputTokens: u.inputTokens, outputTokens: u.outputTokens, cacheReadTokens: u.cacheReadTokens, turns: u.turns }),
    }, { taskId: e.taskId, agentId: e.agentId });
  }

  /** One structured request, retried while the answer is unusable. Every attempt is budgeted and accounted. */
  private capabilities: SandboxCapabilities | null = null;
  private async ask<T>(a: Active, agent: AgentProfile, taskId: string | null, parts: ContextParts, format: Schema | undefined, parse: (text: string) => Parsed<T> | Promise<Parsed<T>>, warmth = 0, native?: { cwd: string }): Promise<T> {
    a.lastAgent = agent.id;
    // Whoever designs the tests is told what this machine can really run.
    if (TEST_DESIGNERS.includes(agent.id)) {
      this.capabilities ??= await detectCapabilities(this.deps.sandbox);
      parts = { ...parts, required: [...parts.required, capabilityBrief(this.capabilities, false)] };
    }
    let complaint = "";
    for (;;) {
      await this.gate(a);
      await this.cooled(a);
      const totals = this.store.totals(a.runId);
      if (totals.requests >= a.limits.maxLlmRequests) throw new Stop("failed", "llm_request_limit", `More than ${a.limits.maxLlmRequests} model requests.`);
      const route = this.route(a, agent);
      const external = EXTERNAL_PROVIDERS.includes(route.id);
      const base = external ? { ...a.params, ...EXTERNAL_PARAMS } : a.params;
      const built = buildMessages({ ...parts, required: complaint ? [...parts.required, `Your previous answer was rejected: ${complaint}. Answer again.`] : parts.required }, base);
      const schemaCost = format ? estimateTokens(JSON.stringify(format)) : 0;
      const estimatedInput = built.estimatedTokens + schemaCost;
      const budget = Math.min(a.limits.tokenBudget - totals.totalTokens, agent.tokenBudget === null ? Infinity : agent.tokenBudget - (this.store.usage(a.runId, "agent_id")[agent.id]?.totalTokens ?? 0));
      if (estimatedInput >= budget) throw new Stop("failed", "token_budget_exhausted", `The token budget is exhausted (${totals.totalTokens} used).`);
      const requestId = randomUUID();
      const timeout = AbortSignal.timeout(Math.max(1, Math.min(a.web ? WEB_AGENT_TIMEOUT : agent.timeoutMs, a.limits.maxRunMs - this.activeMs(a))));
      const usage = { requestId, runId: a.runId, taskId, agentId: agent.id, model: route.model, workspaceId: a.wsId, estimatedInput, provider: route.id };
      this.emit("agent.started", a.runId, { model: usage.model, provider: route.id }, { taskId, agentId: agent.id });
      const report = (type: AgentExecutionEvent["type"], detail?: string) => this.executionEvent(a, { runId: a.runId, taskId, agentId: agent.id, providerId: route.id, timestamp: nowIso(), type, payload: { detail } });
      if (!route.provider.execute) report("execution.started");
      const hot = new AbortController();
      const stopWatching = this.deps.thermal?.watch((reading) => {
        this.thermalRecord(a, reading);
        // Pausing helps a local model only: an external one would be cancelled and paid for twice.
        if (reading.level === "stop" || (reading.level === "pause" && !external)) hot.abort();
      });
      let reply: ChatResult;
      try {
        // A retry at the same temperature would repeat the same unusable answer.
        const params = { ...base, numCtx: agent.contextWindow ?? base.numCtx, temperature: Math.min(0.8, base.temperature + warmth + 0.3 * a.invalid) };
        if (this.deps.thermal?.governor.level === "throttle") {
          params.numThread = Math.max(1, Math.floor(params.numThread / 2));
          this.emit("thermal.throttled", a.runId, { threads: params.numThread }, { taskId, agentId: agent.id });
        }
        const signal = AbortSignal.any([a.controller.signal, timeout, hot.signal]);
        const onEvent = (e: AgentExecutionEvent) => this.executionEvent(a, e);
        const scratch = native ? null : mkdtempSync(join(tmpdir(), "mate-ask-"));
        try {
          if (native) {
            const started = Date.now();
            const done = await finalEvent(route.provider.execute!({
              runId: a.runId, taskId, agentId: agent.id, attemptId: null, cwd: native.cwd, system: built.messages[0].content, prompt: built.messages[1].content,
              model: route.model, tools: WRITE_TOOLS, maxTurns: a.external.maxTurns,
            }, signal), onEvent, signal);
            reply = { content: done.payload.text ?? "", doneReason: "stop", metrics: metricsOf(done.payload.usage, Date.now() - started) };
          } else {
            reply = await route.provider.chat({ model: usage.model, messages: built.messages, format, params, signal, execution: { runId: a.runId, taskId, agentId: agent.id, cwd: scratch!, onEvent } });
          }
        } finally {
          if (scratch) rmSync(scratch, { recursive: true, force: true });
        }
      } catch (e) {
        const partial = e instanceof ProviderError ? e.partial : "";
        this.store.addUsage({ ...usage, status: a.controller.signal.aborted ? "cancelled" : "failed", inputTokens: null, outputTokens: null, estimatedOutput: estimateTokens(partial), promptEvalMs: null, evalMs: null, loadMs: null, totalMs: null, ttftMs: null });
        this.emit("usage.updated", a.runId, { totalTokens: this.store.totals(a.runId).totalTokens }, { taskId, agentId: agent.id });
        if (!route.provider.execute) report(a.controller.signal.aborted ? "execution.cancelled" : "execution.failed", e instanceof Error ? e.message : String(e));
        if (a.controller.signal.aborted) throw e;
        // Cancelled for heat: the wait, or the stop, happens at the top of the loop. It is not a bad answer.
        if (hot.signal.aborted) {
          await route.provider.unload?.(usage.model).catch((error: unknown) => this.emit("thermal.warning", a.runId, { detail: `The model could not be unloaded: ${error instanceof Error ? error.message : String(error)}` }, { agentId: "mate-orchestrator" }));
          continue;
        }
        if (timeout.aborted) throw new Stop("failed", "timeout", `${agent.displayName} did not answer in time.`);
        if (!(e instanceof ProviderError)) throw e;
        if (e.code === "context_overflow") throw new ContextOverflowError(e.message);
        if (e.code === "rate_limited") throw new Stop("blocked", "rate_limited", e.message);
        if (e.code === "billing") throw new Stop("blocked", "billing_blocked", e.message);
        if (e.code !== "incomplete") throw new Stop("blocked", e.code === "cloud_model" ? "cloud_model" : "model_unavailable", e.message);
        complaint = this.invalidAnswer(a, agent, e.message);
        continue;
      } finally {
        stopWatching?.();
      }
      this.store.addUsage({ ...usage, status: "ok", ...reply.metrics, estimatedOutput: estimateTokens(reply.content) });
      if (!route.provider.execute) {
        report("execution.usage");
        report("execution.completed");
      }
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

  private thermalRecord(a: Active, reading: ThermalReading) {
    if (!reading.record) return;
    this.emit("thermal.sample", a.runId, { temperature: reading.temperature, level: reading.level }, { agentId: "mate-orchestrator" });
    if (reading.level !== "normal") this.emit("thermal.warning", a.runId, { temperature: reading.temperature, level: reading.level }, { agentId: "mate-orchestrator" });
  }

  /** Before an inference: stop if critical, wait while too hot. Nothing here ever lifts a critical stop. */
  private async cooled(a: Active) {
    const thermal = this.deps.thermal;
    if (!thermal) return;
    let reading = thermal.sample();
    this.thermalRecord(a, reading);
    const critical = () => {
      this.emit("thermal.critical", a.runId, { temperature: reading.temperature }, { agentId: "mate-orchestrator" });
      throw new Stop("blocked", "thermal_critical", reading.temperature === null ? "The CPU temperature cannot be read." : `The CPU reached ${reading.temperature} °C. Check the cooling before starting again.`);
    };
    if (reading.level === "stop") critical();
    if (reading.level !== "pause") return;
    const previous = this.store.getRun(a.runId)!.status;
    const since = Date.now();
    this.store.setRunStatus(a.runId, "paused");
    this.emit("thermal.paused", a.runId, { temperature: reading.temperature }, { agentId: "mate-orchestrator" });
    try {
      while (reading.level === "pause") {
        await new Promise((done) => setTimeout(done, thermal.pollMs));
        a.controller.signal.throwIfAborted();
        reading = thermal.sample();
        this.thermalRecord(a, reading);
        if (reading.level === "stop") critical();
        if (reading.level === "pause" && Date.now() - since > thermal.maxCooldownMs) {
          thermal.governor.level = "stop";
          critical();
        }
      }
    } finally {
      a.pausedMs += Date.now() - since;
    }
    this.store.setRunStatus(a.runId, previous);
    this.emit("thermal.resumed", a.runId, { temperature: reading.temperature }, { agentId: "mate-orchestrator" });
  }

  private async checkEnvironment(a: Active) {
    const result = await (this.deps.preflight ?? runPreflight)(this.deps.sandbox, a.controller.signal);
    const failed = result.checks.filter((c) => !c.ok);
    this.emit("environment.checked", a.runId, { detail: failed.length ? failed.map((c) => `${c.name}: ${c.detail}`).join("; ").slice(0, 600) : `${result.checks.length} checks passed` }, { agentId: "mate-orchestrator" });
    if (!result.ok) throw new Stop("blocked", "environment_error", `ENVIRONMENT_ERROR: ${failed.map((c) => `${c.name}: ${c.detail}`).join("; ")}`);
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
    for (const t of tasks) t.expectedFiles = t.expectedFiles.filter((f) => !isRuntimeData(f, a.requirement));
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
    const owned = a.state.architecture?.files.find((f) => f.path === this.store.tasks(a.runId).find((t) => t.id === taskId)!.expectedFiles[0]);
    const developer = owned ? this.specialist(owned.owner) : this.withSpecialists(a, agentByRole("developer"));
    const attempt = this.store.startAttempt(taskId);
    const ids = { taskId, attemptId: attempt.id };
    this.store.setTaskStatus(taskId, "assigned");
    const task = this.store.tasks(a.runId).find((t) => t.id === taskId)!;
    this.emit("task.assigned", a.runId, { title: task.title, attempt: attempt.n }, { ...ids, agentId: developer.id });
    this.store.setTaskStatus(taskId, "running");
    if (owned) {
      const path = owned.path;
      const content = await this.writeWebFile(a, developer, task, path);
      await this.act(a, developer, "write_file", { path, content }, ids, `Implement: ${task.title}`);
    } else if (task.key !== "existing") {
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

  // ---- web applications

  private specialist(owner: Owner): AgentProfile {
    return AGENTS.find((x) => x.id === `mate-${owner}`)!;
  }

  /** The architect fixes what everyone shares; the planner splits the work; the engine orders it by dependency. */
  private async planWeb(a: Active) {
    const architect = agentByRole("architect");
    const architecture = await this.ask<Architecture>(a, architect, null, { system: architect.systemPrompt, required: [`Requirement:\n${a.requirement}`] }, architectureSchema, parseArchitecture);
    a.state.architecture = architecture;
    a.state.shared = buildSharedContract(architecture);
    this.shareContract(a, a.state.shared.files);
    this.store.addMessage(a.runId, null, architect.id, "plan", describeArchitecture(architecture));
    const planner = agentByRole("planner");
    let plan: Plan | null = null;
    try {
      plan = await this.ask<Plan>(a, planner, null, {
        system: planner.systemPrompt,
        required: [`Requirement:\n${a.requirement}`, describeArchitecture(architecture), `Make one task for EACH file, with that single path in expectedFiles. The description lists, concretely, what that file must do.`],
      }, planSchema(a.limits.maxTasks), (text) => parsePlan(text, a.limits.maxTasks));
    } catch (e) {
      if (!(e instanceof Stop && e.reason === "invalid_model_responses")) throw e;
      a.invalid = 0; // the design alone is enough to go on
    }
    const ordered = buildOrder(architecture.files);
    this.store.addTasks(a.runId, ordered.map((file, i) => {
      const planned = plan?.tasks.find((t) => t.expectedFiles.includes(file.path));
      return { key: `file-${i + 1}`, title: short(`${file.path} (${file.owner})`, 120), description: planned?.description ?? file.purpose, dependsOn: i ? [`file-${i}`] : [], acceptanceCriteria: planned?.acceptanceCriteria.length ? planned.acceptanceCriteria : [file.purpose], expectedFiles: [file.path] };
    }));
    this.saveState(a);
    for (const t of this.store.tasks(a.runId)) this.emit("task.created", a.runId, { title: t.title, files: t.expectedFiles, dependsOn: t.dependsOn }, { taskId: t.id, agentId: planner.id });
  }

  private shared(a: Active): SharedContract {
    return (a.state.shared ??= buildSharedContract(a.state.architecture!));
  }

  private shareContract(a: Active, affected: string[]) {
    const c = a.state.shared!;
    this.emit("contract.shared", a.runId, { detail: `version ${c.version}`, routes: c.api.map((r) => `${r.method} ${r.path}`), domIds: c.domIds, files: affected }, { agentId: "mate-orchestrator" });
  }

  /** What a file needs to see of the others: the server needs the storage code; the script needs the page. */
  private async webContext(a: Active, agent: AgentProfile, path: string, taskId: string): Promise<{ path: string; content: string }[]> {
    const wanted = path.endsWith(".js") ? [".html", "app.py"] : path.endsWith(".css") ? [".html"] : path === "app.py" ? [".py"] : path.endsWith(".md") ? ["app.py"] : path.endsWith(".py") ? [] : [".py"];
    const files: { path: string; content: string }[] = [];
    for (const other of this.safeFiles(a).filter((f) => f !== path && wanted.some((w) => f.endsWith(w))).slice(0, 3)) {
      const content = await this.read(a, agent, other, { taskId, attemptId: null }, `Read what ${path} depends on`);
      if (content !== null) files.push({ path: other, content });
    }
    return files;
  }

  private async writeWebFile(a: Active, agent: AgentProfile, task: TaskRow, path: string): Promise<string> {
    return this.askFile(a, agent, task.id, path, {
      system: agent.systemPrompt,
      required: [`Requirement:\n${a.requirement}`, `Shared design:\n${fragment(this.shared(a), agent.id.replace("mate-", "") as Owner)}`, `Your task:\n${task.description}`, `Write the file ${path} now.`],
      files: await this.webContext(a, agent, path, task.id),
    }, 0);
  }

  /** Every gate for a web application: files, syntax, static consistency, the running server and its API. */
  private async validateWeb(a: Active, ids: { taskId: string | null; attemptId: string | null }): Promise<Report> {
    const reqs = a.contract.requirements;
    const architecture = a.state.architecture!;
    const report: Report = { findings: [], analysis: {}, requirements: Object.fromEntries(reqs.map((r) => [r.id, { status: "pending", evidence: null }])), syntaxErrors: 0, testsPassed: 0, testsFailed: 0 };
    const add = (f: Finding) => report.findings.push(f);
    for (const file of this.missingFiles(a, architecture.files.map((f) => f.path))) add(finding({ gate: 1, code: "missing_file", file, message: `${file} is missing or empty. ${architecture.files.find((f) => f.path === file)!.purpose}` }));
    const files = this.runFiles(a);
    const python = Object.keys(files).filter((f) => f.endsWith(".py") && !isTestFile(f));
    report.analysis = await this.analyse(a, python);
    report.findings.push(...this.pythonFindings(report.analysis));
    for (const f of [...staticFindings(a.root, files), ...fetchFindings(this.shared(a), files)]) add(f);
    report.syntaxErrors = report.findings.filter((f) => f.gate === 2).length;

    const readme = files["README.md"] ?? "";
    for (const r of reqs.filter((x) => /DOCUMENTA/i.test(x.description))) {
      if (/python3 app\.py/.test(readme) && /8080/.test(readme)) report.requirements[r.id] = { status: "passed", evidence: "static check: README says how to start it and where to open it" };
      else add(finding({ gate: 6, code: "readme", file: "README.md", message: "README.md must say how to start the application (python3 app.py) and the address http://127.0.0.1:8080.", requirementIds: [r.id] }));
    }

    // A module that is used and never imported fails on the first request: no need to start the server to know.
    if (!report.syntaxErrors && files["app.py"] !== undefined && !report.findings.some((f) => f.code === "missing_import")) await this.exercise(a, ids, report, python);
    for (const f of report.findings) for (const id of f.requirementIds) if (report.requirements[id]) report.requirements[id] = { status: "failed", evidence: short(f.message, 300) };
    report.findings.sort((x, y) => x.gate - y.gate);
    return report;
  }

  private async exercise(a: Active, ids: { taskId: string | null; attemptId: string | null }, report: Report, python: string[]) {
    const qa = agentByRole("qa");
    const architecture = a.state.architecture!;
    if (!(await this.authorize(a, qa, "process.python", ids.taskId, "Start the generated server without network access", "Test the web application"))) throw new Stop("blocked", "permission_denied", `${qa.displayName} needs process.python and it was denied.`);
    const inApp = <T>(run: (app: Awaited<ReturnType<typeof startWebApp>>) => Promise<T>) => this.inApp(a, run);
    const crashed = (e: unknown) => {
      if (e instanceof Stop) throw e;
      a.controller.signal.throwIfAborted();
      const message = e instanceof Error ? e.message : String(e);
      const file = [...message.matchAll(/File "([^"]+)"/g)].map((m) => python.find((f) => m[1].endsWith(`/${f}`))).filter(Boolean).at(-1) ?? "app.py";
      return finding({ gate: 4, code: "server_does_not_start", file, message: `The application does not start:\n${short(message.split("\n").slice(-8).join("\n"), 700)}` });
    };
    try {
      const found = await inApp((app) => serverFindings(app, architecture, python));
      report.findings.push(...found);
      this.emit("tool.completed", a.runId, { tool: "web_server", target: "app.py", output: `${found.length} problem(s)` }, { ...ids, agentId: qa.id });
    } catch (e) {
      report.findings.push(crashed(e));
      return;
    }
    const broken = report.findings.length > 0;
    for (const r of a.contract.requirements.filter((x) => !/DOCUMENTA/i.test(x.description))) {
      if (!needsApiTest(r.description)) {
        if (!broken) report.requirements[r.id] = { status: "passed", evidence: "static checks and server start only" };
        continue;
      }
      const test = await this.apiTest(a, qa, r);
      if (!test) continue;
      let failure = await inApp((app) => runApiTest(app, test, python, architecture.api)).catch((e: unknown) => crashed(e));
      if (failure && !("gate" in failure) && !/Traceback|-> 5\d\d|got 5\d\d/.test(failure.message)) {
        const next = await this.auditApiTest(a, qa, r, test, failure.message);
        if (next === "unresolved") {
          report.requirements[r.id] = { status: "unresolved", evidence: short(`unresolved: ${failure.message}`, 300) };
          continue;
        }
        if (next) failure = await inApp((app) => runApiTest(app, next, python, architecture.api)).catch((e: unknown) => crashed(e));
      }
      if (failure) {
        report.testsFailed++;
        report.findings.push(finding({ gate: 5, code: `api_${r.id}`, file: failure.file, message: `${r.description}\n${failure.message}`, requirementIds: [r.id] }));
      } else {
        report.testsPassed++;
        report.requirements[r.id] = { status: "passed", evidence: `${test.steps.length} HTTP requests behaved as expected` };
      }
    }
    a.evidence = { exitCode: 0, timedOut: false, testsRun: report.testsPassed + report.testsFailed, passed: report.testsPassed, failed: report.testsFailed, errors: 0, skipped: 0, problems: [] };
  }

  private pythonFindings(analysis: Record<string, FileAnalysis>): Finding[] {
    const out: Finding[] = [];
    for (const [file, info] of Object.entries(analysis)) {
      if (info.error) out.push(finding({ gate: 2, code: "syntax", file, line: info.error.line, message: `line ${info.error.line}: ${info.error.msg}` }));
      else {
        for (const fn of info.functions.filter((f) => f.stub)) out.push(finding({ gate: 3, code: "stub", file, line: fn.start, symbol: fn.name, message: `${fn.name}() has no implementation.` }));
        for (const name of info.external) out.push(finding({ gate: 3, code: "external_import", file, message: `It imports "${name}", which is not in the standard library.` }));
        if (info.unimported?.length) out.push(finding({ gate: 3, code: "missing_import", file, message: `It uses ${info.unimported.join(", ")} without importing ${info.unimported.length > 1 ? "them" : "it"}. Add: ${info.unimported.map((m) => `import ${m}`).join("; ")}` }));
      }
    }
    return out;
  }

  /** Runs the application of a throwaway copy. A refusal that is the environment's fault ends the run: nobody is asked to fix it. */
  private inApp<T>(a: Active, run: (app: Awaited<ReturnType<typeof startWebApp>>) => Promise<T>): Promise<T> {
    const environment = (output: string) => {
      const problem = environmentProblem(output);
      if (problem) throw new Stop("blocked", "environment_error", `ENVIRONMENT_ERROR: ${problem}`);
    };
    return this.inCopy(a, async () => {
      const app = await startWebApp(a.execRoot!, join(a.execRoot!, "app.py"), { timeoutMs: 120_000, signal: a.controller.signal }).catch((e: unknown) => {
        environment(e instanceof Error ? e.message : String(e));
        throw e;
      });
      try {
        const result = await run(app);
        environment(app.log());
        return result;
      } finally {
        app.close();
      }
    });
  }

  // ---- incremental validation

  /** The checks that already make sense with the files written so far. */
  private async validatePhase(a: Active, phase: Phase): Promise<Report> {
    await this.gate(a);
    const architecture = a.state.architecture!;
    const report: Report = { findings: [], analysis: {}, requirements: Object.fromEntries(a.contract.requirements.map((r) => [r.id, { status: "pending", evidence: null }])), syntaxErrors: 0, testsPassed: 0, testsFailed: 0 };
    const files = this.runFiles(a);
    const python = Object.keys(files).filter((f) => f.endsWith(".py") && !isTestFile(f));
    report.analysis = await this.analyse(a, python);
    if (phase === "database" || phase === "backend") report.findings.push(...this.pythonFindings(report.analysis));
    if (phase === "database" && !report.findings.length) await this.importModules(a, python.filter((f) => f !== "app.py"), report);
    if (phase === "javascript") {
      const relevant = ["syntax", "missing_elements", "external_resource"];
      report.findings.push(...staticFindings(a.root, files).filter((f) => relevant.includes(f.code)), ...fetchFindings(this.shared(a), files));
    }
    const serves = (phase === "backend" && !report.findings.length) || (phase === "html" && files["app.py"] !== undefined);
    if (serves) await this.startPhaseServer(a, phase, architecture, python, report);
    if (phase === "html") {
      for (const [file, content] of Object.entries(files).filter(([p]) => p.endsWith(".html"))) {
        const missing = file.endsWith("index.html") ? this.shared(a).domIds.filter((id) => !new RegExp(`\\bid\\s*=\\s*["']${id.replace(/[^\w-]/g, "")}["']`).test(content)) : [];
        if (missing.length) report.findings.push(finding({ gate: 3, code: "missing_contract_ids", file, message: `The contract requires elements with these ids: ${missing.join(", ")}.` }));
      }
    }
    report.syntaxErrors = report.findings.filter((f) => f.gate === 2).length;
    report.findings.sort((x, y) => x.gate - y.gate);
    return report;
  }

  private async startPhaseServer(a: Active, phase: Phase, architecture: Architecture, python: string[], report: Report) {
    const qa = agentByRole("qa");
    if (!(await this.authorize(a, qa, "process.python", null, "Start the generated server without network access", "Test the web application"))) throw new Stop("blocked", "permission_denied", `${qa.displayName} needs process.python and it was denied.`);
    try {
      await this.inApp(a, async (app) => {
        if (phase === "backend") {
          const address = addressFinding(app);
          report.findings.push(...(address ? [address] : await probeRoutes(app, architecture, python)));
          return;
        }
        const page = await app.request("GET", "/");
        if (page.status !== 200 || !/<html|<!doctype/i.test(page.body.toString())) report.findings.push(finding({ gate: 5, code: "no_page", file: "app.py", message: `GET / answers ${page.status || "nothing"} instead of the HTML page.\n${app.log().split("\n").slice(-6).join("\n")}` }));
      });
    } catch (e) {
      if (e instanceof Stop) throw e;
      a.controller.signal.throwIfAborted();
      report.findings.push(finding({ gate: 4, code: "server_does_not_start", file: "app.py", message: `The application does not start:\n${short((e instanceof Error ? e.message : String(e)).split("\n").slice(-8).join("\n"), 700)}` }));
    }
  }

  private async importModules(a: Active, modules: string[], report: Report) {
    for (const file of modules.filter((f) => /^\w+\.py$/.test(f))) {
      const r = await this.inCopy(a, () => this.deps.sandbox.python({ cwd: a.execRoot!, readOnly: [a.execRoot!], writable: [a.execRoot!], args: ["-c", `import sys; sys.path.insert(0, "."); import ${file.slice(0, -3)}`], timeoutMs: a.limits.maxCommandMs, signal: a.controller.signal }));
      if (r.unavailable) throw new IsolationError(r.unavailable);
      const environment = environmentProblem(r.stderr);
      if (environment) throw new Stop("blocked", "environment_error", `ENVIRONMENT_ERROR: ${environment}`);
      if (r.exitCode !== 0) report.findings.push(finding({ gate: 4, code: "import_fails", file, message: `Importing it fails:\n${short(r.stderr.trim().split("\n").slice(-6).join("\n"), 600)}` }));
    }
  }

  /** A part is validated, and fixed, before anything is built on it. */
  private async phase(a: Active, path: string | undefined) {
    const name = path ? phaseOf(path) : null;
    if (!name) return;
    const check = () => this.validatePhase(a, name);
    this.store.setRunStatus(a.runId, "validating");
    let report = await check();
    while (report.findings.length) {
      this.emit("phase.failed", a.runId, { detail: short(`${name}: ${report.findings[0].file}: ${report.findings[0].message}`, 300), problems: report.findings.length }, { agentId: "mate-qa" });
      report = await this.correct(a, report, report.findings[0], check, name);
    }
    // The lowest score: a partial project must never be preferred over one that was validated whole.
    this.store.saveCheckpoint(a.runId, `phase ${name}`, [-1e9, 0, 0, 0], this.runFiles(a));
    this.saveState(a);
    this.emit("phase.passed", a.runId, { detail: name }, { agentId: "mate-orchestrator" });
    this.store.setRunStatus(a.runId, "running");
  }

  /** Null keeps the failure for the developer; a new sequence replaces one the request does not support. */
  private async auditApiTest(a: Active, qa: AgentProfile, r: Requirement, test: ApiTest, failure: string): Promise<ApiTest | "unresolved" | null> {
    const key = sha256(`${r.id}|${JSON.stringify(test)}`).slice(0, 16);
    if (!(key in a.state.verdicts)) a.state.verdicts[key] = await this.consult(a, qa.displayName, r, JSON.stringify(test.steps), "HTTP requests written by QA from the design, without seeing the code", short(failure, 900));
    const verdict = a.state.verdicts[key];
    const rule = ruling(verdict);
    if (rule === "code") return null;
    const n = a.contract.requirements.indexOf(r) + 1;
    this.emit("expectation.rejected", a.runId, { detail: short(`${r.id}: ${failure.split("\n").slice(0, 2).join(" ")}`, 300), requirement: r.id, outcome: rule }, { agentId: "mate-orchestrator" });
    if (rule === "unresolved" || a.state.rewritten.includes(n)) return "unresolved";
    a.state.rewritten.push(n);
    delete a.state.apiTests![r.id];
    const next = await this.apiTest(a, qa, r, `A previous test was wrong: ${verdict!.evidence}\n${JSON.stringify(test.steps)}`);
    // Coverage never shrinks.
    if (!next || next.steps.length < test.steps.length || JSON.stringify(next) === JSON.stringify(test)) {
      a.state.apiTests![r.id] = test;
      return "unresolved";
    }
    this.emit("test.regenerated", a.runId, { detail: `${r.id}: HTTP sequence rewritten`, requirement: r.id, reason: short(verdict!.evidence, 200), original: JSON.stringify(test.steps), replacement: JSON.stringify(next.steps), by: qa.id }, { agentId: "mate-orchestrator" });
    return next;
  }

  /** Written once per requirement, from the design and the request, never from the code. */
  private async apiTest(a: Active, qa: AgentProfile, r: Requirement, correction = ""): Promise<ApiTest | null> {
    const cached = (a.state.apiTests ??= {})[r.id];
    if (cached) return cached;
    try {
      const test = await this.ask<ApiTest>(a, qa, null, { system: QA_API_PROMPT, required: [describeArchitecture(a.state.architecture!), `Feature to test:\n${r.acceptanceCriteria.join("\n")}`, ...(correction ? [correction] : [])] }, apiTestSchema, (text) => parseApiTest(text, a.state.architecture!));
      a.state.apiTests[r.id] = test;
      this.saveState(a);
      return test;
    } catch (e) {
      if (!(e instanceof Stop && e.reason === "invalid_model_responses")) throw e;
      a.invalid = 0;
      return null; // stays unproven, so the run cannot be called complete
    }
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
    if (this.route(a, developer).provider.execute) {
      const written = await this.work(a, developer, task.id, { system: developer.systemPrompt, required }, task.expectedFiles);
      return { status: "action_required", summary: `Wrote ${[...written.keys()].join(", ")}`, actions: [...written].map(([path, content]) => ({ tool: "write_file", arguments: { path, content } })) };
    }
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

  /**
   * An agent runtime edits files itself, in a copy of the project. Only the files assigned to it are taken back, and
   * they reach the project through the same tools, permissions and checks as any other change.
   */
  private async work(a: Active, agent: AgentProfile, taskId: string, parts: ContextParts, assigned: string[]): Promise<Map<string, string>> {
    const stage = mkdtempSync(join(tmpdir(), "mate-stage-"));
    try {
      const existing = this.safeFiles(a).filter((f) => !isProtected(f));
      if (existing.length && (await this.authorize(a, agent, "filesystem.read", taskId, `read ${existing.length} files`, "Let the agent runtime work on the project"))) {
        for (const file of existing) writeFileIn(stage, file, readFileIn(a.root, file));
      }
      const hashes = () => new Map(listFiles(stage).map((f) => [f, sha256(readFileIn(stage, f))]));
      const before = hashes();
      const allowed = (f: string) => !isProtected(f) && (!assigned.length || assigned.includes(f));
      const system = `${parts.system}\n\nFile mode. This replaces every rule above about the format of the answer: you work directly on the files of the current folder with your file tools. Create or edit ONLY ${assigned.length ? assigned.join(", ") : "the files the task needs"}. Do not write tests. Finish with a short summary.`;
      return await this.ask<Map<string, string>>(a, agent, taskId, { system, required: parts.required }, undefined, () => {
        const after = hashes();
        const changed = [...after].filter(([f, hash]) => before.get(f) !== hash).map(([f]) => f);
        for (const file of changed.filter((f) => !allowed(f))) {
          this.emit("execution.permission_required", a.runId, { providerId: this.route(a, agent).id, detail: "change discarded: the file is not assigned to this agent", target: file }, { taskId, agentId: agent.id });
        }
        const absent = this.missingFiles(a, assigned).filter((f) => !changed.includes(f));
        if (absent.length) return { ok: false, error: `you did not write ${absent.join(", ")}` };
        const taken = new Map(changed.filter(allowed).map((f) => [f, readFileIn(stage, f)]));
        for (const file of taken.keys()) this.emit("execution.file_changed", a.runId, { providerId: this.route(a, agent).id, target: file }, { taskId, agentId: agent.id });
        return { ok: true, value: taken };
      }, 0, { cwd: stage });
    } finally {
      rmSync(stage, { recursive: true, force: true });
    }
  }

  private async askFile(a: Active, developer: AgentProfile, taskId: string, path: string, parts: ContextParts, warmth: number): Promise<string> {
    if (this.route(a, developer).provider.execute) {
      const written = await this.work(a, developer, taskId, parts, [path]);
      // An untouched file is a correction that changed nothing: the engine already knows how to treat that.
      return written.get(path) ?? readFileIn(a.root, path);
    }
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

  /** A fresh copy of the project for code to run in: it may write its data there and nowhere else. */
  private async inCopy<T>(a: Active, run: () => Promise<T>): Promise<T> {
    const copy = mkdtempSync(join(tmpdir(), "mate-run-"));
    try {
      cpSync(a.root, copy, { recursive: true, filter: (source) => !/(^|\/)(\.git|__pycache__)$/.test(source) });
      writeFileSync(join(copy, SCRATCH_MARKER), ""); // lets the tests reset files between cases, only here
      a.execRoot = copy;
      return await run();
    } finally {
      a.execRoot = null;
      rmSync(copy, { recursive: true, force: true });
    }
  }

  /** Every gate, from scratch. Only this decides whether the requirements are met. */
  private async validate(a: Active, ids: { taskId: string | null; attemptId: string | null }): Promise<Report> {
    await this.gate(a);
    if (a.web) return this.validateWeb(a, ids);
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
      await this.inCopy(a, () => this.validateBehaviour(a, ids, report));
      await this.inCopy(a, () => this.validateProgram(a, ids, report, entryPoint(report.analysis, named), sources));
    }
    for (const f of report.findings) for (const id of f.requirementIds) if (report.requirements[id]) report.requirements[id] = { status: "failed", evidence: short(f.message, 300) };
    report.findings.sort((x, y) => x.gate - y.gate);
    return report;
  }

  private caseKey(c: QaCase): string {
    return sha256(`${c.criterion}|${c.call}|${c.expected}|${c.raises}`).slice(0, 16);
  }

  /** Read-only opinion on who is wrong. It is asked once per case; the engine decides what to do with it. */
  private async consult(a: Active, subject: string, requirement: Requirement, expectation: string, source: string, observed: string): Promise<Verdict | null> {
    const validator = agentByRole("validator");
    let verdict: Verdict | null = null;
    try {
      verdict = await this.ask<Verdict>(a, validator, null, {
        system: validator.systemPrompt,
        required: [`Original request:\n${a.requirement}`, `Requirement ${requirement.id}: ${requirement.description}`, `${subject} expects:\n${expectation}`, `Source of that expectation: ${source}`, `What actually happened:\n${observed}`],
      }, verdictSchema, (text) => parseJson<Verdict>(text, verdictSchema));
    } catch (e) {
      if (!(e instanceof Stop && e.reason === "invalid_model_responses")) throw e;
      a.invalid = 0;
    }
    this.emit("validator.verdict", a.runId, { detail: verdict ? `${verdict.classification} (${verdict.confidence}) ${short(verdict.evidence, 160)}` : "no usable answer", requirement: requirement.id, expectation: short(expectation, 200), ruling: ruling(verdict) }, { agentId: validator.id });
    return verdict;
  }

  /**
   * A failing comparison is only sent to the developer when the expected value deserves it. A wrong one is rewritten
   * (never removed), and one that nothing supports leaves its requirement unresolved.
   */
  private async auditExpectations(a: Active, qa: AgentProfile, reqs: Requirement[], report: Report, ids: { taskId: string | null; attemptId: string | null }, testFile: string, evidence: TestEvidence, unresolved: Map<number, string>): Promise<TestEvidence> {
    let changed = false;
    // A computable value that is wrong is wrong even when the test passes: code and test can share the mistake.
    for (const [index, c] of a.state.cases.entries()) {
      const r = reqs[c.criterion - 1];
      if (!r || gracefulOnly(r) || c.raises) continue;
      const judged = assess(c, r.description, a.requirement);
      if (judged.source !== "computation" || judged.verdict !== "wrong") continue;
      const next = { ...c, expected: judged.value! };
      a.state.cases[index] = next;
      changed = true;
      this.emit("expectation.rejected", a.runId, { detail: short(`${c.call} == ${c.expected}: ${judged.reason}`, 300), requirement: r.id, source: judged.source, outcome: "test" }, { agentId: "mate-orchestrator" });
      this.emit("test.regenerated", a.runId, { detail: short(`${c.call}: ${c.expected} -> ${next.expected}`, 300), requirement: r.id, reason: short(judged.reason, 200), original: JSON.stringify(c), replacement: JSON.stringify(next), by: "computation" }, { agentId: "mate-orchestrator" });
    }
    for (const problem of changed ? [] : evidence.problems) {
      const n = Number(/test_c(\d+)_/.exec(problem.test)?.[1] ?? 0);
      const index = a.state.cases.findIndex((c) => c.criterion === n);
      const observed = observedValue(problem.detail);
      const r = reqs[n - 1];
      if (index < 0 || observed === null || !r || gracefulOnly(r)) continue; // crashes are the program's
      const c = a.state.cases[index];
      const judged = assess(c, r.description, a.requirement);
      if (judged.verdict === "correct") continue;
      let rule: "test" | "code" | "unresolved" = "test";
      let reason = judged.reason;
      if (judged.verdict === "unverified") {
        const key = this.caseKey(c);
        if (!(key in a.state.verdicts)) a.state.verdicts[key] = await this.consult(a, qa.displayName, r, c.raises ? `${c.call} raises ${c.raises}` : `${c.call} == ${c.expected}`, "a test written by QA without seeing the code", `It returned ${observed}`);
        rule = ruling(a.state.verdicts[key]);
        reason = a.state.verdicts[key]?.evidence ?? reason;
      }
      if (rule === "code") continue;
      this.emit("expectation.rejected", a.runId, { detail: short(`${c.call} == ${c.raises || c.expected}: ${reason}`, 300), requirement: r.id, source: judged.source, observed: short(observed, 100), outcome: rule }, { agentId: "mate-orchestrator" });
      if (rule === "unresolved" || a.state.rewritten.includes(n)) {
        unresolved.set(n, `unresolved: ${c.call} == ${c.raises || c.expected} is not supported (${reason})`);
        continue;
      }
      a.state.rewritten.push(n);
      // A computed result replaces the invented one directly; otherwise QA writes the case again.
      const next = judged.value !== null ? { ...c, expected: judged.value, raises: "" } : await this.rewriteCase(a, qa, c, r, reason, observed);
      if (!next) {
        unresolved.set(n, `unresolved: no supportable expectation for ${c.call} (${reason})`);
        continue;
      }
      a.state.cases[index] = next;
      changed = true;
      this.emit("test.regenerated", a.runId, { detail: short(`${c.call}: ${c.raises || c.expected} -> ${next.call}: ${next.raises || next.expected}`, 300), requirement: r.id, reason: short(reason, 200), original: JSON.stringify(c), replacement: JSON.stringify(next), by: judged.value !== null ? "computation" : qa.id }, { agentId: "mate-orchestrator" });
    }
    if (!changed) return evidence;
    const names = Object.keys(report.analysis).filter((f) => /^(src\/)?[^/]+\.py$/.test(f)).map((f) => f.replace(/^src\//, "").slice(0, -3));
    const source = assembleTests({ tests: a.state.cases }, names, new Set(reqs.flatMap((r, i) => (gracefulOnly(r) ? [i + 1] : []))));
    writeFileSync(testFile, source, { mode: 0o600 });
    a.state.qaSha = sha256(source);
    this.saveState(a);
    const again = await this.runTests(a, qa, ids);
    // A rewritten case that still fails is judged once more, and can only end as a defect or as unresolved.
    return this.auditExpectations(a, qa, reqs, report, ids, testFile, again, unresolved);
  }

  private async rewriteCase(a: Active, qa: AgentProfile, old: QaCase, r: Requirement, reason: string, observed: string): Promise<QaCase | null> {
    try {
      const reply = await this.ask<QaTests>(a, qa, null, {
        system: qa.systemPrompt,
        required: [`Requirement:\n${a.requirement}`, `Write one test for this criterion:\n1. ${r.description}`, `Your previous case was rejected: ${old.call} == ${old.raises || old.expected}\n${reason}`, `Call the same code: ${old.call}`],
      }, qaTestsFormat(1), (text) => parseQaTests(text, 1));
      const next = { ...reply.tests[0], criterion: old.criterion };
      const callee = old.call.slice(0, old.call.indexOf("("));
      const repeated = next.expected.trim() === old.expected.trim() && next.raises === old.raises;
      // Copying what the program printed would approve anything: that needs support of its own.
      const copied = !next.raises && next.expected.replace(/["']/g, "") === observed.replace(/["']/g, "") && assess(next, r.description, a.requirement).verdict !== "correct";
      if (!next.call.startsWith(callee) || repeated || copied || ineffective(next.call) || /[\n\r;#]/.test(next.call + next.expected + next.raises) || (!next.raises && !next.expected.trim())) return null;
      return next;
    } catch (e) {
      if (!(e instanceof Stop && e.reason === "invalid_model_responses")) throw e;
      a.invalid = 0;
      return null;
    }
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
    const unresolved = new Map<number, string>();
    evidence = await this.auditExpectations(a, qa, reqs, report, ids, testFile, evidence, unresolved);
    a.evidence = evidence;
    report.testsPassed = evidence.passed;
    report.testsFailed = evidence.failed + evidence.errors;
    const ran = evidence.exitCode === 0 && !evidence.timedOut && evidence.testsRun > 0;
    const code = readFileSync(testFile, "utf8");
    a.state.verified = [];
    const mark0 = (id: string, why: string) => (report.requirements[id] = { status: "unresolved", evidence: short(why, 300) });
    reqs.forEach((r, i) => {
      const doubt = unresolved.get(i + 1);
      if (doubt) return void mark0(r.id, doubt);
      const problem = evidence.problems.find((p) => !ran || new RegExp(`test_c${i + 1}_`).test(p.test));
      if (ran && !problem) {
        report.requirements[r.id] = { status: "passed", evidence: `test c${i + 1} passed` };
        const equal = new RegExp(`def test_c${i + 1}_\\d+\\(self\\):\\n\\s+self\\.assertEqual\\((\\w+\\([^()]*\\)), (.+)\\)`).exec(code);
        if (equal) a.state.verified.push({ call: equal[1], expected: equal[2] });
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
    const examples = reqs.filter((r) => r.category === "command");
    if (examples.length) await this.validateCommands(a, ids, report, examples);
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
    const placeholder = commands.find((c) => c.file !== program && TEMPLATE_SOURCES.has(readFileSync(join(a.root, c.file), "utf8")));
    if (entry && placeholder) return readmeFinding("wrong_program", `README.md runs ${placeholder.file}, which is only the template placeholder. The program is ${program}: use python3 ${program}.`);
    const example = commands.find((c) => c.args.some((x) => !x.startsWith("-"))) ?? null;
    if (!example) return readmeFinding("no_command", `README.md needs a command that runs ${program} with example values, such as: python3 ${program} <real arguments>.`);
    if (cli.length && !entry) return;

    const runs = [example, ...commands.filter((c) => c !== example)].slice(0, 3);
    for (const [i, command] of runs.entries()) {
      const line = `python3 ${command.file} ${command.args.join(" ")}`.trim();
      const r = await this.tool(a, qa, "run_python", { path: command.file, args: command.args }, ids, `Run the documented command: ${line}`);
      if (r.denied) throw new Stop("blocked", "permission_denied", `${qa.displayName} needs ${r.denied} and it was denied.`);
      const execution = { exitCode: r.exitCode, stdout: r.output, stderr: r.error && r.error !== "timed out" ? r.error : "", timedOut: r.error === "timed out" };
      const problem = executionProblem(execution, verifiedResult(command.args, a.state.verified));
      if (!problem) continue;
      // Wrong arguments are a documentation mistake; anything else is the program's.
      if (/^usage:/m.test(execution.stderr) && !/Traceback/.test(execution.stderr)) readmeFinding("bad_command", `The documented command \`${line}\` is rejected by the program: ${short(execution.stderr.trim(), 300)}`);
      else add(finding({ gate: 5, code: "command_failed", file: command.file, message: `Running \`${line}\`, ${short(problem, 500)}`, requirementIds: (cli.length ? cli : docs).map((x) => x.id) }));
      return;
    }
    const evidence = `\`python3 ${example.file} ${example.args.join(" ")}\` ran successfully`;
    for (const r of [...cli, ...docs]) report.requirements[r.id] = { status: "passed", evidence };
  }

  /** The commands of the request itself, run one after another in the same copy, so data carries over. */
  private async validateCommands(a: Active, ids: { taskId: string | null; attemptId: string | null }, report: Report, reqs: Requirement[]) {
    const qa = agentByRole("qa");
    for (const r of reqs) {
      for (const command of documentedCommands(r.description)) {
        if (this.missingFiles(a, [command.file]).length) continue; // gate 1 already says so
        const line = `python3 ${command.file} ${command.args.join(" ")}`.trim();
        const result = await this.tool(a, qa, "run_python", { path: command.file, args: command.args }, ids, `Run the requested command: ${line}`);
        if (result.denied) throw new Stop("blocked", "permission_denied", `${qa.displayName} needs ${result.denied} and it was denied.`);
        const failed = !result.success || /Traceback \(most recent call last\)/.test(result.error ?? "");
        if (!failed) {
          report.requirements[r.id] = { status: "passed", evidence: `\`${line}\` exited with code 0` };
          continue;
        }
        report.findings.push(finding({ gate: 5, code: `command_${r.id}`, file: command.file, message: `Running \`${line}\` fails: ${short((result.error ?? result.output).trim().split("\n").slice(-4).join("\n"), 500)}\nIt is required: ${r.description}`, requirementIds: [r.id] }));
      }
    }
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
      a.state.cases = parsed.value.tests;
      a.state.rewritten = [];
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
    a.state.testsPassed = report.testsPassed;
    a.state.testsFailed = report.testsFailed;
    a.state.lastError = report.findings[0] ? short(`${report.findings[0].file}: ${report.findings[0].message.split("\n")[0]}`, 200) : null;
    this.checkpoint(a, report);
    this.saveState(a, report);
    const passed = Object.values(report.requirements).filter((r) => r.status === "passed").length;
    const detail = `${passed}/${a.contract.requirements.length} requirements`;
    if (!report.findings.length) this.emit("qa.passed", a.runId, { detail, tests: report.testsPassed }, { agentId: "mate-qa" });
    else this.emit("failure.classified", a.runId, { detail: classifyFinding(report.findings[0]), file: report.findings[0].file, gate: report.findings[0].gate }, { agentId: "mate-orchestrator" });
    if (report.findings.length) this.emit("qa.failed", a.runId, { detail: short(`gate ${report.findings[0].gate} ${report.findings[0].file}: ${report.findings[0].message}`, 300), requirements: detail, problems: report.findings.length }, { agentId: "mate-qa" });
  }

  private runFiles(a: Active): Record<string, string> {
    return Object.fromEntries(this.safeFiles(a).filter((f) => !isProtected(f) && statSync(join(a.root, f)).size <= 200_000).map((f) => [f, readFileSync(join(a.root, f), "utf8")]));
  }

  private best(a: Active) {
    return this.store.checkpoints(a.runId).reduce<ReturnType<Store["checkpoints"]>[number] | null>((top, c) => (!top || compare(c.score, top.score) >= 0 ? c : top), null);
  }

  /** Saved whenever the project is at least as good as ever and has changed. Works without Git. */
  private checkpoint(a: Active, report: Report) {
    const best = this.best(a);
    const files = this.runFiles(a);
    const mine = score(report);
    if (best && (compare(mine, best.score) < 0 || (compare(mine, best.score) === 0 && JSON.stringify(files) === JSON.stringify(best.files)))) return;
    const passed = Object.values(report.requirements).filter((r) => r.status === "passed").length;
    const reason = `${passed}/${a.contract.requirements.length} requirements, ${report.testsPassed} tests`;
    this.store.saveCheckpoint(a.runId, reason, mine, files);
    a.state.lastCheckpoint = reason;
    this.emit("checkpoint.saved", a.runId, { detail: reason }, { agentId: "mate-orchestrator" });
  }

  /** Puts changed files back to the best known version. Nothing is deleted and foreign changes stop the run. */
  private async restoreBest(a: Active, developer: AgentProfile, ids: { taskId: string; attemptId: string }): Promise<boolean> {
    const best = this.best(a);
    if (!best) return false;
    const changed = Object.entries(best.files).filter(([file, content]) => this.hashOf(a, file) !== sha256(content));
    for (const [file, content] of changed) await this.act(a, developer, "write_file", { path: file, content }, ids, `Restore ${file} from the best checkpoint`);
    if (changed.length) this.emit("checkpoint.restored", a.runId, { detail: best.reason, files: changed.map(([f]) => f) }, { agentId: "mate-orchestrator" });
    return changed.length > 0;
  }

  /** The orchestrator's decision, from what has already happened to this problem. No model takes part. */
  private nextStep(a: Active, problem: Finding): { strategy: number; debug: boolean; reason: string; history: string[] } {
    const past = this.store.recall(a.wsId, fingerprint(problem));
    const failed = past.filter((m) => !m.resolved);
    const strategy = Math.min(a.state.stuck[fingerprint(problem)]?.n ?? 0, STRATEGIES.length - 1);
    const regressed = failed.some((m) => /worse/.test(m.outcome));
    const recurring = past.length > failed.length; // solved once and back again
    const debug = failed.length > 0 || recurring;
    const reason = regressed ? "a correction made things worse" : recurring ? "a solved problem came back" : failed.length > 1 ? "the same failure repeated" : failed.length ? "the developer could not solve it" : "first correction";
    return { strategy, debug, reason, history: failed.map((m) => `${m.strategy} ${m.outcome}`) };
  }

  /** Looks for the cause and says what to try. It changes nothing and approves nothing. */
  private async diagnose(a: Active, problem: Finding, history: string[]): Promise<Diagnosis | null> {
    const debug = agentByRole("debugger");
    const files: { path: string; content: string }[] = [];
    for (const path of [...new Set([problem.file, ...(problem.relatedFiles ?? [])])].filter((f) => this.safeFiles(a).includes(f)).slice(0, 3)) {
      const content = await this.read(a, debug, path, { taskId: null, attemptId: null }, "Analyse the failing code");
      if (content !== null) files.push({ path, content });
    }
    try {
      return await this.ask<Diagnosis>(a, debug, null, {
      system: debug.systemPrompt,
      required: [`Requirement:\n${a.requirement}`, `Error in ${problem.file}:\n${problem.message}`, `Already tried without success:\n${history.join("\n") || "(nothing yet)"}`],
      files,
      }, diagnosisSchema, (text) => parseJson<Diagnosis>(text, diagnosisSchema));
    } catch (e) {
      // Advice is optional: a debugger that cannot answer does not end the run.
      if (!(e instanceof Stop && e.reason === "invalid_model_responses")) throw e;
      a.invalid = 0;
      return null;
    }
  }

  /** Validate, correct one problem, validate again, until everything passes or nothing improves. */
  private async converge(a: Active) {
    this.store.setRunStatus(a.runId, "validating");
    let report = await this.validate(a, { taskId: null, attemptId: null });
    this.announce(a, report);
    a.state.best ??= score(report);
    a.state.progressAt = this.activeMs(a);
    for (;;) {
      let next: Finding | undefined = report.findings[0];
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
    const doubtful = unmet.filter((r) => final.requirements[r.id].status === "unresolved");
    if (!final.findings.length && doubtful.length) throw new Stop("failed", "unresolved_expectation", `Not proven and not disproven: ${doubtful.map((r) => `${r.id} (${final.requirements[r.id].evidence})`).join("; ")}`);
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

  private correctiveTask(a: Active, problem: Finding, files: string[] = [problem.file]): TaskRow {
    const key = `fix-${sha256(`${problem.code}|${files.join("|")}`).slice(0, 10)}`;
    const found = () => this.store.tasks(a.runId).find((t) => t.key === key);
    if (!found()) {
      const reqs = a.contract.requirements.filter((r) => problem.requirementIds.includes(r.id));
      this.store.addTasks(a.runId, [{ key, title: short(`Fix ${reqs.map((r) => r.id).join(", ") || problem.code}: ${files.join(", ")}`, 120), description: problem.message, dependsOn: [], acceptanceCriteria: reqs.length ? reqs.map((r) => r.description) : [problem.message], expectedFiles: files }]);
      this.emit("task.created", a.runId, { title: found()!.title, files, dependsOn: [] }, { taskId: found()!.id, agentId: "mate-orchestrator" });
    }
    return found()!;
  }

  private async correct(a: Active, before: Report, problem: Finding, check?: () => Promise<Report>, phase: Phase | null = null): Promise<Report> {
    const print = fingerprint(problem);
    const stuck = (a.state.stuck[print] ??= { n: 0, history: [] });
    const stalled = a.state.stalled ?? 0;
    a.state.progressAt ??= this.activeMs(a);
    const idle = this.activeMs(a) - a.state.progressAt;
    const stop = (status: "failed" | "blocked", reason: string, detail: string): never => {
      a.taskId = this.correctiveTask(a, problem).id;
      throw new Stop(status, reason, `${detail}\n${problem.file}: ${problem.message}`);
    };
    if (stuck.n >= a.limits.maxAttemptsPerTask) {
      if (problem.code === "no_code") stop("failed", "no_tests_executed", `No code after ${stuck.n} corrections.`);
      stop("blocked", "blocked_no_progress", `The same problem remains after ${stuck.n} corrections.`);
    }
    if (stalled >= a.limits.maxStalledCorrections) stop("blocked", "blocked_no_progress", `The last ${stalled} corrections improved nothing.`);
    // Three failed corrections at least: one slow inference that is producing something is not a stall.
    if (stalled >= 3 && idle >= a.limits.maxNoProgressMs) stop("blocked", "blocked_no_progress", `${Math.round(idle / 60_000)} minutes without a functional improvement.`);
    if (a.state.corrections >= a.limits.maxCorrections) stop("failed", "retries_exhausted", `${a.state.corrections} corrections used.`);
    a.state.corrections++;
    this.store.setRunStatus(a.runId, "running");

    const decision = this.nextStep(a, problem);
    const strategy = decision.strategy;
    a.state.strategy = STRATEGIES[strategy];
    const exists = (file: string) => this.safeFiles(a).includes(file);
    const ownerOf = (file: string) => a.state.architecture?.files.find((f) => f.path === file);
    const developerOf = (file: string) => (ownerOf(file) ? this.specialist(ownerOf(file)!.owner) : this.withSpecialists(a, agentByRole("developer")));
    const diagnosis = decision.debug ? await this.diagnose(a, problem, decision.history) : null;

    // Where the error shows is not necessarily what has to change.
    const known = new Set([...(a.state.architecture?.files.map((f) => f.path) ?? []), ...this.safeFiles(a).filter((f) => !isProtected(f))]);
    const suggested = diagnosis?.rootCauseFile?.trim().replace(/^\.\//, "");
    const rootCause = suggested && known.has(suggested) ? suggested : problem.file;
    const related = [...new Set([rootCause, problem.detectedIn ?? problem.file, problem.file, ...(problem.relatedFiles ?? [])])].filter((f) => f === rootCause || known.has(f));
    // From the third time on, every related file is corrected together.
    const targets = stuck.n >= 2 ? related : [rootCause];
    const [classification, suggestedAction] = routeKind(problem, rootCause);
    this.emit("diagnosis.routed", a.runId, { detectedIn: problem.detectedIn ?? problem.file, rootCauseFile: rootCause, relatedFiles: related, targets, assignedAgent: developerOf(rootCause).id, classification, suggestedAction, evidence: short(problem.message, 300) }, { agentId: "mate-orchestrator" });
    if (problem.code === "missing_elements" && rootCause.endsWith(".html") && a.state.shared) {
      // The page has to offer ids the contract did not list: a new version, carried by the task below.
      const added = (/ids: (.*)\.$/.exec(problem.message)?.[1] ?? "").split(", ").filter((id) => id && !a.state.shared!.domIds.includes(id));
      if (added.length) {
        a.state.shared = { ...a.state.shared, version: a.state.shared.version + 1, domIds: [...a.state.shared.domIds, ...added] };
        this.shareContract(a, related);
      }
    }

    const developer = developerOf(rootCause);
    let task = this.correctiveTask(a, problem, targets);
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
    this.emit("agent.selected", a.runId, { agent: decision.debug ? "mate-debugger" : "mate-developer", strategy: STRATEGIES[strategy], reason: decision.reason, classification: classifyFinding(problem), approvedBefore: Object.entries(before.requirements).filter(([, x]) => x.status === "passed").map(([id]) => id), testsPassedBefore: before.testsPassed, hashBefore: exists(rootCause) ? this.hashOf(a, rootCause) : null }, { ...ids, agentId: "mate-orchestrator" });
    // The last alternative starts from the best version that was ever validated.
    if (strategy === 4 && !phase) await this.restoreBest(a, developer, ids);

    const changes: { file: string; developer: AgentProfile; previous: string | null; candidate: string }[] = [];
    let proposed = "";
    for (const file of targets) {
      const who = developerOf(file);
      const previous = exists(file) ? await this.read(a, who, file, ids, "Read the file to correct") : null;
      const others = targets.filter((f) => f !== file);
      const aimed = { ...problem, file, symbol: file === problem.file ? problem.symbol : null, message: others.length ? `${problem.message}\nThis fix also changes ${others.join(", ")}.` : problem.message };
      const candidate = await this.propose(a, who, task, aimed, before, previous, strategy, decision.history, diagnosis);
      proposed += candidate;
      const seen = (a.state.versions[file] ??= previous === null ? [] : [sha256(previous)]);
      if (!seen.includes(sha256(candidate))) changes.push({ file, developer: who, previous, candidate });
    }

    let outcome: string;
    let after = before;
    if (!changes.length) {
      outcome = "returned a version that was already tried";
    } else {
      for (const c of changes) await this.act(a, c.developer, "write_file", { path: c.file, content: c.candidate }, ids, `Fix ${c.file}`);
      this.store.setTaskStatus(task.id, "awaiting_qa");
      this.store.setRunStatus(a.runId, "validating");
      after = check ? await check() : await this.validate(a, ids);
      const gain = compare(score(after), score(before));
      const passedBefore = Object.values(before.requirements).filter((r) => r.status === "passed").length;
      const passedAfter = Object.values(after.requirements).filter((r) => r.status === "passed").length;
      const fixedIt = !after.findings.some((f) => fingerprint(f) === print);
      const regressed = after.syntaxErrors > before.syntaxErrors || passedAfter < passedBefore || (!fixedIt && after.testsPassed < before.testsPassed);
      if (regressed && changes.every((c) => c.previous !== null)) {
        // Keep the best known version: the worse one is remembered so it is not proposed again.
        this.store.setRunStatus(a.runId, "running");
        if (phase || !(await this.restoreBest(a, developer, ids))) for (const c of changes) await this.act(a, c.developer, "write_file", { path: c.file, content: c.previous! }, ids, `Restore ${c.file}: the correction made things worse`);
        this.store.setRunStatus(a.runId, "validating");
        after = before;
        outcome = "made things worse and was undone";
      } else {
        outcome = fixedIt || gain > 0 ? "" : "did not fix the problem";
      }
    }

    // Only a functional improvement counts: a new best, or a problem solved for the first time.
    const solved = (a.state.solved ??= []);
    const fixedNew = !outcome && !solved.includes(print) && !after.findings.some((f) => fingerprint(f) === print);
    const better = !outcome && !phase && compare(score(after), a.state.best ?? score(before)) > 0;
    if (fixedNew) solved.push(print);
    if (better) a.state.best = score(after);
    const improved = fixedNew || better;
    a.state.stalled = improved ? 0 : stalled + 1;
    if (improved) a.state.progressAt = this.activeMs(a);
    const state = { pending: after.findings.map(fingerprint).sort(), passed: Object.entries(after.requirements).filter(([, x]) => x.status === "passed").map(([id]) => id), tests: after.testsPassed, files: Object.fromEntries(targets.map((f) => [f, exists(f) ? this.hashOf(a, f) : ""])), strategy, agents: [...new Set(targets.map((f) => developerOf(f).id))] };
    this.emit("progress.fingerprint", a.runId, { fingerprint: sha256(JSON.stringify(state)).slice(0, 16), pending: state.pending.length, coverage: state.passed.length, stalled: a.state.stalled, improved }, { agentId: "mate-orchestrator" });

    this.store.remember({
      runId: a.runId, workspaceId: a.wsId, fingerprint: print, category: `gate${problem.gate}:${problem.code}`, context: `${rootCause}${problem.symbol ? ` ${problem.symbol}()` : ""}`,
      agentId: developer.id, strategy: STRATEGIES[strategy], outcome: outcome || "resolved", resolved: !outcome, changeSha: sha256(proposed), attempt: attempt.n,
      requirements: problem.requirementIds, evidence: outcome ? problem.message : `after the change: ${after.findings.length} problem(s), ${after.testsPassed} tests passed`,
    });
    const current = this.store.tasks(a.runId).find((t) => t.id === task.id)!;
    if (outcome) {
      stuck.n++;
      this.store.endAttempt(attempt.id, "failed", { patchHash: sha256(proposed), errorSignature: print, feedback: outcome });
      if (current.status === "running") this.store.setTaskStatus(task.id, "awaiting_qa");
      this.store.setTaskStatus(task.id, "retrying");
    } else {
      this.store.endAttempt(attempt.id, "passed", { patchHash: sha256(proposed), errorSignature: print });
      this.close(a, current);
    }
    a.taskId = null;
    if (phase) this.saveState(a);
    else this.announce(a, after);
    return after;
  }

  /** One focused inference that returns the new content of one file. */
  private async propose(a: Active, developer: AgentProfile, task: TaskRow, problem: Finding, report: Report, previous: string | null, strategy: number, history: string[], diagnosis: Diagnosis | null): Promise<string> {
    const file = problem.file;
    const reqs = a.contract.requirements.filter((r) => problem.requirementIds.includes(r.id));
    const info = report.analysis[file];
    const symbol = info?.functions.find((f) => f.name === problem.symbol) ?? null;
    // An agent runtime edits the file itself, so it is never asked for a single function.
    const byFunction = strategy === 1 && !!symbol && previous !== null && !this.route(a, developer).provider.execute;
    const readme = /\.md$/i.test(file);
    const owned = a.state.architecture?.files.find((f) => f.path === file);
    const system = owned ? WEB_PROMPTS[owned.owner as Owner] : readme ? DEVELOPER_PROMPTS.documentation : byFunction ? DEVELOPER_PROMPTS.function : problem.gate === 2 ? DEVELOPER_PROMPTS.syntax
      : problem.gate === 5 || problem.code === "empty_entry_point" ? DEVELOPER_PROMPTS.cli : previous === null ? DEVELOPER_PROMPTS.implement : DEVELOPER_PROMPTS.functional;
    const required = [
      `Requirement:\n${reqs.length ? reqs.map((r) => `${r.id}: ${r.description}`).join("\n") : a.requirement}`,
      `Problem in ${file}:\n${strategy >= 3 ? problem.message.split("\n").slice(0, 4).join("\n") : problem.message}`,
    ];
    const others = Object.entries(report.analysis).filter(([path]) => path !== file).flatMap(([path, x]) => x.functions.map((f) => `${path}: ${f.signature}`));
    if (others.length) required.push(`Functions in other files:\n${others.slice(0, 12).join("\n")}`);
    if (history.length) required.push(`Earlier attempts, do something different:\n${history.slice(-3).join("\n")}`);
    if (diagnosis) required.push(`A debugger analysed it.\nCause: ${diagnosis.cause}\nDo this: ${diagnosis.instructions}`);
    if (strategy === 3) required.push("Solve only this problem, in the simplest possible way, and leave the rest as it is.");
    if (strategy >= 4) {
      const planner = agentByRole("planner");
      const plan = await this.ask<Plan>(a, planner, task.id, { system: planner.systemPrompt, required: [...required, "Make ONE task whose description says, in concrete steps, a different way to solve it."] }, planSchema(1), (text) => parsePlan(text, 1));
      required.push(`Follow this approach:\n${plan.tasks[0].description}`);
    }
    if (a.state.architecture) required.push(`Shared design:\n${fragment(this.shared(a), (owned?.owner ?? "backend") as Owner)}`);
    const files: ContextParts["files"] = a.web ? await this.webContext(a, developer, file, task.id) : [];
    if (readme && !a.web) {
      const program = entryPoint(report.analysis, this.artifacts(a)) ?? Object.keys(report.analysis)[0];
      if (program) files.push({ path: program, content: (await this.read(a, developer, program, { taskId: task.id, attemptId: null }, "Read the program to document")) ?? "", essential: true });
    }
    // A module rewrite starts clean: showing the broken version again tends to get it back.
    if (readme) required.push(`The program is ${entryPoint(report.analysis, this.artifacts(a)) ?? "the file shown"}: every command in the README runs that file.`);
    if (previous !== null && problem.code !== "readme_template" && (a.web || !(strategy === 2 && problem.gate !== 5 && !readme))) files.unshift({ path: file, content: previous, essential: true });
    required.push(byFunction ? `Write only the function ${symbol.name}.` : `Write the file ${file} now.`);
    const content = await this.askFile(a, developer, task.id, file, { system, required, files }, 0.15 * strategy);
    if (!byFunction) return content;
    // Only the lines of that function are replaced.
    const lines = previous.split("\n");
    const indent = /^\s*/.exec(lines[symbol.start - 1])![0];
    const body = content.trimEnd().split("\n");
    const own = /^\s*/.exec(body[0])![0];
    // Models often answer with the whole file anyway: splicing that in would duplicate the module.
    const outside = body.filter((l) => l.trim() && !l.startsWith(`${own} `) && !l.startsWith(`${own}\t`) && !l.startsWith(`${own})`));
    if (outside.some((l) => !new RegExp(`^${own}(@|(async )?def ${symbol.name}\\b|#)`).test(l))) return content;
    lines.splice(symbol.start - 1, symbol.end - symbol.start + 1, ...body.map((l) => (l.trim() ? indent + l.slice(own.length) : l)));
    return lines.join("\n");
  }

  /** A second opinion once everything deterministic passes. It can ask for a fix with evidence, never waive a check. */
  private async independentReview(a: Active, report: Report): Promise<Finding | null> {
    const reviewer = agentByRole("reviewer");
    const sources = new Map<string, string>();
    for (const path of this.safeFiles(a).filter((f) => (f.endsWith(".py") && !isTestFile(f)) || /^readme\.md$/i.test(f) || (a.web && /\.(html|js)$/.test(f))).slice(0, a.web ? 7 : 5)) {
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
      // Every executed check passes, so the reviewer disagrees with the evidence: the demand has to hold up.
      const invented = inventedTexts(`${change.description} ${rejected.reason}`, a.requirement);
      const verdict = invented.length ? null : await this.consult(a, reviewer.displayName, requirement, change.description, "a code review; all executed checks passed", `${report.requirements[requirement.id].evidence}\nQuoted line: ${quote}`);
      if (invented.length || ruling(verdict) !== "code") {
        this.emit("expectation.rejected", a.runId, { detail: short(`review ${requirement.id}: ${change.description}`, 300), requirement: requirement.id, source: invented.length ? "not in the request" : "validator", outcome: "dismissed" }, { agentId: "mate-orchestrator" });
        continue;
      }
      this.emit("qa.failed", a.runId, { detail: short(`review ${requirement.id}: ${change.description}`, 300) }, { agentId: reviewer.id });
      return finding({ gate: 6, code: `review_${requirement.id}`, file: where, message: `A reviewer says ${requirement.id} is not met: ${change.description}\n${rejected.reason}\nLine: ${quote}`, requirementIds: [requirement.id] });
    }
    // A rejection that points at nothing real cannot be acted on and does not overturn the executed checks.
    this.emit("qa.passed", a.runId, { detail: "review raised no verifiable problem", tests: report.testsPassed }, { agentId: reviewer.id });
    return null;
  }
}
