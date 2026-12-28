// M4.2.1: adversarial regressions from the external review. Simulated agents and clock, temporary databases; the suites
// that matter run for real in the sandbox.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { detectCapabilities, INPROCESS_HTTP } from "../src/autonomous/capabilities.ts";
import { HumanControl } from "../src/autonomous/checkpoints.ts";
import { parseDeclared, reviewSchema } from "../src/autonomous/contracts.ts";
import { ExecutionController } from "../src/autonomous/execution.ts";
import { evaluateGates } from "../src/autonomous/gatePolicy.ts";
import { snapshot } from "../src/autonomous/revision.ts";
import { LinuxSandbox } from "../src/autonomous/sandbox.ts";
import { MIGRATIONS, SCHEMA_VERSION, Store } from "../src/autonomous/store.ts";
import { checkSyntax, runSuite } from "../src/autonomous/testing.ts";

const tmp = mkdtempSync(join(tmpdir(), "mate-m421-"));
let n = 0;
let count = 0;
const t = async (name, fn) => {
  await fn();
  console.log(`ok  ${name}`);
  count++;
};
const put = (root, path, content) => {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), content);
};
const folder = (files = {}) => {
  const root = join(tmp, `w${++n}`);
  mkdirSync(root);
  for (const [path, content] of Object.entries(files)) put(root, path, content);
  return root;
};
const sandbox = new LinuxSandbox();
const capabilities = await detectCapabilities(sandbox);
assert.ok(capabilities.runners.unittest, "this machine must have the sandbox");

// ---- pure gate policy
const suite = (id, criteria, more = {}) => ({ id, module: `tests.${id}`, level: "UNIT", runner: "unittest", mandatory: true, criteria, ...more });
const bound = { executionId: "e", revisionId: "r" };
const result = (suiteId, more = {}) => ({ ...bound, suiteId, level: "UNIT", runner: "unittest", mandatory: true, outcome: "PASSED", total: 1, passed: 1, failed: 0, errors: 0, skipped: 0, detail: "", cases: { "t.T.test_a": "passed" }, demonstrated: null, identity: "i", ...more });
const crit = (id) => ({ id, text: id, verification: "test", mandatory: true });
const good = () => ({
  ...bound,
  criteria: [crit("A"), crit("B")],
  suites: [suite("guardA", ["A"], { protected: true }), suite("guardB", ["B"], { protected: true }), suite("http", ["A", "B"], { level: "INTEGRATION_IN_PROCESS", smoke: true })],
  results: [result("guardA"), result("guardB"), result("http", { demonstrated: "IN_PROCESS" })],
  earlier: {}, syntax: { ok: true, checked: 1, detail: "" },
  review: { ...bound, approved: true, verdicts: [{ criterion: "A", met: true }, { criterion: "B", met: true }] },
  qa: { ...bound, cases: [{ criterion: "A", testRef: "guardA", outcome: "passed" }, { criterion: "B", testRef: "guardB::t.T.test_a", outcome: "passed" }] },
  findings: [], approvals: [], changes: { added: [], modified: [], deleted: [], unchanged: [] }, declaredFiles: [], secretFiles: [], testFiles: [], dependencyChanges: [],
  smoke: { required: "IN_PROCESS", available: capabilities.smoke },
  budget: { maxInvocations: 9, maxCorrections: 9, maxMinutes: 9, maxTokens: 9 }, used: { invocations: 0, corrections: 0, minutes: 0, tokens: 0 },
});
const failing = (e) => evaluateGates(e).gates.filter((g) => g.status !== "pass").map((g) => g.gate.split(" ")[0]);
const detail = (e, gate) => evaluateGates(e).gates.find((g) => g.gate.startsWith(`${gate} `)).detail.join(" | ");

await t("complete evidence passes (control)", () => assert.deepEqual(failing(good()), []));

await t("the scenario of the external review no longer passes", () => {
  const e = good();
  e.suites = [suite("guard", ["A"], { protected: true }), suite("dev", ["B"], { smoke: true })];
  e.results = [result("guard"), result("dev")];
  e.review.verdicts = [{ criterion: "A", met: true }];
  e.qa.cases = [{ criterion: "A", testRef: "no-existe", outcome: "passed" }, { criterion: "B", testRef: "tampoco", outcome: "passed" }];
  assert.equal(evaluateGates(e).passed, false);
  assert.deepEqual(failing(e), ["G1", "G4", "G5", "G6", "G10"]);
});

