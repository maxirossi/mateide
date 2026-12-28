// Claude Code through its official command line, installed and signed in by the person. MateIDE never reads its
// credentials, never calls Anthropic's API and never changes its configuration.
import { execFile, spawn } from "node:child_process";
import { accessSync, constants } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { delimiter, isAbsolute, join } from "node:path";
import { claudeBilling, type ClaudeBillingPolicy } from "../../billing/claudeBillingPolicy.ts";
import { ProviderError, type ChatRequest, type ChatResult, type InferenceProvider } from "../ollama.ts";
import type { OllamaModelInfo } from "../types.ts";
import { StreamJsonParser, type CliResult, type CliSignal } from "./stream-json.ts";
import type { AgentExecutionEvent, AgentExecutionProvider, AgentExecutionRequest, AIModel, AIProvider, ExecutionEventType, ProviderCapabilities, ProviderConfiguration, ProviderStatus, ValidationResult } from "./types.ts";

/** Without these the CLI cannot be confined the way MateIDE needs, so it is not used at all. */
export const REQUIRED_FLAGS = ["--output-format", "--json-schema", "--append-system-prompt", "--tools", "--allowedTools", "--permission-mode", "--restricted", "--safe-mode", "--strict-mcp-config", "--no-session-persistence", "--model"];
export const CLAUDE_MODELS: AIModel[] = [
  { id: "default", label: "CLI default" },
  { id: "opus", label: "opus" },
  { id: "sonnet", label: "sonnet" },
  { id: "haiku", label: "haiku" },
];
export const WRITE_TOOLS = ["Read", "Glob", "Grep", "Edit", "Write"] as const;
const ANSWER_TURNS = 6;

const CAPABILITIES: ProviderCapabilities = { type: "agent-runtime", execution: "external", structuredOutput: true, nativeFileTools: true };

export function findClaude(path = process.env.PATH ?? "", home = homedir()): string | null {
  for (const dir of [...path.split(delimiter), join(home, ".local", "bin")]) {
    if (!isAbsolute(dir)) continue; // never a program from the current folder
    const candidate = join(dir, "claude");
    try {
      accessSync(candidate, constants.X_OK);
      return candidate;
    } catch {
      /* not here */
    }
  }
  return null;
}

/** The arguments of one isolated execution. The prompt goes on stdin and no shell is involved. */
export function claudeArgs(req: AgentExecutionRequest): string[] {
  const tools = req.tools.join(",");
  return [
    "-p",
    "--output-format", "stream-json",
    "--verbose",
    // No project or user customizations, no MCP servers, no commands, no saved session: every agent starts clean.
    "--restricted", "--safe-mode", "--strict-mcp-config", "--disable-slash-commands", "--no-session-persistence",
    "--permission-mode", "dontAsk",
    "--tools", tools,
    ...(tools ? ["--allowedTools", tools] : []),
    "--disallowedTools", "mcp__*",
    "--max-turns", String(req.maxTurns),
    "--append-system-prompt", req.system,
    ...(req.model && req.model !== "default" ? ["--model", req.model] : []),
    ...(req.schema ? ["--json-schema", JSON.stringify(req.schema)] : []),
  ];
}

const environment = (): NodeJS.ProcessEnv => {
  const env = { ...process.env };
  delete env.CLAUDECODE; // a MateIDE started from a Claude Code terminal is not a nested session
  delete env.CLAUDE_CODE_ENTRYPOINT;
  return env;
};

const capture = (file: string, args: string[]) =>
  new Promise<{ code: number; stdout: string }>((resolve) => {
    execFile(file, args, { cwd: tmpdir(), env: environment(), timeout: 20_000, maxBuffer: 2_000_000 }, (error, stdout) => {
      resolve({ code: error ? Number((error as { code?: number }).code) || 1 : 0, stdout });
    });
  });

export class ClaudeCodeProvider implements AIProvider, AgentExecutionProvider, InferenceProvider {
  id = "claude-code" as const;
  name = "Claude Code CLI";
  type = "agent-runtime" as const;
  private locate: () => string | null;
  private billing: () => ClaudeBillingPolicy;

  constructor(options: { executable?: string; billing?: ClaudeBillingPolicy } = {}) {
    this.billing = () => options.billing ?? claudeBilling();
    this.locate = options.executable ? () => options.executable! : () => findClaude();
  }

