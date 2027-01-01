import type { LifecyclePrefs, Workflow } from "./lifecycle/manager.ts";
import type { NewProjectRequest, Preview } from "./project/initializer.ts";
import type { AiResult, AiStatus, PermissionChoice, PermissionRecord, RunDetail, RunEvent, RunInfo, ProviderId, StartRunRequest } from "./autonomous/types.ts";
import type { AIConfig } from "./autonomous/providers/config.ts";
import type { ProjectAI, ProviderCard } from "./main/providers.ts";
// Types shared by the main process, the preload and the renderer.

/** A repo opened in the window. `ref` is a full branch refname when viewing a branch without checkout, null for the working tree. */
export interface RepoSnapshot { root: string; ref: string | null }
export type LoadResult = { ok: true; snapshot: RepoSnapshot } | { ok: false; error: string };

/** An agent defined by the repo (.claude/agents/<name>.md). */
export interface AgentDef { name: string; description: string; path: string }
/** One of the agents MateIDE ships; `installed` = the open repo already has .claude/agents/<name>.md. */
export interface BundledAgent { name: string; description: string; installed: boolean }
export type InstallAgentsResult = { ok: true; created: string[]; overwritten: string[]; skipped: string[] } | { ok: false; error: string };

export interface BranchRef {
  /** Full refname, e.g. refs/heads/main or refs/remotes/origin/main. */
  ref: string;
  /** Display name, e.g. main or origin/main. */
  name: string;
  remote: boolean;
}

export type BranchesResult = { ok: true; current: string; branches: BranchRef[] } | { ok: false; error: string };

export interface SyncResult {
  status: "updated" | "up-to-date" | "skipped" | "failed";
  message: string;
  /** What the user can run themselves when the app could not (or should not) do it. */
  command: string | null;
  /** True when the branch moved, so the views should reload. */
  changed: boolean;
}

export interface WorktreeResult { ok: boolean; message: string; path: string | null; created: boolean; command: string | null }

export interface CheckoutResult {
  ok: boolean;
  message: string;
  /** What the user can run themselves when the app could not switch. */
  command: string | null;
}


export type PrDecision = "APPROVED" | "CHANGES_REQUESTED" | "REVIEW_REQUIRED" | null;
export type PrChecks = "SUCCESS" | "FAILURE" | "ERROR" | "PENDING" | "EXPECTED" | null;

export interface PrInfo {
  /** GitHub node id: stable across polls, used to detect changes. */
  id: string;
  number: number;
  title: string;
  url: string;
  repo: string;
  author: string;
  isDraft: boolean;
  state: "OPEN" | "MERGED" | "CLOSED";
  decision: PrDecision;
  checks: PrChecks;
  updatedAt: string;
}

/** `missing`: gh is not installed. `unauthenticated`: installed, no session. `error`: the last poll failed (shown with the last data). */
export interface GithubState {
  status: "missing" | "unauthenticated" | "ok" | "error";
  platform: string;
  /** Linux distribution id (ID from os-release) to tailor the install steps. */
  distro: string;
  login: string | null;
  mine: PrInfo[];
  review: PrInfo[];
  /** Recently merged PRs of the user. */
  merged: PrInfo[];
  fetchedAt: number;
  error: string | null;
}

export interface GithubEvent {
  kind: "approved" | "changes" | "merged" | "checks-failed" | "review-requested";
  pr: PrInfo;
}

export type RepoFilesResult = { ok: true; files: string[]; truncated: boolean } | { ok: false; error: string };

export type FileContentResult = { ok: true; content: string; truncated: boolean; size: number } | { ok: false; error: string };

export interface RepoStatus {
  /** Branch shown (the viewed one, or the checked-out one for the working tree). */
  branch: string;
  detached: boolean;
  head: string;
  upstream: string | null;
  ahead: number;
  behind: number;
  /** Tracked files with uncommitted changes (working tree only). */
  changed: number;
  /** `when` is the commit time in epoch milliseconds. */
  lastCommit: { hash: string; when: number; author: string; subject: string } | null;
  worktrees: number;
  version: string;
}

export interface TermCreateReq {
  /** Id chosen by the renderer (uuid). */
  id: string;
  cwd: string;
  cols: number;
  rows: number;
  /** Typed into the new shell right after it starts (e.g. `claude --agent mate-help`). */
  command?: string;
}

export type TermCreateRes = { ok: true; shell: string; pid: number } | { ok: false; error: string };

export type TermEvent = { id: string; type: "data"; data: string } | { id: string; type: "exit"; code: number; signal: number | null };

export interface TermForeground {
  /** Name of the process that currently owns the terminal. */
  name: string;
  /** True when it is the shell itself, i.e. the user is at the prompt (not inside claude, vim, a build…). */
  isShell: boolean;
}

export interface NpmScript {
  name: string;
  command: string;
}

export interface PrFile { path: string; additions: number; deletions: number }
export interface PrDetail {
  title: string;
  body: string;
  author: string;
  base: string;
  head: string;
  additions: number;
  deletions: number;
  changedFiles: number;
  files: PrFile[];
  /** True when the list of files was cut (gh returns at most 100). */
  truncated: boolean;
}
export type PrFileDiffResult = { ok: true; patch: string; truncated: boolean } | { ok: false; message: string };
export type PrDetailResult = { ok: true; detail: PrDetail } | { ok: false; message: string };
/** A saved snippet (selected text from a screen or from the terminal) with the context it came from. */
export interface Note {
  id: number;
  repo: string;
  text: string;
  /** ISO timestamp. */
  createdAt: string;
  /** "manual" = written in Notas; "terminal" / "pantalla" = selected text saved with "Agregar a notas". */
  source: "terminal" | "pantalla" | "manual";
  /** Where it was selected: the terminal tab, or the section's name. */
  origin: string;
  section: string;
  branch: string;
  pr: string;
  /** Optional title the person gave it; empty for older notes (the UI derives one from the first useful line, without storing it). */
  title: string;
  /** Manual order, ascending (lowest first). Independent from the creation date. */
  position: number;
  /** Private notes travel without their text: it is read one at a time, when the person asks to see it. */
  isPrivate: boolean;
}
export type NoteInput = Omit<Note, "id" | "repo" | "createdAt" | "title" | "position" | "isPrivate"> & { title?: string };
export type NoteUpdate = { title: string; text: string };

// ---- Claude Code sessions (read from ~/.claude/projects, read-only) ----

