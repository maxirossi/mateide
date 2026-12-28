// Under which conditions each invocation was made. The record is computed from the very request the provider receives,
// written before it is sent, and closed once. What a provider does not tell stays null: nothing is guessed about the
// context a model adds on its own.
import type { ExecutionController } from "./execution.ts";
import { DISABLED_HASH, disabledContent, getContent, putContent, recordAgentVersion } from "./content.ts";
import { composeInstructions } from "./instructions.ts";
import type { NewInvocation, Outcome, TokenUsage } from "./ledger.ts";
import { branchOf, rows } from "./lineage.ts";
import type { Revision } from "./revision.ts";
import { nowIso } from "./store.ts";
import type { AgentProfile } from "./types.ts";

export interface PreparedRequest {
  system: string | null;
  /** The template the prompt was built from, when there is one. */
  template: string | null;
  prompt: string;
  files?: { path: string; sha256: string; included: boolean }[];
  /** null = not known. An empty list is a known "no tools". */
  tools: readonly string[] | null;
  params: Record<string, number | string | boolean | null> | null;
  permissions: unknown;
  providerConfig: unknown;
  sharedContract: unknown;
  validationPolicy?: unknown;
  /** What of the context went in and what was left out, by name. */
  context?: unknown;
  /** How this project keeps prompts. */
  retention?: RetentionMode;
}
export type RetentionMode = "FULL_REDACTED" | "HASH_ONLY" | "DISABLED";
/** What the provider is given: exactly what was recorded. */
export interface SentRequest { invocationId: string; system: string | null; prompt: string; tools: readonly string[] | null; params: PreparedRequest["params"] }
export interface ProviderReply { response: string | null; sessionId?: string | null; usage?: TokenUsage | null; declared?: unknown; modelVersion?: string | null; status?: Outcome["status"]; error?: string | null }

export interface InvocationSnapshot {
  invocationId: string; executionId: string; branchId: string | null; checkpointId: string | null; taskId: string | null;
  agentId: string; agentVersion: number; agentDefinitionHash: string; promptTemplateHash: string | null; effectivePromptHash: string | null; systemPromptHash: string | null; contextManifestHash: string;
  provider: string; model: string; modelVersion: string | null; generationParameters: PreparedRequest["params"]; toolsHash: string | null; permissionsHash: string | null; providerConfigHash: string | null;
  validationPolicyHash: string | null; sharedContractHash: string | null; inputRevision: string; createdAt: string;
  /** State of the execution when it was invoked. */
  phase: string | null;
  outputRevision: string | null; responseHash: string | null; usage: TokenUsage | null; durationMs: number | null; outcome: string | null;
  interventionIds: string[];
  retention: RetentionMode;
}

export class Provenance {
  c: ExecutionController;
  constructor(controller: ExecutionController) {
    this.c = controller;
  }

  /**
   * The one way to call a provider with a record of it. Human instructions and decisions are added to the prompt here,
   * so what is recorded as incorporated was really in it.
   */
  async invoke<T extends ProviderReply>(n: NewInvocation & { agent: AgentProfile }, request: PreparedRequest, send: (sent: SentRequest) => Promise<T>, after: () => Revision, statusOf?: (e: unknown) => Outcome["status"]): Promise<T & { invocationId: string }> {
    const { agent, ...invocation } = n;
    if (agent.id !== n.agentId) throw new Error("The definition is not of the agent being invoked.");
    let id = "";
    let reply: T | null = null;
    try {
      return await this.c.ledger.invoke<T>({ ...invocation }, async (invocationId) => {
        id = invocationId;
        const sent = this.c.store.tx(() => this.record(invocationId, n, request));
        return (reply = await send(sent));
      }, after, statusOf);
    } finally {
      if (id) this.close(id, reply as ProviderReply | null);
    }
  }