  /** Runs `--version`, `--help` and `auth status`. No inference, so nothing is consumed or sent. */
  async detect(): Promise<ProviderStatus> {
    const status = (state: ProviderStatus["state"], detail: string, more: Partial<ProviderStatus> = {}): ProviderStatus =>
      ({ id: this.id, name: this.name, state, detail, version: null, executable: null, authentication: null, capabilities: CAPABILITIES, ...more });
    const executable = this.locate();
    if (!executable) return status("NOT_INSTALLED", "The `claude` command was not found.");
    const version = await capture(executable, ["--version"]);
    const number = /\d+\.\d+\.\d+/.exec(version.stdout)?.[0] ?? null;
    if (version.code !== 0 || !number) return status("CONFIGURATION_ERROR", "`claude --version` failed.", { executable });
    const help = (await capture(executable, ["--help"])).stdout;
    const missing = REQUIRED_FLAGS.filter((flag) => !new RegExp(`${flag}\\b`).test(help));
    if (missing.length) return status("INCOMPATIBLE_VERSION", `This version lacks: ${missing.join(", ")}. Update Claude Code.`, { executable, version: number });
    const auth = await capture(executable, ["auth", "status"]);
    let account: { loggedIn?: unknown; authMethod?: unknown };
    try {
      account = JSON.parse(auth.stdout) as typeof account;
    } catch {
      return status("CONFIGURATION_ERROR", "`claude auth status` did not answer as expected.", { executable, version: number });
    }
    // Only these two fields are kept: the rest of the answer identifies the person.
    const authentication = { authenticated: account.loggedIn === true, method: typeof account.authMethod === "string" ? account.authMethod : null };
    if (!authentication.authenticated) return status("AUTHENTICATION_REQUIRED", "Sign in with Claude Code in a terminal.", { executable, version: number, authentication });
    return status("AVAILABLE", "Installed and signed in. The service itself is only reached when a run starts.", { executable, version: number, authentication });
  }

  async getCapabilities(): Promise<ProviderCapabilities> {
    return CAPABILITIES;
  }

  async listModels(): Promise<AIModel[] & OllamaModelInfo[]> {
    return CLAUDE_MODELS.map((m) => ({ ...m, name: m.id, sizeBytes: 0, parameterSize: null, quantization: null, remote: true }));
  }

  async validateConfiguration(config: ProviderConfiguration): Promise<ValidationResult> {
    return /^[A-Za-z0-9][A-Za-z0-9._\[\]-]{0,80}$/.test(config.model) ? { ok: true } : { ok: false, error: "Invalid Claude model name." };
  }

  async version(): Promise<string> {
    const found = await this.detect();
    if (!found.version) throw new ProviderError("unavailable", found.detail);
    return found.version;
  }

  /** Despite the inherited name: throws unless this provider can run `model`. */
  async assertLocalModel(model: string): Promise<void> {
    const found = await this.detect();
    if (found.state !== "AVAILABLE") throw new ProviderError("unavailable", `Claude Code: ${found.detail}`);
    const valid = await this.validateConfiguration({ model });
    if (!valid.ok) throw new ProviderError("model", valid.error);
    const report = await this.billing().inspect({ executable: found.executable, env: environment(), cwd: tmpdir() });
    if (!report.allowed) throw new ProviderError("billing", report.blocks.map((b) => b.detail).join(" "));
  }

