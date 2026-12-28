// Technical decisions with their explicit, summarised justification. No private reasoning of a model is asked for or
// kept. A decision is never edited: what happens to it afterwards is a new event or a new decision that replaces it, so
// a branch can think differently without touching its parent.
import { randomUUID } from "node:crypto";
import { person } from "./checkpoints.ts";
import { branchOf, lineage, rows } from "./lineage.ts";
import { clean } from "./ledger.ts";
import { nowIso, type Store } from "./store.ts";

export const CATEGORIES = ["ARCHITECTURE", "TECHNOLOGY", "DATABASE", "API_CONTRACT", "SECURITY", "TESTING", "IMPLEMENTATION", "DEPENDENCY", "OTHER"] as const;
export type Category = (typeof CATEGORIES)[number];
export type DecisionStatus = "PROPOSED" | "AUTO_APPROVED" | "HUMAN_APPROVED" | "REJECTED" | "SUPERSEDED";
export interface DecisionInput {
  category: Category; title: string; decision: string; rationale: string;
  alternatives?: string[]; consequences?: string; affectedFiles?: string[]; affectedTasks?: string[]; supersedesDecisionId?: string | null;
}
export interface TechnicalDecision extends Required<Omit<DecisionInput, "supersedesDecisionId">> {
  id: string; executionId: string; branchId: string | null; checkpointId: string | null; taskId: string | null; invocationId: string | null; agentId: string | null;
  status: DecisionStatus; supersedesDecisionId: string | null; createdAt: string;
}
export interface DecisionEvent { decisionId: string; executionId: string; status: DecisionStatus; actor: string; reason: string | null; at: string }
const APPROVED: DecisionStatus[] = ["AUTO_APPROVED", "HUMAN_APPROVED"];

export class TechnicalDecisions {
  store: Store;
  constructor(store: Store) {
    this.store = store;
  }

  /** What an agent says it decided. Who and where come from the recorded invocation, never from the reply. */
  propose(invocationId: string, d: DecisionInput): TechnicalDecision {
    const inv = rows(this.store, "SELECT run_id, COALESCE(plan_task_id, task_id) AS task_id, agent_id FROM ai_invocations WHERE id = ?", invocationId)[0];
    if (!inv) throw new Error("Unknown invocation.");
    const executionId = String(inv.run_id);
    const old = d.supersedesDecisionId ? this.get(executionId, d.supersedesDecisionId) : null;
    if (old) this.notAPersons(executionId, old.id);
    const checkpoint = rows(this.store, "SELECT checkpoint_id FROM ai_invocation_snapshots WHERE invocation_id = ?", invocationId)[0]?.checkpoint_id as string | null | undefined;
    return this.insert(executionId, d, { taskId: inv.task_id as string | null, invocationId, agentId: String(inv.agent_id), checkpointId: checkpoint ?? null }, "PROPOSED", `agent:${inv.agent_id}`, null);
  }
  /** A person decides, possibly replacing an earlier decision. Both stay, linked. */
  decide(executionId: string, d: DecisionInput, by: { createdBy: string; reason: string; checkpointId?: string | null; taskId?: string | null }): TechnicalDecision {
    person(by.createdBy);
    if (!by.reason?.trim()) throw new Error("Say why.");
    return this.insert(executionId, d, { taskId: by.taskId ?? null, invocationId: null, agentId: null, checkpointId: by.checkpointId ?? null }, "HUMAN_APPROVED", `person:${by.createdBy}`, by.reason);
  }
  private notAPersons(executionId: string, id: string) {
    if (this.history(executionId, id).some((e) => e.actor.startsWith("person:"))) throw new Error("An agent cannot replace what a person decided.");
  }
  autoApprove(executionId: string, id: string) {
    // The person may have confirmed the old decision after the replacement was proposed.
    const replaces = this.get(executionId, id).supersedesDecisionId;
    if (replaces) this.notAPersons(executionId, replaces);
    this.move(executionId, id, ["PROPOSED"], "AUTO_APPROVED", "mate-orchestrator", null);
  }
  approve(executionId: string, id: string, createdBy: string, reason: string) {
    person(createdBy);
    this.move(executionId, id, ["PROPOSED", "AUTO_APPROVED"], "HUMAN_APPROVED", `person:${createdBy}`, reason);
  }
  reject(executionId: string, id: string, createdBy: string, reason: string) {
    person(createdBy);
    if (!reason?.trim()) throw new Error("Say why.");
    this.move(executionId, id, ["PROPOSED", "AUTO_APPROVED", "HUMAN_APPROVED"], "REJECTED", `person:${createdBy}`, reason);
  }