export type LiveStatus = "running" | "stalled" | "done";

/** A command an agent ran (Bash: tests, builds…). `running` while the transcript has no result for it yet. */
export interface LiveProcess {
  id: string;
  /** Short human name: "Maven · tests", "git status"… */
  label: string;
  command: string;
  status: "running" | "done" | "error";
  background: boolean;
  startedAt: number;
  endedAt: number | null;
  /** Tail of its output, clipped. */
  output: string;
}

/** A subagent of a Claude session, read from its transcript while it works. */
export interface LiveAgent {
  id: string;
  agentType: string;
  description: string;
  model: string | null;
  /** Launched in the background (runs in parallel with the main conversation). */
  background: boolean;
  status: LiveStatus;
  startedAt: number;
  lastActivityMs: number;
  toolCalls: number;
  inputTokens: number;
  outputTokens: number;
  /** The last step in plain words ("Editando UserService.java"). */
  action: string;
  /** Latest commands it ran, newest last. */
  processes: LiveProcess[];
  /** Latest steps it took, newest last. */
  recent: { time: number; label: string }[];
  /** Start of its instructions. */
  brief: string;
}

export interface LiveSession {
  id: string;
  title: string;
  branch: string;
  /** Folder the session runs in (a worktree when it differs from the repo). */
  cwd: string;
  /** Last write to the session or to any of its subagents. */
  lastActivityMs: number;
  agents: LiveAgent[];
}

export interface LiveStopResult { ok: boolean; message: string; pids: number[] }
export type LiveResult = { ok: true; sessions: LiveSession[]; now: number } | { ok: false; error: string };

export interface SessionSummary {
  id: string;
  title: string;
  startedAt: string;
  endedAt: string;
  turns: number;
  toolCalls: number;
  subagents: number;
  models: string[];
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  mtimeMs: number;
  branches: string[];
  /** Delegations to subagents (Agent/Task tool calls) in the session. */
  delegations: number;
}

export type TraceKind = "prompt" | "text" | "tool" | "agent";

/** Why an agent was delegated to. Inferred (the transcript does not record it); "unclear" is the normal single-task delegation. */
export type DelegationReason = "exploration" | "parallel-writers" | "verifier" | "unclear";

export interface AgentInfo {
  description: string;
  toolCalls: number;
  model: string | null;
  finished: boolean;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  reason: DelegationReason;
}

export interface TraceEvent {
  kind: TraceKind;
  turn: number;
  time: string;
  /** Tool name, or agent type for kind "agent". */
  name: string;
  /** Prompt/text body, or a one-line summary of the tool input. */
  summary: string;
  /** Short preview of the tool result, when it came back. */
  result: string | null;
  isError: boolean;
  durationMs: number | null;
  /** Only for kind "agent". */
  agent: AgentInfo | null;
}

export interface SessionTrace { summary: SessionSummary; events: TraceEvent[] }
export type SessionsResult = { ok: true; sessions: SessionSummary[] } | { ok: false; error: string };
export type TraceResult = { ok: true; trace: SessionTrace } | { ok: false; error: string };

// ---- Asistente (chat about the repo, answered by `claude -p` reading its code and docs) ----
export interface AssistantMessage {
  role: "user" | "assistant";
  text: string;
  at: number;
  /** The answer was cut (stopped or failed): shown as such, never as a complete answer. */
  incomplete?: boolean;
}
export interface AssistantSummary { id: string; title: string; updatedAt: number; messages: number }
export interface AssistantConversation extends AssistantSummary { messageList: AssistantMessage[] }
export interface AssistantEvent { convId: string; kind: "delta" | "tool" | "done" | "error"; text: string }

// ---- Memoria (Claude Code's per-project memory, read-only) ----
export interface MemoryEntry { file: string; name: string; description: string; type: string; body: string; mtimeMs: number }
export type MemoryResult = { ok: true; dir: string; index: string; entries: MemoryEntry[] } | { ok: false; error: string };

// ---- Catálogo (skills, commands, hooks of the repo and their use in sessions) ----
export type CatalogKind = "skill" | "command" | "hook";
export interface CatalogUse { sessionId: string; sessionTitle: string; time: string; args: string; via: "skill-tool" | "slash" }
export interface CatalogItem {
  kind: CatalogKind;
  name: string;
  /** False for items used in sessions but not defined by the repo (global skills, built-ins). */
  defined: boolean;
  description: string;
  hint: string;
  /** Path relative to the repo, empty when not defined by it. */
  path: string;
  /** Hooks only: settings.json events that run it, e.g. "PreToolUse (Bash)". */
  wiredIn: string[];
  /** Hooks leave no trace in transcripts, so there is no usage figure for them. */
  hasUsage: boolean;
  uses: number;
  sessions: number;
  lastUsed: string;
  recent: CatalogUse[];
}
export type CatalogResult = { ok: true; items: CatalogItem[] } | { ok: false; error: string };

// ---- Salud (read-only checks of the repo's Claude Code setup and the tools MateIDE relies on) ----
export interface HealthIssue {
  level: "error" | "warn" | "ok";
  /** Area checked: "Agentes", "Hooks", "Herramientas"… */
  scope: string;
  message: string;
  /** Repo-relative file the issue points at, to open it. */
  path?: string;
}
export type HealthResult = { ok: true; issues: HealthIssue[]; checkedAt: number } | { ok: false; error: string };

// ---- Diagramas (maps of the open repo's code and architecture, built from its files) ----
export type DiagramView = "code" | "architecture";
/** How the fact was obtained. */
export type EvidenceBasis = "code" | "config" | "docs";
/** What it supports: `static` = proven by a verifiable extractor rule, `declared` = stated in a manifest/config, `inferred` = a hint (never proof). */
export type Assertion = "static" | "declared" | "inferred";

