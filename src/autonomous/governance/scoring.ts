// Deterministic scoring. Each control is a named set of checks that were run; the score is arithmetic on their results.
// Weights are part of the rubric and its hash, so they cannot move after the results are known. No model takes part.
import { canonical, sha256 } from "../content.ts";

export const RUBRIC_VERSION = 1;
export const MINIMUM = 8;
export type Outcome = "PASS" | "FAIL" | "UNKNOWN";
export type Area = "product" | "process" | "benchmark";
export interface Control { id: string; weight: number; scenarios: number[]; critical?: boolean }
export interface Dimension { id: string; target: number; area: Area; controls: Control[] }

const c = (id: string, weight: number, scenarios: number[], critical = false): Control => ({ id, weight, scenarios, ...(critical && { critical }) });
const d = (id: string, target: number, area: Area, controls: Control[]): Dimension => ({ id, target, area, controls });

/** An empty scenario list is a control nothing measures yet: it stays UNKNOWN. */
export const RUBRIC: readonly Dimension[] = [
  d("PRODUCT_CAPABILITY", 9, "product", [c("requirements-satisfied", 4, []), c("integration", 3, []), c("delivery-reproducible", 3, [])]),
  d("DELEGATION", 9, "process", [c("selected-agents-available", 3, [18, 33]), c("participation-verified", 4, [31, 40]), c("deliverables-checked", 3, [19])]),
  d("SELF_CORRECTION", 9, "process", [c("detects-and-corrects", 4, [12]), c("stops-without-progress", 3, [13, 23]), c("classifies-test-and-environment", 3, [14, 15])]),
  d("QA_INDEPENDENCE", 9, "process", [c("authors-cannot-approve", 4, [8], true), c("bound-to-candidate", 3, [9, 10], true), c("no-bypass", 3, [6, 7, 11], true)]),
  d("TRACEABILITY", 10, "process", [c("per-criterion", 4, [16, 17]), c("guarantee-strength", 3, [34]), c("complete-run-traced", 3, [40])]),
  d("RECOVERABILITY", 9, "process", [c("resume-without-duplicates", 4, [25, 38]), c("checkpoints-and-branches", 3, [26, 27, 28]), c("quota-and-interruption", 3, [24, 5])]),
  d("CONTEXT_EFFICIENCY", 8, "process", [c("mandatory-never-cut", 3, [29]), c("isolation", 2, [37]), c("unknown-is-declared", 2, [30]), c("equivalent-baseline-comparison", 3, [])]),
  d("EVIDENCE_INTEGRITY", 10, "process", [c("no-overwrite", 3, [1, 2], true), c("tamper-detected", 3, [3, 4], true), c("interrupted-writes", 2, [5], true), c("no-secrets", 2, [39], true)]),
  d("WORKFLOW_COMPLIANCE", 10, "process", [c("gates-mandatory", 4, [6, 7, 40], true), c("resource-ownership", 3, [20, 21, 22, 32]), c("scoring-rules", 3, [35, 36])]),
  d("DEVELOPMENT_AUTONOMY", 9, "process", [c("unattended-completion", 4, [40, 12]), c("blocks-are-diagnosed", 3, [13, 15, 18]), c("real-run-interventions", 3, [])]),
];
export const RUBRIC_HASH = sha256(canonical(RUBRIC));

export interface DimensionScore { id: string; area: Area; target: number; score: number | "INSUFFICIENT_EVIDENCE"; measuredPart: number; passesMinimum: boolean; meetsTarget: boolean; failed: string[]; unknown: string[] }
export interface Scorecard { kind: "ENGINE_CAPABILITY_SCORE" | "REAL_EXECUTION_SCORE"; rubricVersion: number; rubricHash: string; complete: boolean; approved: boolean; criticalFailures: string[]; dimensions: DimensionScore[] }

export function score(kind: Scorecard["kind"], outcome: (dimension: string, control: Control) => Outcome, rubric: readonly Dimension[] = RUBRIC): Scorecard {
  const critical: string[] = [];
  const dimensions = rubric.map((dim): DimensionScore => {
    const all = dim.controls.map((k) => ({ k, o: outcome(dim.id, k) }));
    const sum = (o: Outcome) => all.filter((x) => x.o === o).reduce((n, x) => n + x.k.weight, 0);
    const weight = dim.controls.reduce((n, k) => n + k.weight, 0);
    critical.push(...all.filter((x) => x.k.critical && x.o === "FAIL").map((x) => `${dim.id}/${x.k.id}`));
    const unknown = all.filter((x) => x.o === "UNKNOWN").map((x) => x.k.id);
    const value = Math.round((sum("PASS") / weight) * 100) / 10;
    return {
      id: dim.id, area: dim.area, target: dim.target, score: unknown.length ? "INSUFFICIENT_EVIDENCE" : value, measuredPart: Math.round(((sum("PASS") + sum("FAIL")) / weight) * 100) / 100,
      passesMinimum: !unknown.length && value >= MINIMUM, meetsTarget: !unknown.length && value >= dim.target, failed: all.filter((x) => x.o === "FAIL").map((x) => x.k.id), unknown,
    };
  });
  const complete = dimensions.every((x) => x.score !== "INSUFFICIENT_EVIDENCE");
  // Every dimension on its own: there is no average that could hide one.
  return { kind, rubricVersion: RUBRIC_VERSION, rubricHash: sha256(canonical(rubric)), complete, approved: complete && !critical.length && dimensions.every((x) => x.passesMinimum), criticalFailures: critical, dimensions };
}

/** A control passes only when every one of its scenarios ran and passed. */
export const fromScenarios = (results: ReadonlyMap<number, boolean>) => (_: string, k: Control): Outcome =>
  k.scenarios.some((n) => results.get(n) === false) ? "FAIL" : k.scenarios.length && k.scenarios.every((n) => results.get(n) === true) ? "PASS" : "UNKNOWN";
