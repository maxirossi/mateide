// Whether an execution may be completed. A pure function over what the engine recorded: no agent text decides here.
// Every piece of evidence says which execution and revision it belongs to, and anything else is rejected here too.
import { SMOKE_LEVELS, type SmokeLevel } from "./capabilities.ts";
import type { QaDeclared, ReviewDeclared } from "./contracts.ts";
import type { Finding } from "./findings.ts";
import type { SuiteResult, Suite } from "./testing.ts";
import type { Comparison } from "./revision.ts";

export interface Criterion { id: string; text: string; verification: "test" | "review" | "human"; mandatory: boolean }
export interface Budget {
  /** Hard: the engine refuses the next step. `maxMinutes` counts active time only. */
  maxInvocations: number; maxCorrections: number; maxMinutes: number;
  /** Observed: a turn already running can go past it. */
  maxTokens: number;
}
interface Bound { executionId: string; revisionId: string }
export interface GateEvidence extends Bound {
  criteria: Criterion[];
  suites: Suite[];
  /** Results of the head revision, latest per suite. */
  results: SuiteResult[];
  /** Highest number of tests that passed per suite in any earlier revision. */
  earlier: Record<string, { total: number }>;
  syntax: { ok: boolean; checked: number; detail: string } | null;
  review: (Bound & { approved: boolean; verdicts: ReviewDeclared["verdicts"] | { criterion: string; met: boolean }[] }) | null;
  qa: (Bound & { cases: QaDeclared["cases"] }) | null;
  findings: Pick<Finding, "id" | "status" | "blocking" | "message">[];
  approvals: { criterion: string }[];
  /** Set by whoever created the execution, never by the plan. */
  smoke: { required: SmokeLevel; available: Record<SmokeLevel, boolean> };
  /** Base revision against head. */
  changes: Comparison;
  declaredFiles: string[];
  secretFiles: string[];
  /** Test files present in the workspace. */
  testFiles: string[];
  dependencyChanges: string[];
  budget: Budget;
  used: { invocations: number; corrections: number; minutes: number; tokens: number };
}
export type GateStatus = "pass" | "fail" | "blocked";
export interface GateResult { gate: string; status: GateStatus; detail: string[] }
/** What the smoke test really showed, so that an in-memory check is never read as a started application. */
export interface SmokeReport { smokeLevel: SmokeLevel | null; applicationStartupVerified: boolean; networkBindingVerified: boolean }
export const smokeReport = (shown: SmokeLevel | null): SmokeReport => {
  const reached = (l: SmokeLevel) => shown !== null && SMOKE_LEVELS.indexOf(shown) >= SMOKE_LEVELS.indexOf(l);
  return { smokeLevel: shown, applicationStartupVerified: reached("APPLICATION_START"), networkBindingVerified: reached("HTTP_LOOPBACK") };
};
export interface Verdict { passed: boolean; blocked: boolean; gates: GateResult[]; pending: string[]; warnings: string[]; smoke: SmokeReport }

const gate = (name: string, fail: string[], blocked: string[] = []): GateResult => ({ gate: name, status: fail.length ? "fail" : blocked.length ? "blocked" : "pass", detail: [...fail, ...blocked] });

/** "suite" or "suite::test case". */
export function testRef(ref: string): { suiteId: string; caseId: string | null } {
  const at = ref.indexOf("::");
  return at < 0 ? { suiteId: ref, caseId: null } : { suiteId: ref.slice(0, at), caseId: ref.slice(at + 2) };
}