  private record(invocationId: string, n: NewInvocation & { agent: AgentProfile }, request: PreparedRequest): SentRequest {
    const { db } = this.c.store;
    const state = (rows(this.c.store, "SELECT state, resume_to FROM ai_runs WHERE id = ?", n.executionId)[0].state ?? null) as string | null;
    const human = composeInstructions(this.c.store, n.executionId, { taskId: n.taskId ?? null, phase: state });
    const prompt = human.block ? `${request.prompt}\n\n${human.block}` : request.prompt;
    const hash = (v: unknown) => (v === null || v === undefined ? null : putContent(db, v).hash);
    // Prompts and whatever repeats their text follow the project's policy; ids and configuration are always kept.
    const retention = request.retention ?? "FULL_REDACTED";
    const text = (v: unknown) => (v === null || v === undefined ? null : retention === "DISABLED" ? disabledContent(db) : putContent(db, v, { keep: retention === "FULL_REDACTED" }).hash);
    const agent = recordAgentVersion(db, n.agent.id, n.agent);
    const branch = branchOf(this.c.store, n.executionId);
    const checkpoint = (rows(this.c.store, "SELECT id FROM ai_execution_checkpoints WHERE run_id = ? ORDER BY sequence DESC LIMIT 1", n.executionId)[0]?.id ?? branch?.checkpointId ?? null) as string | null;
    const manifest = { files: request.files ?? [], instructionIds: human.instructions.map((i) => i.id), instructions: retention === "DISABLED" ? [] : human.instructions.map((i) => text(i.text)!), decisionIds: human.decisionIds, context: request.context ?? null, retention };
    const policy = request.validationPolicy ?? (state ? { ...this.c.contract(n.executionId), criteria: this.c.plan(n.executionId)?.criteria ?? [], suites: this.c.plan(n.executionId)?.suites ?? [] } : null);
    const params = request.params && JSON.stringify(request.params);
    this.c.store.run("INSERT INTO ai_invocation_snapshots (invocation_id, run_id, branch_id, checkpoint_id, task_id, agent_id, agent_version, agent_definition_hash, prompt_template_hash, effective_prompt_hash, system_prompt_hash, context_manifest_hash, provider, model, generation_parameters_json, tools_hash, permissions_hash, provider_config_hash, validation_policy_hash, shared_contract_hash, input_revision, phase, started_ms, created_at, retention) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
      invocationId, n.executionId, branch?.id ?? null, checkpoint, n.taskId ?? null, n.agent.id, agent.version, agent.hash, text(request.template), text(prompt), text(request.system), putContent(db, manifest).hash,
      n.provider, n.model, params, hash(request.tools), hash(request.permissions), hash(request.providerConfig), text(policy), text(request.sharedContract), n.inputRevision, state, this.c.clock(), nowIso(), retention);
    for (const h of manifest.instructions) this.c.store.run("INSERT OR IGNORE INTO ai_snapshot_refs (invocation_id, hash) VALUES (?,?)", invocationId, h);
    for (const i of human.instructions) this.c.store.run("INSERT INTO ai_invocation_interventions (invocation_id, intervention_id) VALUES (?,?)", invocationId, i.id);
    return Object.freeze({ invocationId, system: request.system, prompt, tools: request.tools && Object.freeze([...request.tools]), params: request.params && Object.freeze({ ...request.params }) });
  }

  private close(invocationId: string, reply: ProviderReply | null) {
    const inv = this.c.ledger.invocation(invocationId);
    const start = rows(this.c.store, "SELECT started_ms FROM ai_invocation_snapshots WHERE invocation_id = ? AND outcome IS NULL", invocationId)[0];
    if (!inv || !start || inv.status === "PENDING" || inv.status === "RUNNING") return;
    this.c.store.tx(() => {
      const retention = rows(this.c.store, "SELECT retention FROM ai_invocation_snapshots WHERE invocation_id = ?", invocationId)[0].retention ?? "FULL_REDACTED";
      const response = typeof reply?.response !== "string" ? null : retention === "DISABLED" ? disabledContent(this.c.store.db) : putContent(this.c.store.db, reply.response, { keep: retention === "FULL_REDACTED" }).hash;
      this.c.store.run("UPDATE ai_invocation_snapshots SET output_revision = ?, response_hash = ?, usage_json = ?, duration_ms = ?, outcome = ?, model_version = ? WHERE invocation_id = ?",
        inv.outputRevision, response, inv.usage ? JSON.stringify(inv.usage) : null, Math.max(0, this.c.clock() - Number(start.started_ms)), inv.status, reply?.modelVersion ?? null, invocationId);
    });
  }

  // ---- reading

