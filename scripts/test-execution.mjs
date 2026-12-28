// M4.2: capabilities, test levels in the real sandbox, gates, state machine and recovery. No provider is called: agent
// invocations are simulated, the tests run for real.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { capabilityBrief, detectCapabilities, INPROCESS_HTTP, unsupportedReason } from "../src/autonomous/capabilities.ts";
import { canMove, ExecutionController, FINAL, planError, STATES } from "../src/autonomous/execution.ts";
import { evaluateGates } from "../src/autonomous/gatePolicy.ts";
import { snapshot } from "../src/autonomous/revision.ts";
import { LinuxSandbox } from "../src/autonomous/sandbox.ts";
import { Store } from "../src/autonomous/store.ts";
import { checkSyntax, runSuite } from "../src/autonomous/testing.ts";

const tmp = mkdtempSync(join(tmpdir(), "mate-m42-"));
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

const APP = `from http.server import BaseHTTPRequestHandler
class Handler(BaseHTTPRequestHandler):
    def do_GET(self):
        self.reply(200, b"hola " + self.path.encode())
    def do_POST(self):
        self.reply(201, self.rfile.read(int(self.headers["Content-Length"])))
    def reply(self, status, body):
        self.send_response(status); self.send_header("Content-Length", str(len(body))); self.end_headers(); self.wfile.write(body)
    def log_message(self, *a):
        pass
def add(a, b):
    return a + b
`;
const test = (body, extra = "") => `import unittest\n${extra}\nclass T(unittest.TestCase):\n${body}\n`;
const IN_PROCESS = test(`    def test_get_and_post(self):
        status, _, body = request(Handler, "GET", "/x")
        self.assertEqual((status, body), (200, b"hola /x"))
        status, _, body = request(Handler, "POST", "/x", {"a": 1})
        self.assertEqual((status, body), (201, b'{"a": 1}'))`, "from app import Handler\nfrom tests.inprocess_http import request");
const UNIT = test(`    def test_add(self):\n        self.assertEqual(add(1, 2), 3)`, "from app import add");
const SOCKET = test(`    def test_server(self):\n        socket.socket().bind(("127.0.0.1", 0))`, "import socket");
const SWALLOWED = test(`    def test_quietly(self):
        try:
            socket.socket()
        except PermissionError:
            pass`, "import socket");
const IN_SETUP = `import socket, unittest
class T(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        socket.socket()
    def test_a(self):
        pass
`;
const project = () => folder({ "app.py": APP, "tests/__init__.py": "", "tests/inprocess_http.py": INPROCESS_HTTP, "tests/test_unit.py": UNIT, "tests/test_http.py": IN_PROCESS });

const suite = (id, module, level = "UNIT", more = {}) => ({ id, module, level, runner: "unittest", mandatory: true, criteria: ["AC1"], ...more });
// The contract of these executions authorises a smoke test without starting the application.
const run = (ws, s, protectedDir) => runSuite(s, { sandbox, capabilities, workspace: ws, protectedDir });

// ---- capabilities and levels, in the real sandbox
await t("the capabilities say what this machine can and cannot run", () => {
  assert.deepEqual(capabilities.levels, { UNIT: true, INTEGRATION_IN_PROCESS: true, INTEGRATION_HTTP: false, E2E: false });
  assert.deepEqual([capabilities.sockets, capabilities.loopback, capabilities.runners.node], [false, false, false]);
  assert.match(unsupportedReason(capabilities, "UNIT", "node"), /only runs Python/);
  const brief = capabilityBrief(capabilities);
  assert.match(brief, /Not available: INTEGRATION_HTTP, E2E/);
  assert.match(brief, /inprocess_http/);
});

await t("an http.server handler is tested in process, with sockets still refused", async () => {
  const ws = project();
  const r = await run(ws, suite("http", "tests.test_http", "INTEGRATION_IN_PROCESS"));
  assert.deepEqual([r.outcome, r.passed, r.total], ["PASSED", 1, 1], r.detail);
});

