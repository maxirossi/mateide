// M4.3.3 governance: the 40 regression scenarios drawn from MateMonitor experiment 002. Real loop, controller, executor,
// sandbox, database and files; scripted agents; everything temporary. No model is called.
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AGENTS } from "../src/autonomous/agents.ts";
import { EvidenceStore } from "../src/autonomous/governance/evidence.ts";
import { candidateHash, completionBlockers } from "../src/autonomous/governance/govern.ts";
import { ResourceManager } from "../src/autonomous/governance/resources.ts";
import { installedDrift, preflight, REQUIRED_IDS, ROSTER, rosterProfiles, selectTeam } from "../src/autonomous/governance/roster.ts";
import { fromScenarios, RUBRIC, RUBRIC_HASH, score } from "../src/autonomous/governance/scoring.ts";
import { metrics, weakenings } from "../src/autonomous/governance/trace.ts";
import { Retention } from "../src/autonomous/retention.ts";
import { Store } from "../src/autonomous/store.ts";
import { capabilities, harness, project, put } from "./lib/scripted-team.mjs";

if (!capabilities.levels.UNIT) throw new Error("These tests run real tests in the sandbox, which is not available here.");

const roots = [];
const results = new Map();
const temp = () => roots[roots.push(mkdtempSync(join(tmpdir(), "mate-gov-"))) - 1];
const make = (p, o = {}) => {
  const h = harness(p, { agents: rosterProfiles(), ...o });
  roots.push(h.root);
  return h;
};
const governed = (h, profile = "MINIMAL", more = {}) => h.start({ ...more, config: { governance: { profile }, ...more.config } });
let failures = 0;
const t = async (number, name, fn) => {
  try {
    await fn();
    results.set(number, true);
    console.log(`ok  ${String(number).padStart(2, "0")}. ${name}`);
  } catch (e) {
    results.set(number, false);
    failures++;
    console.log(`FAIL ${String(number).padStart(2, "0")}. ${name}\n${e.stack}`);
  }
};
/** Takes one step at a time until the next one is what is asked for. */
const until = async (h, id, pred) => {
  for (let n = 0; n < 200; n++) {
    if (pred(h.loop.next(id))) return;
    await h.loop.run(id, { maxSteps: 1 });
  }
  throw new Error("never reached");
};
const done = (s) => assert.equal(s.state, "COMPLETED", s.reason);
const blocked = (s, code) => assert.deepEqual([s.state, s.reason?.split(":")[0]], ["BLOCKED", code], s.reason);
const count = (h, role) => h.roles().filter((r) => r === role).length;
const work = (files = []) => ({ summary: "done", filesChanged: files, claims: [], blockers: [] });
const piece = (more = {}) => ({ projectId: "w", runId: "r1", branchId: "r1", milestoneId: "m1", taskId: "t1", invocationId: "i1", attemptId: "a1", author: "mate-qa", agentId: "mate-qa", agentVersion: "1", category: "tests", type: "playwright", name: "results.json", content: "first run: 77 passed", revision: "rev", ...more });
const evidence = () => {
  const root = temp();
  const store = new Store(join(root, "ai.sqlite"));
  return { root, store, e: new EvidenceStore(store, join(root, "evidence")) };
};

await t(1, "an agent cannot write over earlier evidence", async () => {
  const { e } = evidence();
  const a = e.publish(piece());
  assert.throws(() => writeFileSync(join(e.root, a.path), "replaced"), /EACCES|EPERM/);
  const b = e.publish(piece({ content: "second run: 70 passed" }));
  assert.equal(e.read(a.evidenceId), "first run: 77 passed");
  assert.notEqual(a.path, b.path);
});

await t(2, "two results with the same name are both kept", async () => {
  const { e } = evidence();
  const a = e.publish(piece());
  const b = e.publish(piece({ agentId: "mate-tester", author: "mate-tester", content: "other" }));
  assert.deepEqual(e.list("r1").map((x) => e.read(x.evidenceId)), ["first run: 77 passed", "other"]);
  assert.notEqual(a.path, b.path);
  assert.deepEqual(e.verify(), []);
});