await t("a reviewer that leaves a criterion out does not approve it", () => {
  const e = good();
  e.review.verdicts = [{ criterion: "A", met: true }];
  assert.deepEqual(failing(e), ["G5"]);
  e.review.verdicts = [{ criterion: "A", met: true }, { criterion: "B", met: true }, { criterion: "B", met: false }];
  assert.ok(failing(e).includes("G5"));
});

await t("QA references must exist, cover the criterion and agree with the run", () => {
  const qa = (cases) => ({ ...good(), qa: { ...bound, cases } });
  const ok = good().qa.cases;
  assert.match(detail(qa([...ok, { criterion: "A", testRef: "invented", outcome: "passed" }]), "G6"), /does not exist/);
  assert.match(detail(qa([...ok, { criterion: "A", testRef: "guardA::t.T.test_invented", outcome: "passed" }]), "G6"), /does not exist/);
  assert.match(detail(qa([...ok, { criterion: "A", testRef: "guardB", outcome: "passed" }]), "G6"), /does not cover/);
  assert.match(detail(qa([...ok, { criterion: "A", testRef: "guardA", outcome: "failed" }]), "G6"), /contradictory/);
  assert.match(detail(qa([ok[0], { criterion: "B", testRef: "http", outcome: "passed" }]), "G6"), /backed by a passing protected test/);
  const lie = qa(ok);
  lie.results[1] = result("guardB", { outcome: "FAILED", cases: { "t.T.test_a": "failed" } });
  assert.match(detail(lie, "G6"), /the run says otherwise/);
});

await t("evidence of another revision or execution, or contradictory, is rejected", () => {
  for (const other of [{ revisionId: "old" }, { executionId: "someone-else" }]) {
    const e = good();
    e.results[0] = result("guardA", other);
    e.review = { ...e.review, ...other };
    e.qa = { ...e.qa, ...other };
    assert.deepEqual(failing(e), ["G1", "G3", "G5", "G6"]);
  }
  const e = good();
  e.results.push(result("guardA", { outcome: "FAILED" }));
  assert.match(detail(e, "G3"), /contradictory results/);
});

await t("a protected suite that covers only one criterion is not enough", () => {
  const e = good();
  e.suites[1] = suite("guardB", ["B"]);
  assert.match(detail(e, "G4"), /B: no protected suite/);
});

await t("the smoke mark proves nothing without a demonstrated level", () => {
  const e = good();
  e.results[2] = result("http", { demonstrated: null });
  assert.match(detail(e, "G10"), /demonstrated nothing/);
  e.results[2] = result("http", { demonstrated: "MODULE_IMPORT" });
  assert.match(detail(e, "G10"), /demonstrated MODULE_IMPORT/);
  assert.equal(evaluateGates({ ...good(), smoke: { required: "APPLICATION_START", available: capabilities.smoke } }).blocked, true);
});

// ---- smoke evidence observed in the real sandbox
const APP = `from http.server import BaseHTTPRequestHandler
class Handler(BaseHTTPRequestHandler):
    def do_GET(self):
        body = b"hola"
        self.send_response(200); self.send_header("Content-Length", str(len(body))); self.end_headers(); self.wfile.write(body)
    def log_message(self, *a):
        pass
def add(a, b):
    return a + b
def mul(a, b):
    return a * b
`;
const test = (body, imports = "") => `import unittest\n${imports}\nclass T(unittest.TestCase):\n${body}\n`;
const HTTP = test(`    def test_get(self):\n        self.assertEqual(request(Handler, "GET", "/")[0], 200)`, "from app import Handler\nfrom tests.inprocess_http import request");