await t("a test that needs a socket is UNSUPPORTED_ENVIRONMENT and never counted as passed", async () => {
  const ws = folder({ "tests/__init__.py": "", "tests/test_socket.py": SOCKET, "tests/test_quiet.py": SWALLOWED, "tests/test_setup.py": IN_SETUP, "tests/test_import.py": "import socket\nsocket.socket()\n" });
  for (const module of ["tests.test_socket", "tests.test_quiet", "tests.test_setup", "tests.test_import"]) {
    const r = await run(ws, suite("s", module));
    assert.deepEqual([r.outcome, r.passed], ["UNSUPPORTED_ENVIRONMENT", 0], `${module} ${r.detail}`);
  }
  const http = await run(ws, suite("h", "tests.test_socket", "INTEGRATION_HTTP"));
  assert.equal(http.outcome, "UNSUPPORTED_ENVIRONMENT");
});

await t("failures, skips, empty suites, exits and forged reports are not passes", async () => {
  const ws = folder({
    "tests/__init__.py": "",
    "tests/test_fail.py": test("    def test_a(self):\n        self.fail()"),
    "tests/test_skip.py": test("    def test_a(self):\n        pass\n    @unittest.skip('no')\n    def test_b(self):\n        pass"),
    "tests/test_empty.py": "",
    "tests/test_exit.py": "import os\nos._exit(0)\n",
    "tests/test_forge.py": `import os\nos.write(3, b'{"nonce":"x","total":9,"passed":9}\\n')\nos._exit(0)\n`,
  });
  const outcomes = [];
  for (const m of ["fail", "skip", "empty", "exit", "forge"]) outcomes.push((await run(ws, suite(m, `tests.test_${m}`))).outcome);
  assert.deepEqual(outcomes, ["FAILED", "NOT_RUN", "NOT_RUN", "FAILED", "FAILED"]);
});

await t("syntax errors are found without running the code", async () => {
  const ws = folder({ "ok.py": "x = 1\n", "bad.py": "def (:\n" });
  assert.equal((await checkSyntax({ sandbox, capabilities, workspace: ws }, ["ok.py"])).ok, true);
  const bad = await checkSyntax({ sandbox, capabilities, workspace: ws }, ["ok.py", "bad.py"]);
  assert.deepEqual([bad.ok, bad.checked], [false, 2]);
});

// ---- state machine
await t("only the listed transitions exist, and final states are final", () => {
  for (const from of FINAL) for (const to of STATES) assert.equal(canMove(from, to), false);
  const completes = STATES.filter((from) => canMove(from, "COMPLETED"));
  assert.deepEqual(completes, ["VALIDATING"]);
  assert.equal(canMove("RUNNING", "REVIEWING"), false);
  assert.equal(canMove("CREATED", "RUNNING"), false);
  assert.equal(canMove("PAUSED", "VALIDATING", "TESTING"), false);
  assert.equal(canMove("PAUSED", "TESTING", "CREATED"), false);
  assert.equal(canMove("BLOCKED", "COMPLETED", "VALIDATING"), false);
});

const PLAN = () => ({
  criteria: [{ id: "AC1", text: "adds and answers", verification: "test", mandatory: true }],
  tasks: [{ id: "t1", title: "build", dependsOn: [], criteria: ["AC1"], files: ["app.py", "tests/__init__.py", "tests/inprocess_http.py"] }],
  suites: [suite("unit", "tests.test_unit"), suite("smoke", "tests.test_http", "INTEGRATION_IN_PROCESS", { smoke: true }), suite("qa", "qa_checks", "UNIT", { protected: true })],
});

await t("a plan must cover its criteria, have a smoke and a protected suite", () => {
  assert.equal(planError(PLAN()), null);
  assert.match(planError({ ...PLAN(), suites: PLAN().suites.filter((s) => !s.smoke) }), /smoke/);
  assert.match(planError({ ...PLAN(), suites: PLAN().suites.filter((s) => !s.protected) }), /protected/);
  assert.match(planError({ ...PLAN(), tasks: [{ ...PLAN().tasks[0], criteria: [] }] }), /no task covers/);
  assert.match(planError({ ...PLAN(), state: "COMPLETED", criteria: [] }), /at least|needs/);
});