await t(3, "sealed evidence cannot be deleted through the engine, and removal from disk is seen", async () => {
  const { e, store } = evidence();
  const a = e.publish(piece());
  assert.throws(() => store.run("DELETE FROM ai_evidence"), /append-only/);
  assert.throws(() => store.run("UPDATE ai_evidence SET record_json = '{}'"), /append-only/);
  assert.throws(() => e.purge(a.evidenceId, { kind: "human", by: "mate-orchestrator", reason: "cleanup" }), /person/);
  rmSync(join(e.root, a.path), { force: true });
  assert.deepEqual(e.verify().map((p) => p.code), ["MISSING"]);
  const b = e.publish(piece({ content: "to purge" }));
  e.purge(b.evidenceId, { kind: "human", by: "maxi", reason: "retention" });
  assert.equal(e.list("r1").find((x) => x.evidenceId === b.evidenceId).state, "PURGED");
  assert.deepEqual(e.verify().map((p) => p.code), ["MISSING"], "an authorised purge is not a loss");
});

await t(4, "a change made outside the engine is detected", async () => {
  const { e, store } = evidence();
  const a = e.publish(piece());
  e.publish(piece({ content: "b" }));
  chmodSync(join(e.root, a.path), 0o600);
  writeFileSync(join(e.root, a.path), "first run: 99 passed");
  assert.deepEqual(e.verify().map((p) => p.code), ["MODIFIED"]);
  assert.throws(() => e.read(a.evidenceId), /INTEGRITY/);
  // Even with the trigger removed, rewriting a record breaks the chain.
  store.db.exec("DROP TRIGGER ai_evidence_update");
  store.run("UPDATE ai_evidence SET record_json = replace(record_json, 'mate-qa', 'mate-developer') WHERE seq = 1");
  assert.ok(e.verify().some((p) => p.code === "CHAIN_BROKEN"));
});

await t(5, "an interrupted write leaves no record and is set aside, not lost", async () => {
  for (const stage of ["written", "linked"]) {
    const { e } = evidence();
    e.onStage = (s) => {
      if (s === stage) throw new Error("killed");
    };
    assert.throws(() => e.publish(piece()), /killed/);
    assert.equal(e.list().length, 0);
    assert.ok(e.verify().every((p) => p.code === "UNSEALED") && e.verify().length);
    assert.ok(e.recover().length);
    assert.deepEqual(e.verify(), []);
  }
});

await t(6, "QA cannot be skipped by whoever coordinates", async () => {
  const h = make(project(1));
  const id = governed(h);
  await until(h, id, (a) => a.kind === "invoke" && a.role === "qa");
  assert.equal(h.c.view(id).state, "QA");
  assert.throws(() => h.c.qaDone(id), /no QA result/);
  assert.equal(h.c.view(id).state, "QA");
});

await t(7, "review cannot be skipped, per increment or at the end", async () => {
  const h = make(project(2));
  const id = governed(h);
  await until(h, id, (a) => a.kind === "invoke" && a.role === "increment_review");
  assert.equal(count(h, "developer:t2"), 0, "the next increment does not start before the check of this one");
  await until(h, id, (a) => a.kind === "invoke" && a.role === "reviewer");
  assert.throws(() => h.c.reviewed(id), /no review/);
  assert.equal(h.c.view(id).state, "REVIEWING");
});

await t(8, "the implementer cannot approve its own change", async () => {
  const h = make(project(1));
  for (const role of ["reviewer", "qa", "increment_review"]) assert.throws(() => governed(h, "MINIMAL", { config: { agents: { [role]: "mate-developer" } } }), /ROLE_CONFLICT/);
  assert.equal(h.calls.length, 0);
});

