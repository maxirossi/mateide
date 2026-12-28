// Reliability of Autonomous Mode: requirement contract, gates, self-healing and reviewer.
// Run: node scripts/test-reliability.mjs
// The model here is a deterministic FAKE (test fixture); scripts/e2e-correction.mjs runs the same scenarios with Ollama.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildContract, coverageGaps } from "../src/autonomous/contract.ts";
import { Engine } from "../src/autonomous/engine.ts";
import { documentedCommands, executionProblem, verifiedResult } from "../src/autonomous/gates.ts";
import { LinuxSandbox } from "../src/autonomous/sandbox.ts";
import { Store } from "../src/autonomous/store.ts";
import { calculatorProject, GOOD, independentChecks, PROMPT, README, SCENARIOS } from "./lib/calculator.mjs";

const sandbox = new LinuxSandbox();
if (!(await sandbox.probe()).ok) {
  console.log("SKIP reliability tests: they need the Linux sandbox");
  process.exit(0);
}
const tmp = mkdtempSync(join(tmpdir(), "mateide-rel-"));
let n = 0;
let dirs = 0;
const test = async (name, fn) => {
  await fn();
  n++;
  console.log(`ok  ${name}`);
};
const folder = () => {
  const d = join(tmp, `d${++dirs}`);
  mkdirSync(d);
  return d;
};

const fenced = (c) => `\`\`\`\`\n${c}\`\`\`\``;
const qaCases = JSON.stringify({
  c1: { call: "add(2, 3)", expected: "5", raises: "" },
  c2: { call: "subtract(9, 4)", expected: "5", raises: "" },
  c3: { call: "multiply(6, 7)", expected: "42", raises: "" },
  c4: { call: "divide(9, 3)", expected: "3", raises: "" },
  c5: { call: "divide(1, 0)", expected: "", raises: "" },
});
const approve = JSON.stringify({ approved: true, requirements: [], correctiveTasks: [] });
const writes = (files) => JSON.stringify({ status: "action_required", summary: "done", actions: Object.entries(files).map(([path, content]) => ({ tool: "write_file", arguments: { path, content } })) });

const diagnosis = JSON.stringify({ cause: "wrong operator", instructions: "use + in add", check: "add(2, 3) is 5" });
function fake({ developer = [writes({ "calculator.py": GOOD, "README.md": README })], file = [], review = [approve], cli = [JSON.stringify({ expected: "5", stdin: "" })], onFile } = {}) {
  const calls = { planner: 0, developer: 0, qa: 0, cli: 0, review: 0, file: 0 };
  const prompts = [];
  const next = (queue, key) => queue[Math.min(calls[key]++, queue.length - 1)];
  const plan = JSON.stringify({ projectName: "calc", summary: "s", tasks: [{ id: "t1", title: "Calculator", description: "calculator and README", dependsOn: [], acceptanceCriteria: ["add works"], expectedFiles: ["calculator.py"] }] });
  return {
    calls,
    prompts,
    version: async () => "fake",
    listModels: async () => [],
    assertLocalModel: async () => {},
    chat: async ({ messages, format }) => {
      prompts.push(messages);
      const p = format?.properties;
      let content;
      if (!p) {
        onFile?.();
        content = next(file.length ? file : [fenced(messages[0].content.includes("README") ? README : GOOD)], "file");
      } else if (p.classification) content = JSON.stringify({ classification: "IMPLEMENTATION_ERROR", confidence: 0.9, requirementId: "r", evidence: "the request asks for it", recommendedAction: "FIX_IMPLEMENTATION" });
      else if (p.cause) content = diagnosis;
      else content = p.projectName ? (calls.planner++, plan) : p.actions ? next(developer, "developer") : p.c1 ? next([qaCases], "qa") : p.expected ? next(cli, "cli") : next(review, "review");
      return { content, doneReason: "stop", metrics: { inputTokens: 100, outputTokens: 50, promptEvalMs: 10, evalMs: 500, loadMs: null, totalMs: 600, ttftMs: 20 } };
    },
  };
}

