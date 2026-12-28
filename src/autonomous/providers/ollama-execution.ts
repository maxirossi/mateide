// Ollama seen through the provider contracts. It only infers: MateIDE keeps running every tool itself.
import { OllamaProvider, type InferenceProvider } from "../ollama.ts";
import { DEFAULT_PARAMS, type InferenceParams } from "../types.ts";
import type { AgentExecutionEvent, AgentExecutionProvider, AgentExecutionRequest, AIModel, AIProvider, ExecutionEventType, ProviderCapabilities, ProviderConfiguration, ProviderStatus, ValidationResult } from "./types.ts";

const CAPABILITIES: ProviderCapabilities = { type: "inference", execution: "local", structuredOutput: true, nativeFileTools: false };

export class OllamaExecutionProvider implements AIProvider, AgentExecutionProvider {
  id = "ollama" as const;
  name = "Ollama Local";
  type = "inference" as const;
  private inference: InferenceProvider;
  private params: InferenceParams;

  constructor(inference: InferenceProvider = new OllamaProvider(), params: InferenceParams = DEFAULT_PARAMS) {
    this.inference = inference;
    this.params = params;
  }

  async detect(): Promise<ProviderStatus> {
    const base = { id: this.id, name: this.name, executable: null, authentication: null, capabilities: CAPABILITIES };
    try {
      const version = await this.inference.version();
      const models = await this.listModels();
      return { ...base, version, state: models.length ? "AVAILABLE" : "INSTALLED", detail: models.length ? `${models.length} local models` : "No local model is installed." };
    } catch (e) {
      return { ...base, version: null, state: "UNAVAILABLE", detail: e instanceof Error ? e.message : String(e) };
    }
  }

  async getCapabilities(): Promise<ProviderCapabilities> {
    return CAPABILITIES;
  }

  async listModels(): Promise<AIModel[]> {
    return (await this.inference.listModels()).filter((m) => !m.remote).map((m) => ({ id: m.name, label: m.name }));
  }

  async validateConfiguration(config: ProviderConfiguration): Promise<ValidationResult> {
    try {
      await this.inference.assertLocalModel(config.model);
      return { ok: true };
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : String(e) };
    }
  }

  async *execute(req: AgentExecutionRequest, signal: AbortSignal): AsyncIterable<AgentExecutionEvent> {
    const event = (type: ExecutionEventType, payload: AgentExecutionEvent["payload"] = {}): AgentExecutionEvent =>
      ({ runId: req.runId, taskId: req.taskId, agentId: req.agentId, providerId: this.id, timestamp: new Date().toISOString(), type, payload });
    yield event("execution.started");
    try {
      const reply = await this.inference.chat({ model: req.model ?? "", messages: [{ role: "system", content: req.system }, { role: "user", content: req.prompt }], format: req.schema as never, params: this.params, signal });
      const usage = { inputTokens: reply.metrics.inputTokens, outputTokens: reply.metrics.outputTokens, cacheReadTokens: null, cacheCreationTokens: null, reportedCostUsd: null, turns: 1, durationMs: reply.metrics.totalMs, model: req.model, sessionId: null, toolCalls: 0 };
      yield event("execution.usage", { usage });
      yield event("execution.completed", { text: reply.content, usage });
    } catch (e) {
      yield signal.aborted ? event("execution.cancelled") : event("execution.failed", { detail: e instanceof Error ? e.message : String(e) });
    }
  }
}