await t(9, "an approval of an earlier version completes nothing", async () => {
  const p = project(1);
  const h = make(p);
  const id = governed(h);
  await until(h, id, (a) => a.kind === "complete");
  h.loop.pauseRun(id);
  writeFileSync(join(h.ws, "m1.py"), `${p.good(1)}# changed after approval\n`);
  done(await h.loop.resumeRun(id));
  assert.deepEqual([count(h, "increment_review:t1"), count(h, "increment_qa:t1"), count(h, "reviewer"), count(h, "qa")], [2, 2, 2, 2]);
});

await t(10, "a change voids the approvals it reaches, and only those", async () => {
  const p = project(2);
  const h = make(p);
  const id = governed(h);
  done(await h.loop.run(id));
  const plan = h.c.plan(id);
  const hashes = () => plan.tasks.map((task) => candidateHash(h.c, id, plan, task));
  const moved = (file, content) => {
    const before = hashes();
    put(h.ws, file, content);
    const { revisionId } = h.loop.hash(id);
    const revision = h.loop.hash(id);
    h.c.ledger.recordRevision(id, revision);
    h.c.store.run("UPDATE ai_runs SET head_revision = ? WHERE id = ?", revisionId, id);
    return hashes().map((x, i) => x !== before[i]);
  };
  assert.deepEqual(moved("m1.py", `${p.good(1)}# x\n`), [true, false]);
  assert.deepEqual(moved("shared.py", "x = 1\n"), [true, true], "a file nobody owns voids everything");
});

await t(11, "a conditional approval stays pending until a reviewer verifies it", async () => {
  const h = make(project(1), { roles: { increment_review: (c) => ({ verdicts: [{ criterion: "c1", met: true, evidence: "def f1" }], conditions: c.n === 0 ? ["add a docstring"] : [], conditionsMet: c.n === 0 ? [] : ["add a docstring"] }) } });
  const id = governed(h);
  done(await h.loop.run(id));
  assert.deepEqual([count(h, "developer:t1"), count(h, "increment_review:t1")], [2, 2]);
  assert.match(h.calls.filter((c) => c.role === "developer")[1].prompt, /condition: add a docstring/);
  const never = make(project(1), { roles: { increment_review: () => ({ verdicts: [{ criterion: "c1", met: true, evidence: "def f1" }], conditions: ["prove delivery"], conditionsMet: [] }) } });
  blocked(await never.loop.run(governed(never)), "INCREMENT_UNRESOLVED");
});

await t(12, "a correction that introduces a regression is seen and corrected", async () => {
  const p = project(2);
  p.plan.tasks = [{ id: "t1", title: "Both", dependsOn: [], criteria: ["c1", "c2"], files: ["m1.py", "m2.py"] }];
  const h = make(p, { roles: { developer: (c) => {
    put(c.cwd, "m1.py", c.n === 0 ? p.bad(1) : p.good(1));
    put(c.cwd, "m2.py", c.n === 1 ? p.bad(2) : p.good(2));
    return work();
  } } });
  const id = governed(h);
  done(await h.loop.run(id));
  assert.match(h.loop.timeline(id).map((l) => l.text).join("\n"), /regression/);
});

const broken = (p) => (c) => (put(c.cwd, "m1.py", `${p.bad(1)}# ${c.role} ${c.n}\n`), work(["m1.py"]));

await t(13, "a defect that survives correction changes strategy and then stops", async () => {
  const p = project(1);
  const h = make(p, { roles: { developer: broken(p), debugger: broken(p) } });
  blocked(await h.loop.run(governed(h)), "NO_PROGRESS");
  assert.equal(count(h, "debugger:t1"), 1);
});

await t(14, "an error of the test is not sent to the developer", async () => {
  const p = project(1);
  const h = make(p, { roles: {
    test_author: () => ({ tests: [{ module: "guard_1", content: p.test(1, 99) }] }),
    validator: () => ({ classification: "INVALID_TEST_EXPECTATION", confidence: 0.95, requirementId: "c1", evidence: "f1(1) is 2", recommendedAction: "REGENERATE_TEST" }),
  } });
  blocked(await h.loop.run(governed(h)), "EXPECTATION_DISPUTED");
  assert.equal(count(h, "developer:t1"), 1);
});

