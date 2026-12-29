// The governance rules of the loop, decided from records: increment gates, consultations, traceability and the last
// check before completion. The loop asks what is missing; nothing an agent says moves a state.
import type { AgentRole } from "../context-builder.ts";
import { canonical, sha256 } from "../content.ts";
import type { ExecutionController, Plan, PlanTask } from "../execution.ts";
import { testRef } from "../gatePolicy.ts";
import type { Invocation } from "../ledger.ts";
import { lineage, rows } from "../lineage.ts";
import { PRODUCT } from "../revision.ts";
import { doneTasks } from "../scheduler.ts";
import { contractOf, ON_DEMAND, type ConsultPhase, type TeamProfile } from "./roster.ts";
import type { TraceRow } from "./trace.ts";

export interface GovernanceConfig { profile: TeamProfile; extra?: string[] }

/** Who answers for each engine role in a governed execution. */
export const DEFAULT_AGENT: Partial<Record<AgentRole, string>> = {
  analyst: "mate-business-analyst", planner: "mate-planner", architect: "mate-architect", test_author: "mate-tester", developer: "mate-developer",
  validator: "mate-validator", diagnostician: "mate-debugger", debugger: "mate-debugger", reviewer: "mate-reviewer", qa: "mate-qa",
  increment_review: "mate-reviewer", increment_qa: "mate-qa",
};

export type Gate = "increment_review" | "increment_qa";
/**
 * The invocations whose work counts for this execution: its own and those a branch inherited from before it forked.
 * An answer the engine rejected is marked REJECTED: it was asked, and it is not work done.
 */
export function history(c: ExecutionController, id: string): Invocation[] {
  return lineage(c.store, id).flatMap((level) => {
    const rejected = new Set(rows(c.store, "SELECT invocation_id FROM ai_workflow_steps WHERE run_id = ? AND kind = 'rejected'", level.executionId).map((r) => String(r.invocation_id)));
    return c.ledger.invocations(level.executionId).filter((i) => !level.invocations || level.invocations.has(i.invocationId))
      .map((i) => (rejected.has(i.invocationId) ? { ...i, status: "REJECTED" as Invocation["status"] } : i));
  });
}

export interface IncrementRecord { gate: Gate; candidate: string; approved: boolean; agentId: string; conditions: string[]; conditionsMet: string[]; reasons: string[] }

/**
 * What an approval of a task is bound to: its files, those it depends on, and every file no task owns. A change to any
 * of them voids it; one inside another, unrelated task does not.
 */
export function candidateHash(c: ExecutionController, id: string, plan: Plan, task: PlanTask): string {
  const reached = new Set([task.id]);
  for (let grew = true; grew; ) {
    grew = false;
    for (const t of plan.tasks) if (reached.has(t.id)) for (const d of t.dependsOn) if (!reached.has(d)) grew = !!reached.add(d);
  }
  const mine = new Set(plan.tasks.filter((t) => reached.has(t.id)).flatMap((t) => t.files));
  const owned = new Set(plan.tasks.flatMap((t) => t.files));
  const entries = c.ledger.revision(id, c.view(id).head!)!.entries.filter((e) => PRODUCT.includes(e.category) && (mine.has(e.path) || !owned.has(e.path)));
  const criteria = plan.criteria.filter((k) => task.criteria.includes(k.id)).map((k) => k.text);
  return sha256(canonical([entries.map((e) => [e.path, e.hash]).sort(), criteria]));
}

export const pendingConditions = (records: IncrementRecord[]): string[] => {
  const open = new Set<string>();
  for (const r of records) {
    for (const x of r.conditions) open.add(x);
    for (const x of r.conditionsMet) open.delete(x);
  }
  return [...open];
};

/** The first gate a done task still lacks for its current candidate. */
export function missingGate(c: ExecutionController, id: string, records: (taskId: string) => IncrementRecord[]): { task: PlanTask; gate: Gate; candidate: string } | null {
  const plan = c.plan(id);
  if (!plan) return null;
  const done = doneTasks(c, id);
  for (const task of plan.tasks.filter((t) => done.has(t.id))) {
    const candidate = candidateHash(c, id, plan, task);
    const mine = records(task.id);
    for (const gate of ["increment_review", "increment_qa"] as const) {
      const last = mine.filter((r) => r.gate === gate && r.candidate === candidate).at(-1);
      if (!last?.approved || (gate === "increment_review" && pendingConditions(mine).length)) return { task, gate, candidate };
    }
  }
  return null;
}