/** An execution over an empty folder, with simulated agents. */
const start = (budget) => {
  const dbPath = join(tmp, `db${++n}.sqlite`);
  const ws = folder();
  const protectedDir = folder({ "qa_checks.py": test("    def test_qa(self):\n        self.assertEqual(add(2, 2), 4)", "from app import add") });
  const c = new ExecutionController(new Store(dbPath));
  const rev = () => snapshot(ws, "policy");
  const id = c.create({ workspaceId: `w${n}`, workspacePath: ws, prompt: "an app", model: "m", budget, smoke: "IN_PROCESS" });
  const agent = (agentId, role, work) => c.ledger.invoke({ executionId: id, agentId, role, provider: "fake", model: "m", inputRevision: c.view(id).head },
    async () => {
      work?.(ws);
      return { usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, turns: 1 } };
    }, rev);
  const testAll = async () => {
    const head = c.view(id).head;
    for (const s of c.plan(id).suites) c.recordResult(id, head, await runSuite(s, { sandbox, capabilities, workspace: ws, protectedDir }));
    c.recordSyntax(id, head, await checkSyntax({ sandbox, capabilities, workspace: ws }, c.ledger.revision(id, head).entries.map((e) => e.path)));
  };
  return { c, id, ws, rev, agent, testAll, dbPath, protectedDir, state: () => c.view(id).state };
};
const build = (files) => (ws) => {
  for (const [p, content] of Object.entries(files)) put(ws, p, content);
};
const GOOD = { "app.py": APP, "tests/__init__.py": "", "tests/inprocess_http.py": INPROCESS_HTTP, "tests/test_unit.py": UNIT, "tests/test_http.py": IN_PROCESS };
const review = (met = true, findings = [], findingVerdicts = []) => ({ verdicts: [{ criterion: "AC1", met, quote: "def add", file: "app.py" }], findings, findingVerdicts });
const QA = { cases: [{ criterion: "AC1", testRef: "qa", outcome: "passed" }] };
const toReview = async (s, files = GOOD) => {
  s.c.startPlanning(s.id, s.rev());
  s.c.acceptPlan(s.id, PLAN(), capabilities);
  s.c.run(s.id);
  await s.agent("mate-developer", "developer", build(files));
  s.c.delivered(s.id, s.rev());
  await s.testAll();
  return s.c.tested(s.id, false);
};
const toValidating = async (s) => {
  assert.equal(await toReview(s), "REVIEWING");
  const r = await s.agent("mate-reviewer", "reviewer");
  s.c.ledger.recordReview(r.invocationId, review());
  s.c.reviewed(s.id);
  const q = await s.agent("mate-qa", "qa");
  s.c.ledger.recordQa(q.invocationId, QA);
  s.c.qaDone(s.id);
};

await t("a full cycle completes only after tests, review, QA and every gate", async () => {
  const s = start();
  await toValidating(s);
  const v = s.c.complete(s.id, s.rev());
  assert.equal(v.passed, true, JSON.stringify(v.gates.filter((g) => g.status !== "pass")));
  assert.deepEqual(v.smoke, { smokeLevel: "IN_PROCESS", applicationStartupVerified: false, networkBindingVerified: false });
  const g10 = s.c.store.db.prepare("SELECT evidence_json FROM ai_gate_results WHERE run_id = ? AND gate = ?").get(s.id, "G10 smoke");
  assert.match(g10.evidence_json, /applicationStartupVerified/);
  assert.equal(v.gates.length, 10);
  assert.equal(s.state(), "COMPLETED");
  assert.equal(s.c.store.getRun(s.id).status, "completed");
  assert.throws(() => s.c.cancel(s.id), /Invalid state transition/);
});

await t("a failing test opens a finding that the fix closes only by turning it green", async () => {
  const s = start();
  assert.equal(await toReview(s, { ...GOOD, "app.py": APP.replace("return a + b", "return a - b") }), "FIXING");
  const open = s.c.findings.list(s.id);
  assert.deepEqual(open.map((f) => [f.source, f.status, f.blocking]), [["test", "DETECTED", true], ["test", "DETECTED", true]]);
  await s.agent("mate-debugger", "debugger", build({ "app.py": APP }));
  s.c.fixDelivered(s.id, s.rev());
  await s.testAll();
  assert.equal(s.c.tested(s.id, false), "REVIEWING");
  assert.deepEqual(s.c.findings.list(s.id).map((f) => f.status), ["VERIFIED", "VERIFIED"]);
});