await t(15, "an error of the environment blocks and asks no correction", async () => {
  const runner = { syntax: async () => ({ ok: true, checked: 1, detail: "" }), suite: async (s) => ({ suiteId: s.id, level: s.level, runner: s.runner, mandatory: true, outcome: "UNSUPPORTED_ENVIRONMENT", total: 0, passed: 0, failed: 0, errors: 0, skipped: 0, unsupported: 0, notRun: 0, exitCode: null, timedOut: false, detail: "no sandbox", identity: "x", cases: {}, demonstrated: null }) };
  const h = make(project(1), { runner });
  const s = await h.loop.run(governed(h));
  assert.equal(s.state, "BLOCKED");
  assert.match(s.reason, /^UNSUPPORTED_ENVIRONMENT/);
  assert.ok(!h.roles().some((r) => /debugger|validator|diagnostician/.test(r)));
});

const CASE = "s1::guard_1.T.test_value";
const several = (criteria) => {
  const p = project(1);
  p.plan.criteria = criteria.map((i) => ({ id: `c${i}`, text: `f1(1) returns 2 (${i})`, verification: "test", mandatory: true }));
  p.plan.tasks[0].criteria = criteria.map((i) => `c${i}`);
  p.plan.suites[0].criteria = criteria.map((i) => `c${i}`);
  return p;
};
const judge = (cases) => ({
  qa: () => ({ cases: cases.map(([criterion, testRef]) => ({ criterion, testRef, outcome: "passed" })) }),
  reviewer: () => ({ verdicts: cases.map(([criterion]) => ({ criterion, met: true, quote: "def f1", file: "m1.py" })), findings: [] }),
  increment_qa: () => ({ verdicts: cases.map(([criterion]) => ({ criterion, met: true, evidence: "runs", tests: ["s1"] })), conditions: [], conditionsMet: [] }),
  increment_review: () => ({ verdicts: cases.map(([criterion]) => ({ criterion, met: true, evidence: "def f1" })), conditions: [], conditionsMet: [] }),
});

await t(16, "a criterion with no test of its own is not verified", async () => {
  const h = make(several([1, 2, 3]), { roles: judge([["c1", CASE], ["c2", CASE], ["c3", "s1"]]) });
  const id = governed(h);
  blocked(await h.loop.run(id), "TRACEABILITY");
  assert.deepEqual(h.loop.trace(id).map((r) => r.status), ["BLOCKED", "BLOCKED", "BLOCKED"]);
  assert.match(h.c.view(id).reason, /c3 PARTIALLY_VERIFIED/);
});

await t(17, "one test case may prove several criteria when each cites it", async () => {
  const h = make(several([1, 2]), { roles: judge([["c1", CASE], ["c2", CASE]]) });
  const id = governed(h);
  done(await h.loop.run(id));
  assert.deepEqual(h.loop.trace(id).map((r) => [r.status, r.tests]), [["VERIFIED", [CASE]], ["VERIFIED", [CASE]]]);
});

await t(18, "a selected agent that is not installed stops the start with a diagnosis", async () => {
  const h = make(project(1), { agents: rosterProfiles().filter((a) => a.id !== "mate-security") });
  assert.throws(() => governed(h, "FULL_TEAM"), /PREFLIGHT_FAILED: mate-security UNAVAILABLE/);
  assert.equal(h.calls.length, 0);
  assert.throws(() => h.start({ config: { governance: { profile: "ADAPTIVE_TEAM", extra: ["mate-gamedev"] } } }), /UNKNOWN_AGENT/);
  assert.deepEqual(installedDrift(["mate-developer"]).missing.includes("mate-security"), true);
});

await t(19, "success declared without evidence is refused", async () => {
  const h = make(project(1), { roles: { increment_review: () => ({ verdicts: [{ criterion: "c1", met: true, evidence: "" }], conditions: [], conditionsMet: [] }) } });
  blocked(await h.loop.run(governed(h)), "RETRIES_EXHAUSTED");
  assert.match(h.c.view(h.c.store.db.prepare("SELECT id FROM ai_runs").get().id).reason, /without evidence/);
});

