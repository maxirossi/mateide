// Run and task state machines. Every state change goes through here; anything not listed is a bug and throws.
import type { RunStatus, TaskStatus } from "./types.ts";

const RUN: Record<RunStatus, RunStatus[]> = {
  created: ["planning", "cancelled", "failed", "interrupted", "blocked"],
  planning: ["paused_usage_limit", "running", "waiting_permission", "paused", "failed", "blocked", "cancelled", "interrupted"],
  running: ["paused_usage_limit", "waiting_permission", "paused", "validating", "failed", "blocked", "cancelled", "interrupted"],
  waiting_permission: ["paused_usage_limit", "planning", "running", "validating", "failed", "blocked", "cancelled", "interrupted"],
  paused: ["planning", "running", "validating", "failed", "blocked", "cancelled", "interrupted"],
  validating: ["paused_usage_limit", "completed", "running", "waiting_permission", "paused", "failed", "blocked", "cancelled", "interrupted"],
  completed: [],
  failed: [],
  blocked: [],
  cancelled: [],
  // Only an explicit resume by the user leaves "interrupted".
  interrupted: ["planning", "running", "cancelled", "failed"],
  // The plan ran out of quota: the same, only an explicit resume leaves it.
  paused_usage_limit: ["planning", "running", "cancelled", "failed"],
};

const TASK: Record<TaskStatus, TaskStatus[]> = {
  pending: ["ready", "blocked", "cancelled"],
  ready: ["assigned", "blocked", "cancelled"],
  assigned: ["running", "blocked", "cancelled", "failed"],
  running: ["waiting_permission", "awaiting_qa", "retrying", "failed", "blocked", "cancelled"],
  waiting_permission: ["running", "awaiting_qa", "failed", "blocked", "cancelled"],
  awaiting_qa: ["passed", "retrying", "waiting_permission", "failed", "blocked", "cancelled"],
  retrying: ["assigned", "failed", "blocked", "cancelled"],
  // A passed task is reopened only when the final regression finds it broken.
  passed: ["retrying"],
  failed: [],
  blocked: ["ready"],
  cancelled: [],
};

export function assertRunTransition(from: RunStatus, to: RunStatus): void {
  if (from !== to && !RUN[from]?.includes(to)) throw new Error(`Invalid run transition: ${from} -> ${to}`);
}

export function assertTaskTransition(from: TaskStatus, to: TaskStatus): void {
  if (from !== to && !TASK[from]?.includes(to)) throw new Error(`Invalid task transition: ${from} -> ${to}`);
}

export const isFinalRun = (s: RunStatus): boolean => RUN[s].length === 0;

/** Returns the first dependency cycle or unknown reference found, or null when the graph is a DAG. */
export function graphError(tasks: { id: string; dependsOn: string[] }[]): string | null {
  const byId = new Map(tasks.map((t) => [t.id, t]));
  if (byId.size !== tasks.length) return "duplicate task id";
  const state = new Map<string, "open" | "done">();
  const visit = (id: string): string | null => {
    if (state.get(id) === "done") return null;
    if (state.get(id) === "open") return `circular dependency at ${id}`;
    state.set(id, "open");
    for (const d of byId.get(id)!.dependsOn) {
      if (!byId.has(d)) return `unknown dependency ${d}`;
      const err = visit(d);
      if (err) return err;
    }
    state.set(id, "done");
    return null;
  };
  for (const t of tasks) {
    const err = visit(t.id);
    if (err) return err;
  }
  return null;
}
