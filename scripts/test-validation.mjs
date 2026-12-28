// Milestone 0.3.1: the mistake comes from the agents on purpose. FAKE model (test fixture), real engine and sandbox:
// the original criteria must survive and every decision must rest on evidence.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assembleTests, Engine } from "../src/autonomous/engine.ts";
import { assess, computed, ineffective, inventedTexts, ruling } from "../src/autonomous/expectations.ts";
import { executionProblem } from "../src/autonomous/gates.ts";
import { LinuxSandbox } from "../src/autonomous/sandbox.ts";
import { Store } from "../src/autonomous/store.ts";
import { GOOD, PROMPT, README } from "./lib/calculator.mjs";

const sandbox = new LinuxSandbox();
const tmp = mkdtempSync(join(tmpdir(), "mateide-val-"));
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

await test("computable results are decided without asking any model", () => {
  assert.equal(computed("add(2, 3)", "Implement addition."), 5);
  assert.equal(computed("divide(9, 2)", "Implement division."), 4.5);
  assert.equal(computed("add(2, 3)", "Store a new item."), null, "the request must name the operation");
  assert.equal(computed("total(2, 3)", "Implement addition."), null);
  assert.equal(assess({ call: "add(10, 5)", expected: '"Fifteen"', raises: "" }, "Implement addition.", "Implement addition.").verdict, "wrong");
  assert.equal(assess({ call: "name()", expected: '"Zed"', raises: "" }, "Return the name.", "Return the name.").verdict, "unverified");
  assert.ok(ineffective("add(2, 3) == add(2, 3)") && ineffective("isinstance(add(1, 2), int)") && !ineffective('greet("a == b")'));
  assert.deepEqual(inventedTexts('It must print "Fifteen"', "Implement addition."), ["Fifteen"]);
  assert.equal(ruling({ classification: "INVALID_TEST_EXPECTATION", confidence: 0.4 }), "unresolved");
});

if (!(await sandbox.probe()).ok) {
  console.log("SKIP engine scenarios: they need the Linux sandbox");
  process.exit(0);
}

const cases = (over = {}) => JSON.stringify({
  c1: { call: "add(2, 3)", expected: "5", raises: "" },
  c2: { call: "subtract(9, 4)", expected: "5", raises: "" },
  c3: { call: "multiply(6, 7)", expected: "42", raises: "" },
  c4: { call: "divide(9, 3)", expected: "3", raises: "" },
  c5: { call: "divide(1, 0)", expected: "", raises: "" },
  ...over,
});
const fenced = (c) => `\`\`\`\`\n${c}\`\`\`\``;
const writes = (code) => JSON.stringify({ status: "action_required", summary: "done", actions: Object.entries({ "calculator.py": code, "README.md": README }).map(([path, content]) => ({ tool: "write_file", arguments: { path, content } })) });
const approve = JSON.stringify({ approved: true, requirements: [], correctiveTasks: [] });
const verdict = (classification, confidence = 0.9) => JSON.stringify({ classification, confidence, requirementId: "REQ-003", evidence: "scripted by the test", recommendedAction: "KEEP" });
const broken = (from, to, code = GOOD) => {
  assert.ok(code.includes(from), from);
  return code.replace(from, to);
};
const WRONG_ADD = broken("return a + b", "return a - b");