export interface Evidence {
  id: string;
  relativePath: string;
  startLine: number;
  endLine: number;
  fileHash: string;
  basis: EvidenceBasis;
  extractor: string;
  ruleId: string;
}
export interface GraphNode {
  /** Stable within the repo: file + symbol + element class. */
  id: string;
  kind: string;
  label: string;
  summary?: string;
  /** Where the summary came from: the static extractor or the AI provider (which cites evidence ids). */
  summarySource?: "static" | "ai";
  parentId?: string;
  assertion: Assertion;
  evidenceIds: string[];
  inferenceReason?: string;
}
export interface GraphEdge {
  id: string;
  source: string;
  target: string;
  /** imports, imports-type, reexports, injects, calls, registers, uses, declares, starts-after, configures… */
  relation: string;
  /** What the arrow means, in words ("importa", "inyecta", "llama"…). */
  label: string;
  assertion: Assertion;
  evidenceIds: string[];
  inferenceReason?: string;
}
export interface DiagramCoverage {
  scannedFiles: number;
  analyzedFiles: number;
  skippedFiles: number;
  unsupportedFiles: number;
  partial: boolean;
  warnings: string[];
  /** Files that changed while the analysis ran (the snapshot is marked partial). */
  changedDuringAnalysis: string[];
}
export interface DiagramSnapshot {
  schemaVersion: number;
  id: string;
  title: string;
  view: DiagramView;
  repoId: string;
  worktreeId: string;
  branch: string | null;
  headCommit: string | null;
  dirty: boolean;
  scope: string[];
  /** "modules" (one node per file) or "symbols" (classes, functions, components, routes). Code view only. */
  detail: "modules" | "symbols";
  createdAt: string;
  analysisFingerprint: string;
  manifest: { relativePath: string; hash: string; size: number; mtimeMs: number; lines: number }[];
  analyzerVersions: Record<string, string>;
  nodes: GraphNode[];
  edges: GraphEdge[];
  evidence: Evidence[];
  coverage: DiagramCoverage;
}
export interface DiagramLimits { maxFiles: number; maxFileBytes: number; maxTotalBytes: number; maxNodes: number }
export const DEFAULT_DIAGRAM_LIMITS: DiagramLimits = { maxFiles: 4000, maxFileBytes: 1_000_000, maxTotalBytes: 60_000_000, maxNodes: 3000 };

export interface DiagramScopeOption { id: string; label: string; kind: "repo" | "app" | "folder" }
export interface DiagramRequest { view: DiagramView; scope: string[]; detail: "modules" | "symbols"; limits?: Partial<DiagramLimits>; /** Re-analyse an existing diagram: replaces it only if the new result is valid and not worse. */ replaceId?: string }
export type DiagramStage = "inventory" | "extract" | "normalize" | "layout" | "ai";
export type DiagramEvent =
  | { jobId: string; repoRoot: string; kind: "progress"; stage: DiagramStage; message: string; counts: Record<string, number> }
  | { jobId: string; repoRoot: string; kind: "done"; diagramId: string; partial: boolean }
  | { jobId: string; repoRoot: string; kind: "error"; message: string; recoverable: boolean }
  | { jobId: string; repoRoot: string; kind: "cancelled" };
export interface DiagramMeta {
  id: string;
  title: string;
  view: DiagramView;
  scope: string[];
  branch: string | null;
  createdAt: string;
  nodes: number;
  edges: number;
  partial: boolean;
}
export interface DiagramStale { stale: boolean; reasons: string[]; added: string[]; removed: string[]; modified: string[] }
/** Presentation state: kept apart from the facts, so moving a node or collapsing a group never touches the analysis. */
export interface DiagramPresentation {
  collapsed: string[];
  positions: Record<string, { x: number; y: number }>;
  viewport: { x: number; y: number; zoom: number } | null;
  filters: { assertions: Assertion[]; bases: EvidenceBasis[]; kinds: string[] };
}
export type DiagramGetResult = { ok: true; snapshot: DiagramSnapshot; presentation: DiagramPresentation; stale: DiagramStale } | { ok: false; error: string };
export type DiagramOpenRef = { ok: true; path: string; startLine: number; endLine: number; changed: boolean } | { ok: false; error: string };
export type DiagramExportResult = { ok: true; path: string } | { ok: false; error: string; canceled?: boolean };

// ---- Base de datos (schema reconstructed statically from migrations / DDL / ORM schema files; no database is ever contacted) ----
export type Tri = "yes" | "no" | "unknown";
export interface DbRef { file: string; startLine: number; endLine: number; fileHash: string; /** Migration label (file name or version). */ step: string }
export interface DbColumn {
  id: string;
  name: string;
  /** Native type as written (not normalised); null = unknown. */
  type: string | null;
  nullable: Tri;
  default: { kind: "none" | "expr" | "unknown"; /** Unevaluated expression. */ expr?: string };
  identity: string | null;
  comment: string | null;
  createdBy: DbRef | null;
  modifiedBy: DbRef | null;
  uncertain: string[];
}
export interface DbConstraint {
  id: string;
  kind: "pk" | "unique" | "check" | "fk";
  name: string | null;
  /** Ordered column ids of this table. */
  columns: string[];
  expr?: string;
  /** FK target: table id when it was found in the interpreted sources, otherwise only names. */
  ref?: { tableId: string | null; schema: string | null; table: string; columns: string[]; columnNames: string[] };
  onDelete?: string;
  onUpdate?: string;
  createdBy: DbRef;
  uncertain: string[];
}
export interface DbIndex { id: string; name: string | null; parts: { columnId?: string; expr?: string }[]; unique: boolean; where?: string; method?: string; include: string[]; createdBy: DbRef; uncertain: string[] }
export interface DbHistory { objectId: string; kind: "table" | "column" | "constraint" | "index"; op: "create" | "alter" | "rename" | "drop"; description: string; ref: DbRef; uncertain?: boolean }
export interface DbTable {
  id: string;
  chainId: string;
  schema: string | null;
  name: string;
  columns: DbColumn[];
  constraints: DbConstraint[];
  indexes: DbIndex[];
  createdBy: DbRef | null;
  /** false = the table is touched by the history but its creation is not in the interpreted sources (unknown baseline). */
  knownCreation: boolean;
  uncertain: string[];
  history: DbHistory[];
}
export type DbChainStatus = "interpreted" | "partial" | "unsupported";
export interface DbChainFile { rel: string; hash: string; step: string; status: "interpreted" | "partial" | "data-only" | "down-only" | "unsupported"; note?: string }
export interface DbChain {
  id: string;
  label: string;
  /** migrations = reconstructed from the migration history; schema-file = a DDL dump; orm = declared by an ORM/model file (kept apart). */
  source: "migrations" | "schema-file" | "orm";
  framework: string;
  dialect: { value: string; evidence: DbRef[]; note?: string };
  ordering: "numeric" | "timestamp" | "revision-graph" | "single-file" | "declarative" | "undefined";
  status: DbChainStatus;
  baseline: "known" | "unknown";
  files: DbChainFile[];
  tables: DbTable[];
  dropped: { id: string; schema: string | null; name: string; ref: DbRef }[];
  history: DbHistory[];
  unsupportedObjects: { kind: string; name: string; ref: DbRef }[];
  dataStatements: number;
  warnings: string[];
  conflicts: string[];
  blockers: { ref: DbRef; message: string }[];
}
export interface DbDiscrepancy { chainId: string; ormChainId: string; kind: "table-only-in-orm" | "column-only-in-orm" | "table-only-in-migrations" | "column-only-in-migrations" | "type-differs"; object: string; message: string; ormRef: DbRef | null; migrationRef: DbRef | null }
export interface DbDetected { framework: string; supported: boolean; where: string; note: string }
export interface DbCoverage { scannedFiles: number; sourceFiles: number; interpretedFiles: number; partialFiles: number; unsupportedFiles: number; dataOnlyFiles: number; partial: boolean; warnings: string[]; changedDuringAnalysis: string[] }
export interface DbSnapshot {
  schemaVersion: number;
  id: string;
  /** What this schema is: reconstructed from repo files, never the verified structure of a live database. */
  origin: string;
  repoId: string;
  worktreeId: string;
  branch: string | null;
  headCommit: string | null;
  dirty: boolean;
  scope: string[];
  createdAt: string;
  fingerprint: string;
  manifest: { relativePath: string; hash: string; size: number; mtimeMs: number; lines: number }[];
  analyzerVersions: Record<string, string>;
  chains: DbChain[];
  discrepancies: DbDiscrepancy[];
  detected: DbDetected[];
  coverage: DbCoverage;
}
export interface DbPresentation { positions: Record<string, { x: number; y: number }>; expanded: string[]; viewport: { x: number; y: number; zoom: number } | null; chainId: string | null; showSuggested: boolean }
export interface DbRequest { scope: string[]; limits?: Partial<DiagramLimits> }
export type DbEvent =
  | { jobId: string; repoRoot: string; kind: "progress"; stage: string; message: string; counts: Record<string, number> }
  | { jobId: string; repoRoot: string; kind: "done"; partial: boolean }
  | { jobId: string; repoRoot: string; kind: "error"; message: string }
  | { jobId: string; repoRoot: string; kind: "cancelled" };
