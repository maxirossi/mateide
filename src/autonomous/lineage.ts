// What an execution can see: everything of its own, and of each ancestor only what existed at the checkpoint the next
// generation was forked from. Later work of a parent is never visible to a branch.
import type { Store } from "./store.ts";

export interface Level { executionId: string; own: boolean; invocations: Set<string> | null; interventions: Set<string> | null; decisionMark: number }
type Row = Record<string, string | number | null>;

export const rows = (store: Store, sql: string, ...p: (string | number | null)[]): Row[] => store.db.prepare(sql).all(...p) as Row[];

export function branchOf(store: Store, executionId: string): { id: string; parentExecutionId: string; checkpointId: string } | null {
  const r = rows(store, "SELECT id, parent_run_id, parent_checkpoint_id FROM ai_branches WHERE run_id = ?", executionId)[0];
  return r ? { id: String(r.id), parentExecutionId: String(r.parent_run_id), checkpointId: String(r.parent_checkpoint_id) } : null;
}

/** The execution first, then its ancestors. */
export function lineage(store: Store, executionId: string): Level[] {
  const levels: Level[] = [{ executionId, own: true, invocations: null, interventions: null, decisionMark: Number.MAX_SAFE_INTEGER }];
  let mark = Number.MAX_SAFE_INTEGER;
  for (let b = branchOf(store, executionId); b; b = branchOf(store, b.parentExecutionId)) {
    const cp = rows(store, "SELECT seen_invocations, seen_interventions, decision_mark, created_at FROM ai_execution_checkpoints WHERE id = ?", b.checkpointId)[0];
    // Checkpoints taken before these marks existed are bounded by their time.
    const ids = (column: string, table: string) => new Set<string>(cp[column] !== null ? (JSON.parse(String(cp[column])) as string[])
      : rows(store, `SELECT id FROM ${table} WHERE run_id = ? AND ${table === "ai_invocations" ? "started_at" : "created_at"} <= ?`, b!.parentExecutionId, cp.created_at).map((r) => String(r.id)));
    mark = Math.min(mark, Number(cp.decision_mark ?? 0));
    levels.push({ executionId: b.parentExecutionId, own: false, invocations: ids("seen_invocations", "ai_invocations"), interventions: ids("seen_interventions", "ai_interventions"), decisionMark: mark });
  }
  return levels;
}