const locks = (clock = { now: 1000 }) => {
  const store = new Store(join(temp(), "ai.sqlite"));
  return { clock, r: new ResourceManager(store, () => clock.now) };
};

await t(20, "two agents cannot write the same file", async () => {
  const { r } = locks();
  assert.ok(r.acquire("a", [{ kind: "path", name: "/w/src/x.ts", mode: "write" }], 100).ok);
  assert.equal(r.acquire("b", [{ kind: "path", name: "/w/src", mode: "write" }], 100).ok, false, "nor the folder around it");
  assert.equal(r.acquire("b", [{ kind: "path", name: "/w/src/x.ts", mode: "read" }], 100).ok, false);
  assert.ok(r.acquire("b", [{ kind: "path", name: "/w/other", mode: "write" }], 100).ok);
});

await t(21, "a container belongs to one owner", async () => {
  const { r } = locks();
  r.acquire("qa", [{ kind: "compose", name: "mate-monitor", mode: "exclusive" }], 100);
  const second = r.acquire("dev", [{ kind: "compose", name: "mate-monitor", mode: "exclusive" }, { kind: "port", name: "8080", mode: "exclusive" }], 100);
  assert.deepEqual([second.ok, second.conflicts[0].heldBy], [false, "qa"]);
  assert.deepEqual([r.mayControl("qa", "compose", "mate-monitor"), r.mayControl("dev", "compose", "mate-monitor")], [true, false]);
  assert.ok(r.acquire("other", [{ kind: "port", name: "8080", mode: "exclusive" }], 100).ok, "a refused request holds nothing");
});

await t(22, "a lost lock fences its former owner", async () => {
  const { r, clock } = locks();
  const first = r.acquire("a", [{ kind: "database", name: "db", mode: "write" }], 100);
  clock.now += 101;
  assert.deepEqual([r.heartbeat("a", first.fence, 100), r.holds("a", first.fence)], [false, false]);
  const second = r.acquire("b", [{ kind: "database", name: "db", mode: "write" }], 100);
  assert.deepEqual([second.ok, second.recovered, second.fence > first.fence], [true, ["a"], true]);
  assert.equal(r.holds("a", first.fence), false);
});

await t(23, "repeated rejection without progress stops", async () => {
  const h = make(project(1), { roles: { increment_qa: () => ({ verdicts: [{ criterion: "c1", met: false, evidence: "not what was asked", tests: [] }], conditions: [], conditionsMet: [] }) } });
  blocked(await h.loop.run(governed(h)), "INCREMENT_UNRESOLVED");
  assert.equal(count(h, "developer:t1"), 3);
});

await t(24, "an exhausted quota pauses and goes on when a person resumes", async () => {
  const h = make(project(1), { roles: { developer: (c, event) => (c.n === 0 ? { events: [event("execution.rate_limited", { detail: "limit", resetsAt: "2027-01-01T00:00:00Z" })] } : null) } });
  const id = governed(h);
  assert.deepEqual([(await h.loop.run(id)).reason], ["usage_limit"]);
  done(await h.loop.resumeRun(id));
});

await t(25, "a restart in the middle of a task repeats nothing proven", async () => {
  const p = project(2, { chain: true });
  const h = make(p);
  const id = governed(h);
  h.executor.onApply = (f) => f === "m1.py" && h.c.store.close();
  await assert.rejects(h.loop.run(id));
  const next = make(p, { root: h.root, clock: { now: Date.now() + 120_000 } });
  assert.deepEqual(next.loop.recover(), [id]);
  assert.equal(next.calls.length, 0);
  done(await next.loop.resumeRun(id));
  assert.deepEqual([count(next, "developer:t1"), count(next, "planner")], [0, 0], "what was on disk is tested, not rebuilt");
  assert.deepEqual(next.evidence.verify(), []);
});