export type DbGetResult = { ok: true; snapshot: DbSnapshot; presentation: DbPresentation; stale: DiagramStale } | { ok: false; error: string; none?: boolean };
export type DbAskResult = { ok: true; plan: string; query: string; table?: string; column?: string } | { ok: false; error: string };

/** The account Claude Code is signed in with, as `claude auth status` reports it. */
export interface ClaudeAccount { loggedIn: boolean; email: string | null; org: string | null; plan: string | null; method: string | null }

export interface ProjectInfo { template: string; agents: string[]; model: string | null; numCtx: number }

export interface MateApi {
  projectPickParent(): Promise<string | null>;
  projectModels(): Promise<string[]>;
  projectPreview(req: NewProjectRequest): Promise<Preview>;
  projectCreate(req: NewProjectRequest, enableAutonomous: boolean): Promise<{ ok: true; destination: string; files: string[] } | { ok: false; error: string }>;
  projectInfo(root: string): Promise<ProjectInfo | null>;
  projectSetAgents(root: string, ids: string[]): Promise<boolean>;
  projectCopyAgent(root: string, id: string, target: "mateide" | "claude"): Promise<{ ok: true; path: string } | { ok: false; error: string }>;
  /** Autonomous Mode (experimental). Every other ai* call is refused while it is disabled. */
  nativeState(cwd: string): Promise<import("./claudeNative/project.ts").NativeState>;
  executionList(root: string): Promise<import("./execution/store.ts").RunSummary[]>;
  executionTrace(root: string, key: string): Promise<{ ok: true; trace: import("./execution/traceView.ts").LoadedTrace } | { ok: false; error: string; detail?: string }>;
  executionImportTrace(): Promise<{ ok: true; trace: import("./execution/traceView.ts").LoadedTrace; name: string } | { ok: false; error: string; detail?: string } | null>;
  executionExportTrace(trace: import("./execution/traceView.ts").LoadedTrace, request: { format: "json" | "mermaid"; view: boolean; filter: import("./execution/traceView.ts").Filter }): Promise<{ ok: boolean; error?: string } | null>;
  executionSnapshot(root: string, key: string, sinceSeq: number): Promise<import("./execution/store.ts").Snapshot | null>;
  executionPause(root: string, key: string): Promise<import("./execution/store.ts").ControlResult>;
  executionCancelPause(root: string, key: string): Promise<import("./execution/store.ts").ControlResult>;
  executionSavePlan(root: string, key: string, version: number, edits: import("./execution/model.ts").TaskEdit[], confirmReplace: boolean): Promise<import("./execution/store.ts").ControlResult>;
  nativeInstall(cwd: string): Promise<import("./claudeNative/project.ts").InstallResult>;
  billingStatus(cwd: string): Promise<import("./billing/claudeBillingPolicy.ts").BillingReport>;
  billingConfirm(cwd: string): Promise<import("./billing/claudeBillingPolicy.ts").BillingReport>;
  billingRevoke(): Promise<void>;
  providersStatus(): Promise<ProviderCard[]>;
  providersProject(path: string): Promise<ProjectAI>;
  providersSave(path: string, config: AIConfig): Promise<boolean>;
  providersAuthorize(path: string, provider: ProviderId): Promise<boolean>;
  providersRevoke(path: string, provider: ProviderId): Promise<boolean>;
  aiEnabled(): Promise<boolean>;
  aiStatus(): Promise<AiStatus>;
  aiPickWorkspace(): Promise<string | null>;
  aiStart(req: StartRunRequest): Promise<AiResult<{ runId: string }>>;
  aiPause(runId: string): Promise<boolean>;
  aiResume(runId: string): Promise<AiResult>;
  aiCancel(runId: string): Promise<boolean>;
  aiDecide(requestId: string, choice: PermissionChoice): Promise<boolean>;
  aiDetail(runId: string): Promise<RunDetail | null>;
  aiRuns(): Promise<RunInfo[]>;
  aiActive(): Promise<string | null>;
  aiPermissions(): Promise<PermissionRecord[]>;
  aiRevoke(id: string): Promise<boolean>;
  aiRestore(runId: string): Promise<{ ok: true; files: string[] } | { ok: false; error: string }>;
  aiOpen(runId: string): Promise<boolean>;
  onAiEvent(cb: (e: RunEvent) => void): () => void;
  initialLang: "es" | "en";
  version: string;
  /** process.platform of the main process. */
  platform: string;
  setLang(lang: "es" | "en"): Promise<void>;
  onLangChanged(cb: (lang: "es" | "en") => void): () => void;
  /** null when the CLI is missing or cannot say. */
  claudeAccount(): Promise<ClaudeAccount | null>;
  pickRepo(): Promise<LoadResult | null>;
  loadRepo(root: string, ref?: string | null): Promise<LoadResult>;
  lastRepo(): Promise<string | null>;
  branches(root: string): Promise<BranchesResult>;
  syncBranch(root: string, ref: string | null): Promise<SyncResult>;
  checkout(root: string, ref: string): Promise<CheckoutResult>;
  /** Optional: gives the branch its own worktree and opens it in a new window; the current folder is not touched. */
  openWorktree(root: string, ref: string): Promise<WorktreeResult>;
  repoStatus(root: string, ref: string | null): Promise<RepoStatus>;
  agents(root: string, ref: string | null): Promise<AgentDef[]>;
  bundledAgents(root: string): Promise<BundledAgent[]>;
  /** Copies MateIDE's agents into <root>/.claude/agents/. Existing files are kept unless `overwrite` (sent only after the user confirms). */
  /** True when the repo has no agents in .claude/agents/ and the user has not dismissed the offer for it. */
  agentsOffer(root: string): Promise<boolean>;
  /** "Ahora no": remember (per repo) not to offer again. */
  agentsOfferDismiss(root: string): Promise<boolean>;
  installAgents(root: string, overwrite: boolean): Promise<InstallAgentsResult>;
  termCreate(req: TermCreateReq): Promise<TermCreateRes>;
  termWrite(id: string, data: string): Promise<void>;
  termResize(id: string, cols: number, rows: number): Promise<void>;
  termKill(id: string): Promise<void>;
  /** Kills every terminal this window owns (used when the page loads or reloads). */
  termReset(): Promise<void>;
  termForeground(id: string): Promise<TermForeground | null>;
  termScripts(root: string): Promise<NpmScript[]>;
  onTermEvent(cb: (ev: TermEvent) => void): () => void;
  /** Actions chosen in the top menu bar (terminal, open repo); returns the unsubscribe function. */
  onMenuAction(cb: (action: string) => void): () => void;
  githubState(): Promise<GithubState>;
  githubRefresh(): Promise<GithubState>;
  githubPrDetail(repo: string, number: number): Promise<PrDetailResult>;
  githubPrFileDiff(repo: string, number: number, path: string): Promise<PrFileDiffResult>;
  githubPrApprove(repo: string, number: number): Promise<{ ok: boolean; message: string }>;
  githubPrMerge(repo: string, number: number): Promise<{ ok: boolean; message: string }>;
  /** Pushed after every poll; returns the unsubscribe function. */
  onGithubState(cb: (state: GithubState) => void): () => void;
  /** Pushed when a PR changed in a way worth a toast. */
  onGithubEvent(cb: (ev: GithubEvent) => void): () => void;
  notesAdd(root: string, note: NoteInput): Promise<Note>;
  notesList(root: string, query: string): Promise<Note[]>;
  notesUpdate(root: string, id: number, patch: NoteUpdate): Promise<Note | null>;
  notesReorder(root: string, ids: number[]): Promise<boolean>;
  notesDelete(root: string, id: number): Promise<void>;
  /** Every non-secret text file of the repo (the "Buscar archivos" index). */
  repoFiles(root: string, ref: string | null): Promise<RepoFilesResult>;
  readRepoFile(root: string, ref: string | null, path: string): Promise<FileContentResult>;
  openExternal(url: string): Promise<void>;
  /** Claude sessions of this repo with their subagents, from the transcripts (cheap to poll). */
  liveTasks(root: string): Promise<LiveResult>;
  /** Runs of the native loop in a project, as the lifecycle manager consolidated them. */
  lifecycleList(root: string): Promise<Workflow[]>;
  lifecyclePending(): Promise<LifecycleTarget | null>;
  onLifecycleOpen(cb: (target: LifecycleTarget) => void): () => void;
  lifecyclePrefs(patch?: Partial<LifecyclePrefs>): Promise<LifecyclePrefs>;
  lifecycleTest(): Promise<boolean>;
  lifecycleOpenProject(root: string, key: string): Promise<boolean>;
  lifecycleExport(root: string, key: string): Promise<string | null>;
  /** Execution audits. `id` is a Claude session id, or "engine:<run id>" for MateIDE's own loop. */
  auditGenerate(root: string, id: string): Promise<{ ok: true } | { ok: false; error: string }>;
  auditView(root: string, id: string): Promise<boolean>;
  auditExport(root: string, id: string, kind: AuditExport): Promise<string | null>;
  auditFolder(root: string, id: string): Promise<boolean>;
  /** Interrupts the Claude process of a session (Ctrl+C, then SIGTERM). */
  liveStop(root: string, sessionId: string, cwd: string): Promise<LiveStopResult>;
  listSessions(root: string): Promise<SessionsResult>;
  sessionTrace(root: string, sessionId: string): Promise<TraceResult>;
  assistantList(root: string): Promise<AssistantSummary[]>;
  assistantGet(root: string, id: string): Promise<AssistantConversation | null>;
  assistantSend(root: string, convId: string | null, text: string): Promise<{ convId: string } | { error: string }>;
  assistantStop(convId: string): Promise<void>;
  assistantDelete(root: string, id: string): Promise<AssistantSummary[]>;
  onAssistantEvent(cb: (ev: AssistantEvent) => void): () => void;
  memory(root: string): Promise<MemoryResult>;
  catalog(root: string, ref: string | null): Promise<CatalogResult>;
  health(root: string, ref: string | null): Promise<HealthResult>;
  diagramScopes(root: string): Promise<DiagramScopeOption[]>;
  diagramStart(root: string, req: DiagramRequest): Promise<{ jobId: string } | { error: string }>;
  /** Asks the AI provider (the `claude` CLI, read-only) to explain the nodes of a saved diagram; static facts are kept as they are. */
  diagramExplain(root: string, id: string): Promise<{ jobId: string } | { error: string }>;
  diagramCancel(jobId: string): Promise<void>;
  onDiagramEvent(cb: (ev: DiagramEvent) => void): () => void;
  diagramList(root: string): Promise<DiagramMeta[]>;
  diagramGet(root: string, id: string): Promise<DiagramGetResult>;
  diagramRename(root: string, id: string, title: string): Promise<boolean>;
  diagramDelete(root: string, id: string): Promise<DiagramMeta[]>;
  diagramSavePresentation(root: string, id: string, p: DiagramPresentation): Promise<boolean>;
  /** Resolves an evidence of a saved diagram to a file and lines, and says whether the file changed since the analysis. */
  diagramOpenRef(root: string, id: string, evidenceId: string): Promise<DiagramOpenRef>;
  diagramMermaid(root: string, id: string, includeInferred: boolean): Promise<{ ok: true; text: string } | { ok: false; error: string }>;
  diagramExport(root: string, id: string, format: "json" | "mermaid", includeInferred: boolean): Promise<DiagramExportResult>;
  dbStart(root: string, req: DbRequest): Promise<{ jobId: string } | { error: string }>;
  dbCancel(jobId: string): Promise<void>;
  onDbEvent(cb: (ev: DbEvent) => void): () => void;
  dbGet(root: string): Promise<DbGetResult>;
  dbSavePresentation(root: string, p: DbPresentation): Promise<boolean>;
  dbOpenRef(root: string, ref: DbRef): Promise<DiagramOpenRef>;
  dbExport(root: string, format: "json" | "mermaid", chainId: string | null): Promise<DiagramExportResult>;
  dbMermaid(root: string, chainId: string | null): Promise<{ ok: true; text: string } | { ok: false; error: string }>;
  /** Free-text question: the AI provider only translates it into one of the guided queries; the answer is computed from the snapshot. */
  dbAsk(root: string, jobId: string, question: string): Promise<DbAskResult>;
  /** Decision Center personal state (FL-07): lives in the main process; every window sees the same records and revisions. */
  decisionsList(root: string): Promise<import("./decisions/types").RepoView>;
  decisionsOp(root: string, op: import("./decisions/types").Op): Promise<import("./decisions/types").OpResult>;
  /** A summary of a session to start the next one with (built from its transcript, no model call). */
  handoffBuild(root: string, cwd: string | null, sessionId: string, contextTokens?: number): Promise<{ ok: true; text: string } | { ok: false; error: string }>;
  /** The text of one note (the only way to read a private note's text). */
  notesReveal(root: string, id: number): Promise<string | null>;
  /** FL-06: shows one silent system notification (title/body only); resolves false when it could not. A click calls onNotifyClick. */
  notifyNative(payload: { id: string; title: string; body: string; key?: string }): Promise<boolean>;
  /** FL-06: does the system show notifications? */
  notifySupport(): Promise<{ supported: boolean }>;
  observeDetail(root: string, sessionKey: string, agentId: string): Promise<ObserveDetailResult>;
  observeSnapshot(root: string): Promise<ObserveSnapshotResult>;
  /** Observation layer: subscribe first, then ask for the snapshot, then apply the updates that follow it (see observeSync). */
  observeSubscribe(root: string): Promise<{ ok: boolean }>;
  observeUnsubscribe(root: string): Promise<void>;
  onDecisionsChanged(cb: (c: import("./decisions/types").DecisionsChange) => void): () => void;
  onNotifyClick(cb: (id: string) => void): () => void;
  onObserveEvent(cb: (ev: ObserveEvent) => void): () => void;
  /** Absolute path of a file dropped from the OS ("" when it has none, e.g. dragged from a browser). */
  pathForFile(file: File): string;
  /** Folder picker for a destination or a moved worktree. */
  pickFolder(): Promise<string | null>;
  /** The latest 500 prompts typed into Claude Code in this repo and its worktrees, with what each led to. */
  promptHistory(root: string): Promise<PromptHistory>;
  /** The Claude conversation each saved screen was showing (null when none matches), one per screen. */
  termMatchSessions(cwd: string, screens: string[], taken: string[]): Promise<(string | null)[]>;
  /** True when Claude Code has a saved conversation with this id for that folder. */
  termSessionExists(cwd: string, id: string): Promise<boolean>;
  /** Token spend per session, agent, model and day, read from the Claude Code transcripts of the repo. */
  usageReport(root: string): Promise<UsageReport>;
  /** Adopts a worktree as a Workspace card. Idempotent: a worktree that already has a card keeps it. Touches no file or branch. */
  workspaceAdopt(root: string, path: string, name?: string): Promise<WsOpResult>;
  workspaceArchive(root: string, id: string, archived: boolean): Promise<WsOpResult>;
  /** Tracked/untracked files that differ in a worktree of the repo (the path must be in the inventory). */
  workspaceChanges(root: string, path: string): Promise<{ ok: true; lines: string[]; truncated: boolean } | { ok: false; error: string }>;
  workspaceCreate(root: string, req: WsCreateRequest): Promise<WsCreateResult>;
  workspaceCreatePreview(root: string, req: WsCreateRequest): Promise<WsCreatePreview>;
  workspaceDiagnose(root: string, id: string): Promise<{ ok: true; diagnosis: WsDiagnosis } | { ok: false; error: string }>;
  /** Opens a window on one of the repo's own worktrees (the path must be in the inventory). */
  workspaceOpen(root: string, path: string): Promise<{ ok: boolean; error?: string }>;
  /** After a folder was moved by hand: points git at its new place (`git worktree repair`). */
  workspaceRepair(root: string, id: string, newPath: string): Promise<WsOpResult>;
  /** Worktrees of the repo with their changes, sessions and terminals; read-only. */
  workspaces(root: string): Promise<WorkspacesResult>;
  /** Marks a note private (or not). */
  notesSetPrivate(root: string, id: number, isPrivate: boolean): Promise<Note | null>;
}

