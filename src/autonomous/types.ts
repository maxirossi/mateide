// Contracts of the autonomous development engine. Pure types and constants: imported by the engine, main and the renderer.

export type RunStatus = "created" | "planning" | "running" | "waiting_permission" | "paused" | "validating" | "completed" | "failed" | "blocked" | "cancelled" | "interrupted" | "paused_usage_limit";
export type TaskStatus = "pending" | "ready" | "assigned" | "running" | "waiting_permission" | "awaiting_qa" | "passed" | "failed" | "retrying" | "blocked" | "cancelled";

/** Runs that hold their workspace: a second one on the same folder is refused. */
export const ACTIVE_RUN_STATUSES: readonly RunStatus[] = ["created", "planning", "running", "waiting_permission", "paused", "validating"];

export type AgentId = "mate-orchestrator" | "mate-planner" | "mate-developer" | "mate-qa";

export interface AgentProfile {
  id: AgentId | (string & {});
  displayName: string;
  description: string;
  role: "orchestrator" | "planner" | "developer" | "qa" | "debugger" | "reviewer" | "architect" | "validator"
    | "analyst" | "refinement" | "steward" | "backend" | "frontend" | "database" | "integration" | "contract-auditor" | "test-orchestrator"
    | "tester" | "e2e-tester" | "interaction-tester" | "pre-merge-gate" | "devops" | "observability" | "security" | "documentation";
  systemPrompt: string;
  provider: "ollama";
  /** null = the model chosen for the run. */
  model: string | null;
  allowedTools: ToolName[];
  contextWindow: number | null;
  maxIterations: number;
  tokenBudget: number | null;
  timeoutMs: number;
  enabled: boolean;
}

export type ToolName = "list_directory" | "read_file" | "write_file" | "edit_file" | "create_directory" | "file_exists" | "run_python" | "run_tests" | "get_task_status" | "report_result";

export type Capability = "filesystem.read" | "filesystem.list" | "filesystem.write" | "filesystem.create_directory" | "process.python" | "process.tests";
export type PermissionChoice = "allow_once" | "allow_run" | "allow_workspace" | "deny_once" | "deny_workspace";
export const PERMISSION_CHOICES: readonly PermissionChoice[] = ["allow_once", "allow_run", "allow_workspace", "deny_once", "deny_workspace"];

export interface PermissionRequest {
  id: string;
  runId: string;
  taskId: string | null;
  agentId: string;
  capability: Capability;
  resourceScope: string;
  action: string;
  reason: string;
}

export interface PermissionRecord {
  id: string;
  workspaceId: string;
  agentId: string;
  capability: Capability;
  resourceScope: string;
  decision: "allow" | "deny";
  persistenceScope: "once" | "run" | "workspace";
  runId: string | null;
  createdAt: string;
  expiresAt: string | null;
  revokedAt: string | null;
  consumedAt: string | null;
}

export interface RunLimits {
  maxTasks: number;
  /** Correction attempts for one problem: one per strategy. */
  maxAttemptsPerTask: number;
  /** Correction attempts in the whole run. */
  maxCorrections: number;
  /** Corrections in a row, over any problem, that changed nothing for the better. */
  maxStalledCorrections: number;
  /** Time without a functional improvement after which corrections stop (with at least three of them failed). */
  maxNoProgressMs: number;
  maxLlmRequests: number;
  maxToolCalls: number;
  maxRunMs: number;
  maxCommandMs: number;
  maxInvalidResponses: number;
  tokenBudget: number;
}
export const DEFAULT_LIMITS: RunLimits = { maxTasks: 8, maxAttemptsPerTask: 5, maxCorrections: 12, maxStalledCorrections: 12, maxNoProgressMs: 20 * 60_000, maxLlmRequests: 40, maxToolCalls: 150, maxRunMs: 30 * 60_000, maxCommandMs: 30_000, maxInvalidResponses: 3, tokenBudget: 50_000 };

export interface InferenceParams { numCtx: number; numThread: number; temperature: number; numPredict: number }
export const DEFAULT_PARAMS: InferenceParams = { numCtx: 4096, numThread: 4, temperature: 0.1, numPredict: 1536 };