await t("only a product handler that answers demonstrates IN_PROCESS", async () => {
  const ws = folder({
    "app.py": APP, "tests/__init__.py": "", "tests/inprocess_http.py": INPROCESS_HTTP, "tests/test_http.py": HTTP,
    "tests/test_unit.py": test("    def test_a(self):\n        self.assertEqual(add(1, 1), 2)", "from app import add"),
    "missing.py": APP.replace("send_response(200)", "send_response(404)"),
    "tests/test_missing.py": HTTP.replace("from app import", "from missing import").replace("200)", "404)"),
    "tests/test_nothing.py": test("    def test_a(self):\n        pass"),
    "tests/test_fake.py": test(`    def test_a(self):\n        self.assertEqual(request(Fake, "GET", "/")[0], 200)`, "from http.server import BaseHTTPRequestHandler\nfrom tests.inprocess_http import request\nclass Fake(BaseHTTPRequestHandler):\n    def do_GET(self):\n        self.send_response(200); self.end_headers()\n    def log_message(self, *a):\n        pass"),
  });
  const shown = async (name, level) => (await runSuite(suite("s", [], { module: `tests.${name}`, level }), { sandbox, capabilities, workspace: ws })).demonstrated;
  assert.equal(await shown("test_http", "INTEGRATION_IN_PROCESS"), "IN_PROCESS");
  assert.equal(await shown("test_unit", "UNIT"), "MODULE_IMPORT");
  assert.equal(await shown("test_nothing", "UNIT"), null);
  assert.equal(await shown("test_fake", "INTEGRATION_IN_PROCESS"), null);
  assert.equal(await shown("test_missing", "INTEGRATION_IN_PROCESS"), "MODULE_IMPORT");
});

// ---- executions with a controllable clock
const PLAN = () => ({
  criteria: [{ id: "A", text: "adds", verification: "test", mandatory: true }, { id: "B", text: "multiplies", verification: "test", mandatory: true }],
  tasks: [{ id: "t1", title: "build", dependsOn: [], criteria: ["A", "B"], files: ["app.py", "tests/__init__.py", "tests/inprocess_http.py"] }],
  suites: [suite("a", ["A"], { module: "guard_a", protected: true }), suite("b", ["B"], { module: "guard_b", protected: true }), suite("smoke", ["A"], { module: "tests.test_http", level: "INTEGRATION_IN_PROCESS", smoke: true })],
});
const GUARD = (name, expr, value) => test(`    def test_${name}(self):\n        self.assertEqual(${expr}, ${value})`, "from app import add, mul");
const FILES = { "app.py": APP, "tests/__init__.py": "", "tests/inprocess_http.py": INPROCESS_HTTP, "tests/test_http.py": HTTP };
const start = (smoke = "IN_PROCESS") => {
  const clock = { now: 1_000_000 };
  const dbPath = join(tmp, `db${++n}.sqlite`);
  const ws = folder();
  const protectedDir = folder({ "guard_a.py": GUARD("add", "add(2, 3)", 5), "guard_b.py": GUARD("mul", "mul(2, 3)", 6) });
  const c = new ExecutionController(new Store(dbPath), () => clock.now);
  const rev = () => snapshot(ws, "policy");
  const id = c.create({ workspaceId: `w${n}`, workspacePath: ws, prompt: "an app", model: "m", smoke });
  const agent = (role, work) => c.ledger.invoke({ executionId: id, agentId: `mate-${role}`, role, provider: "fake", model: "m", inputRevision: c.view(id).head }, async () => (work?.(), {}), rev);
  const write = (files) => () => Object.entries(files).forEach(([p, v]) => put(ws, p, v));
  const testAll = () =>
    c.testing(id, async () => {
      const head = c.view(id).head;
      for (const s of c.plan(id).suites) c.recordResult(id, head, await runSuite(s, { sandbox, capabilities, workspace: ws, protectedDir }));
      c.recordSyntax(id, head, await checkSyntax({ sandbox, capabilities, workspace: ws }, c.ledger.revision(id, head).entries.map((e) => e.path)));
    });
  const x = { c, h: new HumanControl(c), id, ws, rev, agent, write, testAll, clock, dbPath, protectedDir, state: () => c.view(id).state };
  x.build = async (files = FILES) => {
    c.startPlanning(id, rev());
    c.acceptPlan(id, PLAN(), capabilities);
    if (x.state() !== "READY") return x.state();
    c.run(id);
    await agent("developer", write(files));
    c.delivered(id, rev());
    await testAll();
    return c.tested(id, false);
  };
  x.fix = async (files) => {
    await agent("debugger", write(files));
    c.fixDelivered(id, rev());
    await testAll();
    return c.tested(id, false);
  };
  x.review = async (findingVerdicts = [], findings = [], criteria = ["A", "B"]) => {
    const r = await agent("reviewer");
    c.ledger.recordReview(r.invocationId, { verdicts: criteria.map((criterion) => ({ criterion, met: true, quote: "def", file: "app.py" })), findings, findingVerdicts });
    return c.reviewed(id);
  };
  x.qa = async () => {
    const q = await agent("qa");
    c.ledger.recordQa(q.invocationId, { cases: [{ criterion: "A", testRef: "a", outcome: "passed" }, { criterion: "B", testRef: "b", outcome: "passed" }] });
    c.qaDone(id);
  };
  return x;
};
const byCase = (s) => Object.fromEntries(s.c.findings.list(s.id).map((f) => [s.c.findings.testBinding(f.id).suiteId, f.status]));