export interface FileGroup {
  id: string;
  label: string;
  /** Display title per path, when it differs from the file name. */
  labels?: Record<string, string>;
  /** Repo-relative paths, sorted. */
  files: string[];
}

/** observed: read from a transcript, a meta file or git. inferred: derived by a rule that can be wrong (the rule is in `source`). unknown: no evidence. */
export type Provenance = "observed" | "inferred" | "unknown";
export interface ObservedField<T> {
  value: T | null;
  provenance: Provenance;
  /** Where it comes from, in a few words ("meta.toolUseId", "nombre del tipo de agente"). */
  source?: string;
}
/** Execution state. It describes the run only: an agent that finished does not mean its work is done. */
export type ExecState = "running" | "completed" | "failed" | "cancelled" | "inactive" | "disconnected" | "unknown";
/**
 * Human attention is a different axis from execution state: a session can be "inactive" or even "running" and still need a person.
 *  - structured-question: an AskUserQuestion tool call (observed, with its options).
 *  - possible-question: the closing text of a finished turn that reads like a request for a decision (inferred, never confirmed).
 *  - approval-request: an approval tool (e.g. plan approval). Off by default: no real sample exists yet.
 *  - permission-request: reserved. The transcript records no pending permission, only the decision afterwards, so it is never produced.
 */
