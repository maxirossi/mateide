// M4.3.3: the autonomous loop. Real controller, executor, sandbox, tests and gates; scripted agents; temporary files.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { claudeExecutor } from "../src/autonomous/executor-providers.ts";
import { AGENTS } from "../src/autonomous/agents.ts";
import { Retention } from "../src/autonomous/retention.ts";
import { capabilities, harness, project, put } from "./lib/scripted-team.mjs";

if (!capabilities.levels.UNIT) throw new Error("These tests run real tests in the sandbox, which is not available here.");
let count = 0;
const roots = [];
const t = async (name, fn) => {
  await fn();
  console.log(`ok  ${name}`);
  count++;
};
const make = (p, o) => {
  const h = harness(p, o);
  roots.push(h.root);
  return h;
};
const read = (h, f) => readFileSync(join(h.ws, f), "utf8");
const developers = (h) => h.roles().filter((r) => r.startsWith("developer"));
const texts = (h, id) => h.loop.timeline(id).map((l) => l.text).join("\n");
const findings = (h, id) => h.c.findings.list(id).map((f) => f.status);
const dbText = (h) => {
  h.c.store.db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  return readFileSync(h.dbPath, "latin1");
};
const hang = () => ({ events: (async function* () { await new Promise(() => {}); })() });

await t("01. a one-task workflow ends verified by the gates, not by any claim", async () => {
  const h = make(project(1));
  const id = h.start();
  assert.deepEqual(h.loop.next(id), h.loop.next(id), "deciding changes nothing and repeats");
  const s = await h.loop.run(id);
  assert.deepEqual([s.state, s.condition, s.tasks.pending], ["COMPLETED", "COMPLETED", []], s.reason);
  assert.deepEqual(h.roles(), ["planner", "test_author", "developer:t1", "reviewer", "qa"]);
  assert.match(texts(h, id), /10 gates pass/);
  const events = h.c.store.events(id, 2000).filter((e) => e.type === "state.changed").map((e) => e.data.to);
  assert.deepEqual(events, ["CREATED", "PLANNING", "READY", "RUNNING", "TESTING", "REVIEWING", "QA", "VALIDATING", "COMPLETED"]);
});

await t("02. dependent tasks run in order, priority first among the ready, the same way every time", async () => {
  const p = project(4);
  p.plan.tasks[2].dependsOn = ["t4"];
  p.plan.tasks[3].priority = 5;
  p.plan.tasks[1].dependsOn = ["t1"];
  const orders = [];
  for (let k = 0; k < 2; k++) {
    const h = make(p);
    assert.equal((await h.loop.run(h.start())).state, "COMPLETED");
    orders.push(developers(h).join(" "));
  }
  assert.deepEqual(orders, Array(2).fill("developer:t4 developer:t1 developer:t2 developer:t3"));
});

await t("03. the full specification flow, and what the model infers is not taken as asked", async () => {
  const p = project(1);
  const h = make(p, { roles: { analyst: () => ({ statements: [
    { id: "c1", text: "f1 adds one", kind: "EXPLICIT", quote: "returns x plus i", mandatory: true },
    { id: "x1", text: "it must use Redis", kind: "EXPLICIT", quote: "use Redis", mandatory: true },
  ], questions: [] }) } });
  const id = h.start({ config: { sdd: "full" } });
  assert.equal((await h.loop.run(id)).state, "COMPLETED");
  assert.deepEqual(h.roles().slice(0, 4), ["analyst", "architect", "planner", "test_author"]);
  assert.deepEqual(h.loop.spec(id).statements.map((s) => [s.id, s.kind, s.mandatory]), [["c1", "EXPLICIT", true], ["x1", "INFERRED", false]]);
  assert.match(h.calls.find((c) => c.role === "planner").prompt, /x1 \[INFERRED\]/);
  const trivial = make(project(1, { requirement: "f1 adds one." }));
  assert.equal((await trivial.loop.run(trivial.start({ config: { sdd: "auto" } }))).state, "COMPLETED");
  assert.equal(trivial.roles()[0], "planner", "a small request skips the phases");
});

