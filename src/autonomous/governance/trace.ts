// Traceability down to each acceptance criterion, derived from records only. Also the lexical check for a weaker
// guarantee than the one asked for: it finds stated weakenings, not ones nobody wrote down.
import { testRef } from "../gatePolicy.ts";
import type { ExecutionController } from "../execution.ts";
import { doneTasks } from "../scheduler.ts";

const STRONG = /\b(exactly (one|once)|exactamente (un[ao]?\b|una sola vez)|always\b|siempre\b|never\b|nunca\b|guaranteed?\b|garantiza)/i;
const WEAK = /\b(at most (once|one)|at least once|como m[aá]ximo (un[ao]?\b)|al menos una vez|best[- ]effort|may (be lost|not (be delivered|arrive))|puede no llegar|se puede perder|eventually\b|usually\b|normalmente\b)/i;
const words = (t: string) => new Set(t.toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "").match(/[a-z]{5,}/g) ?? []);

export interface Guarantee { id: string; text: string }
export interface Weakening { criterion: string; asked: string; offered: string; source: string }

/** A claim weakens a criterion when it offers less and speaks of the same thing: it names it, or shares two words. */
export function weakenings(criteria: readonly Guarantee[], claims: readonly { source: string; text: string }[]): Weakening[] {
  const out: Weakening[] = [];
  for (const c of criteria) {
    const asked = STRONG.exec(c.text)?.[0];
    if (!asked) continue;
    const mine = words(c.text);
    for (const claim of claims) {
      for (const sentence of claim.text.split(/(?<=[.;!?])\s+|\n+/)) {
        const offered = WEAK.exec(sentence)?.[0];
        if (!offered) continue;
        const named = new RegExp(`\\b${c.id.replace(/[^\w.-]/g, "")}\\b`, "i").test(sentence);
        const shared = [...words(sentence)].filter((w) => mine.has(w)).length;
        if (named || shared >= 2) out.push({ criterion: c.id, asked, offered, source: claim.source });
      }
    }
  }
  return out;
}

export type CriterionStatus = "PENDING" | "IMPLEMENTED" | "PARTIALLY_VERIFIED" | "VERIFIED" | "FAILED" | "NOT_TESTED" | "BLOCKED" | "UNRESOLVED" | "ACCEPTED_RISK" | "SUPERSEDED";
export interface TraceRow {
  criterion: string; text: string; mandatory: boolean; status: CriterionStatus; why: string;
  method: string; tasks: string[]; tests: string[]; executions: string[]; candidate: string; approvals: string[];
}