  /** The decisions this execution can see, each with the status it has for it. */
  list(executionId: string): TechnicalDecision[] {
    const events = this.events(executionId);
    const status = new Map<string, DecisionStatus>();
    for (const e of events) status.set(e.decisionId, e.status);
    const found = [...status.keys()].map((id) => {
      const r = rows(this.store, "SELECT * FROM ai_decisions WHERE id = ?", id)[0];
      const json = <T>(k: string) => JSON.parse(String(r[k])) as T;
      return {
        id, executionId: String(r.run_id), branchId: r.branch_id as string | null, checkpointId: r.checkpoint_id as string | null, taskId: r.task_id as string | null, invocationId: r.invocation_id as string | null, agentId: r.agent_id as string | null,
        category: r.category as Category, title: String(r.title), decision: String(r.decision), rationale: String(r.rationale), alternatives: json<string[]>("alternatives_json"), consequences: String(r.consequences),
        affectedFiles: json<string[]>("files_json"), affectedTasks: json<string[]>("tasks_json"), status: status.get(id)!, supersedesDecisionId: r.supersedes_id as string | null, createdAt: String(r.created_at),
      };
    });
    // Only a replacement that was accepted replaces anything.
    const replaced = new Set(found.filter((d) => APPROVED.includes(d.status)).map((d) => d.supersedesDecisionId));
    return found.map((d) => (replaced.has(d.id) ? { ...d, status: "SUPERSEDED" as const } : d));
  }
  get(executionId: string, id: string): TechnicalDecision {
    const d = this.list(executionId).find((x) => x.id === id);
    if (!d) throw new Error("That decision is not visible to this execution.");
    return d;
  }
  history(executionId: string, id: string): DecisionEvent[] {
    return this.events(executionId).filter((e) => e.decisionId === id);
  }

  private events(executionId: string): DecisionEvent[] {
    return lineage(this.store, executionId).flatMap((l) => rows(this.store, "SELECT * FROM ai_decision_events WHERE run_id = ? AND seq <= ?", l.executionId, l.decisionMark))
      .sort((a, b) => Number(a.seq) - Number(b.seq))
      .map((r) => ({ decisionId: String(r.decision_id), executionId: String(r.run_id), status: r.status as DecisionStatus, actor: String(r.actor), reason: r.reason as string | null, at: String(r.at) }));
  }
  private event(executionId: string, id: string, status: DecisionStatus, actor: string, reason: string | null) {
    this.store.run("INSERT INTO ai_decision_events (decision_id, run_id, status, actor, reason, at) VALUES (?,?,?,?,?,?)", id, executionId, status, actor, reason && clean(reason), nowIso());
  }
  private move(executionId: string, id: string, from: DecisionStatus[], to: DecisionStatus, actor: string, reason: string | null) {
    const d = this.get(executionId, id);
    if (!from.includes(d.status)) throw new Error(`A ${d.status} decision cannot become ${to}.`);
    this.event(executionId, id, to, actor, reason);
  }
  private insert(executionId: string, d: DecisionInput, from: { taskId: string | null; invocationId: string | null; agentId: string | null; checkpointId: string | null }, status: DecisionStatus, actor: string, reason: string | null): TechnicalDecision {
    if (!this.store.getRun(executionId)) throw new Error("Unknown execution.");
    if (!CATEGORIES.includes(d.category)) throw new Error("Unknown category.");
    if (![d.title, d.decision, d.rationale].every((t) => typeof t === "string" && t.trim())) throw new Error("A decision needs a title, the decision and its justification.");
    if (d.supersedesDecisionId && this.get(executionId, d.supersedesDecisionId).status === "SUPERSEDED") throw new Error("That decision was already replaced.");
    const list = (v: string[] = []) => JSON.stringify(v.slice(0, 100).map((x) => clean(x, 500)));
    const id = randomUUID();
    this.store.tx(() => {
      this.store.run("INSERT INTO ai_decisions (id, run_id, branch_id, checkpoint_id, task_id, invocation_id, agent_id, category, title, decision, rationale, alternatives_json, consequences, files_json, tasks_json, supersedes_id, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
        id, executionId, branchOf(this.store, executionId)?.id ?? null, from.checkpointId, from.taskId, from.invocationId, from.agentId, d.category, clean(d.title, 200), clean(d.decision), clean(d.rationale), list(d.alternatives), clean(d.consequences ?? ""), list(d.affectedFiles), list(d.affectedTasks), d.supersedesDecisionId ?? null, nowIso());
      this.event(executionId, id, status, actor, reason);
    });
    return this.get(executionId, id);
  }
}