for (const [fixed, broken, expected] of [["add", "mul", { a: "VERIFIED", b: "DETECTED" }], ["mul", "add", { a: "DETECTED", b: "VERIFIED" }]]) {
  await t(`with both suites red, fixing only ${fixed} verifies only its finding`, async () => {
    const s = start();
    const wrong = APP.replace("return a + b", "return a - b").replace("return a * b", "return a // b");
    assert.equal(await s.build({ ...FILES, "app.py": wrong }), "FIXING");
    const half = fixed === "add" ? wrong.replace("return a - b", "return a + b") : wrong.replace("return a // b", "return a * b");
    assert.equal(await s.fix({ "app.py": half }), "FIXING");
    assert.deepEqual(byCase(s), expected);
    const bFinding = s.c.findings.list(s.id).find((f) => s.c.findings.testBinding(f.id).suiteId === (broken === "mul" ? "b" : "a"));
    const other = s.c.results(s.id, s.c.view(s.id).head).find((r) => r.outcome === "PASSED" && r.suiteId !== "smoke");
    assert.throws(() => s.c.findings.verify(bFinding.id, { kind: "test", testResultId: other.resultId }), /does not prove it/);
  });
}

await t("a finding stays open when its suite disappears or stops being the same check", async () => {
  const s = start();
  await s.build({ ...FILES, "app.py": APP.replace("return a + b", "return a - b") });
  const [f] = s.c.findings.list(s.id);
  // The guard is weakened: it passes, but it is not the test that failed.
  writeFileSync(join(s.protectedDir, "guard_a.py"), GUARD("add", "1", 1));
  await s.fix({ "app.py": `${APP}# v2\n` });
  assert.equal(s.c.findings.get(f.id).status, "DETECTED");
  const latest = s.c.results(s.id, s.c.view(s.id).head).find((r) => r.suiteId === "a");
  assert.throws(() => s.c.findings.verify(f.id, { kind: "test", testResultId: latest.resultId }), /changed identity/);
  assert.ok(evaluateGates(s.c.evidence(s.id)).gates.find((g) => g.gate === "G7 findings").status === "fail");
});

await t("a general approval closes nothing it does not name", async () => {
  const s = start();
  await s.build();
  await s.review([], [{ severity: "medium", message: "no input check", file: "app.py" }, { severity: "medium", message: "no overflow check", file: "app.py" }]);
  assert.equal(s.state(), "FIXING");
  const [one, two] = s.c.findings.list(s.id).map((f) => f.id);
  const fix = await s.agent("debugger", s.write({ "app.py": `${APP}# checked\n` }));
  s.c.findings.claimCorrected(one, fix.invocationId);
  s.c.findings.claimCorrected(two, fix.invocationId);
  s.c.fixDelivered(s.id, s.rev());
  await s.testAll();
  s.c.tested(s.id, false);
  assert.equal(await s.review(), "REVIEWING");
  assert.deepEqual(s.c.findings.list(s.id).map((f) => f.status), ["CORRECTED", "CORRECTED"]);
  const verdict = (findingId, v) => ({ findingId, verdict: v, evidence: "read it", file: "app.py" });
  assert.equal(await s.review([verdict(one, "RESOLVED"), verdict(two, "INCONCLUSIVE")]), "REVIEWING");
  assert.deepEqual(s.c.findings.list(s.id).map((f) => f.status), ["VERIFIED", "CORRECTED"]);
  assert.equal(await s.review([verdict(two, "STILL_PRESENT")]), "FIXING");
  assert.equal(s.c.findings.get(two).status, "DETECTED");
});