export function traceMatrix(c: ExecutionController, id: string, marks: { weakened: ReadonlySet<string>; accepted: ReadonlySet<string>; superseded: readonly Guarantee[] }): TraceRow[] {
  const plan = c.plan(id);
  if (!plan) return [];
  const head = c.view(id).head!;
  const done = doneTasks(c, id);
  const results = new Map(c.results(id, head).map((r) => [r.suiteId, r]));
  const review = c.review(id);
  const qa = c.qa(id);
  const rowsOut = plan.criteria.map((k): TraceRow => {
    const tasks = plan.tasks.filter((t) => t.criteria.includes(k.id)).map((t) => t.id);
    const suites = plan.suites.filter((s) => s.criteria.includes(k.id));
    // Only what QA cites for this criterion counts, and a suite shared by several criteria must be cited by test case.
    const cited = (qa?.cases ?? []).filter((q) => q.criterion === k.id);
    const tests: string[] = [];
    const executions: string[] = [];
    let individual = 0;
    let red = false;
    for (const q of cited) {
      const { suiteId, caseId } = testRef(q.testRef);
      const r = results.get(suiteId);
      if (!r) continue;
      const passed = caseId ? r.cases[caseId] === "passed" : r.outcome === "PASSED";
      if (!passed) {
        red = true;
        continue;
      }
      tests.push(q.testRef);
      if (r.resultId) executions.push(r.resultId);
      if (caseId || plan.suites.find((s) => s.id === suiteId)?.criteria.length === 1) individual++;
    }
    const verdict = review?.verdicts.find((v) => v.criterion === k.id);
    const open = c.findings.list(id).some((f) => f.criterion === k.id && f.blocking && !["VERIFIED", "ACCEPTED", "FALSE_POSITIVE"].includes(f.status));
    const built = tasks.length > 0 && tasks.every((t) => done.has(t));
    const approvals = [...(verdict?.met ? ["review"] : []), ...(tests.length ? ["qa"] : [])];
    const set = (status: CriterionStatus, why: string): TraceRow => ({ criterion: k.id, text: k.text, mandatory: k.mandatory, status, why, method: k.verification, tasks, tests, executions, candidate: head, approvals });
    if (c.view(id).state === "BLOCKED") return set("BLOCKED", c.view(id).reason ?? "blocked");
    if (marks.accepted.has(k.id)) return set("ACCEPTED_RISK", "A person accepted the difference; it is not verified.");
    if (marks.weakened.has(k.id)) return set("UNRESOLVED", "Something offers a weaker guarantee than the criterion asks for.");
    if (red || verdict?.met === false) return set("FAILED", red ? "A cited test does not pass on this candidate." : "The review says it is not met.");
    if (open) return set("UNRESOLVED", "A blocking finding is open.");
    if (!built) return set("PENDING", "Its tasks are not all done.");
    if (k.verification === "human") return set("PARTIALLY_VERIFIED", "A person has to accept it.");
    if (k.verification === "review") return verdict?.met ? set("VERIFIED", "Independent review of this candidate.") : set("IMPLEMENTED", "Not reviewed yet.");
    if (!suites.length) return set("NOT_TESTED", "No suite covers it.");
    if (!tests.length) return set(qa ? "NOT_TESTED" : "IMPLEMENTED", qa ? "QA cites no passing test for it." : "Not judged by QA yet.");
    if (!individual) return set("PARTIALLY_VERIFIED", "Only a suite shared with other criteria is cited, not a test of its own.");
    if (!verdict?.met) return set("PARTIALLY_VERIFIED", "No review verdict for this candidate.");
    return set("VERIFIED", "Passing test, QA citation and review on this candidate.");
  });
  return [...rowsOut, ...marks.superseded.map((k): TraceRow => ({ criterion: k.id, text: k.text, mandatory: false, status: "SUPERSEDED", why: "A later plan no longer has it.", method: "-", tasks: [], tests: [], executions: [], candidate: head, approvals: [] }))];
}

export interface Metrics {
  inputTokens: number | "UNKNOWN"; outputTokens: number | "UNKNOWN"; cacheReadTokens: number | "UNKNOWN"; cacheWriteTokens: number | "UNKNOWN";
  contextUtilization: number | "UNKNOWN"; duplicateSections: number; coordinatorModelCalls: number; specialistInvocations: number;
  byAgent: Record<string, { invocations: number; inputTokens: number | "UNKNOWN"; outputTokens: number | "UNKNOWN" }>;
  cost: "UNKNOWN";
}
type Usage = { input: number | null; output: number | null; cacheRead: number | null; cacheWrite: number | null } | null | undefined;
/** One missing figure makes the total unknown: a partial sum would read as a measurement. */
const total = (values: (number | null | undefined)[]): number | "UNKNOWN" => (values.length && values.every((v) => typeof v === "number") ? (values as number[]).reduce((a, b) => a + b, 0) : "UNKNOWN");

export function metrics(invocations: readonly { agentId: string; role: string; usage?: unknown }[], contexts: readonly { estimatedTokens: number; limitTokens: number; sections: { reason?: string }[] }[]): Metrics {
  const u = (list: typeof invocations, k: keyof NonNullable<Usage>) => total(list.map((i) => (i.usage as Usage)?.[k]));
  return {
    inputTokens: u(invocations, "input"), outputTokens: u(invocations, "output"), cacheReadTokens: u(invocations, "cacheRead"), cacheWriteTokens: u(invocations, "cacheWrite"),
    contextUtilization: contexts.length ? Math.max(...contexts.map((x) => x.estimatedTokens / x.limitTokens)) : "UNKNOWN",
    duplicateSections: contexts.reduce((n, x) => n + x.sections.filter((s) => s.reason === "duplicate").length, 0),
    // The coordinator is code: it makes no model call.
    coordinatorModelCalls: invocations.filter((i) => i.role === "orchestrator").length,
    specialistInvocations: invocations.filter((i) => i.role === "specialist").length,
    byAgent: Object.fromEntries([...new Set(invocations.map((i) => i.agentId))].map((a) => {
      const mine = invocations.filter((i) => i.agentId === a);
      return [a, { invocations: mine.length, inputTokens: u(mine, "input"), outputTokens: u(mine, "output") }];
    })),
    cost: "UNKNOWN",
  };
}