await t("04. QA's test fails, it is classified, diagnosed, corrected and regression tested", async () => {
  const p = project(1);
  const h = make(p, { roles: { developer: (c) => void put(c.cwd, "m1.py", c.n === 0 ? p.bad(1) : p.good(1)) ?? { summary: "done", filesChanged: ["m1.py"], claims: [], blockers: [] } } });
  const id = h.start();
  const s = await h.loop.run(id);
  assert.equal(s.state, "COMPLETED", s.reason);
  assert.deepEqual(h.roles(), ["planner", "test_author", "developer:t1", "validator", "diagnostician", "developer:t1", "reviewer", "qa"]);
  assert.match(h.calls[5].prompt, /Corrective task\.\nCause: wrong operator/);
  assert.deepEqual(findings(h, id), ["VERIFIED"]);
  assert.deepEqual(h.c.ledger.invocations(id).filter((i) => i.role === "developer").map((i) => i.attempt), [1, 2]);
  assert.equal(h.c.evidence(id).used.corrections, 1);
});

await t("05. a correction that breaks what worked is seen as a regression and corrected", async () => {
  const p = project(2);
  p.plan.tasks = [{ id: "t1", title: "Both", dependsOn: [], criteria: ["c1", "c2"], files: ["m1.py", "m2.py"] }];
  const h = make(p, { roles: { developer: (c) => {
    put(c.cwd, "m1.py", c.n === 0 ? p.bad(1) : p.good(1));
    put(c.cwd, "m2.py", c.n === 1 ? p.bad(2) : p.good(2));
    return { summary: "done", filesChanged: [], claims: [], blockers: [] };
  } } });
  const id = h.start();
  const s = await h.loop.run(id);
  assert.equal(s.state, "COMPLETED", s.reason);
  assert.match(texts(h, id), /regression: .*test_value passed before/);
  assert.equal(developers(h).length, 3);
  assert.deepEqual(findings(h, id), ["VERIFIED", "VERIFIED"]);
});

await t("06. a wrong expectation is not sent to the developer; a person settles it", async () => {
  const p = project(1);
  let wrong = true;
  const h = make(p, { roles: {
    test_author: () => ({ tests: [{ module: "guard_1", content: p.test(1, wrong ? 99 : 2) }] }),
    validator: () => ({ classification: "INVALID_TEST_EXPECTATION", confidence: 0.95, requirementId: "c1", evidence: "f1(1) is 2", recommendedAction: "REGENERATE_TEST" }),
  } });
  const id = h.start();
  let s = await h.loop.run(id);
  assert.deepEqual([s.state, s.reason.split(":")[0]], ["BLOCKED", "EXPECTATION_DISPUTED"]);
  assert.deepEqual(developers(h), ["developer:t1"]);
  wrong = false;
  const [f] = h.c.findings.list(id);
  assert.throws(() => h.loop.disputeExpectation(id, f.id, "mate-qa", "x"), /person/);
  h.loop.disputeExpectation(id, f.id, "maxi", "f1(1) is 2");
  s = await h.loop.resumeRun(id);
  assert.equal(s.state, "COMPLETED", s.reason);
  assert.deepEqual([developers(h).length, findings(h, id)], [1, ["FALSE_POSITIVE"]]);
});

await t("07. a test that cannot run here blocks, and nobody is asked to fix the code", async () => {
  const p = project(1);
  const runner = { syntax: async () => ({ ok: true, checked: 1, detail: "" }), suite: async (s) => ({ suiteId: s.id, level: s.level, runner: s.runner, mandatory: true, outcome: "UNSUPPORTED_ENVIRONMENT", total: 0, passed: 0, failed: 0, errors: 0, skipped: 0, unsupported: 0, notRun: 0, exitCode: null, timedOut: false, detail: "the sandbox is not available", identity: "x", cases: {}, demonstrated: null }) };
  const h = make(p, { runner });
  const s = await h.loop.run(h.start());
  assert.equal(s.state, "BLOCKED");
  assert.match(s.reason, /UNSUPPORTED_ENVIRONMENT/);
  assert.ok(!h.roles().some((r) => /validator|diagnostician|debugger/.test(r)));
});