await t("a review verdict needs a real finding, a real file and one answer", async () => {
  const s = start();
  await s.build();
  const r = await s.agent("reviewer");
  const d = (findingVerdicts) => ({ verdicts: [], findings: [], findingVerdicts });
  assert.throws(() => s.c.ledger.recordReview(r.invocationId, d([{ findingId: "nope", verdict: "RESOLVED", evidence: "x", file: "app.py" }])), /not of this execution/);
  const f = s.c.findings.report({ executionId: s.id, source: "review", severity: "low", message: "m", foundAtRevision: s.c.view(s.id).head });
  assert.throws(() => s.c.ledger.recordReview(r.invocationId, d([{ findingId: f.id, verdict: "RESOLVED", evidence: "x", file: "ghost.py" }])), /evidence in a file/);
  assert.equal(parseDeclared(d([{ findingId: f.id, verdict: "CLOSED", evidence: "x", file: "app.py" }]), reviewSchema).ok, false);
});

await t("10 active minutes, 8 hours paused and 5 active minutes are 15 active minutes", async () => {
  const s = start();
  s.c.startPlanning(s.id, s.rev());
  s.clock.now += 10 * 60_000;
  s.c.pause(s.id, "user");
  s.clock.now += 8 * 3600_000;
  s.c.resume(s.id, s.rev());
  s.clock.now += 5 * 60_000;
  const time = s.c.timing(s.id);
  assert.equal(time.activeMs, 15 * 60_000);
  assert.equal(time.pausedMs, 8 * 3600_000);
  assert.equal(time.elapsedMs, 15 * 60_000 + 8 * 3600_000);
  assert.equal(s.c.evidence(s.id).used.minutes, 15);
  assert.equal(s.c.mayInvoke(s.id, "planner"), null);
  s.c.block(s.id, "waiting");
  s.clock.now += 3600_000;
  s.c.cancel(s.id);
  s.clock.now += 3600_000;
  assert.deepEqual([s.c.timing(s.id).activeMs, s.c.timing(s.id).blockedMs, s.c.timing(s.id).elapsedMs], [15 * 60_000, 3600_000, 15 * 60_000 + 9 * 3600_000]);
});

await t("after a crash and restart, the closed time is not active time", () => {
  const s = start();
  s.c.startPlanning(s.id, s.rev());
  const call = s.c.ledger.begin({ executionId: s.id, agentId: "mate-planner", role: "planner", provider: "fake", model: "m", inputRevision: s.c.view(s.id).head });
  s.c.ledger.running(call);
  s.clock.now += 2 * 60_000;
  s.c.heartbeat(s.id);
  s.c.store.close();
  s.clock.now += 24 * 3600_000;
  const c = new ExecutionController(new Store(s.dbPath), () => s.clock.now);
  c.recover();
  const time = c.timing(s.id);
  assert.deepEqual([time.activeMs, time.providerMs, time.pausedMs], [2 * 60_000, 2 * 60_000, 24 * 3600_000]);
  c.recover();
  assert.equal(c.timing(s.id).activeMs, 2 * 60_000);
});

await t("provider and testing time are counted apart", async () => {
  const s = start();
  s.c.startPlanning(s.id, s.rev());
  await s.c.ledger.invoke({ executionId: s.id, agentId: "mate-planner", role: "planner", provider: "fake", model: "m", inputRevision: s.c.view(s.id).head }, async () => ((s.clock.now += 7000), {}), s.rev);
  await s.c.testing(s.id, async () => (s.clock.now += 3000));
  assert.deepEqual([s.c.timing(s.id).providerMs, s.c.timing(s.id).testingMs, s.c.timing(s.id).activeMs], [7000, 3000, 10_000]);
});