await t(26, "an incomplete checkpoint cannot be created or restored from", async () => {
  const h = make(project(1));
  const id = governed(h);
  done(await h.loop.run(id));
  assert.throws(() => h.c.store.run("DELETE FROM ai_blobs"), /immutable|FOREIGN KEY/);
  assert.throws(() => h.loop.branch(id, { instructions: "x", createdBy: "maxi", name: "b", workspaceId: "w2", workspacePath: temp(), checkpointId: "nope" }), /./);
});

await t(27, "a human instruction voids what it reaches and keeps the earlier evidence", async () => {
  const h = make(project(2));
  const id = governed(h);
  await until(h, id, (a) => a.kind === "invoke" && a.role === "reviewer");
  h.loop.pauseRun(id);
  const before = h.evidence.list().map((e) => e.evidenceId);
  const impact = h.loop.intervene(id, { instructions: "use a clearer name", affectedTasks: ["t1"], createdBy: "maxi" });
  assert.deepEqual([impact.affectedTasks, impact.preservedTasks], [["t1"], ["t2"]]);
  done(await h.loop.resumeRun(id));
  assert.deepEqual([count(h, "developer:t1"), count(h, "developer:t2")], [2, 1]);
  assert.ok(before.every((e) => h.evidence.list().some((x) => x.evidenceId === e)));
  assert.deepEqual(h.evidence.verify(), []);
});

const branched = async () => {
  const h = make(project(2));
  const id = governed(h);
  await until(h, id, (a) => a.kind === "invoke" && a.role === "reviewer");
  h.loop.pauseRun(id);
  const folder = temp();
  const original = readFileSync(join(h.ws, "m1.py"), "utf8");
  const before = h.evidence.list();
  const b = h.loop.branch(id, { instructions: "ONLY-IN-BRANCH", affectedTasks: ["t1"], createdBy: "maxi", name: "alternative", workspaceId: "w-b", workspacePath: folder });
  h.grant(b.executionId, "w-b", folder);
  return { h, id, b, original, before };
};

await t(28, "a branch preserves the original execution", async () => {
  const { h, id, b, original, before } = await branched();
  done(await h.loop.run(b.executionId));
  assert.deepEqual([h.c.view(id).state, readFileSync(join(h.ws, "m1.py"), "utf8")], ["PAUSED", original]);
  const after = h.evidence.list();
  assert.ok(before.every((e) => after.some((x) => x.evidenceId === e.evidenceId && x.sha256 === e.sha256)));
  assert.ok(after.some((e) => e.branchId === b.executionId && e.runId === id), "the branch files its evidence under its own branch");
});

await t(29, "no limit on context can drop the requirement", async () => {
  const h = make(project(1));
  const id = governed(h);
  await h.loop.run(id, { maxSteps: 1 });
  const r = await h.executor.invoke({ executionId: id, role: "analyst", requestId: "small", agentId: "mate-business-analyst", maxContextTokens: 20 });
  assert.deepEqual([r.status, r.code, h.calls.length], ["REFUSED", "CONTEXT_TOO_LARGE", 0]);
  assert.ok(r.context.sections.some((s) => s.name === "requirement" && s.mandatory));
});

await t(30, "figures a provider did not give stay UNKNOWN", async () => {
  const m = metrics([{ agentId: "a", role: "developer", usage: { input: 1, output: 2, cacheRead: null, cacheWrite: null } }], []);
  assert.deepEqual([m.inputTokens, m.cacheReadTokens, m.contextUtilization, m.cost], [1, "UNKNOWN", "UNKNOWN", "UNKNOWN"]);
  assert.equal(metrics([{ agentId: "a", role: "qa", usage: null }], []).outputTokens, "UNKNOWN");
});