await t("a review finding needs a fix and a new independent approval", async () => {
  const s = start();
  await toReview(s);
  const r = await s.agent("mate-reviewer", "reviewer");
  s.c.ledger.recordReview(r.invocationId, review(true, [{ severity: "medium", message: "no input check", file: "app.py" }]));
  assert.equal(s.c.reviewed(s.id), "FIXING");
  const fix = await s.agent("mate-debugger", "debugger", build({ "app.py": `${APP}# checked\n` }));
  const found = s.c.findings.list(s.id)[0].id;
  s.c.findings.claimCorrected(found, fix.invocationId);
  s.c.fixDelivered(s.id, s.rev());
  await s.testAll();
  s.c.tested(s.id, false);
  const again = await s.agent("mate-reviewer", "reviewer");
  s.c.ledger.recordReview(again.invocationId, review(true, [], [{ findingId: found, verdict: "RESOLVED", evidence: "the check is there", file: "app.py" }]));
  assert.equal(s.c.reviewed(s.id), "QA");
  assert.equal(s.c.findings.list(s.id)[0].status, "VERIFIED");
});

await t("a mandatory HTTP suite blocks at planning with a concrete reason", () => {
  const s = start();
  s.c.startPlanning(s.id, s.rev());
  const plan = PLAN();
  plan.suites.push(suite("e2e", "tests.test_server", "INTEGRATION_HTTP"));
  assert.equal(s.c.acceptPlan(s.id, plan, capabilities), "BLOCKED");
  assert.match(s.c.view(s.id).reason, /UNSUPPORTED_ENVIRONMENT.*e2e \(INTEGRATION_HTTP.*sockets/);
});

await t("sockets found only while testing also block, never complete", async () => {
  const s = start();
  assert.equal(await toReview(s, { ...GOOD, "tests/test_unit.py": SOCKET }), "BLOCKED");
  assert.match(s.c.view(s.id).reason, /UNSUPPORTED_ENVIRONMENT — unit/);
  assert.equal(s.c.view(s.id).resumeTo, "TESTING");
  assert.throws(() => s.c.complete(s.id, s.rev()), /Only a validating/);
});

await t("editing the workspace after validation sends it back", async () => {
  const s = start();
  await toValidating(s);
  put(s.ws, "app.py", `${APP}# by hand\n`);
  assert.equal(s.c.complete(s.id, s.rev()).passed, false);
  assert.equal(s.state(), "FIXING");
});

await t("removing tests or leaving one outside the plan fails integrity", async () => {
  const s = start();
  await toValidating(s);
  const evidence = s.c.evidence(s.id);
  const gate = (e, name) => evaluateGates(e).gates.find((g) => g.gate.startsWith(name));
  assert.equal(evaluateGates(evidence).passed, true);
  assert.match(gate({ ...evidence, earlier: { unit: { total: 5 } } }, "G4").detail[0], /it had 5/);
  assert.match(gate({ ...evidence, earlier: { gone: { total: 1 } } }, "G4").detail[0], /no longer in the plan/);
  assert.match(gate({ ...evidence, testFiles: [...evidence.testFiles, "tests/test_hidden.py"] }, "G4").detail[0], /no suite runs/);
  assert.equal(gate({ ...evidence, review: null }, "G5").status, "fail");
  assert.equal(gate({ ...evidence, qa: { ...evidence.qa, cases: [{ criterion: "AC1", testRef: "qa", outcome: "not_run" }] } }, "G6").status, "blocked");
  assert.equal(gate({ ...evidence, qa: { ...evidence.qa, cases: [] } }, "G6").status, "fail");
  assert.equal(gate({ ...evidence, secretFiles: ["app.py"] }, "G8").status, "fail");
  assert.equal(gate({ ...evidence, syntax: null }, "G2").status, "fail");
  const tokens = evaluateGates({ ...evidence, used: { ...evidence.used, tokens: 1e9 } });
  assert.deepEqual([tokens.passed, tokens.warnings.length], [true, 1]);
});

await t("a criterion only a person can judge waits for a person", async () => {
  const s = start();
  s.c.startPlanning(s.id, s.rev());
  const plan = PLAN();
  plan.criteria.push({ id: "AC2", text: "looks good", verification: "human", mandatory: true });
  plan.tasks[0].criteria.push("AC2");
  s.c.acceptPlan(s.id, plan, capabilities);
  s.c.run(s.id);
  await s.agent("mate-developer", "developer", build(GOOD));
  s.c.delivered(s.id, s.rev());
  await s.testAll();
  s.c.tested(s.id, false);
  const r = await s.agent("mate-reviewer", "reviewer");
  s.c.ledger.recordReview(r.invocationId, review());
  s.c.reviewed(s.id);
  const q = await s.agent("mate-qa", "qa");
  s.c.ledger.recordQa(q.invocationId, QA);
  s.c.qaDone(s.id);
  const waiting = s.c.complete(s.id, s.rev());
  assert.equal(waiting.blocked, true, JSON.stringify(waiting.gates.filter((g) => g.status !== "pass")));
  assert.equal(s.state(), "BLOCKED");
  assert.throws(() => s.c.approve(s.id, "AC2", { kind: "agent", reason: "fine" }), /Only a person/);
  s.c.approve(s.id, "AC2", { kind: "human", reason: "seen" });
  assert.equal(s.c.resume(s.id, s.rev()).state, "VALIDATING");
  assert.equal(s.c.complete(s.id, s.rev()).passed, true);
});

await t("hard limits are refused before invoking, and exhaustion blocks", async () => {
  const s = start({ maxInvocations: 2, maxCorrections: 0, maxMinutes: 60, maxTokens: 1000 });
  s.c.startPlanning(s.id, s.rev());
  s.c.acceptPlan(s.id, PLAN(), capabilities);
  s.c.run(s.id);
  assert.match(s.c.mayInvoke(s.id, "debugger"), /corrections/);
  assert.equal(s.c.mayInvoke(s.id, "developer"), null);
  await s.agent("a", "developer");
  await s.agent("a", "developer");
  assert.match(s.c.mayInvoke(s.id, "developer"), /invocations/);
});

// ---- recovery
await t("after a crash mid-write, the work on disk is found and tested, not repeated", async () => {
  const s = start();
  s.c.startPlanning(s.id, s.rev());
  s.c.acceptPlan(s.id, PLAN(), capabilities);
  s.c.run(s.id);
  const id = s.c.ledger.begin({ executionId: s.id, agentId: "mate-developer", role: "developer", provider: "fake", model: "m", inputRevision: s.c.view(s.id).head });
  s.c.ledger.running(id);
  build({ "app.py": APP, "tests/__init__.py": "", "tests/test_unit.py": UNIT })(s.ws);
  s.c.store.close();
  const c = new ExecutionController(new Store(s.dbPath));
  assert.deepEqual(c.recover(), [s.id]);
  assert.deepEqual([c.view(s.id).state, c.view(s.id).reason, c.view(s.id).resumeTo], ["PAUSED", "interrupted", "RUNNING"]);
  assert.deepEqual(c.recover(), []);
  assert.deepEqual(c.resume(s.id, s.rev()), { state: "TESTING", changed: true, reconciled: 1 });
  assert.equal(c.ledger.invocations(s.id).length, 1);
});

await t("an untouched workspace resumes where it was, and a usage limit keeps its reset time", () => {
  const s = start();
  s.c.startPlanning(s.id, s.rev());
  s.c.acceptPlan(s.id, PLAN(), capabilities);
  s.c.run(s.id);
  s.c.pause(s.id, "usage_limit", "2026-01-01T00:00:00Z");
  assert.equal(s.c.view(s.id).resetsAt, "2026-01-01T00:00:00Z");
  assert.equal(s.c.resume(s.id, s.rev()).state, "RUNNING");
  assert.equal(s.c.view(s.id).resetsAt, null);
});

await t("the engine's own loop neither recovers nor resumes these executions", () => {
  const s = start();
  s.c.startPlanning(s.id, s.rev());
  assert.deepEqual(s.c.store.recover(), []);
  assert.equal(s.c.store.hasState(s.id), true);
  assert.equal(s.c.view(s.id).state, "PLANNING");
});

await t("every state change is recorded with where it came from", async () => {
  const s = start();
  await toValidating(s);
  s.c.complete(s.id, s.rev());
  const path = s.c.store.events(s.id).filter((e) => e.type === "state.changed").map((e) => e.data.to);
  assert.deepEqual(path, ["CREATED", "PLANNING", "READY", "RUNNING", "TESTING", "REVIEWING", "QA", "VALIDATING", "COMPLETED"]);
});

rmSync(tmp, { recursive: true, force: true });
console.log(`\n${count} execution tests passed`);
