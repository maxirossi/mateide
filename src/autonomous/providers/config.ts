// The AI settings of a project. They choose a provider and a model; they never authorize anything and hold no secret.
// No runtime imports: the renderer uses it too.
import type { ProviderId } from "../types.ts";

export const PROVIDER_IDS: readonly ProviderId[] = ["claude-code", "ollama"];
export const PROVIDER_NAMES: Record<ProviderId, string> = { "claude-code": "Claude Code CLI", ollama: "Ollama Local" };
export const EXTERNAL_PROVIDERS: readonly ProviderId[] = ["claude-code"];

export interface AgentOverride { provider: ProviderId; model: string }

export interface AIConfig {
  enabled: boolean;
  defaultProvider: ProviderId;
  defaultModel: string;
  executionMode: "autonomous";
  agentPreset: string;
  agentCatalogVersion: "v3";
  maxConcurrentAgents: 1;
  allowProviderFallback: false;
  /** Agents not listed inherit the default. */
  agents: Record<string, AgentOverride>;
}

const MODEL = /^[\w.:/\[\]-]{1,120}$/;

export function defaultAIConfig(provider: ProviderId, model: string, preset = "minimal"): AIConfig {
  return { enabled: true, defaultProvider: provider, defaultModel: model, executionMode: "autonomous", agentPreset: preset, agentCatalogVersion: "v3", maxConcurrentAgents: 1, allowProviderFallback: false, agents: {} };
}

export function sanitizeOverrides(raw: unknown): Record<string, AgentOverride> {
  const out: Record<string, AgentOverride> = {};
  if (!raw || typeof raw !== "object") return out;
  for (const [agent, value] of Object.entries(raw as Record<string, Partial<AgentOverride> | null>)) {
    if (!/^mate-[a-z0-9-]{1,40}$/.test(agent) || !value || !PROVIDER_IDS.includes(value.provider as ProviderId)) continue;
    if (typeof value.model !== "string" || !MODEL.test(value.model)) continue;
    out[agent] = { provider: value.provider as ProviderId, model: value.model };
  }
  return out;
}

/** Whatever came from disk or from the screen, as a safe configuration or nothing. */
export function sanitizeAIConfig(raw: unknown): AIConfig | null {
  const c = raw as Partial<AIConfig> | null | undefined;
  if (!c || typeof c !== "object" || !PROVIDER_IDS.includes(c.defaultProvider as ProviderId)) return null;
  if (typeof c.defaultModel !== "string" || !MODEL.test(c.defaultModel)) return null;
  const preset = typeof c.agentPreset === "string" && /^[a-z]{1,20}$/.test(c.agentPreset) ? c.agentPreset : "minimal";
  return { ...defaultAIConfig(c.defaultProvider as ProviderId, c.defaultModel, preset), enabled: c.enabled !== false, agents: sanitizeOverrides(c.agents) };
}