export type AttentionKind = "structured-question" | "possible-question" | "permission-request" | "approval-request" | "unknown";
export type AttentionStatus = "pending" | "resolved" | "cancelled" | "superseded" | "unknown";
export type AttentionConfidence = "confirmed" | "inferred" | "unknown";
export interface AttentionQuestion {
  text: string;
  header?: string;
  multiSelect: boolean;
  options: { label: string; description?: string }[];
}
/** One request for a person's attention. Only what the transcript can show is filled in: nothing here is a required guess. */
export interface Attention {
  /** Stable across restarts: derived from the repo, worktree, session, agent and the tool call or message it came from. */
  id: string;
  kind: AttentionKind;
  status: AttentionStatus;
  confidence: AttentionConfidence;
  sessionKey: string;
  agentId: string;
  /** The agent that launched this one, when observed. */
  parentAgentId: string | null;
  toolUseId: string | null;
  messageId: string | null;
  /** When the original event was written. The wait is measured from here. */
  eventAt: number;
  /** When Mate first saw it pending (this run of the app). */
  detectedAt: number;
  /** When the evidence of the new status was written (answer, cancel, newer activity). */
  closedAt: number | null;
  /** The evidence, in words. For inferred items it lists the signals that matched. */
  source: string;
  /** The questions as asked (structured), or the closing text of the message (possible). Always plain text. */
  questions: AttentionQuestion[];
  /** Short preview, plain text. */
  excerpt: string;
  /** Alternatives picked out of an enumerated list in free text (inferred); structured questions carry theirs in `questions`. */
  alternatives: string[];
  /** The Claude process of the session is verified to have ended, so the question cannot be answered where it was asked. */
  processEnded: boolean;
}
/** Whether the Claude process of a session is there. Evidence, not a guess: silence alone never says a process died. */
export type ProcessPresence = "alive" | "ended" | "unknown";
export interface ProcessEvidence {
  presence: ProcessPresence;
  pid: number | null;
  /** The status Claude Code reports for itself in its session registry (busy, idle, shell…). Informational. */
  reportedStatus: string | null;
  /** The pid was matched to its start time, so a reused pid cannot be mistaken for it. */
  verified: boolean;
  source: string;
}
export type ActivityKind = "reading" | "editing" | "searching" | "testing" | "command" | "delegating" | "planning" | "responding" | "tool" | "idle" | "none";
/** What the agent was seen doing, apart from whether it is running. */
export interface ObservedActivity {
  kind: ActivityKind;
  label: string;
  tool: string | null;
  /** A tool call that has no result in the transcript yet. */
  inFlight: boolean;
  at: number;
}
/** Whether the transcript can be read right now: separate from what the agent is doing. */
export type SourceAvailability = "available" | "missing" | "unreadable";
export interface ObservedSource {
  availability: SourceAvailability;
  lastReadMs: number;
  /** "partial": a long transcript was attached from its end, so counters and the start are lower bounds. */
  history: "complete" | "partial";
}
export interface ObservedAgent {
  /** Agent id; the main thread of a session uses the session id. */
  id: string;
  kind: "main" | "subagent";
  agentType: ObservedField<string>;
  description: string;
  parentId: ObservedField<string>;
  childIds: string[];
  /** The agent type names an orchestrator. A guess from the name, never a proven role. */
  orchestrator: ObservedField<boolean>;
  model: ObservedField<string>;
  /** Own execution state. */
  state: ExecState;
  /** Own state, unless a descendant is still running (a finished parent with live children is not finished). */
  rollup: ExecState;
  stateReason: string;
  activity: ObservedActivity | null;
  source: ObservedSource;
  startedAt: ObservedField<number>;
  lastActivityMs: number | null;
  endedAt: ObservedField<number>;
  lastAction: string;
  lastTool: string | null;
  lastError: ObservedField<string>;
  /** The transcript shows the turn ended (an end-of-turn message with nothing in flight and no interruption). Silence alone never sets it. Absent in older data = false. */
  turnEnded?: boolean;
  toolCalls: number;
  inputTokens: number;
  outputTokens: number;
  /** Prompt size of its latest response: how full its context is. Absent in older data. */
  contextTokens?: number;
  /** TASK-NNN ids mentioned in its description or instructions. Only a mention. */
  tasks: ObservedField<string[]>;
  specId: ObservedField<string>;
  cycle: ObservedField<string>;
  background: boolean;
  /** Descendants that are running now. */
  activeDescendants: number;
}
export interface ObservedSession {
  /** repoId|worktreeId|sessionId: the identity used everywhere (two repos or worktrees never share one). */
  key: string;
  id: string;
  repoId: string;
  worktreeId: ObservedField<string>;
  worktreePath: ObservedField<string>;
  cwd: ObservedField<string>;
  branch: ObservedField<string>;
  title: string;
  startedAt: number | null;
  lastActivityMs: number;
  state: ExecState;
  stateReason: string;
  source: ObservedSource;
  /** Is the Claude process there? Apart from `state` and from `source.availability`. */
  process: ProcessEvidence;
  /** Requests for a person's attention: the pending ones plus the latest closed one per agent. Bounded. */
  attention: Attention[];
  /** Main thread first, then subagents oldest first. */
  agents: ObservedAgent[];
}
export interface ObserveSnapshot {
  ok: true;
  root: string;
  repoId: string;
  /** Revision of this repo's stream: updates carry the revision they follow. */
  seq: number;
  generatedAt: number;
  sessions: ObservedSession[];
  /** Transcripts found in a worktree's project folder that belong to another folder: not attributed to anyone. */
  excluded: number;
}
export type ObserveEvent =
  | { type: "delta"; root: string; seq: number; base: number; upserts: ObservedSession[]; removed: string[] }
  | { type: "hb"; root: string; seq: number };