await t("08. a task that needs an agent nobody has stops before implementing", async () => {
  const p = project(1);
  p.plan.tasks[0].agent = "mate-mobile";
  const h = make(p);
  const s = await h.loop.run(h.start());
  assert.match(s.reason, /NO_COMPATIBLE_AGENT/);
  assert.deepEqual(developers(h), []);
  const q = project(1);
  q.plan.tasks[0].agent = "mate-backend";
  const ok = make(q);
  assert.equal((await ok.loop.run(ok.start())).state, "COMPLETED");
  assert.equal(ok.c.ledger.invocations(ok.c.store.listRuns()[0].id).find((i) => i.role === "developer").agentId, "mate-backend");
});

await t("09. a circular plan is rejected, retried a limited number of times, then blocked", async () => {
  const p = project(2);
  p.plan.tasks[0].dependsOn = ["t2"];
  p.plan.tasks[1].dependsOn = ["t1"];
  const h = make(p);
  const s = await h.loop.run(h.start());
  assert.match(s.reason, /RETRIES_EXHAUSTED.*circular dependency/);
  assert.deepEqual(h.roles(), ["planner", "planner", "planner"]);
  assert.match(h.calls[1].prompt, /previous answer was rejected: circular dependency/);
});

await t("10. without permission nothing is called; with it, the same execution goes on", async () => {
  const h = make(project(1));
  const id = h.start({ grant: false });
  let s = await h.loop.run(id);
  assert.deepEqual([s.state, s.reason.split(":")[0], h.calls.length], ["BLOCKED", "PERMISSION", 0]);
  h.grant(id, "w", h.ws);
  s = await h.loop.resumeRun(id);
  assert.equal(s.state, "COMPLETED", s.reason);
});

await t("11. a spent budget stops the loop", async () => {
  const h = make(project(3));
  const s = await h.loop.run(h.start({ budget: { maxInvocations: 3, maxCorrections: 2, maxMinutes: 10, maxTokens: 100_000 } }));
  assert.deepEqual([s.state, s.reason.split(":")[0], h.calls.length], ["BLOCKED", "BUDGET", 3]);
  assert.deepEqual(s.tasks.pending, ["t2", "t3"]);
});

await t("12. the provider's quota pauses until a person resumes", async () => {
  const p = project(1);
  const h = make(p, { roles: { developer: (c, event) => (c.n === 0 ? { events: [event("execution.rate_limited", { detail: "limit", resetsAt: "2027-01-01T00:00:00Z" })] } : null) } });
  const id = h.start();
  let s = await h.loop.run(id);
  assert.deepEqual([s.state, s.reason, h.c.view(id).resetsAt], ["PAUSED", "usage_limit", "2027-01-01T00:00:00Z"]);
  s = await h.loop.resumeRun(id);
  assert.equal(s.state, "COMPLETED", s.reason);
});

await t("13. a pause between tasks starts nothing new", async () => {
  const h = make(project(3));
  const id = h.start();
  const s = await h.loop.run(id, { onStep: (a) => a.kind === "invoke" && a.taskId === "t2" && h.loop.pauseRun(id) });
  assert.deepEqual([s.state, s.condition], ["PAUSED", "PAUSED"]);
  assert.deepEqual([developers(h), s.tasks.done], [["developer:t1", "developer:t2"], ["t1", "t2"]], "the step already decided finishes; the next is not taken");
  assert.equal((await h.loop.resumeRun(id)).state, "COMPLETED");
});

await t("14. a pause during a call: after it, or cutting it", async () => {
  const p = project(2);
  let seen;
  const h = make(p, { roles: { developer: (c) => { if (c.task === "t1" && c.n === 0) seen = h.loop.pauseRun(c.request.runId); return null; } } });
  const id = h.start();
  let s = await h.loop.run(id);
  assert.deepEqual([seen.condition, seen.activeInvocation.taskId], ["PAUSE_REQUESTED", "t1"]);
  assert.deepEqual([s.state, s.tasks.done], ["PAUSED", ["t1"]]);
  const cut = make(p, { stopGraceMs: 50, roles: { developer: (c) => (c.n === 0 && c.task === "t1" ? (setTimeout(() => cut.loop.pauseRun(c.request.runId, { now: true }), 30), put(c.cwd, "m1.py", "half"), { events: (async function* () { await new Promise((done) => c.request && setTimeout(done, 200)); })() }) : null) } });
  const cid = cut.start();
  s = await cut.loop.run(cid);
  assert.deepEqual([s.state, s.reason, s.tasks.done], ["PAUSED", "user", []]);
  assert.throws(() => read(cut, "m1.py"), "nothing of the cut call reaches the workspace");
  await new Promise((done) => setTimeout(done, 300));
  s = await cut.loop.resumeRun(cid);
  assert.equal(s.state, "COMPLETED", s.reason);
});