await t("a contract that requires a started application blocks, and a plan cannot lower it", async () => {
  const s = start(undefined);
  assert.equal(s.c.contract(s.id).smoke, "IN_PROCESS"); // the helper's default
  const strict = start("APPLICATION_START");
  assert.equal(await strict.build(), "BLOCKED");
  assert.match(strict.c.view(strict.id).reason, /UNSUPPORTED_ENVIRONMENT.*APPLICATION_START/);
  const c = strict.c;
  assert.equal(c.contract(c.create({ workspaceId: "d", workspacePath: folder(), prompt: "p", model: "m" })).smoke, "IN_PROCESS"); // approved default for the MVP
});

// ---- human intervention
const tables = ["ai_runs", "ai_revisions", "ai_invocations", "ai_test_results", "ai_review_results", "ai_findings", "ai_intervals", "ai_execution_checkpoints", "ai_interventions", "ai_plans"];
const rowsOf = (s, id) => JSON.stringify(tables.map((table) => s.c.store.db.prepare(`SELECT * FROM ${table} WHERE ${table === "ai_runs" ? "id" : "run_id"} = ?`).all(id)));

await t("a checkpoint restores the exact content, stores it once and leaves secrets out", async () => {
  const s = start();
  await s.build();
  const one = s.h.checkpoint(s.id, s.rev(), { completedTasks: ["t1"], protectedDir: s.protectedDir });
  assert.deepEqual([one.sequence, one.restorable, one.completedTasks, one.pendingTasks], [1, true, ["t1"], []]);
  const blobs = () => s.c.store.db.prepare("SELECT COUNT(*) AS n FROM ai_blobs").get().n;
  const before = blobs();
  s.h.checkpoint(s.id, s.rev(), { protectedDir: s.protectedDir });
  assert.equal(blobs(), before);
  const to = folder();
  const guards = folder();
  s.h.materialize(one.id, to, guards);
  assert.equal(readFileSync(join(to, "app.py"), "utf8"), APP);
  assert.ok(existsSync(join(guards, "guard_b.py")));
  assert.equal(snapshot(to, "x").sourceHash, s.rev().sourceHash);
  assert.throws(() => s.h.materialize(one.id, s.ws, folder()), /empty/);
  put(s.ws, "settings.py", 'API_KEY = "sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789ABCDEF"\n');
  s.c.ledger.recordRevision(s.id, s.rev());
  const secret = s.h.checkpoint(s.id, s.rev());
  assert.deepEqual([secret.restorable, secret.omitted.map((o) => o.path)], [false, ["settings.py"]]);
  assert.equal(s.c.store.db.prepare("SELECT COUNT(*) AS n FROM ai_blobs WHERE instr(CAST(data AS TEXT), 'sk-ant') > 0").get().n, 0);
  assert.throws(() => s.h.materialize(secret.id, folder()), /cannot be restored/);
  put(s.ws, "settings.py", "x = 1\n");
  assert.throws(() => s.h.checkpoint(s.id, s.rev()), /not at the recorded revision/);
});

await t("a branch has its own folder, budget and evidence, and never changes its parent", async () => {
  const s = start();
  await s.build();
  await s.review([], [{ severity: "medium", message: "no input check", file: "app.py" }]);
  const cp = s.h.checkpoint(s.id, s.rev(), { protectedDir: s.protectedDir });
  const parent = rowsOf(s, s.id);
  const where = folder();
  const fork = { executionId: s.id, checkpointId: cp.id, name: "otra", reason: "probar sin clases", createdBy: "person", workspaceId: "branch", workspacePath: where, protectedDir: folder() };
  assert.throws(() => s.h.fork({ ...fork, createdBy: "mate-developer" }), /Only a person/);
  assert.throws(() => s.h.fork({ ...fork, workspacePath: s.ws }), /folder of its own/);
  const branch = s.h.fork(fork);
  const child = branch.executionId;
  assert.deepEqual([branch.parentExecutionId, branch.parentCheckpointId, branch.forkRevisionId], [s.id, cp.id, cp.revisionId]);
  assert.equal(s.c.view(child).state, "CREATED");
  assert.equal(s.c.view(child).head, cp.revisionId);
  assert.deepEqual(s.c.findings.list(child).map((f) => f.status), ["DETECTED"]);
  assert.equal(s.c.ledger.invocations(child).length, 0);
  assert.equal(s.c.evidence(child).used.invocations, 0);
  assert.equal(s.c.results(child, cp.revisionId).length, 0);
  assert.deepEqual(s.h.interventions(child).map((i) => i.action), ["FORK"]);
  put(where, "app.py", "changed in the branch\n");
  s.c.startPlanning(child, snapshot(where, "policy"));
  assert.equal(rowsOf(s, s.id), parent);
  assert.equal(readFileSync(join(s.ws, "app.py"), "utf8"), APP);
});