export type ObserveSnapshotResult = ObserveSnapshot | { ok: false; error: string };
/** Heavy parts of one agent, fetched when its detail is opened instead of travelling with every update. */
export interface ObservedAgentDetail {
  brief: string;
  recent: { time: number; label: string }[];
  processes: LiveProcess[];
}
export type ObserveDetailResult = { ok: true; detail: ObservedAgentDetail } | { ok: false; error: string };
/** Tokens of one slice of spend. `thinking` is already inside `output`. Cache writes cover both 5-minute and 1-hour TTLs. */
export interface TokenBuckets { input: number; output: number; thinking: number; cacheRead: number; cacheWrite: number; messages: number }
export interface UsageAgent { type: string; description: string; model: string | null; toolUseId: string; tokens: TokenBuckets }
export interface UsageSession {
  id: string;
  title: string;
  startedAt: string;
  endedAt: string;
  branches: string[];
  /** The conversation itself, without its subagents (those are in `agents`). */
  own: TokenBuckets;
  byModel: Record<string, TokenBuckets>;
  /** YYYY-MM-DD (UTC) of each response. */
  byDay: Record<string, TokenBuckets>;
  agents: UsageAgent[];
  compactions: number;
}
export type UsageReport = { ok: true; sessions: UsageSession[] } | { ok: false; error: string };
export type PromptSource = "typed" | "suggestion" | "queued" | "command" | "other";
/** What a prompt led to, until the next prompt. Subagent work is not included in the token figures. */
export interface PromptTurn {
  toolCalls: number;
  /** Subagent types it launched, one per launch. */
  agents: string[];
  tokens: { input: number; output: number; cacheRead: number; cacheWrite: number };
  durationMs: number | null;
  model: string | null;
  effort: string | null;
  filesEdited: number;
  errors: number;
  interrupted: boolean;
}
export interface PromptEntry {
  id: string;
  promptId: string | null;
  sessionId: string;
  sessionTitle: string;
  /** ISO time the prompt was sent. */
  time: string;
  /** Cleaned (no terminal escapes or paste wrappers, secrets masked) and clipped to 4000 characters; `length` is the size of the cleaned text. */
  text: string;
  length: number;
  /** What the model answered in this turn: its closing message, cleaned and clipped to 6000 characters. Empty when it did not answer in text. */
  response: string;
  responseLength: number;
  source: PromptSource;
  /** Slash command name when the prompt was one (e.g. "/compact"). */
  command: string | null;
  permissionMode: string | null;
  entrypoint: string | null;
  version: string | null;
  cwd: string | null;
  branch: string | null;
  /** Folder name of the worktree it ran in; null in the repo itself. */
  worktree?: string | null;
  /** Position among the prompts of its session. */
  index: number;
  images: number;
  pastes: number;
  turn: PromptTurn;
}
export type PromptHistory = { ok: true; prompts: PromptEntry[]; scannedSessions: number; totalSessions: number } | { ok: false; error: string };
export interface NotePatch { text?: string; isPrivate?: boolean }
/** One git worktree of the repo, read from `git worktree list` and `git status` at `queriedAt`. */
export interface WorkspaceInfo {
  /** Stable id inside the repo ("main" or git's admin name of the worktree); survives moving the folder or renaming the branch. */
  id: string;
  /** The person adopted it as a Workspace card (persisted locally). */
  adopted: boolean;
  name: string | null;
  archived: boolean;
  /** The card exists but git no longer lists that worktree (pruned or removed outside Mate). */
  orphan: boolean;
  /** Absolute path of the worktree as git reports it. */
  path: string;
  /** Short branch name, or null when HEAD is detached or the worktree is bare. */
  branch: string | null;
  detached: boolean;
  bare: boolean;
  head: string;
  /** This is the worktree the window has open. */
  current: boolean;
  /** The folder is gone (moved or deleted by hand) and git still lists it. */
  missing: boolean;
  locked: string | null;
  /** Git would prune its metadata; carries git's reason. */
  prunable: string | null;
  /** Null when it could not be read (missing folder, bare, git error). Untracked files are counted apart. */
  changes: { tracked: number; untracked: number } | null;
  /** Claude sessions with recent activity in this folder (those Mate can see); external work Mate cannot see is not counted. */
  liveSessions: number;
  /** Terminals of this window that were started in this folder. */
  terminals: number;
  /** Epoch ms of the last transcript activity seen in this folder, or null. */
  lastActivityMs: number | null;
}
export type WorkspacesResult =
  | { ok: true; queriedAt: number; repoRoot: string; workspaces: WorkspaceInfo[]; storeProblem: string | null }
  | { ok: false; error: string };