  /** null for work done before snapshots existed, or outside invoke(). */
  snapshot(invocationId: string): InvocationSnapshot | null {
    const r = rows(this.c.store, "SELECT * FROM ai_invocation_snapshots WHERE invocation_id = ?", invocationId)[0];
    if (!r) return null;
    const s = (k: string) => (r[k] === DISABLED_HASH ? null : (r[k] as string | null));
    return {
      invocationId, executionId: String(r.run_id), branchId: s("branch_id"), checkpointId: s("checkpoint_id"), taskId: s("task_id"), agentId: String(r.agent_id), agentVersion: Number(r.agent_version), agentDefinitionHash: String(r.agent_definition_hash),
      promptTemplateHash: s("prompt_template_hash"), effectivePromptHash: s("effective_prompt_hash"), systemPromptHash: s("system_prompt_hash"), contextManifestHash: String(r.context_manifest_hash),
      provider: String(r.provider), model: String(r.model), modelVersion: s("model_version"), generationParameters: r.generation_parameters_json ? JSON.parse(String(r.generation_parameters_json)) : null,
      toolsHash: s("tools_hash"), permissionsHash: s("permissions_hash"), providerConfigHash: s("provider_config_hash"), validationPolicyHash: s("validation_policy_hash"), sharedContractHash: s("shared_contract_hash"),
      inputRevision: String(r.input_revision), phase: s("phase"), createdAt: String(r.created_at), outputRevision: s("output_revision"), responseHash: s("response_hash"), usage: r.usage_json ? (JSON.parse(String(r.usage_json)) as TokenUsage) : null,
      durationMs: r.duration_ms as number | null, outcome: s("outcome"), retention: (r.retention ?? "FULL_REDACTED") as RetentionMode,
      interventionIds: rows(this.c.store, "SELECT intervention_id FROM ai_invocation_interventions WHERE invocation_id = ?", invocationId).map((x) => String(x.intervention_id)),
    };
  }
  content(hash: string): string | null {
    return getContent(this.c.store.db, hash);
  }

  // ---- agent versions

  agentVersions(agentId: string): { version: number; definitionHash: string; createdAt: string }[] {
    return rows(this.c.store, "SELECT * FROM ai_agent_versions WHERE agent_id = ? ORDER BY version", agentId).map((r) => ({ version: Number(r.version), definitionHash: String(r.definition_hash), createdAt: String(r.created_at) }));
  }
  /** Fields that differ; long texts as the lines only one side has. */
  diffAgent(agentId: string, a: number, b: number): { field: string; before: unknown; after: unknown }[] {
    const read = (v: number) => {
      const found = this.agentVersions(agentId).find((x) => x.version === v);
      if (!found) throw new Error(`${agentId} has no version ${v}.`);
      return JSON.parse(this.content(found.definitionHash)!) as Record<string, unknown>;
    };
    const [x, y] = [read(a), read(b)];
    return [...new Set([...Object.keys(x), ...Object.keys(y)])].sort().filter((k) => JSON.stringify(x[k]) !== JSON.stringify(y[k])).map((field) => {
      const [before, after] = [x[field], y[field]];
      if (typeof before !== "string" || typeof after !== "string" || !`${before}${after}`.includes("\n")) return { field, before, after };
      const [l, r] = [before.split("\n"), after.split("\n")];
      return { field, before: l.filter((line) => !r.includes(line)), after: r.filter((line) => !l.includes(line)) };
    });
  }
  /** Which version each agent used in an execution (a branch is an execution). */
  versionsUsed(executionId: string): { agentId: string; version: number; invocations: number }[] {
    return rows(this.c.store, "SELECT agent_id, agent_version, COUNT(*) AS n FROM ai_invocation_snapshots WHERE run_id = ? GROUP BY agent_id, agent_version ORDER BY agent_id, agent_version", executionId)
      .map((r) => ({ agentId: String(r.agent_id), version: Number(r.agent_version), invocations: Number(r.n) }));
  }
  executionsUsing(agentId: string, version: number): { executionId: string; branchId: string | null; invocations: number }[] {
    return rows(this.c.store, "SELECT run_id, branch_id, COUNT(*) AS n FROM ai_invocation_snapshots WHERE agent_id = ? AND agent_version = ? GROUP BY run_id, branch_id ORDER BY MIN(started_ms)", agentId, version)
      .map((r) => ({ executionId: String(r.run_id), branchId: r.branch_id as string | null, invocations: Number(r.n) }));
  }
}