async function run({ provider = fake(), scenario = null, prompt = PROMPT, limits, ws } = {}) {
  const data = folder();
  const record = scenario ? calculatorProject(folder(), "calculator", scenario, "m") : null;
  const root = record?.path ?? ws ?? folder();
  const store = new Store(join(data, "ai.sqlite"));
  const events = [];
  const engine = new Engine({
    store, provider, sandbox, dataDir: data, limits, home: join(tmp, "home"), projects: (path) => (record && path === record.path ? record : null),
    onEvent: (e) => {
      events.push(e);
      if (e.type === "permission.requested") setImmediate(() => engine.decide(e.data.requestId, "allow_run"));
    },
  });
  const started = engine.start({ prompt, workspace: root, model: "m" });
  assert.equal(started.ok, true, started.error);
  await engine.wait();
  return { ...engine.detail(started.runId), runId: started.runId, root, store, events, provider };
}
const failing = (d) => d.events.filter((e) => e.type === "qa.failed").map((e) => e.data.detail);
const status = (d) => Object.fromEntries(d.run.summary.requirements.map((r) => [r.id, r.status]));
const allChecks = async (d) => assert.deepEqual(Object.entries(await independentChecks(sandbox, d.root)).filter(([, ok]) => !ok), []);

// ---- contract

await test("the contract keeps every requirement of the prompt", () => {
  const c = buildContract(PROMPT);
  assert.deepEqual(coverageGaps(c), []);
  assert.deepEqual(c.requirements.map((r) => r.category), ["cli", "constraint", "behaviour", "behaviour", "behaviour", "behaviour", "error_handling", "artifact", "documentation", "usage_docs"]);
  assert.ok(c.requirements.every((r) => r.id && r.description && r.validationStrategy && r.acceptanceCriteria.length && r.priority === "mandatory"));
  assert.equal(c.prompt, PROMPT);
  const es = buildContract("Implementá suma, resta y división. Manejar la división por cero. Incluí un README que explique cómo ejecutarlo desde la terminal.");
  assert.deepEqual(es.requirements.map((r) => r.category), ["behaviour", "behaviour", "behaviour", "error_handling", "documentation", "usage_docs"]);
});

await test("the stored contract cannot be changed", async () => {
  const d = await run();
  assert.equal(d.run.status, "completed", d.run.summary?.detail);
  assert.equal(d.store.contract(d.runId).requirements.length, 10);
  assert.throws(() => d.store.run("UPDATE ai_contracts SET contract_json = '{}'"), /immutable/);
  assert.throws(() => d.store.saveContract(d.runId, {}));
});

await test("gate helpers: documented commands and execution evidence", () => {
  assert.deepEqual(documentedCommands("```sh\n$ python3 calc.py add 2 3  # sum\npython3 calc.py <op> <a>\npython3 calc.py; rm x\n```\nRun `python calc.py 'a b'` or python3 other.py here."), [{ file: "calc.py", args: ["add", "2", "3"] }, { file: "calc.py", args: ["a b"] }]);
  const ran = { exitCode: 0, stdout: "5.0\n", stderr: "", timedOut: false };
  assert.equal(executionProblem(ran, "5"), null);
  assert.match(executionProblem(ran, "7"), /does not contain/);
  assert.match(executionProblem({ ...ran, stdout: "" }, null), /printed nothing/);
  assert.match(executionProblem({ ...ran, stderr: "Traceback (most recent call last):\nEOFError: x" }, null), /crashed: EOFError/);
  assert.match(executionProblem({ ...ran, timedOut: true }, null), /did not finish/);
});

// ---- a new project

await test("a complete first attempt passes every requirement with evidence", async () => {
  const d = await run();
  assert.equal(d.run.status, "completed", d.run.summary?.detail);
  assert.equal(d.run.summary.corrections, 0);
  assert.ok(Object.values(status(d)).every((s) => s === "passed"), JSON.stringify(status(d)));
  await allChecks(d);
});

await test("the false positive of milestone 0.1 (empty CLI, no README) is not success", async () => {
  const empty = SCENARIOS.D.code;
  const d = await run({ provider: fake({ developer: [writes({ "calculator.py": empty, "README.md": "# calculator\n\nA new project.\n" })], file: [fenced(empty)] }) });
  assert.equal(d.run.status, "blocked");
  assert.equal(status(d)["REQ-001"], "failed");
  assert.equal(status(d)["REQ-009"] === "passed", false);
  assert.equal(d.run.summary.testsPassed, 5, "functions alone pass, and that is not enough");
});

