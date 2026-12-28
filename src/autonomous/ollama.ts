// Native Ollama REST client, loopback only. Cloud-backed models are refused: they would send code off the machine.
import type { AgentExecutionEvent, AgentExecutionRequest } from "./providers/types.ts";
import type { Schema } from "./schema.ts";
import type { InferenceParams, OllamaModelInfo } from "./types.ts";

export const DEFAULT_ENDPOINT = "http://127.0.0.1:11434";
const MAX_RESPONSE_CHARS = 200_000;

export interface ChatMessage { role: "system" | "user" | "assistant"; content: string }
export interface ChatRequest {
  model: string; messages: ChatMessage[]; format?: Schema; params: InferenceParams; signal: AbortSignal;
  /** Only agent runtimes use it: who is asking, where, and where to report. */
  execution?: { runId: string; taskId: string | null; agentId: string; cwd: string; maxBudgetUsd?: number; onEvent?: (e: AgentExecutionEvent) => void };
}
/** null = not reported by the provider. */
export interface ProviderMetrics {
  inputTokens: number | null;
  outputTokens: number | null;
  promptEvalMs: number | null;
  evalMs: number | null;
  loadMs: number | null;
  totalMs: number | null;
  ttftMs: number | null;
  cacheReadTokens?: number | null;
  cacheCreationTokens?: number | null;
  reportedCostUsd?: number | null;
  turns?: number | null;
  sessionId?: string | null;
  toolCalls?: number;
}
export interface ChatResult { content: string; doneReason: string; metrics: ProviderMetrics }

export interface InferenceProvider {
  /** Set by agent runtimes: they can also edit files themselves, inside a folder MateIDE prepares. */
  execute?(request: AgentExecutionRequest, signal: AbortSignal): AsyncIterable<AgentExecutionEvent>;
  version(signal?: AbortSignal): Promise<string>;
  listModels(signal?: AbortSignal): Promise<OllamaModelInfo[]>;
  /** Throws if the model is missing or runs in the cloud. */
  assertLocalModel(model: string, signal?: AbortSignal): Promise<void>;
  unload?(model: string): Promise<void>;
  chat(req: ChatRequest): Promise<ChatResult>;
}

export class ProviderError extends Error {
  code: "unavailable" | "model" | "cloud_model" | "context_overflow" | "incomplete" | "request" | "rate_limited";
  /** Partial output, when the stream broke midway. */
  partial: string;
  constructor(code: ProviderError["code"], message: string, partial = "") {
    super(message);
    this.code = code;
    this.partial = partial;
  }
}

export function loopbackEndpoint(raw: string): string {
  const url = new URL(raw);
  const host = url.hostname.replace(/^\[|\]$/g, "");
  if (url.protocol !== "http:" || url.username || url.password || !(host === "localhost" || host === "::1" || /^127(\.\d{1,3}){3}$/.test(host))) {
    throw new ProviderError("request", "Only a local (loopback) Ollama endpoint is allowed.");
  }
  return url.origin;
}

const isCloudName = (name: string) => /[:-]cloud$/i.test(name);
const ms = (ns: unknown): number | null => (typeof ns === "number" ? Math.round(ns / 1e6) : null);
const num = (v: unknown): number | null => (typeof v === "number" ? v : null);

interface TagModel { name: string; size?: number; remote_host?: string; remote_model?: string; details?: { parameter_size?: string; quantization_level?: string } }
interface ChatLine { message?: { content?: string }; done?: boolean; done_reason?: string; error?: string; prompt_eval_count?: number; eval_count?: number; prompt_eval_duration?: number; eval_duration?: number; load_duration?: number; total_duration?: number }

export class OllamaProvider implements InferenceProvider {
  base: string;
  constructor(endpoint = DEFAULT_ENDPOINT) {
    this.base = loopbackEndpoint(endpoint);
  }

  private async request(path: string, init: RequestInit): Promise<Response> {
    let res: Response;
    try {
      res = await fetch(this.base + path, { ...init, redirect: "error" });
    } catch (e) {
      if (init.signal?.aborted) throw e;
      throw new ProviderError("unavailable", `Ollama is not reachable at ${this.base}.`);
    }
    if (!res.ok) {
      const body = (await res.text().catch(() => "")).slice(0, 300);
      const code = res.status === 404 ? "model" : /too long|context/i.test(body) ? "context_overflow" : "request";
      throw new ProviderError(code, `Ollama ${path} answered ${res.status}: ${body}`);
    }
    return res;
  }