function fake({ code = GOOD, qa = [cases()], file = [GOOD], review = [approve], validator = verdict("IMPLEMENTATION_ERROR") } = {}) {
  const calls = { qa: 0, review: 0, file: 0, validator: 0 };
  const next = (queue, key) => queue[Math.min(calls[key]++, queue.length - 1)];
  return {
    calls,
    version: async () => "fake",
    listModels: async () => [],
    assertLocalModel: async () => {},
    chat: async ({ messages, format }) => {
      const p = format?.properties;
      let content;
      if (!p) content = messages[0].content.includes("README") && !/\.py now/.test(messages[1].content) ? fenced(README) : fenced(next(file, "file"));
      else if (p.classification) content = (calls.validator++, validator);
      else if (p.cause) content = JSON.stringify({ cause: "c", instructions: "i", check: "" });
      else if (p.projectName) content = JSON.stringify({ projectName: "c", summary: "s", tasks: [{ id: "t1", title: "Calculator", description: "calculator and README", dependsOn: [], acceptanceCriteria: ["a"], expectedFiles: ["calculator.py"] }] });
      else if (p.actions) content = writes(code);
      else if (p.c1) content = next(qa, "qa");
      else content = next(review, "review");
      return { content, doneReason: "stop", metrics: { inputTokens: 100, outputTokens: 50, promptEvalMs: 1, evalMs: 1, loadMs: null, totalMs: 1, ttftMs: 1 } };
    },
  };
}

async function run(options, prompt = PROMPT) {
  const provider = fake(options);
  const data = folder();
  const root = folder();
  const events = [];
  const engine = new Engine({
    store: new Store(join(data, "ai.sqlite")), provider, sandbox, dataDir: data, home: join(tmp, "home"),
    onEvent: (e) => {
      events.push(e);
      if (e.type === "permission.requested") setImmediate(() => engine.decide(e.data.requestId, "allow_run"));
    },
  });
  const started = engine.start({ prompt, workspace: root, model: "m" });
  assert.equal(started.ok, true, started.error);
  await engine.wait();
  const detail = engine.detail(started.runId);
  const of = (type) => events.filter((e) => e.type === type).map((e) => e.data);
  return { ...detail, provider, of, code: () => readFileSync(join(root, "calculator.py"), "utf8"), why: `${detail.run.summary?.detail}\n${of("qa.failed").map((d) => d.detail).join("\n")}` };
}

await test("1. correct code, wrong QA: the expectation is replaced and the code is not touched", async () => {
  const d = await run({ qa: [cases({ c1: { call: "add(10, 5)", expected: '"Fifteen"', raises: "" } })] });
  assert.equal(d.run.status, "completed", d.why);
  assert.equal(d.run.summary.corrections, 0);
  assert.equal(d.code(), GOOD);
  assert.equal(d.of("expectation.rejected").length, 1);
  assert.match(d.of("test.regenerated")[0].replacement, /"expected":"15"/);
  assert.equal(d.provider.calls.validator, 0, "arithmetic needs no opinion");
});

await test("2. wrong code, correct QA: the developer gets it", async () => {
  const d = await run({ code: WRONG_ADD });
  assert.equal(d.run.status, "completed", d.why);
  assert.equal(d.run.summary.corrections, 1);
  assert.equal(d.of("expectation.rejected").length, 0);
});

await test("3. wrong code and a QA that agrees with it: both get fixed", async () => {
  const d = await run({ code: WRONG_ADD, qa: [cases({ c1: { call: "add(2, 3)", expected: "-1", raises: "" } }), cases()] });
  assert.equal(d.run.status, "completed", d.why);
  assert.equal(d.code(), GOOD);
});

await test("an expectation nothing supports leaves the requirement unresolved and the code alone", async () => {
  const prompt = "Implement a greet function that returns a welcome for the person named.";
  const code = 'def greet(name):\n    return f"Welcome, {name}"\n';
  const d = await run({ code, qa: [JSON.stringify({ c1: { call: 'greet("Ana")', expected: '"Howdy partner"', raises: "" } })], validator: verdict("UNKNOWN", 0.2) }, prompt);
  assert.equal(d.run.status, "failed", d.why);
  assert.equal(d.run.reason, "unresolved_expectation", d.why);
  assert.equal(d.run.summary.corrections, 0);
  assert.equal(d.run.summary.requirements[0].status, "unresolved");
});

