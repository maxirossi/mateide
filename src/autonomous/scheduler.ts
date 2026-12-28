// Which task comes next. Pure over what is recorded: the same state gives the same answer.
import type { ExecutionController, Plan, PlanTask } from "./execution.ts";
import { lineage, rows } from "./lineage.ts";

/**
 * A task is done when a developer finished it, here or before the fork, after the last time it was sent back. An
 * interrupted attempt counts only if it did change files and every suite of the task passes on them now.
 */
export function doneTasks(c: ExecutionController, executionId: string): Set<string> {
  const levels = lineage(c.store, executionId);
  // Sent back: what had been done up to that invocation no longer counts.
  const redo = new Map<string, number>();
  for (const l of levels) {
    for (const r of rows(c.store, "SELECT key, data_json FROM ai_workflow_steps WHERE run_id = ? AND kind = 'redo'", l.executionId)) {
      redo.set(String(r.key), Math.max(redo.get(String(r.key)) ?? 0, (JSON.parse(String(r.data_json)) as { mark: number }).mark));
    }
  }
  const position = new Map(levels.flatMap((l) => rows(c.store, "SELECT rowid AS n, id FROM ai_invocations WHERE run_id = ?", l.executionId).map((r) => [String(r.id), Number(r.n)] as const)));
  const done = new Set<string>();
  const plan = c.plan(executionId);
  const head = c.view(executionId).head;
  for (const l of levels) {
    for (const i of c.ledger.invocations(l.executionId)) {
      if (i.role !== "developer" || !i.taskId || (l.invocations && !l.invocations.has(i.invocationId))) continue;
      if (position.get(i.invocationId)! <= (redo.get(i.taskId) ?? 0)) continue;
      if (i.status === "COMPLETED") done.add(i.taskId);
      else if (i.status === "UNKNOWN" && i.reconciledAt && i.outputRevision !== i.inputRevision && plan && head) {
        const task = plan.tasks.find((t) => t.id === i.taskId);
        const suites = plan.suites.filter((s) => s.mandatory && s.criteria.some((k) => task?.criteria.includes(k)));
        const results = c.results(executionId, head);
        if (suites.length && suites.every((s) => results.some((r) => r.suiteId === s.id && r.outcome === "PASSED"))) done.add(i.taskId);
      }
    }
  }
  return done;
}

export interface Schedule {
  next: PlanTask | null;
  pending: PlanTask[];
  /** Pending tasks with what they wait for. */
  blocked: { task: PlanTask; waitsFor: string[] }[];
}

export function schedule(plan: Plan, done: ReadonlySet<string>): Schedule {
  const pending = plan.tasks.filter((t) => !done.has(t.id));
  const blocked = pending.map((task) => ({ task, waitsFor: task.dependsOn.filter((d) => !done.has(d)) })).filter((b) => b.waitsFor.length);
  // Priority first, then the order of the plan.
  const ready = pending.filter((t) => t.dependsOn.every((d) => done.has(d))).sort((a, b) => (b.priority ?? 0) - (a.priority ?? 0) || plan.tasks.indexOf(a) - plan.tasks.indexOf(b));
  return { next: ready[0] ?? null, pending, blocked };
}

/** A task and everything that depends on it, directly or not. */
export function withDependents(plan: Plan, ids: Iterable<string>): string[] {
  const out = new Set(ids);
  for (let grew = true; grew;) {
    grew = false;
    for (const t of plan.tasks) {
      if (!out.has(t.id) && t.dependsOn.some((d) => out.has(d))) {
        out.add(t.id);
        grew = true;
      }
    }
  }
  return plan.tasks.map((t) => t.id).filter((id) => out.has(id));
}