await t("a checkpoint of an unrelated execution is refused", async () => {
  const s = start();
  await s.build();
  const cp = s.h.checkpoint(s.id, s.rev(), { protectedDir: s.protectedDir });
  const other = s.c.create({ workspaceId: "o", workspacePath: folder(), prompt: "p", model: "m" });
  assert.throws(() => s.h.intervene({ executionId: other, action: "PAUSE", createdBy: "person", checkpointId: cp.id }), /unrelated/);
  assert.throws(() => s.h.fork({ executionId: other, checkpointId: cp.id, name: "n", reason: "r", createdBy: "person", workspaceId: "z", workspacePath: folder() }), /not of that execution/);
  assert.equal(s.c.view(other).state, "CREATED");
});

await t("new instructions void the evidence gathered before them", async () => {
  const s = start();
  await s.build();
  await s.review();
  await s.qa();
  assert.equal(evaluateGates(s.c.evidence(s.id)).passed, true);
  assert.throws(() => s.h.intervene({ executionId: s.id, action: "REJECT", createdBy: "person", instructions: "no" }), /Pause/);
  assert.equal(s.h.interventions(s.id).length, 0);
  s.h.intervene({ executionId: s.id, action: "PAUSE", createdBy: "person" });
  s.h.intervene({ executionId: s.id, action: "REJECT", createdBy: "person", instructions: "the answer must be in Spanish" });
  const e = s.c.evidence(s.id);
  assert.deepEqual([e.results.length, e.review, e.qa, e.syntax], [0, null, null, null]);
  assert.equal(evaluateGates(e).passed, false);
  s.h.intervene({ executionId: s.id, action: "RESUME", createdBy: "person", current: s.rev() });
  assert.equal(s.state(), "TESTING");
  assert.throws(() => s.c.complete(s.id, s.rev()), /Only a validating/);
  s.h.intervene({ executionId: s.id, action: "PAUSE", createdBy: "person" });
  s.h.intervene({ executionId: s.id, action: "REPLAN", createdBy: "person", instructions: "split it", taskId: "t1" });
  assert.equal(s.c.resume(s.id, s.rev()).state, "PLANNING");
  assert.deepEqual(s.h.interventions(s.id).map((i) => i.action), ["PAUSE", "REJECT", "RESUME", "PAUSE", "REPLAN"]);
});

await t("the new tables arrive on a database of the previous version without losing runs", () => {
  const path = join(tmp, "v6.sqlite");
  const { DatabaseSync } = process.getBuiltinModule("node:sqlite");
  const db = new DatabaseSync(path);
  for (const sql of MIGRATIONS.slice(0, 6)) db.exec(sql);
  db.exec("PRAGMA user_version = 6");
  db.prepare("INSERT INTO ai_runs (id, workspace_id, workspace_path, prompt, model, status, params_json, created_at) VALUES ('old','w','/tmp/x','p','m','completed','{}','2026-01-01T00:00:00Z')").run();
  db.close();
  const store = new Store(path);
  assert.equal(store.db.prepare("PRAGMA user_version").get().user_version, SCHEMA_VERSION);
  assert.equal(store.getRun("old").status, "completed");
  assert.deepEqual(store.db.prepare("PRAGMA foreign_key_check").all(), []);
  assert.ok(existsSync(`${path}.pre-migration`));
  store.close();
});

rmSync(tmp, { recursive: true, force: true });
console.log(`\n${count} hardening tests passed`);