  async *execute(req: AgentExecutionRequest, signal: AbortSignal): AsyncIterable<AgentExecutionEvent> {
    const event = (type: ExecutionEventType, payload: AgentExecutionEvent["payload"] = {}): AgentExecutionEvent =>
      ({ runId: req.runId, taskId: req.taskId, agentId: req.agentId, providerId: this.id, timestamp: new Date().toISOString(), type, payload });
    const executable = this.locate();
    if (!executable) {
      yield event("execution.failed", { detail: "Claude Code is not installed." });
      return;
    }
    if (signal.aborted) {
      yield event("execution.cancelled");
      return;
    }
    const env = environment();
    const billing = await this.billing().inspect({ executable, env, cwd: req.cwd });
    if (!billing.allowed) {
      yield event("execution.failed", { code: "billing", detail: billing.blocks.map((b) => b.detail).join(" ") });
      return;
    }
    if (signal.aborted) {
      yield event("execution.cancelled");
      return;
    }
    yield event("execution.started", { detail: req.tools.length ? `tools: ${req.tools.join(", ")}` : "no tools" });

    // Its own process group, so cancelling also ends whatever it started.
    const child = spawn(executable, claudeArgs(req), { cwd: req.cwd, env, stdio: ["pipe", "pipe", "pipe"], detached: true, shell: false });
    const kill = () => {
      try {
        if (child.pid) process.kill(-child.pid, "SIGKILL");
      } catch {
        /* already gone */
      }
    };
    signal.addEventListener("abort", kill, { once: true });
    let stderr = "";
    let failure: Error | null = null;
    child.on("error", (e) => (failure = e));
    child.stderr.setEncoding("utf8").on("data", (d: string) => (stderr = (stderr + d).slice(-2000)));
    child.stdin.on("error", () => {}); // it may exit before reading
    child.stdin.end(req.prompt);
    const closed = new Promise<number | null>((resolve) => child.on("close", resolve));

    const parser = new StreamJsonParser();
    let result: CliResult | null = null;
    let limited = false;
    let resetsAt: string | undefined;
    let alarm = "";
    const convert = (s: CliSignal): AgentExecutionEvent | null => {
      switch (s.kind) {
        case "init": return null;
        case "message": return event("execution.message", { detail: s.text.slice(0, 200) });
        case "tool_requested": return event("execution.tool_requested", { tool: s.tool, target: s.target });
        case "tool_completed": return event("execution.tool_completed", { tool: s.tool, detail: s.failed ? "failed" : "ok" });
        case "permission_required": return event("execution.permission_required", { tool: s.tool, detail: "denied: it is outside what this agent may do" });
        case "rate_limited":
          limited = true;
          resetsAt = s.resetsAt ?? resetsAt;
          return null; // reported once, at the end
        case "billing":
          // Stop at once. The confirmation no longer holds: the person has to look again.
          alarm = s.detail;
          this.billing().revoke();
          kill();
          return null;
        case "quota": return event("execution.usage", { quota: { utilization: s.utilization, window: s.window } });
        case "result":
          result = s.result;
          return event("execution.usage", { usage: s.result.usage });
      }
    };
    try {
      child.stdout.setEncoding("utf8");
      for await (const chunk of child.stdout) {
        for (const s of parser.push(chunk as string)) {
          const out = convert(s);
          if (out) yield out;
        }
      }
      for (const s of parser.end()) {
        const out = convert(s);
        if (out) yield out;
      }
      const code = await closed;
      const final = result as CliResult | null;
      if (signal.aborted) yield event("execution.cancelled");
      else if (alarm) yield event("execution.failed", { code: "billing", detail: alarm });
      else if (final?.rateLimited || (limited && !final?.ok)) yield event("execution.rate_limited", { detail: final?.text.slice(0, 300) || "usage limit reached", resetsAt });
      else if (final?.ok && code === 0) yield event("execution.completed", { text: final.text, structured: final.structured, usage: final.usage });
      else {
        const why = final ? (final.authFailed ? "authentication required" : `${final.subtype}: ${final.text}`) : ((failure as Error | null)?.message ?? `the process ended (${code}) without a result. ${stderr}`);
        yield event("execution.failed", { detail: why.slice(0, 400), usage: final?.usage });
      }
    } finally {
      signal.removeEventListener("abort", kill);
      kill();
    }
  }

  /** One answer without tools, for the roles that only read what MateIDE gives them. */
  async chat(req: ChatRequest): Promise<ChatResult> {
    const context = req.execution;
    const started = Date.now();
    const events = this.execute({
      runId: context?.runId ?? "", taskId: context?.taskId ?? null, agentId: context?.agentId ?? "", attemptId: null,
      cwd: context?.cwd ?? tmpdir(),
      system: req.messages.filter((m) => m.role === "system").map((m) => m.content).join("\n\n"),
      prompt: req.messages.filter((m) => m.role !== "system").map((m) => m.content).join("\n\n"),
      model: req.model, tools: [], schema: req.format, maxTurns: ANSWER_TURNS,
    }, req.signal);
    const done = await finalEvent(events, context?.onEvent, req.signal);
    const content = req.format && done.payload.structured !== undefined ? JSON.stringify(done.payload.structured) : (done.payload.text ?? "");
    return { content, doneReason: "stop", metrics: metricsOf(done.payload.usage, Date.now() - started) };
  }
}

export function metricsOf(u: AgentExecutionEvent["payload"]["usage"], elapsedMs: number): ChatResult["metrics"] {
  return {
    inputTokens: u?.inputTokens ?? null, outputTokens: u?.outputTokens ?? null, promptEvalMs: null, evalMs: null, loadMs: null, totalMs: u?.durationMs ?? elapsedMs, ttftMs: null,
    cacheReadTokens: u?.cacheReadTokens ?? null, cacheCreationTokens: u?.cacheCreationTokens ?? null, reportedCostUsd: u?.reportedCostUsd ?? null,
    turns: u?.turns ?? null, sessionId: u?.sessionId ?? null, toolCalls: u?.toolCalls ?? 0,
  };
}

/** Forwards every event and returns the completion; any other ending is an error the engine understands. */
export async function finalEvent(events: AsyncIterable<AgentExecutionEvent>, onEvent: ((e: AgentExecutionEvent) => void) | undefined, signal: AbortSignal): Promise<AgentExecutionEvent> {
  let last: AgentExecutionEvent | null = null;
  for await (const e of events) {
    onEvent?.(e);
    last = e;
  }
  if (signal.aborted) throw signal.reason ?? new Error("aborted");
  if (last?.type === "execution.completed") return last;
  if (last?.type === "execution.rate_limited") throw new ProviderError("rate_limited", `${last.payload.detail ?? "Usage limit reached."}${last.payload.resetsAt ? ` Resets at ${last.payload.resetsAt}.` : ""}`);
  if (last?.payload.code === "billing") throw new ProviderError("billing", last.payload.detail ?? "Blocked by the billing policy.");
  throw new ProviderError("request", last?.payload.detail ?? "The execution ended without a result.");
}