await t("15. a cancellation is final and persisted, and a provider that goes on is not called stopped", async () => {
  const h = make(project(1), { stopGraceMs: 30, roles: { developer: (c) => (setTimeout(() => h.loop.cancelRun(c.request.runId), 20), hang()) } });
  const id = h.start();
  const s = await h.loop.run(id);
  assert.deepEqual([s.state, s.condition, s.providerStillRunning], ["CANCELLED", "CANCELLED", true]);
  assert.throws(() => read(h, "m1.py"));
  const again = make(project(1), { root: h.root });
  assert.equal(again.c.view(id).state, "CANCELLED");
  assert.equal((await again.loop.run(id)).state, "CANCELLED");
  assert.equal(again.calls.length, 0);
  assert.throws(() => again.loop.pauseRun(id), /finished/);
});

await t("16. after a crash the loop recovers, reconciles and does not repeat work that is proven", async () => {
  const h = make(project(2, { chain: true }));
  const id = h.start();
  h.executor.onApply = (f) => f === "m1.py" && h.c.store.close();
  await assert.rejects(h.loop.run(id));
  const next = make(project(2, { chain: true }), { root: h.root, clock: { now: Date.now() + 120_000 } });
  assert.equal(next.loop.getRunStatus(id).condition, "INTERRUPTED");
  assert.deepEqual(next.loop.recover(), [id]);
  assert.deepEqual(next.loop.recover(), [], "recovering twice does nothing");
  assert.deepEqual([next.c.view(id).state, next.calls.length], ["PAUSED", 0]);
  const s = await next.loop.resumeRun(id);
  assert.equal(s.state, "COMPLETED", s.reason);
  assert.deepEqual(developers(next), ["developer:t2"], "t1 passed its tests on the files left on disk");
});

await t("17. a retry uses a new id and duplicates nothing", async () => {
  const p = project(1);
  const h = make(p, { roles: { developer: (c, event) => (c.n === 0 ? { events: [event("execution.completed", { text: "{not json" })] } : null) } });
  const id = h.start();
  assert.equal((await h.loop.run(id)).state, "COMPLETED");
  const keys = h.c.store.db.prepare("SELECT request_key FROM ai_invocations WHERE run_id = ? AND role = 'developer' ORDER BY rowid").all(id).map((r) => r.request_key.split("#")[1]);
  assert.deepEqual(keys, ["1", "2"]);
  const before = [h.calls.length, h.c.store.events(id, 2000).length];
  await h.loop.run(id);
  assert.deepEqual([h.calls.length, h.c.store.events(id, 2000).length], before);
  assert.equal(h.c.findings.list(id).length, 0);
});

await t("18. without progress the strategy changes once and then the loop stops", async () => {
  const p = project(1);
  const broken = (c) => (put(c.cwd, "m1.py", `${p.bad(1)}# ${c.role} ${c.n}\n`), { summary: "fixed", filesChanged: ["m1.py"], claims: [], blockers: [] });
  const h = make(p, { roles: { developer: broken, debugger: broken } });
  const id = h.start();
  const s = await h.loop.run(id);
  assert.deepEqual([s.state, s.reason.split(":")[0]], ["BLOCKED", "NO_PROGRESS"]);
  assert.deepEqual(h.roles().slice(2), ["developer:t1", "validator", "diagnostician", "developer:t1", "debugger:t1"]);
  assert.match(h.calls.at(-1).prompt, /Already tried without success/);
  // Trading one failure for another is not progress either.
  const q = project(2);
  q.plan.tasks = [{ id: "t1", title: "Both", dependsOn: [], criteria: ["c1", "c2"], files: ["m1.py", "m2.py"] }];
  let turn = 0;
  const swap = (c) => (turn++, put(c.cwd, "m1.py", turn % 2 ? q.bad(1) : q.good(1)), put(c.cwd, "m2.py", turn % 2 ? q.good(2) : q.bad(2)), { summary: "s", filesChanged: [], claims: [], blockers: [] });
  const z = make(q, { roles: { developer: swap, debugger: swap } });
  const end = await z.loop.run(z.start());
  assert.deepEqual([end.state, end.reason.split(":")[0]], ["BLOCKED", "NO_PROGRESS"]);
  assert.ok(z.calls.length < 25);
});