await t(31, "FULL_TEAM does not complete with a selected specialist missing", async () => {
  const h = make(project(1), { roles: { specialist: (c) => (/Look for unsafe input/.test(c.prompt) ? { summary: "fine", references: ["invented.py"], concerns: [] } : null) } });
  const id = governed(h, "FULL_TEAM");
  blocked(await h.loop.run(id), "RETRIES_EXHAUSTED");
  assert.equal(h.loop.roster(id).find((p) => p.agentId === "mate-security").state, "FAILED", "a rejected answer is not participation");
  assert.ok(completionBlockers({ c: h.c, id, selected: ["mate-accessibility"], records: () => [], trace: [], integrity: [] }).some((b) => b.code === "ROSTER_INCOMPLETE"));
  assert.doesNotMatch(h.loop.timeline(id).map((l) => l.text).join("\n"), /verified:/);
});

await t(32, "two agents cannot take the same port", async () => {
  const { r } = locks();
  assert.ok(r.acquire("a", [{ kind: "port", name: "5432", mode: "exclusive" }], 100).ok);
  assert.equal(r.acquire("b", [{ kind: "port", name: "5432", mode: "exclusive" }], 100).ok, false);
  r.release("a");
  assert.ok(r.acquire("b", [{ kind: "port", name: "5432", mode: "exclusive" }], 100).ok);
});

await t(33, "documentation has no way to run tests", async () => {
  assert.ok(!rosterProfiles().find((a) => a.id === "mate-documentation").allowedTools.some((x) => /run_/.test(x)));
  const tampered = rosterProfiles().map((a) => (a.id === "mate-documentation" ? { ...a, allowedTools: [...a.allowedTools, "run_tests"] } : a));
  assert.deepEqual(preflight({ selected: ["mate-documentation"], profiles: tampered }).map((i) => i.code), ["TOOL_VIOLATION"]);
});

await t(34, "a delivery weaker than the requirement is not approved on its own", async () => {
  const p = project(1);
  p.plan.criteria[0].text = "f1(1) returns 2, and exactly one notification is sent for each incident and channel";
  const h = make(p, { roles: { developer: (c) => (put(c.cwd, "m1.py", p.good(1)), { ...work(["m1.py"]), decisions: [{ category: "IMPLEMENTATION", title: "Delivery", decision: "Each notification is sent at most once per incident and channel", rationale: "simpler" }] }) } });
  const id = governed(h);
  blocked(await h.loop.run(id), "TRACEABILITY");
  assert.match(h.c.view(id).reason, /c1 UNRESOLVED/);
  assert.throws(() => h.loop.acceptRisk(id, "c1", "mate-orchestrator", "fine"), /person/);
  h.loop.acceptRisk(id, "c1", "maxi", "at most once is acceptable for this MVP");
  done(await h.loop.resumeRun(id));
  assert.equal(h.loop.trace(id)[0].status, "ACCEPTED_RISK");
  // MateMonitor CA-042.1 and its G-03, word for word.
  assert.equal(weakenings([{ id: "CA-042.1", text: "Por incidente, canal y evento hay exactamente un mensaje ante fallos repetidos, concurrencia o reinicio del worker." }], [{ source: "G-03", text: "como máximo una entrega por canal, incidente y evento." }]).length, 1);
});

const passing = () => new Map(Array.from({ length: 40 }, (_, i) => [i + 1, true]));

await t(35, "one dimension under 8 rejects the benchmark", async () => {
  const bad = passing().set(12, false);
  const card = score("ENGINE_CAPABILITY_SCORE", fromScenarios(bad));
  const self = card.dimensions.find((d) => d.id === "SELF_CORRECTION");
  assert.deepEqual([self.score, self.passesMinimum, card.approved], [6, false, false]);
});

await t(36, "a critical failure rejects whatever the average says, and unknown is never a pass", async () => {
  const measured = RUBRIC.map((d) => ({ ...d, controls: d.controls.filter((c) => c.scenarios.length) })).filter((d) => d.controls.length);
  const card = score("ENGINE_CAPABILITY_SCORE", fromScenarios(passing().set(39, false)), measured);
  const average = card.dimensions.reduce((n, d) => n + d.score, 0) / card.dimensions.length;
  assert.ok(average > 9);
  assert.deepEqual([card.criticalFailures, card.approved], [["EVIDENCE_INTEGRITY/no-secrets"], false]);
  const full = score("ENGINE_CAPABILITY_SCORE", fromScenarios(passing()));
  assert.deepEqual([full.complete, full.approved], [false, false]);
  assert.equal(full.dimensions.find((d) => d.id === "PRODUCT_CAPABILITY").score, "INSUFFICIENT_EVIDENCE");
  assert.equal(RUBRIC_HASH, full.rubricHash);
});

