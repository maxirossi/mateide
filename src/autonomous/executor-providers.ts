// One contract for every provider the executor can call. All of them already speak AgentExecutionProvider; what is added
// here is what the executor has to know before calling: what it can do, what it will receive and whether it may run.
// Nothing here switches provider, model or billing on its own.
import type { AgentExecutionEvent, AgentExecutionProvider, AgentExecutionRequest } from "./providers/types.ts";
import { DEFAULT_PARAMS, type InferenceParams } from "./types.ts";

export interface Readiness { ok: boolean; code?: "BILLING" | "CONSENT" | "PROVIDER_UNAVAILABLE"; detail?: string }
export interface ExecutorProvider extends AgentExecutionProvider {
  id: "claude-code" | "ollama" | "fake";
  /** Project content leaves this machine. */
  external: boolean;
  capabilities: { structuredOutput: boolean; nativeFileTools: boolean };
  maxInputTokens: number;
  /** The generation settings it will really use; null where it does not let them be chosen. */
  params(): Record<string, number | null>;
  /** No inference. */
  preflight(o: { model: string; workspace: string }): Promise<Readiness>;
}

/** Claude Code through the official CLI. `assertLocalModel` runs the existing subscription-only billing check. */
export function claudeExecutor(cli: AgentExecutionProvider & { assertLocalModel(model: string): Promise<void> }, o: { consent: (workspace: string) => boolean; maxTurns?: number; maxInputTokens?: number }): ExecutorProvider {
  return {
    id: "claude-code", external: true, capabilities: { structuredOutput: true, nativeFileTools: true }, maxInputTokens: o.maxInputTokens ?? 100_000,
    params: () => ({ temperature: null, maxTurns: o.maxTurns ?? 12 }),
    async preflight({ model, workspace }) {
      if (!o.consent(workspace)) return { ok: false, code: "CONSENT", detail: "This folder has not been authorised to be sent to Claude." };
      try {
        await cli.assertLocalModel(model);
        return { ok: true };
      } catch (e) {
        const code = (e as { code?: string }).code === "billing" ? "BILLING" : "PROVIDER_UNAVAILABLE";
        return { ok: false, code, detail: e instanceof Error ? e.message : String(e) };
      }
    },
    execute: (request: AgentExecutionRequest, signal: AbortSignal) => cli.execute(request, signal),
  };
}

export function ollamaExecutor(local: AgentExecutionProvider & { validateConfiguration(c: { model: string }): Promise<{ ok: true } | { ok: false; error: string }> }, params: InferenceParams = DEFAULT_PARAMS): ExecutorProvider {
  return {
    id: "ollama", external: false, capabilities: { structuredOutput: true, nativeFileTools: false }, maxInputTokens: params.numCtx - params.numPredict - 100,
    params: () => ({ ...params }),
    async preflight({ model }) {
      const valid = await local.validateConfiguration({ model });
      return valid.ok ? { ok: true } : { ok: false, code: "PROVIDER_UNAVAILABLE", detail: valid.error };
    },
    execute: (request, signal) => local.execute(request, signal),
  };
}

/** For tests and examples: the script plays the provider. */
export function fakeProvider(script: (request: AgentExecutionRequest, signal: AbortSignal) => AsyncIterable<AgentExecutionEvent>, more: Partial<ExecutorProvider> = {}): ExecutorProvider {
  return {
    id: "fake", external: false, capabilities: { structuredOutput: true, nativeFileTools: true }, maxInputTokens: 50_000,
    params: () => ({ temperature: 0 }), preflight: async () => ({ ok: true }), execute: script, ...more,
  };
}