export function evaluateGates(e: GateEvidence): Verdict {
  const mine = (x: { executionId?: string; revisionId?: string }) => x.executionId === e.executionId && x.revisionId === e.revisionId;
  const rejected: string[] = [];
  const result = new Map<string, SuiteResult>();
  for (const r of e.results) {
    if (!mine(r)) rejected.push(`result of ${r.suiteId} belongs to another execution or revision`);
    else if (result.has(r.suiteId) && result.get(r.suiteId)!.outcome !== r.outcome) rejected.push(`contradictory results for ${r.suiteId}`);
    else result.set(r.suiteId, r);
  }
  const review = e.review && mine(e.review) ? e.review : null;
  const qa = e.qa && mine(e.qa) ? e.qa : null;
  const passed = (s: Suite) => result.get(s.id)?.outcome === "PASSED";
  const unsupported = (s: Suite) => result.get(s.id)?.outcome === "UNSUPPORTED_ENVIRONMENT";
  const why = (s: Suite) => `${s.id} (${s.level}): ${result.get(s.id)?.outcome ?? "NOT_RUN"}${result.get(s.id)?.detail ? ` — ${result.get(s.id)!.detail}` : ""}`;
  /** Mandatory suites that did not pass, split by whether fixing the code could help. */
  const split = (suites: Suite[]) => {
    const bad = suites.filter((s) => s.mandatory && !passed(s));
    return { fail: bad.filter((s) => !unsupported(s)).map(why), blocked: bad.filter(unsupported).map(why) };
  };
  const mandatory = e.criteria.filter((c) => c.mandatory);
  const tested = mandatory.filter((c) => c.verification === "test");
  const guarded = e.suites.filter((s) => s.protected && s.mandatory);
  const verdicts = (criterion: string) => review?.verdicts.filter((v) => v.criterion === criterion) ?? [];
  const reviewMet = (criterion: string) => verdicts(criterion).length > 0 && verdicts(criterion).every((v) => v.met);

  // G1: each criterion by its own verification policy.
  const g1Fail: string[] = [];
  const g1Blocked: string[] = [];
  if (!e.criteria.length) g1Fail.push("there are no acceptance criteria");
  for (const c of mandatory) {
    if (c.verification === "human") {
      if (!e.approvals.some((a) => a.criterion === c.id)) g1Blocked.push(`${c.id}: waits for a person`);
    } else if (c.verification === "review") {
      if (!reviewMet(c.id)) g1Fail.push(`${c.id}: no review verdict`);
    } else {
      const own = e.suites.filter((s) => s.mandatory && s.criteria.includes(c.id));
      if (!own.some((s) => s.protected)) g1Fail.push(`${c.id}: no mandatory protected test covers it`);
      else if (own.some(unsupported)) g1Blocked.push(`${c.id}: its test cannot run in this environment`);
      else if (!own.every(passed)) g1Fail.push(`${c.id}: its test did not pass`);
    }
  }

  const g2 = gate("G2 build", !e.syntax ? ["the syntax check did not run"] : e.syntax.ok ? [] : [e.syntax.detail]);

  const tests = split(e.suites);
  const total = [...result.values()].reduce((n, r) => n + r.passed, 0);
  const g3 = gate("G3 tests", [...rejected, ...tests.fail, ...(total === 0 && !tests.blocked.length ? ["no test passed"] : [])], tests.blocked);

  // G4: every test criterion has its own protected suite, and no suite lost tests.
  const g4Fail = tested.filter((c) => !guarded.some((s) => s.criteria.includes(c.id))).map((c) => `${c.id}: no protected suite written apart from the developers covers it`);
  for (const [id, before] of Object.entries(e.earlier)) {
    const now = result.get(id);
    if (!e.suites.some((s) => s.id === id)) g4Fail.push(`the suite ${id} is no longer in the plan`);
    else if (now && now.outcome !== "UNSUPPORTED_ENVIRONMENT" && now.total < before.total) g4Fail.push(`${id} has ${now.total} tests, it had ${before.total}`);
  }
  const run = new Set(e.suites.filter((s) => !s.protected).map((s) => `${s.module.replaceAll(".", "/")}.py`));
  g4Fail.push(...e.testFiles.filter((f) => /(^|\/)(test_[^/]*|[^/]*_test)\.py$|\.(test|spec)\.[cm]?[jt]sx?$/.test(f) && !run.has(f)).map((f) => `test file that no suite runs: ${f}`));
  g4Fail.push(...e.changes.deleted.filter((f) => /(^|\/)tests?\/|test_[^/]*\.py$|\.(test|spec)\./.test(f)).map((f) => `test file deleted: ${f}`));

  // G5: the review must speak about every criterion a machine or a reviewer can judge.
  const g5Fail: string[] = [];
  if (!review) g5Fail.push(e.review ? "the review belongs to another execution or revision" : "no independent review of this revision");
  else {
    g5Fail.push(...mandatory.filter((c) => c.verification !== "human" && !verdicts(c.id).length).map((c) => `${c.id}: the review does not evaluate it`));
    g5Fail.push(...mandatory.filter((c) => verdicts(c.id).some((v) => !v.met)).map((c) => `${c.id}: the review says it is not met`));
    if (!review.approved) g5Fail.push("the review did not approve");
  }

  // G6: QA's word is only a pointer. Each case must name a real result of this revision and agree with it.
  const g6Fail: string[] = [];
  const g6Blocked: string[] = [];
  const covered = new Set<string>();
  if (!qa) g6Fail.push(e.qa ? "the QA result belongs to another execution or revision" : "QA did not evaluate this revision");
  else {
    const said = new Map<string, string>();
    for (const c of qa.cases) {
      const key = `${c.criterion} ${c.testRef}`;
      if (said.has(key) && said.get(key) !== c.outcome) g6Fail.push(`${c.criterion}: contradictory outcomes for ${c.testRef}`);
      said.set(key, c.outcome);
      if (c.outcome === "failed") g6Fail.push(`${c.criterion}: QA reports a failure`);
      const { suiteId, caseId } = testRef(c.testRef);
      const suite = e.suites.find((s) => s.id === suiteId);
      const r = result.get(suiteId);
      if (!suite) g6Fail.push(`${c.criterion}: testRef ${c.testRef} does not exist`);
      else if (!suite.criteria.includes(c.criterion)) g6Fail.push(`${c.criterion}: ${suiteId} does not cover it`);
      else if (!r) g6Fail.push(`${c.criterion}: ${suiteId} has no result for this revision`);
      else if (caseId !== null && !Object.hasOwn(r.cases, caseId)) g6Fail.push(`${c.criterion}: testRef ${c.testRef} does not exist`);
      else {
        const real = caseId === null ? r.outcome === "PASSED" : r.cases[caseId] === "passed";
        if (c.outcome === "passed" && !real) g6Fail.push(`${c.criterion}: QA says ${c.testRef} passed and the run says otherwise`);
        if (c.outcome === "passed" && real && suite.protected && suite.mandatory) covered.add(c.criterion);
      }
      if (c.outcome === "not_run") g6Blocked.push(`${c.criterion}: a QA case was not run`);
    }
    g6Fail.push(...tested.filter((c) => !covered.has(c.id) && !qa.cases.some((x) => x.criterion === c.id && x.outcome === "not_run") && !guarded.some((s) => s.criteria.includes(c.id) && unsupported(s))).map((c) => `${c.id}: no QA case backed by a passing protected test`));
  }
  const protectedRuns = split(guarded);
  g6Fail.push(...protectedRuns.fail);
  g6Blocked.push(...protectedRuns.blocked);

  const open = e.findings.filter((f) => !["VERIFIED", "ACCEPTED", "FALSE_POSITIVE"].includes(f.status));
  const g7 = gate("G7 findings", open.filter((f) => f.blocking).map((f) => `${f.status}: ${f.message}`));

  const allowed = new Set([...e.declaredFiles, ...run]);
  const g8 = gate("G8 scope", [
    ...[...e.changes.added, ...e.changes.modified, ...e.changes.deleted].filter((f) => !allowed.has(f)).map((f) => `changed outside the plan: ${f}`),
    ...e.secretFiles.map((f) => `looks like it holds a secret: ${f}`),
    ...e.dependencyChanges.map((f) => `dependencies changed without approval: ${f}`),
  ]);

  const g9 = gate("G9 budget", [
    ...(e.used.invocations > e.budget.maxInvocations ? ["invocations over the hard limit"] : []),
    ...(e.used.corrections > e.budget.maxCorrections ? ["corrections over the hard limit"] : []),
    ...(e.used.minutes > e.budget.maxMinutes ? ["active time over the hard limit"] : []),
  ]);
  const warnings = e.used.tokens > e.budget.maxTokens ? [`observed tokens ${e.used.tokens} went over ${e.budget.maxTokens}`] : [];

  // G10: what was demonstrated, against what the execution's contract requires.
  const rank = (l: SmokeLevel | null) => (l ? SMOKE_LEVELS.indexOf(l) : -1);
  const need = e.smoke.required;
  const candidates = e.suites.filter((s) => s.smoke && s.mandatory);
  const shown = candidates.filter(passed).reduce((best: SmokeLevel | null, s) => (rank(result.get(s.id)!.demonstrated) > rank(best) ? result.get(s.id)!.demonstrated : best), null);
  const smoke = split(candidates);
  const g10 = !e.smoke.available[need]
    ? gate("G10 smoke", [], [`UNSUPPORTED_ENVIRONMENT: the contract requires ${need} and this sandbox cannot demonstrate it`])
    : gate("G10 smoke", [...(!candidates.length ? ["there is no smoke suite"] : smoke.fail), ...(candidates.length && !smoke.blocked.length && rank(shown) < rank(need) ? [`required ${need}, demonstrated ${shown ?? "nothing"}`] : [])], smoke.blocked);

  const gates = [gate("G1 requirements", g1Fail, g1Blocked), g2, g3, gate("G4 integrity", g4Fail), gate("G5 review", g5Fail), gate("G6 qa", g6Fail, g6Blocked), g7, g8, g9, g10];
  const failed = gates.some((g) => g.status === "fail");
  return {
    passed: gates.every((g) => g.status === "pass"),
    // Blocked only when nothing is left that a correction could fix.
    blocked: !failed && gates.some((g) => g.status === "blocked"),
    gates,
    pending: [...open.filter((f) => !f.blocking).map((f) => f.message), ...e.suites.filter((s) => !s.mandatory && !passed(s)).map(why)],
    warnings,
    smoke: smokeReport(shown),
  };
}
