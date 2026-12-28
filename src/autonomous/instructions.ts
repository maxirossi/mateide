// What a person said, and what was decided, turned into the block a prompt carries. It is only text for the model: the
// sandbox, the permissions, the evidence and the gates never read it, so it cannot switch any of them off.
import type { Action, Scope } from "./checkpoints.ts";
import { lineage, rows } from "./lineage.ts";
import { TechnicalDecisions } from "./registry.ts";
import type { Store } from "./store.ts";

/** Highest first. */
export const PRECEDENCE = ["ENGINE_POLICY", "REQUIREMENTS", "HUMAN_INSTRUCTION", "TECHNICAL_DECISION"] as const;
/** APPROVE and OVERRIDE explain a judgement about evidence; they are not orders for later work. */
const CARRIED: Action[] = ["PAUSE", "RESUME", "RETRY", "REPLAN", "REJECT", "FORK"];

export interface Instruction { id: string; action: Action; scope: Scope; text: string }
export interface Composed { block: string; instructions: Instruction[]; decisionIds: string[] }

export function applicable(store: Store, executionId: string, at: { taskId: string | null; phase: string | null }): Instruction[] {
  return lineage(store, executionId).reverse().flatMap((l) =>
    rows(store, "SELECT * FROM ai_interventions WHERE run_id = ? ORDER BY rowid", l.executionId)
      .filter((r) => !l.interventions || l.interventions.has(String(r.id)))
      .filter((r) => CARRIED.includes(r.action as Action) && String(r.instructions))
      .filter((r) => {
        const scope = (r.scope ?? "REMAINING_EXECUTION") as Scope;
        if (scope === "BRANCH") return true;
        if (!l.own) return false;
        if (scope === "CURRENT_TASK") return r.task_id === at.taskId;
        return scope !== "CURRENT_PHASE" || r.phase === at.phase;
      })
      .map((r) => {
        const text = store.vault.get(`int:${r.id}`) ?? String(r.instructions);
        if (text.startsWith("[instruction not kept:")) throw new Error("TEXT_UNAVAILABLE: an instruction of the person was not kept. Give it again.");
        return { id: String(r.id), action: r.action as Action, scope: (r.scope ?? "REMAINING_EXECUTION") as Scope, text };
      }));
}

export function composeInstructions(store: Store, executionId: string, at: { taskId: string | null; phase: string | null }): Composed {
  const instructions = applicable(store, executionId, at);
  const decisions = new TechnicalDecisions(store).list(executionId).filter((d) => ["AUTO_APPROVED", "HUMAN_APPROVED", "REJECTED"].includes(d.status));
  if (!instructions.length && !decisions.length) return { block: "", instructions, decisionIds: [] };
  const lines = ["Order of precedence: 1) MateIDE's security, permission and validation rules, 2) the original requirements, 3) the instructions of the person, the latest first, 4) earlier technical decisions."];
  if (instructions.length) lines.push("Instructions of the person:", ...[...instructions].reverse().map((i) => `- [${i.action}, ${i.scope}] ${i.text}`));
  if (decisions.length) lines.push("Technical decisions:", ...decisions.map((d) => `- ${d.status === "REJECTED" ? "REJECTED, do not do this" : d.status === "HUMAN_APPROVED" ? "decided by the person" : "decided"}: ${d.title}. ${d.decision}`));
  return { block: lines.join("\n"), instructions, decisionIds: decisions.map((d) => d.id) };
}