  async version(signal?: AbortSignal): Promise<string> {
    const data = (await (await this.request("/api/version", { signal: signal ?? AbortSignal.timeout(5000) })).json().catch(() => ({}))) as { version?: unknown };
    if (typeof data.version !== "string") throw new ProviderError("unavailable", `The service at ${this.base} is not Ollama.`);
    return data.version;
  }

  async listModels(signal?: AbortSignal): Promise<OllamaModelInfo[]> {
    const data = (await (await this.request("/api/tags", { signal: signal ?? AbortSignal.timeout(10_000) })).json()) as { models?: TagModel[] };
    return (data.models ?? []).map((m) => ({
      name: m.name,
      sizeBytes: m.size ?? 0,
      parameterSize: m.details?.parameter_size ?? null,
      quantization: m.details?.quantization_level ?? null,
      remote: isCloudName(m.name) || !!m.remote_host || !!m.remote_model,
    }));
  }

  async assertLocalModel(model: string, signal?: AbortSignal): Promise<void> {
    if (isCloudName(model)) throw new ProviderError("cloud_model", `${model} is a cloud model and is not allowed.`);
    const listed = (await this.listModels(signal)).find((m) => m.name === model);
    if (!listed) throw new ProviderError("model", `Model ${model} is not installed.`);
    const res = await this.request("/api/show", { method: "POST", body: JSON.stringify({ model }), signal: signal ?? AbortSignal.timeout(10_000) });
    const show = (await res.json()) as { remote_host?: string; remote_model?: string; capabilities?: string[] };
    if (listed.remote || show.remote_host || show.remote_model) throw new ProviderError("cloud_model", `${model} is a cloud model and is not allowed.`);
    if (show.capabilities && !show.capabilities.includes("completion")) throw new ProviderError("model", `${model} cannot generate text.`);
  }

  /** Cancelling a request does not stop a computation already under way; unloading the model does. */
  async unload(model: string): Promise<void> {
    await this.request("/api/generate", { method: "POST", body: JSON.stringify({ model, keep_alive: 0 }), signal: AbortSignal.timeout(60_000) });
  }

  async chat(req: ChatRequest): Promise<ChatResult> {
    const started = Date.now();
    const res = await this.request("/api/chat", {
      method: "POST",
      signal: req.signal,
      body: JSON.stringify({
        model: req.model,
        messages: req.messages,
        format: req.format,
        stream: true,
        truncate: false, // never let the server drop part of the requirement or the files
        keep_alive: "10m",
        options: { num_ctx: req.params.numCtx, num_thread: req.params.numThread, temperature: req.params.temperature, num_predict: req.params.numPredict },
      }),
    });
    let content = "";
    let buffer = "";
    let ttftMs: number | null = null;
    let last: ChatLine | null = null;
    const decoder = new TextDecoder();
    const take = (line: string) => {
      if (!line.trim()) return;
      const data = JSON.parse(line) as ChatLine;
      if (data.error) throw new ProviderError("request", data.error.slice(0, 300), content);
      if (data.message?.content) {
        ttftMs ??= Date.now() - started;
        content += data.message.content;
      }
      if (content.length > MAX_RESPONSE_CHARS) throw new ProviderError("request", "The response is too large.", content.slice(0, 1000));
      if (data.done) last = data;
    };
    try {
      for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
        buffer += decoder.decode(chunk, { stream: true });
        let i: number;
        while ((i = buffer.indexOf("\n")) >= 0) {
          take(buffer.slice(0, i));
          buffer = buffer.slice(i + 1);
        }
        if (buffer.length > MAX_RESPONSE_CHARS) throw new ProviderError("request", "A response line is too large.");
      }
      take(buffer);
    } catch (e) {
      if (e instanceof ProviderError || req.signal.aborted) throw e;
      throw new ProviderError("incomplete", "The response stream was interrupted.", content);
    }
    const done = last as ChatLine | null;
    if (!done) throw new ProviderError("incomplete", "The response ended without completion.", content);
    return {
      content,
      doneReason: done.done_reason ?? "stop",
      metrics: {
        inputTokens: num(done.prompt_eval_count),
        outputTokens: num(done.eval_count),
        promptEvalMs: ms(done.prompt_eval_duration),
        evalMs: ms(done.eval_duration),
        loadMs: ms(done.load_duration),
        totalMs: ms(done.total_duration),
        ttftMs,
      },
    };
  }
}