await test("4. a reviewer that invents a requirement is dismissed", async () => {
  const invented = JSON.stringify({ approved: false, requirements: [{ id: "REQ-007", status: "failed", reason: "no banner", evidence: 'return "Error: division by zero"' }], correctiveTasks: [{ requirementId: "REQ-007", description: 'Print "Welcome to SuperCalc" first.' }] });
  const d = await run({ review: [invented] });
  assert.equal(d.run.status, "completed", d.why);
  assert.equal(d.code(), GOOD);
  assert.equal(d.of("expectation.rejected")[0].outcome, "dismissed");
});

await test("5. a correction that breaks something else is undone or fixed before completing", async () => {
  const both = broken("return a * b", "return a + b", WRONG_ADD);
  const d = await run({ code: WRONG_ADD, file: [both, GOOD] });
  assert.equal(d.run.status, "completed", d.why);
  assert.equal(d.code(), GOOD);
  assert.ok(d.of("agent.selected")[0].hashBefore && d.of("agent.selected")[0].approvedBefore.length, "the state before the correction is recorded");
});

await test("6. a test that asserts nothing is not accepted", async () => {
  const d = await run({ qa: [cases({ c1: { call: "add(2, 3) == add(2, 3)", expected: "True", raises: "" } }), cases()] });
  assert.equal(d.run.status, "completed", d.why);
  assert.equal(d.provider.calls.qa, 2);
});

await test("7. incompatible demands: the executed evidence wins over the reviewer", async () => {
  const opposite = JSON.stringify({ approved: false, requirements: [{ id: "REQ-003", status: "failed", reason: "should subtract", evidence: "return a + b" }], correctiveTasks: [{ requirementId: "REQ-003", description: "Make add subtract instead." }] });
  const d = await run({ review: [opposite], validator: verdict("REQUIREMENT_MISINTERPRETATION") });
  assert.equal(d.run.status, "completed", d.why);
  assert.equal(d.code(), GOOD);
});

await test("8. the same failed solution again and again ends the run as no progress", async () => {
  const d = await run({ code: WRONG_ADD, file: [WRONG_ADD] });
  assert.equal(d.run.status, "blocked");
  assert.equal(d.run.reason, "blocked_no_progress", d.why);
  assert.equal(d.of("run.blocked")[0].classification, "NO_PROGRESS");
  assert.equal(d.code(), WRONG_ADD);
});

await test("9. a test that changes stored data does not affect the next one", async () => {
  const dir = folder();
  writeFileSync(join(dir, "store.py"), 'import os\nSEEN = []\n\ndef add(x):\n    SEEN.append(x)\n    open("db.txt", "a").write(x)\n    return len(SEEN)\n\ndef saved():\n    return open("db.txt").read() if os.path.exists("db.txt") else ""\n');
  writeFileSync(join(dir, "test_contract.py"), assembleTests({ tests: [{ criterion: 1, call: 'add("a")', expected: "1", raises: "" }, { criterion: 2, call: 'add("b")', expected: "1", raises: "" }, { criterion: 3, call: "saved()", expected: '""', raises: "" }] }, ["store"]));
  const unittest = () => execFileSync("python3", ["-m", "unittest", "test_contract"], { cwd: dir, stdio: "pipe" });
  assert.throws(unittest, "without the scratch marker nothing is reset");
  rmSync(join(dir, "db.txt"));
  writeFileSync(join(dir, ".mateide-scratch"), "");
  unittest();
});

await test("10. differences in output format that nobody asked about are not defects", async () => {
  assert.equal(executionProblem({ exitCode: 0, stdout: "Result: 5.0 (ok)\n", stderr: "", timedOut: false }, "5"), null);
  const d = await run({ code: broken("print(operations[args.operation](args.a, args.b))", 'print(f"Result = {operations[args.operation](args.a, args.b)}")') });
  assert.equal(d.run.status, "completed", d.why);
  assert.equal(d.run.summary.corrections, 0);
});

rmSync(tmp, { recursive: true, force: true });
console.log(`\n${n} tests passed`);
process.exit(0);