/** Why an increment answer cannot be taken at all. null = it is a usable verdict, whatever it says. */
export function incrementProblem(c: ExecutionController, id: string, task: PlanTask, gate: Gate, output: { verdicts: { criterion: string; met: boolean; evidence: string; tests?: string[] }[] }): string | null {
  const judged = output.verdicts.map((v) => v.criterion);
  if (new Set(judged).size !== judged.length || task.criteria.some((k) => !judged.includes(k)) || judged.some((k) => !task.criteria.includes(k))) return `it must give exactly one verdict for each of ${task.criteria.join(", ")}`;
  const results = new Map(c.results(id, c.view(id).head!).map((r) => [r.suiteId, r]));
  for (const v of output.verdicts.filter((x) => x.met)) {
    if (!v.evidence.trim()) return `${v.criterion} is approved without evidence`;
    if (gate !== "increment_qa") continue;
    const suites = c.plan(id)!.suites.filter((s) => s.criteria.includes(v.criterion) && results.has(s.id));
    const passing = (v.tests ?? []).filter((t) => {
      const { suiteId, caseId } = testRef(t);
      const r = results.get(suiteId);
      return !!r && suites.some((s) => s.id === suiteId) && (caseId ? r.cases[caseId] === "passed" : r.outcome === "PASSED");
    });
    if (suites.length && !passing.length) return `${v.criterion} is approved without citing a passing test of its own suites`;
  }
  return null;
}

/** The next selected agent that has not contributed in this phase. Writers with work of their own are not consulted. */
export function missingConsultant(c: ExecutionController, id: string, selected: readonly string[], phase: ConsultPhase, consulted: ReadonlySet<string>): string | null {
  const contributed = new Set(history(c, id).filter((i) => i.status === "COMPLETED").map((i) => i.agentId));
  const assigned = new Set((c.plan(id)?.tasks ?? []).map((t) => t.agent).filter(Boolean));
  return selected.find((a) => {
    const k = contractOf(a);
    return !!k && k.phase === phase && k.engineRoles.includes("specialist") && !ON_DEMAND.includes(a) && !consulted.has(a) && !contributed.has(a) && !assigned.has(a);
  }) ?? null;
}

/** What a consultation may point at: nothing it made up. */
export function referable(c: ExecutionController, id: string, statements: readonly string[]): Set<string> {
  const plan = c.plan(id);
  const files = c.ledger.revision(id, c.view(id).head!)?.entries.map((e) => e.path) ?? [];
  return new Set([...statements, ...(plan?.criteria.map((k) => k.id) ?? []), ...(plan?.tasks.map((t) => t.id) ?? []), ...files]);
}

export interface Blocker { code: string; detail: string }
export function completionBlockers(o: {
  c: ExecutionController; id: string; selected: readonly string[]; records: (taskId: string) => IncrementRecord[];
  trace: TraceRow[]; integrity: { code: string; path: string | null }[];
}): Blocker[] {
  const { c, id } = o;
  const out: Blocker[] = [];
  const add = (code: string, list: string[]) => list.length && out.push({ code, detail: list.join("; ") });
  const gate = missingGate(c, id, o.records);
  add("INCREMENT_UNAPPROVED", gate ? [`${gate.task.id} lacks ${gate.gate} for its current candidate`] : []);
  const invocations = history(c, id);
  const completed = new Set(invocations.filter((i) => i.status === "COMPLETED").map((i) => i.agentId));
  add("ROSTER_INCOMPLETE", o.selected.filter((a) => contractOf(a)?.participation !== "engine" && !ON_DEMAND.includes(a) && !completed.has(a)));
  const assigned = new Set((c.plan(id)?.tasks ?? []).map((t) => t.agent));
  const authors = new Set(invocations.filter((i) => i.outputRevision !== i.inputRevision && i.outputRevision).map((i) => i.agentId));
  const judges = new Set(invocations.filter((i) => ["reviewer", "qa", "validator", "increment_review", "increment_qa"].includes(i.role)).map((i) => i.agentId));
  add("INDEPENDENCE", [...judges].filter((a) => authors.has(a) || assigned.has(a)).map((a) => `${a} both wrote and judged`));
  add("TRACEABILITY", o.trace.filter((r) => r.mandatory && r.status !== "VERIFIED" && r.status !== "ACCEPTED_RISK").map((r) => `${r.criterion} ${r.status}: ${r.why}`));
  add("EVIDENCE_INTEGRITY", o.integrity.map((p) => `${p.code} ${p.path ?? ""}`));
  return out;
}

/** The criteria earlier plan versions had and the current one does not. */
export function supersededCriteria(c: ExecutionController, id: string): { id: string; text: string }[] {
  const now = new Set(c.plan(id)?.criteria.map((k) => k.id));
  const old = new Map<string, string>();
  for (const r of rows(c.store, "SELECT plan_json FROM ai_plans WHERE run_id = ? ORDER BY version", id)) for (const k of (JSON.parse(String(r.plan_json)) as Plan).criteria) if (!now.has(k.id)) old.set(k.id, k.text);
  return [...old].map(([key, text]) => ({ id: key, text }));
}
