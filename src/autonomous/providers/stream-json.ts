// Incremental reader of `claude -p --output-format stream-json`. Text arrives in arbitrary chunks; unknown events are
// ignored and a broken line is counted, not fatal.
import type { ExecutionUsage } from "./types.ts";

const MAX_LINE = 4_000_000;
type Json = Record<string, unknown>;

export interface CliResult {
  ok: boolean;
  text: string;
  structured: unknown;
  subtype: string;
  usage: ExecutionUsage;
  rateLimited: boolean;
  authFailed: boolean;
  denials: string[];
}

export type CliSignal =
  | { kind: "init"; sessionId: string | null; model: string | null }
  | { kind: "message"; text: string }
  | { kind: "tool_requested"; id: string; tool: string; target: string }
  | { kind: "tool_completed"; id: string; tool: string; failed: boolean }
  | { kind: "permission_required"; tool: string }
  | { kind: "rate_limited"; detail: string; resetsAt?: string }
  | { kind: "billing"; detail: string }
  | { kind: "quota"; utilization: number; window: string }
  | { kind: "result"; result: CliResult };

const obj = (v: unknown): Json => (v && typeof v === "object" && !Array.isArray(v) ? (v as Json) : {});
const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const str = (v: unknown): string | null => (typeof v === "string" ? v : null);
const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);

export class StreamJsonParser {
  invalidLines = 0;
  private buffer = "";
  private tools = new Map<string, string>();
  private toolCalls = 0;
  private sessionId: string | null = null;
  private model: string | null = null;

  push(chunk: string): CliSignal[] {
    this.buffer += chunk;
    const lines = this.buffer.split("\n");
    this.buffer = lines.pop()!;
    if (this.buffer.length > MAX_LINE) {
      this.buffer = "";
      this.invalidLines++;
    }
    return lines.flatMap((line) => this.line(line));
  }

  /** What was left without a final newline. */
  end(): CliSignal[] {
    const rest = this.buffer;
    this.buffer = "";
    return this.line(rest);
  }

  private line(line: string): CliSignal[] {
    if (!line.trim()) return [];
    let data: Json;
    try {
      data = obj(JSON.parse(line));
    } catch {
      this.invalidLines++;
      return [];
    }
    this.sessionId = str(data.session_id) ?? this.sessionId;
    if (data.type === "system") return this.system(data);
    if (data.type === "assistant") return this.assistant(obj(data.message));
    if (data.type === "user") return this.results(obj(data.message));
    if (data.type === "rate_limit_event") {
      const info = obj(data.rate_limit_info);
      if (info.overageEnabled === true || info.isUsingOverage === true) return [{ kind: "billing", detail: "Claude Code reports usage credits as turned on." }];
      const window = str(info.rateLimitType) ?? "usage limit";
      const resets = num(info.resetsAt);
      if (info.status === "rejected") return [{ kind: "rate_limited", detail: window, ...(resets && { resetsAt: new Date(resets * 1000).toISOString() }) }];
      const used = num(info.utilization);
      return used === null ? [] : [{ kind: "quota", utilization: used, window }];
    }
    if (data.type === "result") return [{ kind: "result", result: this.result(data) }];
    return [];
  }

  private system(data: Json): CliSignal[] {
    if (data.subtype === "init") {
      this.model = str(data.model);
      const key = str(data.apiKeySource);
      if (key && key !== "none") return [{ kind: "billing", detail: "Claude Code reports that it is using an API key." }];
      return [{ kind: "init", sessionId: this.sessionId, model: this.model }];
    }
    if (data.subtype === "permission_denied") return [{ kind: "permission_required", tool: str(data.tool_name) ?? "tool" }];
    if (data.subtype === "api_retry" && data.error === "rate_limit") return [{ kind: "rate_limited", detail: "retrying after a rate limit" }];
    return [];
  }

  private assistant(message: Json): CliSignal[] {
    return list(message.content).flatMap((raw): CliSignal[] => {
      const block = obj(raw);
      // Thinking blocks are private reasoning: never read.
      if (block.type === "text") return [{ kind: "message", text: str(block.text) ?? "" }];
      if (block.type !== "tool_use") return [];
      const id = str(block.id) ?? "";
      const tool = str(block.name) ?? "tool";
      const input = obj(block.input);
      this.tools.set(id, tool);
      this.toolCalls++;
      return [{ kind: "tool_requested", id, tool, target: str(input.file_path) ?? str(input.path) ?? str(input.pattern) ?? "" }];
    });
  }

  private results(message: Json): CliSignal[] {
    return list(message.content).flatMap((raw): CliSignal[] => {
      const block = obj(raw);
      if (block.type !== "tool_result") return [];
      const id = str(block.tool_use_id) ?? "";
      return [{ kind: "tool_completed", id, tool: this.tools.get(id) ?? "tool", failed: block.is_error === true }];
    });
  }

  /** The only place tokens are taken from: it is already the total of the whole execution. */
  private result(data: Json): CliResult {
    const usage = obj(data.usage);
    const text = str(data.result) ?? "";
    const subtype = str(data.subtype) ?? "unknown";
    // `subtype` can say success while `is_error` is true (rate limit, failed sign-in).
    const ok = subtype === "success" && data.is_error !== true;
    const failure = ok ? "" : `${subtype} ${text} ${str(data.api_error_status) ?? num(data.api_error_status) ?? ""}`;
    return {
      ok,
      text,
      structured: data.structured_output,
      subtype,
      rateLimited: /rate.?limit|usage limit|session limit|\b429\b/i.test(failure),
      authFailed: /authenticat|not logged in|please run \/login|\b401\b/i.test(failure),
      denials: list(data.permission_denials).map((d) => str(obj(d).tool_name) ?? "tool"),
      usage: {
        inputTokens: num(usage.input_tokens),
        outputTokens: num(usage.output_tokens),
        cacheReadTokens: num(usage.cache_read_input_tokens),
        cacheCreationTokens: num(usage.cache_creation_input_tokens),
        reportedCostUsd: num(data.total_cost_usd),
        turns: num(data.num_turns),
        durationMs: num(data.duration_ms),
        model: this.model,
        sessionId: this.sessionId,
        toolCalls: this.toolCalls,
      },
    };
  }
}
