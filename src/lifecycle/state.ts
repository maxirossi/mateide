// What state a loop is in, from evidence only. The end of a subagent, of a turn or of the terminal is not the end of
// the work, and a claim written by an agent is checked against what was actually run.
import type { SessionAnalysis } from "./analyze.ts";

export type WorkflowState =
  | "CREATED" | "PLANNING" | "RUNNING" | "VALIDATING" | "CORRECTING" | "WAITING_PERMISSION" | "WAITING_USER" | "PAUSED" | "PAUSED_USAGE_LIMIT"
  | "COMPLETED" | "COMPLETED_WITH_WARNINGS" | "FAILED" | "CANCELLED" | "INTERRUPTED" | "UNKNOWN";

export const VALIDATION_INCOMPLETE = "FINISHED — VALIDATION INCOMPLETE";
/** With nothing written for this long, something that looked active is no longer taken to be. */
export const STALE_MS = 15 * 60_000;

export interface PlanProgress { done: number; total: number; requirements: number }
export interface NativeSignal { status: string; waiting: "permission" | "input" | null; reason: string | null }
export interface ResultClaim {
  runId: string; status: string; requirementsTotal: number; requirementsPassed: number; testsExecuted: number; testsPassed: number;
  corrections: number; summary: string; pendingIssues: string[];
}
export interface Verdict { validated: boolean; missing: string[] }

export function planProgress(plan: string): PlanProgress {
  return {
    done: (plan.match(/^\s*- \[x\]/gim) ?? []).length,
    total: (plan.match(/^\s*- \[[ x]\]/gim) ?? []).length,
    requirements: new Set(plan.match(/\bAC\d+\b/g) ?? []).size,
  };
}

/** A result file is accepted only if it has the right shape and its own numbers agree. */
export function parseResult(raw: unknown): ResultClaim | null {
  const r = raw as Partial<Record<keyof ResultClaim, unknown>> | null;
  if (!r || typeof r !== "object") return null;
  const count = (v: unknown) => (typeof v === "number" && Number.isInteger(v) && v >= 0 && v < 1e6 ? v : null);
  const [rt, rp, te, tp, c] = [r.requirementsTotal, r.requirementsPassed, r.testsExecuted, r.testsPassed, r.corrections].map(count);
  if (typeof r.status !== "string" || !["completed", "failed", "partial"].includes(r.status) || rt === null || rp === null || te === null || tp === null || rp > rt || tp > te) return null;
  return {
    runId: String(r.runId ?? "").slice(0, 80), status: r.status, requirementsTotal: rt, requirementsPassed: rp, testsExecuted: te, testsPassed: tp, corrections: c ?? 0,
    summary: String(r.summary ?? "").slice(0, 2000), pendingIssues: Array.isArray(r.pendingIssues) ? r.pendingIssues.slice(0, 30).map((x) => String(x).slice(0, 300)) : [],
  };
}

/** The last run of each test runner. */
export const latestTests = (a: SessionAnalysis) => [...new Map(a.tests.map((t) => [t.runner, t])).values()];

export function validate(a: SessionAnalysis, plan: PlanProgress, result: ResultClaim | null): Verdict {
  const missing: string[] = [];
  const tests = latestTests(a);
  if (!result) missing.push("no hay un result.json válido");
  if (!tests.length) missing.push("no se observó ninguna ejecución de tests");
  else {
    if (tests.some((t) => t.passed < t.total)) missing.push("la última ejecución de tests observada tiene fallos");
    if (tests.some((t) => t.at < a.lastCodeChangeAt)) missing.push("hubo cambios de código después de la última ejecución de tests");
  }
  if (result) {
    const observed = tests.reduce((n, t) => n + t.total, 0);
    if (result.testsExecuted > observed) missing.push(`result.json declara ${result.testsExecuted} tests y se observaron ${observed}`);
    if (result.requirementsPassed < result.requirementsTotal) missing.push("no todos los requisitos figuran como cumplidos");
    if (plan.requirements && result.requirementsTotal < plan.requirements) missing.push("result.json cuenta menos requisitos que el plan");
  }
  if (a.agents.some((x) => x.status === "open")) missing.push("un agente no tiene evidencia de haber terminado");
  const reviews = a.agents.filter((x) => x.type === "mate-reviewer" && x.status === "completed");
  if (reviews.length && Math.max(...reviews.map((x) => x.endedAt ?? 0)) < a.lastCodeChangeAt) missing.push("hubo cambios de código después de la última revisión");
  return { validated: !missing.length, missing };
}

export interface Evaluation { state: WorkflowState; label: string; validation: Verdict | null }

export function evaluate(a: SessionAnalysis, plan: PlanProgress, native: NativeSignal | null, result: ResultClaim | null, now: number): Evaluation {
  const is = (state: WorkflowState, label: string = state, validation: Verdict | null = null): Evaluation => ({ state, label, validation });
  if (native?.status === "paused_usage_limit") return is("PAUSED_USAGE_LIMIT");
  if (native?.status === "cancelled") return is("CANCELLED");
  if (native?.status === "paused") return is("PAUSED");
  const ended = native?.status === "interrupted";
  const stale = now - a.lastAt > STALE_MS;
  if (native?.waiting === "permission" && !ended) return is("WAITING_PERMISSION");
  const running = a.agents.filter((x) => x.status === "open");
  if (running.length) {
    if (ended || stale) return is("INTERRUPTED");
    if (running.some((x) => /review|qa|validator/.test(x.type))) return is("VALIDATING");
    const reviewed = a.agents.some((x) => /review/.test(x.type) && x.spans.length > 0 && running.some((r) => r.startedAt > x.spans[0][1]));
    return is(reviewed ? "CORRECTING" : "RUNNING");
  }
  const complete = plan.total > 0 && plan.done === plan.total;
  if (a.turnOpen && !stale && !ended) return is(plan.total ? "RUNNING" : "PLANNING");
  if (!complete) {
    if (ended || (a.turnOpen && stale)) return is("INTERRUPTED");
    if (!plan.total && !a.agents.length) return is(stale ? "UNKNOWN" : "CREATED");
    return is("WAITING_USER");
  }
  if (result?.status === "failed") return is("FAILED");
  const verdict = validate(a, plan, result);
  if (latestTests(a).some((t) => t.passed < t.total)) return is("FAILED", "FAILED", verdict);
  if (!verdict.validated) return is("COMPLETED_WITH_WARNINGS", VALIDATION_INCOMPLETE, verdict);
  return result!.pendingIssues.length || result!.status === "partial" ? is("COMPLETED_WITH_WARNINGS", "COMPLETED_WITH_WARNINGS", verdict) : is("COMPLETED", "COMPLETED", verdict);
}