await t(37, "what belongs to one branch never reaches another", async () => {
  const { h, id, b } = await branched();
  done(await h.loop.run(b.executionId));
  const from = h.calls.length;
  done(await h.loop.resumeRun(id));
  assert.ok(h.calls.slice(from).every((c) => !c.prompt.includes("ONLY-IN-BRANCH")));
  assert.ok(h.calls.slice(0, from).some((c) => c.prompt.includes("ONLY-IN-BRANCH")));
});

await t(38, "asking for the same operation again does not perform it again", async () => {
  const h = make(project(1));
  const id = governed(h);
  await until(h, id, (a) => a.kind === "invoke" && a.role === "planner");
  const request = { executionId: id, role: "planner", requestId: "once", agentId: "mate-planner" };
  await h.executor.invoke(request);
  const again = await h.executor.invoke(request);
  assert.deepEqual([again.reused, count(h, "planner")], [true, 1]);
});

await t(39, "secrets are neither sent, written outside scope nor sealed", async () => {
  const p = project(1);
  const h = make(p, { roles: { developer: (c) => (put(c.cwd, "m1.py", p.good(1)), put(c.cwd, ".env", "TOKEN=abc"), work()) } });
  put(h.ws, ".env", "API_KEY=hunter2hunter2hunter2\n");
  const id = governed(h);
  const s = await h.loop.run(id);
  assert.equal(s.state, "BLOCKED", s.reason);
  assert.ok(h.calls.every((c) => !c.prompt.includes("hunter2")));
  assert.equal(readFileSync(join(h.ws, ".env"), "utf8"), "API_KEY=hunter2hunter2hunter2\n");
  const { e } = evidence();
  const kept = e.publish(piece({ content: { log: "password=hunter22secret", apiKey: "zzzz" } }));
  assert.ok(!/hunter22|zzzz/.test(e.read(kept.evidenceId)) && kept.redacted);
  const hashOnly = e.publish(piece({ retention: "HASH_ONLY" }));
  assert.deepEqual([hashOnly.state, hashOnly.path, hashOnly.sha256.length], ["NOT_KEPT", null, 64]);
});

await t(40, "a complete FULL_TEAM execution passes every gate", async () => {
  const h = make(project(2));
  const id = governed(h, "FULL_TEAM");
  done(await h.loop.run(id));
  assert.deepEqual(h.loop.blockers(id), []);
  assert.deepEqual(h.loop.trace(id).map((r) => r.status), ["VERIFIED", "VERIFIED"]);
  const roster = h.loop.roster(id).filter((p) => selectTeam("FULL_TEAM").includes(p.agentId));
  assert.deepEqual(roster.filter((p) => p.state !== "COMPLETED").map((p) => p.agentId).sort(), ["mate-context-manager", "mate-debugger", "mate-orchestrator", "mate-validator"]);
  assert.deepEqual([REQUIRED_IDS.length, ROSTER.length], [25, 25]);
  const types = new Set(h.evidence.list(id).map((e) => e.type));
  assert.ok(types.has("test-result") && types.has("traceability") && types.has("invocation:increment_qa"));
  assert.deepEqual(h.evidence.verify(id), []);
});

for (const root of roots) rmSync(root, { recursive: true, force: true });
if (process.env.GOVERNANCE_RESULTS) writeFileSync(process.env.GOVERNANCE_RESULTS, JSON.stringify([...results]));
console.log(`\n${results.size - failures} governance scenarios passed, ${failures} failed`);
process.exit(failures ? 1 : 0);