await t("19. evidence of an earlier revision completes nothing", async () => {
  const p = project(1);
  const h = make(p);
  const id = h.start();
  let touched = false;
  const s = await h.loop.run(id, { onStep: (a) => a.kind === "complete" && !touched && (touched = true, put(h.ws, "m1.py", `${p.good(1)}# edited by hand\n`)) });
  assert.equal(s.state, "COMPLETED", s.reason);
  assert.match(texts(h, id), /state VALIDATING -> FIXING \(The workspace changed/);
  assert.equal(h.roles().filter((r) => r === "reviewer").length, 2, "reviewed again on the new revision");
});

await t("20. whoever wrote the work cannot approve it", async () => {
  const h = make(project(1));
  const id = h.start({ config: { agents: { reviewer: "mate-developer" } } });
  const s = await h.loop.run(id);
  assert.equal(s.state, "BLOCKED");
  assert.match(s.reason, /RETRIES_EXHAUSTED.*cannot approve it/);
  assert.equal(h.c.store.db.prepare("SELECT COUNT(*) AS n FROM ai_review_results").get().n, 0);
});

await t("21. a new instruction of the person reaches the next agent", async () => {
  const h = make(project(3));
  const id = h.start();
  await h.loop.run(id, { onStep: (a) => a.taskId === "t2" && h.loop.pauseRun(id) });
  h.loop.intervene(id, { instructions: "Add a docstring to every function.", createdBy: "maxi" });
  const s = await h.loop.resumeRun(id);
  assert.equal(s.state, "COMPLETED", s.reason);
  assert.match(h.calls.find((c) => c.task === "t3").prompt, /Add a docstring to every function\./);
  assert.ok(!h.calls.find((c) => c.task === "t2").prompt.includes("docstring"));
});

await t("22. a model cannot replace what a person decided", async () => {
  const h = make(project(1), { roles: { architect: () => ({ summary: "s", decisions: [{ category: "TECHNOLOGY", title: "Cache", decision: "Use Redis", rationale: "fast" }] }) } });
  const id = h.start({ config: { sdd: "full" } });
  const human = h.loop.decisions.decide(id, { category: "TECHNOLOGY", title: "Cache", decision: "Use an in-memory cache", rationale: "simple" }, { createdBy: "maxi", reason: "mine" });
  let s = await h.loop.run(id);
  assert.deepEqual([s.state, s.reason.split(":")[0]], ["BLOCKED", "DECISION_PENDING"]);
  const [, proposed] = h.loop.decisions.list(id);
  assert.deepEqual(h.loop.decisions.list(id).map((d) => d.status), ["HUMAN_APPROVED", "PROPOSED"]);
  assert.match(h.calls.find((c) => c.role === "developer").prompt, /decided by the person: Cache\. Use an in-memory cache/);
  assert.ok(!h.calls.find((c) => c.role === "developer").prompt.includes("Redis"));
  h.loop.decisions.reject(id, proposed.id, "maxi", "no");
  s = await h.loop.resumeRun(id);
  assert.equal(s.state, "COMPLETED", s.reason);
  assert.equal(h.loop.decisions.get(id, human.id).status, "HUMAN_APPROVED");
});

/** Twenty tasks; task 15 decides for Redis and task 16 builds on it. Paused while task 18 runs. */
const twenty = async () => {
  const p = project(20);
  p.plan.tasks[15].dependsOn = ["t15"];
  const h = make(p, { roles: { developer: (c) => {
    if (c.task !== "t15" || c.n > 0) return null;
    put(c.cwd, "m15.py", p.good(15));
    return { summary: "s", filesChanged: ["m15.py"], claims: [], blockers: [], decisions: [{ category: "TECHNOLOGY", title: "Cache", decision: "Use Redis", rationale: "fast", affectedTasks: ["t15"] }] };
  } } });
  const id = h.start({ budget: { maxInvocations: 80, maxCorrections: 8, maxMinutes: 60, maxTokens: 1_000_000 } });
  const s = await h.loop.run(id, { onStep: (a) => a.taskId === "t18" && h.loop.pauseRun(id) });
  return { p, h, id, s };
};
const change = (h, id) => ({
  instructions: "Replace Redis with an in-memory cache. Keep an interface so Redis can be added later. Continue.",
  createdBy: "maxi", rejectDecisionId: h.loop.decisions.list(id).find((d) => d.title === "Cache").id,
  newDecision: { category: "TECHNOLOGY", title: "Cache", decision: "In-memory cache behind an interface", rationale: "asked by the person" },
});

await t("23. a twenty-step workflow keeps a checkpoint per step", async () => {
  const { h, id, s } = await twenty();
  assert.deepEqual([s.state, s.tasks.done.length, s.tasks.pending], ["PAUSED", 18, ["t19", "t20"]]);
  assert.ok(h.loop.control.list(id).length >= 18);
});

await t("24 and 25. stepping in on step 15 redoes it and what depends on it, and nothing else", async () => {
  const { h, id } = await twenty();
  const impact = h.loop.intervene(id, change(h, id));
  assert.deepEqual(impact.affectedTasks, ["t15", "t16"]);
  assert.equal(impact.preservedTasks.length, 16);
  const before = h.calls.length;
  const s = await h.loop.resumeRun(id);
  assert.equal(s.state, "COMPLETED", s.reason);
  assert.deepEqual(h.calls.slice(before).filter((c) => c.role === "developer").map((c) => c.task), ["t15", "t16", "t19", "t20"]);
  assert.match(h.calls.slice(before).find((c) => c.task === "t15").prompt, /in-memory cache/);
  assert.deepEqual(h.loop.decisions.list(id).map((d) => d.status), ["SUPERSEDED", "HUMAN_APPROVED"], "the old decision stays in the history");
});

await t("26. the same change as an alternative leaves the original untouched", async () => {
  const { h, id } = await twenty();
  const original = read(h, "m15.py");
  const revision = h.c.view(id).head;
  const folder = mkdtempSync(join(tmpdir(), "mate-branch-"));
  roots.push(folder);
  const branch = h.loop.branch(id, { ...change(h, id), name: "memory-cache", workspaceId: "w-branch", workspacePath: folder });
  assert.deepEqual([branch.affectedTasks, branch.preservedTasks.length], [["t15", "t16"], 16]);
  h.grant(branch.executionId, "w-branch", folder);
  const s = await h.loop.run(branch.executionId);
  assert.equal(s.state, "COMPLETED", s.reason);
  assert.equal(s.tasks.done.length, 20);
  assert.deepEqual([h.c.view(id).state, h.c.view(id).head, read(h, "m15.py")], ["PAUSED", revision, original]);
  assert.equal(h.loop.decisions.list(id).at(-1).decision, "Use Redis");
});

await t("27. an ambiguous requirement is asked about before anything is built", async () => {
  const h = make(project(1), { roles: { analyst: (c) => (c.n === 0 ? { statements: [], questions: [{ text: "Which number should f1 add?", blocking: true }] } : null) } });
  const id = h.start({ config: { sdd: "full" } });
  let s = await h.loop.run(id);
  assert.match(s.reason, /AMBIGUOUS_REQUIREMENT: Which number/);
  assert.deepEqual(h.roles(), ["analyst"]);
  h.loop.control.intervene({ executionId: id, action: "REPLAN", instructions: "f1 adds 1.", createdBy: "maxi" });
  s = await h.loop.resumeRun(id);
  assert.equal(s.state, "COMPLETED", s.reason);
  assert.match(h.calls[1].prompt, /f1 adds 1\./);
});

await t("28. evidence that does not cover everything never completes", async () => {
  const p = project(2);
  const partial = () => ({ verdicts: [{ criterion: "c1", met: true, quote: "def f", file: "m1.py" }], findings: [] });
  const h = make(p, { roles: { reviewer: partial } });
  const s = await h.loop.run(h.start());
  assert.deepEqual([s.state, s.reason.split(":")[0]], ["BLOCKED", "UNRESOLVED"]);
  assert.equal(h.roles().filter((r) => r === "reviewer").length, 2);
  const qa = make(p, { roles: { qa: () => ({ cases: [{ criterion: "c1", testRef: "s1", outcome: "passed" }] }) } });
  const end = await qa.loop.run(qa.start());
  assert.equal(end.state, "BLOCKED");
  assert.match(end.reason, /G6 qa: c2: no QA case/);
});

await t("29. HASH_ONLY and DISABLED keep no requirement and no instruction, and say what recovery needs", async () => {
  for (const mode of ["HASH_ONLY", "DISABLED"]) {
    const requirement = "f1 returns x plus one. ZEBRA-REQUIREMENT";
    const p = project(2, { requirement });
    const h = make(p);
    new Retention(h.c.store).set("w", { mode, maxAgeDays: null });
    const id = h.start();
    await h.loop.run(id, { onStep: (a) => a.taskId === "t2" && h.loop.pauseRun(id) });
    h.loop.intervene(id, { instructions: "ZEBRA-INSTRUCTION keep it short", createdBy: "maxi" });
    assert.ok(h.calls[0].prompt.includes("ZEBRA-REQUIREMENT"), "the provider gets the real text");
    assert.ok(!dbText(h).includes("ZEBRA"), mode);
    const after = make(p, { root: h.root });
    await assert.rejects(after.loop.resumeRun(id), /TEXT_UNAVAILABLE/);
    await assert.rejects(after.loop.resumeRun(id, { requirement: "another" }), /not the requirement/);
    // The instruction was not kept either: the loop stops until the person gives it again.
    let s = await after.loop.resumeRun(id, { requirement });
    assert.deepEqual([s.state, s.reason.split(":")[0]], ["BLOCKED", "TEXT_UNAVAILABLE"]);
    assert.equal(after.calls.length, 0);
    assert.ok(!dbText(after).includes("ZEBRA"), mode);
  }
  const same = make(project(1, { requirement: "f1 returns x plus one. ZEBRA-REQUIREMENT" }));
  new Retention(same.c.store).set("w", { mode: "HASH_ONLY", maxAgeDays: null });
  assert.equal((await same.loop.run(same.start())).state, "COMPLETED", "in the same process nothing is lost");
  assert.ok(!dbText(same).includes("ZEBRA"));
});

await t("30. two controllers never run the same execution", async () => {
  let second;
  const h = make(project(1), { roles: { developer: async (c) => (second = await other.loop.run(c.request.runId), null) } });
  const other = make(project(1), { root: h.root });
  const id = h.start();
  const s = await h.loop.run(id);
  assert.equal(s.state, "COMPLETED", s.reason);
  assert.deepEqual([second.busy, second.condition, other.calls.length], [true, "RUNNING", 0]);
  assert.deepEqual(other.loop.recover(), []);
});

await t("without kept responses a correction with all its phases still ends", async () => {
  for (const mode of ["HASH_ONLY", "DISABLED"]) {
    const p = project(1);
    const h = make(p, { roles: { developer: (c) => (put(c.cwd, "m1.py", c.n === 0 ? p.bad(1) : p.good(1)), { summary: "s", filesChanged: [], claims: [], blockers: [] }) } });
    new Retention(h.c.store).set("w", { mode, maxAgeDays: null });
    const id = h.start({ config: { sdd: "full" } });
    const s = await h.loop.run(id);
    assert.equal(s.state, "COMPLETED", s.reason);
    assert.deepEqual(h.roles(), ["analyst", "architect", "planner", "test_author", "developer:t1", "validator", "diagnostician", "developer:t1", "reviewer", "qa"]);
  }
});

await t("a pause and resume does not give a failing correction new chances", async () => {
  const p = project(1);
  const broken = (c) => (put(c.cwd, "m1.py", `${p.bad(1)}# ${c.role} ${c.n}\n`), { summary: "s", filesChanged: [], claims: [], blockers: [] });
  const h = make(p, { roles: { developer: broken, debugger: broken } });
  const id = h.start();
  await h.loop.run(id, { onStep: (a) => a.role === "debugger" && h.loop.pauseRun(id) });
  assert.equal(h.c.view(id).state, "PAUSED");
  const s = await h.loop.resumeRun(id);
  assert.deepEqual([s.reason.split(":")[0], h.roles().filter((r) => r.startsWith("debugger")).length], ["NO_PROGRESS", 1]);
});

await t("after a new plan only the tasks that changed are built again", async () => {
  const p = project(3);
  const h = make(p);
  const id = h.start();
  await h.loop.run(id, { onStep: (a) => a.taskId === "t3" && h.loop.pauseRun(id) });
  h.loop.control.intervene({ executionId: id, action: "REPLAN", instructions: "Rename the second function.", createdBy: "maxi" });
  p.plan.tasks[1].title = "Function two, renamed";
  const before = h.calls.length;
  const s = await h.loop.resumeRun(id);
  assert.equal(s.state, "COMPLETED", s.reason);
  assert.deepEqual(h.calls.slice(before).filter((c) => c.role === "developer").map((c) => c.task), ["t2"]);
});

await t("an override cannot slip a real provider into the loop", async () => {
  const claude = claudeExecutor({ async assertLocalModel() {}, async *execute() {} }, { consent: () => true });
  const h = make(project(1), { providers: { "claude-code": claude }, overrides: { "mate-developer": { provider: "claude-code", model: "m" } } });
  assert.throws(() => h.start(), /REAL_PROVIDERS_DISABLED/);
});

await t("a protected test that does not compile goes back to QA, not to the developer", async () => {
  const p = project(1);
  const h = make(p, { roles: { test_author: (c) => (c.n === 0 ? { tests: [{ module: "guard_1", content: "def broken(:\n" }] } : null) } });
  const s = await h.loop.run(h.start());
  assert.equal(s.state, "COMPLETED", s.reason);
  assert.deepEqual(h.roles().slice(0, 4), ["planner", "test_author", "test_author", "developer:t1"]);
});

await t("environment, design and doubt each stop the loop without asking for a correction", async () => {
  for (const [classification, confidence, code] of [["ENVIRONMENT_ERROR", 0.9, "ENVIRONMENT_ERROR"], ["ARCHITECTURE_ERROR", 0.9, "ARCHITECTURE_ERROR"], ["IMPLEMENTATION_ERROR", 0.3, "INSUFFICIENT_EVIDENCE"]]) {
    const p = project(1);
    const h = make(p, { roles: {
      developer: (c) => (put(c.cwd, "m1.py", p.bad(1)), { summary: "s", filesChanged: [], claims: [], blockers: [] }),
      validator: () => ({ classification, confidence, requirementId: "c1", evidence: "e", recommendedAction: "UNRESOLVED" }),
    } });
    const s = await h.loop.run(h.start());
    assert.deepEqual([s.state, s.reason.split(":")[0]], ["BLOCKED", code]);
    assert.equal(developers(h).length, 1, classification);
  }
});

await t("real providers stay switched off for the loop", async () => {
  let launched = 0;
  const claude = claudeExecutor({ async assertLocalModel() {}, async *execute() { launched++; } }, { consent: () => true });
  const h = make(project(1), { providers: { "claude-code": claude } });
  assert.throws(() => h.loop.startRun({ workspaceId: "w", workspacePath: h.ws, requirement: "x", model: "m", provider: "claude-code" }), /REAL_PROVIDERS_DISABLED/);
  assert.throws(() => h.loop.startRun({ workspaceId: "w", workspacePath: h.ws, requirement: "x", model: "m", provider: "ollama" }), /REAL_PROVIDERS_DISABLED/);
  assert.equal(launched, 0);
  assert.ok(AGENTS.length);
});

for (const r of roots) rmSync(r, { recursive: true, force: true });
console.log(`\n${count} workflow tests passed`);