await test("a planner cannot drop requirements: they are verified even if no task mentions them", async () => {
  const d = await run({ provider: fake({ developer: [writes({ "calculator.py": GOOD })] }) });
  assert.equal(d.run.status, "completed", d.run.summary?.detail);
  assert.ok(d.tasks[0].expectedFiles.includes("README.md"), "the contract adds what the plan left out");
  assert.ok(existsSync(join(d.root, "README.md")));
  assert.equal(status(d)["REQ-009"], "passed");
});

// ---- controlled defects (correction scenarios with a fake model)

const expectations = { A: /gate 4 calculator\.py/, B: /gate 4 calculator\.py/, C: /gate 2 calculator\.py: line \d+/, D: /gate 3 calculator\.py: .*does nothing/, E: /README\.md is (missing|still the generic template)/ };
for (const [id, scenario] of Object.entries(SCENARIOS)) {
  await test(`scenario ${id}: ${scenario.name} is detected, corrected and revalidated`, async () => {
    const d = await run({ scenario });
    assert.match(failing(d)[0], expectations[id], failing(d)[0]);
    assert.equal(d.run.status, "completed", `${d.run.summary?.detail}\n${failing(d).join("\n")}`);
    assert.equal(d.provider.calls.planner, 0, "existing code is validated, not rewritten");
    assert.equal(d.provider.calls.developer, 0);
    assert.equal(d.run.summary.corrections, 1);
    assert.ok(d.tasks.some((t) => t.key.startsWith("fix-") && t.status === "passed"));
    await allChecks(d);
  });
}

// ---- self-healing

await test("a correction that makes things worse is undone", async () => {
  const worse = SCENARIOS.C.code;
  const d = await run({ scenario: SCENARIOS.A, provider: fake({ file: [fenced(worse), fenced(GOOD)] }) });
  assert.equal(d.run.status, "completed", d.run.summary?.detail);
  assert.equal(d.run.summary.corrections, 2);
  assert.match(d.provider.prompts.filter((m) => m[0].content.includes("Developer")).at(-1)[1].content, /made things worse and was undone/);
  await allChecks(d);
});

await test("strategies escalate: the second attempt rewrites only the function", async () => {
  const d = await run({ scenario: SCENARIOS.A, provider: fake({ file: [fenced(SCENARIOS.A.code.replace("a - b", "a * b")), "```python\ndef add(a, b):\n    return a + b\n```"] }) });
  assert.equal(d.run.status, "completed", d.run.summary?.detail);
  assert.match(d.provider.prompts.filter((m) => m[0].content.includes("Developer")).at(-1)[0].content, /Rewrite ONE function/);
  assert.equal(readFileSync(join(d.root, "calculator.py"), "utf8").includes("def subtract"), true);
  await allChecks(d);
});

await test("superficial changes are not progress and the run stops", async () => {
  const d = await run({ scenario: SCENARIOS.A, provider: fake({ file: [1, 2, 3, 4, 5, 6, 7].map((i) => fenced(`${SCENARIOS.A.code}# try ${i}\n`)) }) });
  assert.equal(d.run.status, "blocked");
  assert.equal(d.run.reason, "blocked_no_progress");
  assert.equal(d.run.summary.corrections, 5);
});

await test("corrections that improve nothing end the run even with attempts left", async () => {
  const d = await run({ scenario: SCENARIOS.A, limits: { maxStalledCorrections: 3 }, provider: fake({ file: [1, 2, 3, 4, 5].map((i) => fenced(`${SCENARIOS.A.code}# try ${i}\n`)) }) });
  assert.equal(d.run.reason, "blocked_no_progress");
  assert.equal(d.run.summary.corrections, 3);
});

await test("a file changed by someone else during the run is not overwritten", async () => {
  let root;
  const provider = fake({ onFile: () => writeFileSync(join(root, "calculator.py"), "# mine\n") });
  const data = folder();
  const record = calculatorProject(folder(), "calculator", SCENARIOS.A, "m");
  root = record.path;
  const engine = new Engine({ store: new Store(join(data, "ai.sqlite")), provider, sandbox, dataDir: data, home: join(tmp, "home"), projects: () => record, onEvent: (e) => e.type === "permission.requested" && setImmediate(() => engine.decide(e.data.requestId, "allow_run")) });
  const { runId } = engine.start({ prompt: PROMPT, workspace: root, model: "m" });
  await engine.wait();
  assert.equal(engine.detail(runId).run.reason, "workspace_changed");
  assert.equal(readFileSync(join(root, "calculator.py"), "utf8"), "# mine\n");
});

