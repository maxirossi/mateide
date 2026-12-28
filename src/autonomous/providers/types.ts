// Provider contracts. No runtime imports: the renderer and the main process use these too.
import type { ProviderId } from "../types.ts";

export type ProviderState =
  | "NOT_INSTALLED" | "INSTALLED" | "AUTHENTICATED" | "AUTHENTICATION_REQUIRED" | "AVAILABLE" | "UNAVAILABLE"
  | "INCOMPATIBLE_VERSION" | "RATE_LIMITED" | "CONFIGURATION_ERROR";

/** "inference" answers prompts and MateIDE runs the tools; "agent-runtime" has file tools of its own. */
export type ProviderType = "inference" | "agent-runtime";

export interface ProviderCapabilities {
  type: ProviderType;
  /** "external": project content leaves this machine. */
  execution: "local" | "external";
  structuredOutput: boolean;
  nativeFileTools: boolean;
}

export interface AIModel { id: string; label: string }

export interface ProviderStatus {
  id: ProviderId;
  name: string;
  state: ProviderState;
  version: string | null;
  executable: string | null;
  /** Null when the provider has no accounts. */
  authentication: { authenticated: boolean; method: string | null } | null;
  detail: string;
  capabilities: ProviderCapabilities;
}

export interface ProviderConfiguration { model: string }
export type ValidationResult = { ok: true } | { ok: false; error: string };

export interface AIProvider {
  id: ProviderId;
  name: string;
  type: ProviderType;
  detect(): Promise<ProviderStatus>;
  getCapabilities(): Promise<ProviderCapabilities>;
  listModels(): Promise<AIModel[]>;
  validateConfiguration(config: ProviderConfiguration): Promise<ValidationResult>;
}

export type ExecutionEventType =
  | "execution.started" | "execution.message" | "execution.tool_requested" | "execution.tool_completed" | "execution.file_changed"
  | "execution.permission_required" | "execution.usage" | "execution.completed" | "execution.failed" | "execution.cancelled" | "execution.rate_limited";

export interface ExecutionUsage {
  inputTokens: number | null;
  outputTokens: number | null;
  cacheReadTokens: number | null;
  cacheCreationTokens: number | null;
  /** What the provider says the work is worth. Not necessarily what is billed: a subscription is not charged per call. */
  reportedCostUsd: number | null;
  turns: number | null;
  durationMs: number | null;
  model: string | null;
  sessionId: string | null;
  toolCalls: number;
}

export interface AgentExecutionRequest {
  runId: string;
  taskId: string | null;
  agentId: string;
  attemptId: string | null;
  /** The only folder the runtime may work in. */
  cwd: string;
  system: string;
  prompt: string;
  /** null = the provider's default. */
  model: string | null;
  /** Native tools of the runtime; empty for an answer without tools. */
  tools: readonly string[];
  schema?: object;
  maxTurns: number;
}

export interface AgentExecutionEvent {
  runId: string;
  taskId: string | null;
  agentId: string;
  providerId: ProviderId;
  timestamp: string;
  type: ExecutionEventType;
  /** A summary: never file contents, never private reasoning. */
  payload: { code?: "billing"; resetsAt?: string; quota?: { utilization: number; window: string }; detail?: string; tool?: string; target?: string; usage?: ExecutionUsage; text?: string; structured?: unknown };
}

export interface AgentExecutionProvider {
  execute(request: AgentExecutionRequest, signal: AbortSignal): AsyncIterable<AgentExecutionEvent>;
}