export type EventType =
  | "run.created" | "contract.created" | "agent.selected" | "checkpoint.saved" | "checkpoint.restored" | "run.started" | "run.paused" | "run.resumed" | "run.completed" | "run.failed" | "run.cancelled" | "run.blocked" | "run.interrupted" | "run.paused_usage_limit"
  | "state.changed"
  | "invocation.started" | "context.prepared" | "prompt.prepared" | "provider.started" | "provider.progress" | "artifact.changed" | "usage.updated" | "decision.recorded" | "workflow.step"
  | "invocation.completed" | "invocation.failed" | "invocation.cancelled" | "invocation.rate_limited" | "invocation.unknown"
  | "agent.started" | "agent.completed"
  | "task.created" | "task.assigned" | "task.completed" | "task.failed" | "task.retrying"
  | "tool.requested" | "tool.started" | "tool.completed" | "tool.failed"
  | "permission.requested" | "permission.granted" | "permission.denied"
  | "qa.passed" | "qa.failed" | "diagnosis.routed" | "progress.fingerprint" | "contract.shared" | "phase.passed" | "phase.failed" | "environment.checked" | "thermal.sample" | "thermal.warning" | "thermal.throttled" | "thermal.paused" | "thermal.resumed" | "thermal.critical" | "failure.classified" | "validator.verdict" | "expectation.rejected" | "test.regenerated" | "usage.updated"
  | "execution.started" | "execution.message" | "execution.tool_requested" | "execution.tool_completed" | "execution.file_changed" | "execution.permission_required" | "execution.usage" | "execution.completed" | "execution.failed" | "execution.cancelled" | "execution.rate_limited";

export interface RunEvent {
  eventId: string;
  seq: number;
  type: EventType;
  runId: string;
  taskId: string | null;
  agentId: string | null;
  attemptId: string | null;
  timestamp: string;
  /** Activity summary only: never model reasoning, never full file contents. */
  data: Record<string, string | number | boolean | null | string[]>;
}

export interface TestEvidence {
  exitCode: number | null;
  timedOut: boolean;
  testsRun: number;
  passed: number;
  failed: number;
  errors: number;
  skipped: number;
  problems: { test: string; detail: string }[];
}

export interface TaskView {
  id: string;
  key: string;
  title: string;
  description: string;
  dependsOn: string[];
  acceptanceCriteria: string[];
  expectedFiles: string[];
  status: TaskStatus;
  attempts: number;
}

export interface LiveState {
  task: string | null; iteration: number; strategy: string | null; requirementsPassed: number; requirementsTotal: number; testsPassed: number; testsFailed: number;
  corrections: number; remainingRequests: number; remainingTokens: number; elapsedMs: number; tokens: number; lastError: string | null; lastCheckpoint: string | null;
}

export interface UsageTotals {
  cacheReadTokens?: number;
  cacheCreationTokens?: number;
  /** Sum of what the provider reported; null when it reported nothing. Not an invoice. */
  reportedCostUsd?: number | null;
  turns?: number;
  toolCalls?: number;
  requests: number;
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  /** Tokens counted from an estimate because the provider did not report them. */
  estimatedTokens: number;
  evalMs: number;
  totalMs: number;
  tokensPerSecond: number | null;
}

export interface RunSummary {
  status: RunStatus;
  reason: string | null;
  detail: string | null;
  files: string[];
  tasksPassed: number;
  tasksTotal: number;
  testsRun: number;
  testsPassed: number;
  requirements?: { id: string; description: string; status: "pending" | "passed" | "failed" | "unresolved" }[];
  corrections: number;
  totalTokens: number;
  durationMs: number;
  permissionWaitMs: number;
  errors: string[];
}

export interface RunInfo {
  id: string;
  workspacePath: string;
  prompt: string;
  model: string;
  /** Absent in runs recorded before providers could be chosen: they used Ollama. */
  provider?: ProviderId;
  status: RunStatus;
  reason: string | null;
  createdAt: string;
  endedAt: string | null;
  summary: RunSummary | null;
}

export interface RunDetail {
  run: RunInfo;
  tasks: TaskView[];
  events: RunEvent[];
  usage: { total: UsageTotals; byAgent: Record<string, UsageTotals>; byTask: Record<string, UsageTotals> };
  live?: LiveState | null;
  pending: PermissionRequest | null;
  tokenBudget: number;
}

export interface OllamaModelInfo { name: string; sizeBytes: number; parameterSize: string | null; quantization: string | null; remote: boolean }
export interface AiStatus {
  ollama: { ok: true; version: string; models: OllamaModelInfo[] } | { ok: false; error: string };
  sandbox: { ok: true; detail: string } | { ok: false; error: string };
}

export type ProviderId = "ollama" | "claude-code";
export interface StartRunRequest {
  prompt: string; workspace: string; model: string; numCtx?: number;
  /** Fixed for the whole run. Absent = Ollama. */
  provider?: ProviderId;
  overrides?: Record<string, { provider: ProviderId; model: string }>;
  /** Limits for an external provider. */
  maxTurns?: number; tokenBudget?: number;
}
export type AiResult<T = object> = ({ ok: true } & T) | { ok: false; error: string };