// ---- reviewer

await test("a reviewer cannot approve what a gate rejects", async () => {
  const d = await run({ scenario: SCENARIOS.A, provider: fake({ file: [fenced(SCENARIOS.A.code)] }) });
  assert.equal(d.run.status, "blocked");
  assert.equal(d.provider.calls.review, 0, "it is not even asked while a check fails");
});

const reject = (evidence) => JSON.stringify({ approved: false, requirements: [{ id: "REQ-007", status: "failed", reason: "message is unclear", evidence }], correctiveTasks: [{ requirementId: "REQ-007", description: "Say which number was zero." }] });

await test("a rejection with a quoted line creates a corrective task; a second review approves", async () => {
  const better = GOOD.replace("Error: division by zero", "Error: the divisor is zero");
  const d = await run({ provider: fake({ review: [reject('return "Error: division by zero"'), approve], file: [fenced(better)] }) });
  assert.equal(d.run.status, "completed", d.run.summary?.detail);
  assert.equal(d.provider.calls.review, 2);
  assert.ok(d.tasks.some((t) => t.key.startsWith("fix-")));
  assert.equal(readFileSync(join(d.root, "calculator.py"), "utf8"), better);
});

await test("a rejection that keeps coming with evidence fails the run", async () => {
  const d = await run({ provider: fake({ review: [reject("def divide(a, b):")], file: [1, 2, 3].map((i) => fenced(`${GOOD}# v${i}\n`)) }) });
  assert.equal(d.run.status, "failed");
  assert.equal(d.run.reason, "review_rejected");
});

await test("a rejection that quotes nothing real does not overturn the executed checks", async () => {
  const d = await run({ provider: fake({ review: [reject("this line does not exist anywhere")] }) });
  assert.equal(d.run.status, "completed", d.run.summary?.detail);
});

// ---- milestone 0.3

await test("expected command output comes only from passing tests", () => {
  const passing = [{ call: "add(2, 3)", expected: "5" }];
  assert.equal(verifiedResult(["add", "2", "3"], passing), "5");
  assert.equal(verifiedResult(["add", "2.0", "3"], passing), "5");
  assert.equal(verifiedResult(["add", "4", "4"], passing), null, "nothing is assumed for values no test has checked");
  assert.equal(verifiedResult(["subtract", "2", "3"], passing), null);
});

await test("a program that alters the result on the command line is caught", async () => {
  const corrupted = GOOD.replace("print(operations[args.operation](args.a, args.b))", 'r = operations[args.operation](args.a, args.b)\n    print(f"Yeah, it\'s {r + 1}!" if not isinstance(r, str) else r)');
  const d = await run({ scenario: { code: corrupted, readme: README } });
  assert.match(failing(d)[0], /gate 5 calculator\.py/);
  assert.equal(d.run.status, "completed", d.run.summary?.detail);
  await allChecks(d);
});

await test("a README that runs the template placeholder is rejected", async () => {
  const d = await run({ scenario: { code: GOOD, readme: README.replaceAll("python3 calculator.py", "python3 src/main.py") } });
  assert.match(failing(d)[0], /template placeholder.*calculator\.py/);
  assert.equal(d.run.status, "completed", d.run.summary?.detail);
});

await test("a program may write its data while being validated; the project is not touched", async () => {
  const saving = GOOD.replace("    args = parser.parse_args()\n", '    args = parser.parse_args()\n    with open("history.log", "a") as f:\n        f.write(args.operation)\n');
  const d = await run({ provider: fake({ developer: [writes({ "calculator.py": saving, "README.md": README })] }) });
  assert.equal(d.run.status, "completed", d.run.summary?.detail);
  assert.ok(!existsSync(join(d.root, "history.log")));
  assert.ok(!buildContract("Store tasks in a file named todo.json. Create todo.py.").requirements.some((r) => r.expectedArtifacts.includes("todo.json")));
});