export interface WsCreateRequest {
  /** Full refname of the starting point (refs/heads/… or refs/remotes/…). */
  base: string;
  /** New local branch name. */
  branch: string;
  /** Absolute destination folder (must not exist or be empty, and lie outside the repo). */
  dest: string;
  name?: string;
}
export interface WsCreatePreview {
  ok: boolean;
  /** The exact git command that would run (shown before applying). */
  command: string;
  /** Why it cannot run, one line each; empty when ok. */
  problems: string[];
  /** Things worth knowing that do not block it. */
  notes: string[];
}
export type WsCreateResult =
  | { status: "created" | "adopted-existing"; message: string; id: string; path: string }
  /** The outcome is unknown (timeout): do not repeat blindly, refresh the inventory first. */
  | { status: "uncertain" | "failed"; message: string; id: null; path: string | null };
export type WsOpResult = { ok: true; message: string } | { ok: false; error: string };
export interface WsDiagnosis {
  /** Facts shown before anyone cleans up. None of them proves a tree is disposable. */
  changes: { tracked: number; untracked: number } | null;
  locked: string | null;
  /** Commits on the branch not on its upstream; null when there is no upstream to compare. */
  unpushed: number | null;
  upstream: string | null;
  /** HEAD is an ancestor of the default branch. A squash merge is NOT detected this way, so false proves nothing. */
  reachableFromDefault: boolean | null;
  defaultBranch: string | null;
  sessions: { id: string; title: string; lastActivityMs: number }[];
  terminals: number;
  notes: string[];
}

export interface LifecycleTarget { root: string; workflow: string }
export type AuditExport = "html" | "markdown" | "json" | "zip" | "ai";