await test("the debugger steps in after a failed correction, and the memory records both attempts", async () => {
  const d = await run({ scenario: SCENARIOS.A, provider: fake({ file: [fenced(`${SCENARIOS.A.code}# no change in behaviour\n`), "```python\ndef add(a, b):\n    return a + b\n```"] }) });
  assert.equal(d.run.status, "completed", d.run.summary?.detail);
  const selected = d.events.filter((e) => e.type === "agent.selected").map((e) => e.data.agent);
  assert.deepEqual(selected, ["mate-developer", "mate-debugger"]);
  assert.match(d.provider.prompts.filter((m) => m[0].content.includes("Mate Developer")).at(-1)[1].content, /A debugger analysed it/);
  const wsId = d.store.getRun(d.runId).workspaceId;
  const print = d.store.db.prepare("SELECT fingerprint FROM ai_memory").get().fingerprint;
  assert.deepEqual(d.store.recall(wsId, print).map((m) => m.resolved), [false, true]);
  assert.deepEqual(d.store.recall("another-project", print), []);
});

await test("a regression goes back to the best checkpoint, which can also be restored later", async () => {
  const data = await run({ scenario: SCENARIOS.A, provider: fake({ file: [fenced(SCENARIOS.C.code), fenced(GOOD)] }) });
  assert.ok(data.events.some((e) => e.type === "checkpoint.restored"));
  const points = data.store.checkpoints(data.runId);
  assert.ok(points.length >= 2);
  assert.equal(points.at(-1).files["calculator.py"], GOOD);
  assert.equal(data.live.requirementsPassed, 10);
});

await test("restoring a checkpoint never overwrites later changes", async () => {
  const data = folder();
  const ws = folder();
  const engine = new Engine({ store: new Store(join(data, "ai.sqlite")), provider: fake(), sandbox, dataDir: data, home: join(tmp, "home"), onEvent: (e) => e.type === "permission.requested" && setImmediate(() => engine.decide(e.data.requestId, "allow_run")) });
  const { runId } = engine.start({ prompt: PROMPT, workspace: ws, model: "m" });
  await engine.wait();
  rmSync(join(ws, "calculator.py"));
  assert.deepEqual(engine.restore(runId), { ok: true, files: ["calculator.py"] });
  writeFileSync(join(ws, "calculator.py"), "# mine\n");
  assert.match(engine.restore(runId).error, /not overwritten/);
});

await test("a command written in the request must run, in order, with persisted data", async () => {
  const prompt = 'Create a todo.py file. Tasks are stored in todo.json.\nThe command `python3 todo.py add "milk"` creates a task.\nThe command `python3 todo.py done 1` completes a task.';
  assert.deepEqual(buildContract(prompt).requirements.filter((r) => r.category === "command").length, 2);
  const app = (done) => `import json\nimport sys\nfrom pathlib import Path\n\nFILE = Path("todo.json")\n\n\ndef load():\n    return json.loads(FILE.read_text()) if FILE.exists() else []\n\n\ndef main():\n    tasks = load()\n    if sys.argv[1] == "add":\n        tasks.append({"text": sys.argv[2], "done": False})\n    elif sys.argv[1] == "done":\n        ${done}\n    FILE.write_text(json.dumps(tasks))\n\n\nif __name__ == "__main__":\n    main()\n`;
  const provider = fake({ developer: [writes({ "todo.py": app('tasks[int(sys.argv[2])]["done"] = True') })], file: [fenced(app('tasks[int(sys.argv[2]) - 1]["done"] = True'))] });
  const chat = provider.chat;
  provider.chat = (req) => (req.format?.properties.c1 ? Promise.resolve({ content: JSON.stringify({ c1: { call: "load()", expected: "[]", raises: "" } }), doneReason: "stop", metrics: { inputTokens: 1, outputTokens: 1, promptEvalMs: null, evalMs: null, loadMs: null, totalMs: null, ttftMs: null } }) : chat(req));
  const d = await run({ prompt, provider });
  assert.match(failing(d)[0], /todo\.py done 1.*fails|gate 5 todo\.py/, failing(d).join("\n"));
  assert.equal(d.run.status, "completed", `${d.run.summary?.detail}\n${failing(d).join("\n")}`);
  assert.ok(!existsSync(join(d.root, "todo.json")));
});

rmSync(tmp, { recursive: true, force: true });
console.log(`\n${n} tests passed`);
process.exit(0);
