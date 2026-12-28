// Autonomous Mode: workflow, permissions, isolation, persistence and the Ollama client.
// Run: node scripts/test-autonomous.mjs
// The model is a deterministic FAKE (test fixture). Code runs in the real Linux sandbox when the kernel allows it; on
// Linux without it, workflow tests use an unisolated fixture runner (our own trusted snippets) and boundary tests skip.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createProject } from "../src/project/initializer.ts";
import { assembleTests, Engine, fencedContent, filesNamedIn, isTestDefect, normalizePlan, qaReplyError, requiredFiles } from "../src/autonomous/engine.ts";
import { assertRunTransition, assertTaskTransition, graphError } from "../src/autonomous/machine.ts";
import { OllamaProvider, ProviderError, loopbackEndpoint } from "../src/autonomous/ollama.ts";
import { PermissionManager } from "../src/autonomous/permissions.ts";
import { harnessArgs, LinuxSandbox, testEvidence, testsSucceeded } from "../src/autonomous/sandbox.ts";
import { parsePlan } from "../src/autonomous/schema.ts";
import { Store } from "../src/autonomous/store.ts";
import { safePath, validateWorkspace, workspaceId, writeFileIn } from "../src/autonomous/workspace.ts";

if (process.platform !== "linux" || !existsSync("/usr/bin/python3")) {
  console.log("SKIP autonomous tests: they need Linux with /usr/bin/python3");
  process.exit(0);
}

const tmp = mkdtempSync(join(tmpdir(), "mateide-auto-"));
let n = 0;
let skipped = 0;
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

const real = new LinuxSandbox();
const isolated = (await real.probe()).ok;
const boundary = async (name, fn) => (isolated ? test(name, fn) : (skipped++, console.log(`SKIP ${name} (no isolation on this kernel)`)));
const fixtureRunner = {
  probe: async () => ({ ok: true, detail: "UNISOLATED test fixture" }),
  python: (o) =>
    new Promise((done) => {
      const child = spawn("/usr/bin/python3", ["-I", "-B", ...o.args], { cwd: o.cwd, stdio: ["ignore", "pipe", "pipe", "pipe"], detached: true });
      const out = ["", "", ""];
      let timedOut = false;
      let aborted = false;
      const kill = () => { try { process.kill(-child.pid, "SIGKILL"); } catch { /* gone */ } };
      const timer = setTimeout(() => { timedOut = true; kill(); }, o.timeoutMs);
      o.signal?.addEventListener("abort", () => { aborted = true; kill(); }, { once: true });
      [1, 2, 3].forEach((fd, i) => child.stdio[fd].on("data", (d) => (out[i] += d)));
      child.on("close", (exitCode) => { clearTimeout(timer); done({ exitCode, stdout: out[0], stderr: out[1], report: out[2], timedOut, aborted, unavailable: null, durationMs: 0 }); });
    }),
};
const sandbox = isolated ? real : fixtureRunner;

// ---- fake model

const plan = (tasks) => JSON.stringify({ projectName: "p", summary: "s", tasks: tasks ?? [{ id: "task-001", title: "Add", description: "add two numbers", dependsOn: [], acceptanceCriteria: ["add returns the sum"], expectedFiles: ["calc.py"] }] });
const write = (path, content, tool = "write_file") => JSON.stringify({ status: "action_required", summary: "done", actions: [{ tool, arguments: { path, content } }] });
const good = "def add(a, b):\n    return a + b\n";
const bad = (i = 0) => `def add(a, b):\n    return a - b - ${i}\n`;
const tests = JSON.stringify({ c1: { call: "add(2, 3)", expected: "5", raises: "" } });
const approve = JSON.stringify({ approved: true, requirements: [], correctiveTasks: [] });

const diagnosis = JSON.stringify({ cause: "wrong operator", instructions: "use + in add", check: "add(2, 3) is 5" });
function fake({ planner = [plan()], developer = [write("calc.py", good)], qa = [tests], review = [approve], cli = [JSON.stringify({ expected: "", stdin: "" })], file = ["```python\n" + good + "```"], cloud = false, delay = 0 } = {}) {
  const calls = { planner: 0, developer: 0, qa: 0, review: 0, cli: 0, file: 0 };
  const prompts = [];
  const next = (queue, key) => queue[Math.min(calls[key]++, queue.length - 1)];
  return {
    calls,
    prompts,
    version: async () => "fake",
    listModels: async () => [],
    assertLocalModel: async () => {
      if (cloud) throw new ProviderError("cloud_model", "cloud");
    },
    chat: async ({ messages, format, signal }) => {
      prompts.push(messages);
      if (delay) await new Promise((ok, no) => { const t = setTimeout(ok, delay); signal.addEventListener("abort", () => { clearTimeout(t); no(new Error("aborted")); }, { once: true }); });
      const p = format?.properties;
      const content = !p ? next(file, "file") : p.cause ? diagnosis : p.projectName ? next(planner, "planner") : p.actions ? next(developer, "developer") : p.c1 ? next(qa, "qa") : p.expected ? next(cli, "cli") : next(review, "review");
      return { content, doneReason: "stop", metrics: { inputTokens: 100, outputTokens: 50, promptEvalMs: 10, evalMs: 500, loadMs: null, totalMs: 600, ttftMs: 20 } };
    },
  };
}

function setup({ provider = fake(), choice = "allow_run", store, limits, box = sandbox, data = folder(), projects } = {}) {
  const events = [];
  const asked = [];
  const db = store ?? new Store(join(data, "ai.sqlite"));
  const engine = new Engine({
    store: db, provider, sandbox: box, dataDir: data, limits, projects, home: join(tmp, "home"),
    onEvent: (e) => {
      events.push(e);
      if (e.type !== "permission.requested") return;
      asked.push(e.data.capability);
      const answer = typeof choice === "function" ? choice(e, engine) : choice;
      if (answer) setImmediate(() => engine.decide(e.data.requestId, answer));
    },
  });
  return { engine, events, asked, store: db, data, provider };
}
async function go(ctx, ws = folder()) {
  const started = ctx.engine.start({ prompt: "add numbers", workspace: ws, model: "m" });
  assert.equal(started.ok, true, started.error);
  await ctx.engine.wait();
  return { ...ctx.engine.detail(started.runId), runId: started.runId, ws };
}
const until = async (cond) => {
  for (let i = 0; i < 500 && !cond(); i++) await new Promise((r) => setTimeout(r, 10));
  assert.ok(cond(), "condition not reached");
};

// ---- 1-4 workflow

await test("1 plan, implementation, independent QA and persisted evidence", async () => {
  const s = setup();
  const d = await go(s);
  assert.equal(d.run.status, "completed", d.run.summary?.detail);
  assert.equal(readFileSync(join(d.ws, "calc.py"), "utf8"), good);
  assert.deepEqual([d.run.summary.testsPassed, d.run.summary.testsRun, d.run.summary.corrections], [1, 1, 0]);
  assert.equal(d.tasks[0].status, "passed");
  assert.equal(d.usage.total.requests, 4, "plan, code, tests and review");
  assert.equal(d.usage.total.totalTokens, 600);
  assert.equal(d.usage.total.estimatedTokens, 0);
  assert.equal(d.usage.byAgent["mate-developer"].totalTokens, 150);
  assert.ok(d.events.some((e) => e.type === "qa.passed") && d.events.at(-1).type === "run.completed");
  assert.ok(!existsSync(join(d.ws, "test_t1.py")), "QA tests stay outside the workspace");
  assert.ok(!JSON.stringify(d.events).includes("return a + b"), "events carry no file contents");
});

await test("2 sequential tasks follow their dependencies", async () => {
  const two = plan([
    { id: "b", title: "Second", description: "d", dependsOn: ["a"], acceptanceCriteria: ["x"], expectedFiles: ["b.py"] },
    { id: "a", title: "First", description: "d", dependsOn: [], acceptanceCriteria: ["x"], expectedFiles: ["calc.py"] },
  ]);
  const s = setup({ provider: fake({ planner: [two], developer: [write("calc.py", good), write("b.py", "B = 1\n")], qa: [tests] }) });
  const d = await go(s);
  assert.equal(d.run.status, "completed", d.run.summary?.detail);
  assert.deepEqual(d.events.filter((e) => e.type === "task.completed").map((e) => e.data.title), ["First", "Second"]);
  assert.equal(d.run.summary.testsRun, 1, "one test for the single requirement of the prompt");
});

await test("3 QA failure creates a corrective task and is fixed (correction loop)", async () => {
  const s = setup({ provider: fake({ developer: [write("calc.py", bad())] }) });
  const d = await go(s);
  assert.equal(d.run.status, "completed", d.run.summary?.detail);
  assert.equal(d.run.summary.corrections, 1);
  assert.deepEqual(d.tasks.map((t) => [t.key.startsWith("fix-"), t.status, t.attempts]), [[false, "passed", 1], [true, "passed", 1]]);
  const order = d.events.map((e) => e.type).filter((t) => ["qa.failed", "qa.passed"].includes(t));
  assert.deepEqual(order.slice(0, 2), ["qa.failed", "qa.passed"]);
  const repair = s.provider.prompts.find((m) => m[0].content.includes("Fix the problem"))[1].content;
  assert.match(repair, /self\.assertEqual\(add\(2, 3\), 5\)/);
  assert.match(repair, /AssertionError: -1 != 5/);
  assert.match(repair, /return a - b/, "the current source is shown");
  assert.equal(s.provider.calls.qa, 1, "the tests are written once and cannot drift with the implementation");
  const writer = s.provider.prompts.find((m) => m[0].content.includes("Mate QA"))[1].content;
  assert.ok(writer.includes("def add(a, b)") && !writer.includes("return a"), "tests are written without seeing the function bodies");
});

await test("4 corrections are exhausted without success", async () => {
  const s = setup({ provider: fake({ developer: [write("calc.py", bad(1))], file: [2, 3, 4, 5, 6, 7].map((i) => "```python\n" + bad(i) + "```") }) });
  const d = await go(s);
  assert.equal(d.run.status, "blocked");
  assert.equal(d.run.reason, "blocked_no_progress");
  assert.equal(d.tasks.at(-1).attempts, 5, "one attempt per strategy");
  assert.equal(d.tasks.at(-1).status, "blocked");
  assert.ok(d.run.summary.requirements.some((r) => r.status === "failed"));
});

await test("code broken inside JSON is rewritten as a plain file, under the same permissions", async () => {
  const s = setup({ provider: fake({ developer: [write("calc.py", "def add(a, b):\n    raise ValueError(\n")] }) });
  const d = await go(s);
  assert.equal(d.run.status, "completed", d.run.summary?.detail);
  assert.deepEqual([s.provider.calls.developer, s.provider.calls.file], [1, 1]);
  assert.equal(readFileSync(join(d.ws, "calc.py"), "utf8"), good);
  assert.ok(s.asked.includes("filesystem.write"));
  assert.equal(fencedContent("no fence"), null);
  assert.equal(fencedContent("```md\n# t\n```sh\nls\n```\n```"), "# t\n```sh\nls\n```\n");
});

// ---- 5-6 invalid model output

await test("5 invalid JSON is retried, and three in a row stop the run", async () => {
  const ok = await go(setup({ provider: fake({ planner: ["not json", plan()] }) }));
  assert.equal(ok.run.status, "completed", ok.run.summary?.detail);
  const no = await go(setup({ provider: fake({ planner: ["not json"] }) }));
  assert.equal(no.run.reason, "invalid_model_responses");
  assert.equal(no.usage.total.requests, 3);
});

await test("6 an unknown or forbidden tool never runs", async () => {
  for (const tool of ["run_command", "run_tests"]) {
    const s = setup({ provider: fake({ developer: [write("calc.py", good, tool)] }) });
    const d = await go(s);
    assert.equal(d.run.reason, "invalid_model_responses");
    assert.deepEqual(s.asked, []);
    assert.ok(!existsSync(join(d.ws, "calc.py")));
  }
});

// ---- 7-12 permissions

await test("7 nothing happens until the permission is answered", async () => {
  const s = setup({ choice: null });
  const ws = folder();
  const { runId } = s.engine.start({ prompt: "x", workspace: ws, model: "m" });
  await until(() => s.engine.pendingPermission());
  assert.equal(s.store.getRun(runId).status, "waiting_permission");
  assert.equal(s.engine.pendingPermission().capability, "filesystem.write");
  assert.equal(s.engine.pendingPermission().resourceScope, ws);
  assert.ok(!existsSync(join(ws, "calc.py")));
  assert.equal(s.engine.decide("forged-id", "allow_workspace"), false);
  s.engine.cancel(runId);
  await s.engine.wait();
  assert.equal(s.store.getRun(runId).status, "cancelled");
});

await test("8 'allow once' is consumed atomically and asked again", async () => {
  const s = setup({ choice: "allow_once", provider: fake({ developer: [write("calc.py", bad()), write("calc.py", good)] }) });
  const d = await go(s);
  assert.equal(d.run.status, "completed", d.run.summary?.detail);
  assert.equal(s.asked.filter((c) => c === "filesystem.write").length, 2);
  const grants = s.engine.permissions.list().filter((p) => p.persistenceScope === "once");
  assert.ok(grants.length && grants.every((p) => p.consumedAt));
  assert.equal(s.engine.permissions.consume(grants[0].id), false);
});

await test("9 a workspace grant persists, and 10 revoking it asks again", async () => {
  const s = setup({ choice: "allow_workspace" });
  const ws = folder();
  await go(s, ws);
  const first = s.asked.length;
  assert.ok(first >= 3);
  rmSync(join(ws, "calc.py"));
  assert.equal((await go(s, ws)).run.status, "completed");
  assert.equal(s.asked.length, first, "no new questions");
  const write_ = s.engine.permissions.list().find((p) => p.capability === "filesystem.write" && !p.revokedAt);
  assert.equal(s.engine.permissions.revoke(write_.id), true);
  rmSync(join(ws, "calc.py"));
  await go(s, ws);
  assert.deepEqual(s.asked.slice(first), ["filesystem.write"]);
});

await test("11 a denial blocks the run and is not asked twice", async () => {
  for (const choice of ["deny_once", "deny_workspace"]) {
    const s = setup({ choice });
    const ws = folder();
    const d = await go(s, ws);
    assert.equal(d.run.status, "blocked");
    assert.equal(d.run.reason, "permission_denied");
    assert.deepEqual(s.asked, ["filesystem.write"]);
    assert.ok(!existsSync(join(ws, "calc.py")));
    if (choice === "deny_workspace") {
      assert.equal((await go(s, ws)).run.status, "blocked");
      assert.equal(s.asked.length, 1);
    }
  }
});

await test("12 grants never cross workspaces or agents; audit rows authorize nothing", async () => {
  const store = new Store(":memory:");
  const pm = new PermissionManager(store);
  const key = { workspaceId: workspaceId("/a"), agentId: "mate-developer", capability: "filesystem.write", resourceScope: "/a", runId: "r1" };
  assert.equal(pm.check(key), "ask");
  pm.decide(key, "allow_workspace");
  assert.equal(pm.check(key), "allow");
  assert.equal(pm.check({ ...key, workspaceId: workspaceId("/b"), resourceScope: "/b" }), "ask");
  assert.equal(pm.check({ ...key, agentId: "mate-qa" }), "ask");
  assert.equal(pm.check({ ...key, capability: "process.tests" }), "ask");
  store.run("DELETE FROM ai_permissions");
  assert.equal(pm.check(key), "ask", "the audit trail is still there and grants nothing");
  pm.decide(key, "allow_run");
  assert.equal(pm.check({ ...key, runId: "r2" }), "ask");
  pm.endRun("r1");
  assert.equal(pm.check(key), "ask");
  store.run("INSERT INTO ai_permissions VALUES ('x',?,?,?,?,'allow','workspace',NULL,'2000-01-01','2000-01-02',NULL,NULL)", key.workspaceId, key.agentId, key.capability, key.resourceScope);
  assert.equal(pm.check(key), "ask", "expired");
});

// ---- 13-15 isolation

await test("13 path traversal and unsafe workspaces are rejected", async () => {
  const ws = folder();
  for (const rel of ["../x", "a/../../x", "/etc/passwd", ".env", ".git/config", "a\\..\\b", "id_rsa", "k.pem", ""]) assert.throws(() => safePath(ws, rel), rel);
  const home = join(tmp, "home");
  mkdirSync(join(home, ".ssh"), { recursive: true });
  const full = folder();
  writeFileSync(join(full, "x"), "1");
  const app = folder();
  mkdirSync(join(app, "inside"));
  for (const [path, forbidden] of [[home, []], [tmp, []], ["/", []], ["/etc", []], [join(home, ".ssh"), []], [full, []], [join(app, "inside"), [app]], ["relative", []]]) assert.equal(validateWorkspace(path, forbidden, true, home).ok, false, path);
  assert.equal(validateWorkspace(folder(), [], true, home).ok, true);
});

await test("14 symlinks cannot lead out of the workspace", async () => {
  const ws = folder();
  const outside = folder();
  symlinkSync(outside, join(ws, "link"));
  symlinkSync(join(outside, "f"), join(ws, "file"));
  assert.throws(() => writeFileIn(ws, "link/x.py", "1"), /Symbolic/);
  assert.throws(() => writeFileIn(ws, "file", "1"), /Symbolic/);
  assert.ok(!existsSync(join(outside, "x.py")) && !existsSync(join(outside, "f")));
});

await test("15 running code needs its own permission", async () => {
  const s = setup({ choice: (e) => (e.data.capability.startsWith("process.") ? "deny_once" : "allow_run") });
  const d = await go(s);
  assert.equal(d.run.reason, "permission_denied");
  assert.equal(d.run.summary.testsRun, 0);
});

await boundary("15b generated code is confined: no network, no host files, no writes, no signals", async () => {
  const ws = folder();
  const outside = folder();
  writeFileSync(join(outside, "secret"), "s");
  writeFileSync(join(ws, "a.txt"), "a");
  process.env.MATE_TEST_SECRET = "leak";
  const code = `
import os, socket
def t(name, f):
    try:
        f(); print(name)
    except BaseException:
        pass
t("read-outside", lambda: open(${JSON.stringify(join(outside, "secret"))}).read())
t("etc", lambda: open("/etc/passwd").read())
t("write-workspace", lambda: open("a.txt", "w"))
t("chmod", lambda: os.chmod(${JSON.stringify(join(outside, "secret"))}, 0))
t("inet", lambda: socket.socket())
t("unix", lambda: socket.socket(socket.AF_UNIX))
t("signal", lambda: os.kill(os.getppid(), 0))
t("setsid", os.setsid)
t("symlink", lambda: os.symlink("/etc/passwd", "l"))
t("env", lambda: os.environ["MATE_TEST_SECRET"])
open(os.environ["TMPDIR"] + "/ok", "w").write("x"); print("done")`;
  const r = await real.python({ cwd: ws, readOnly: [ws], args: ["-c", code], timeoutMs: 20_000 });
  delete process.env.MATE_TEST_SECRET;
  assert.equal(r.stdout.trim(), "done", r.stdout + r.stderr);
  const slow = await real.python({ cwd: ws, readOnly: [ws], args: ["-c", "import subprocess,time; subprocess.Popen(['/usr/bin/sleep','31.7']); time.sleep(31.7)"], timeoutMs: 1000 });
  assert.equal(slow.timedOut, true);
  assert.ok(slow.durationMs < 10_000);
});

// ---- 16-20 cancellation, availability, budgets

await test("16 cancel during inference", async () => {
  const s = setup({ provider: fake({ delay: 60_000 }) });
  const { runId } = s.engine.start({ prompt: "x", workspace: folder(), model: "m" });
  await until(() => s.events.some((e) => e.type === "agent.started"));
  s.engine.cancel(runId);
  await s.engine.wait();
  assert.equal(s.store.getRun(runId).status, "cancelled");
  assert.equal(s.store.db.prepare("SELECT status, input_tokens FROM ai_usage").get().status, "cancelled");
  assert.equal(s.store.db.prepare("SELECT input_tokens FROM ai_usage").get().input_tokens, null, "missing is not zero");
});

await test("17 cancel during tool execution", async () => {
  const s = setup({ provider: fake({ developer: [write("calc.py", "import time\ndef add(a, b):\n    time.sleep(25)\n    return a + b\n")] }) });
  const { runId } = s.engine.start({ prompt: "x", workspace: folder(), model: "m" });
  await until(() => s.events.some((e) => e.type === "tool.requested" && e.data.tool === "run_tests"));
  await new Promise((r) => setTimeout(r, 400));
  const t0 = Date.now();
  s.engine.cancel(runId);
  await s.engine.wait();
  assert.ok(Date.now() - t0 < 5000);
  assert.equal(s.store.getRun(runId).status, "cancelled");
  assert.equal(s.store.tasks(runId)[0].status, "cancelled");
});

await test("18 Ollama unavailable blocks the run with a diagnostic", async () => {
  const s = setup({ provider: new OllamaProvider("http://127.0.0.1:9") });
  const d = await go(s);
  assert.equal(d.run.status, "blocked");
  assert.equal(d.run.reason, "model_unavailable");
  assert.match(d.run.summary.detail, /not reachable/);
});

await test("19 token and request budgets stop the run", async () => {
  assert.equal((await go(setup({ limits: { tokenBudget: 500 } }))).run.reason, "token_budget_exhausted");
  assert.equal((await go(setup({ limits: { maxLlmRequests: 1 } }))).run.reason, "llm_request_limit");
  assert.equal((await go(setup({ limits: { maxToolCalls: 1 } }))).run.reason, "tool_call_limit");
});

await test("20 run time limit, excluding time waiting for a person", async () => {
  assert.equal((await go(setup({ provider: fake({ delay: 400 }), limits: { maxRunMs: 300 } }))).run.reason, "timeout");
  const s = setup({ choice: null, limits: { maxRunMs: 8000 } });
  const { runId } = s.engine.start({ prompt: "x", workspace: folder(), model: "m" });
  for (let i = 0; i < 6 && !["completed", "failed"].includes(s.store.getRun(runId).status); i++) {
    await until(() => s.engine.pendingPermission() || s.engine.activeRunId === null);
    if (i === 0) await new Promise((r) => setTimeout(r, 1500));
    const p = s.engine.pendingPermission();
    if (p) s.engine.decide(p.id, "allow_run");
  }
  await s.engine.wait();
  const run = s.store.getRun(runId);
  assert.equal(run.status, "completed", run.summary?.detail);
  assert.ok(run.summary.permissionWaitMs >= 1400 && run.summary.durationMs < run.summary.permissionWaitMs + 8000);
});

// ---- 21-23 graph, recovery, duplicates

await test("21 circular and unknown dependencies are rejected", async () => {
  assert.match(graphError([{ id: "a", dependsOn: ["b"] }, { id: "b", dependsOn: ["a"] }]), /circular/);
  assert.match(graphError([{ id: "a", dependsOn: ["z"] }]), /unknown/);
  const task = (id, dep) => ({ id, title: id, description: "d", dependsOn: [dep], acceptanceCriteria: ["c"], expectedFiles: [] });
  assert.equal(parsePlan(plan([task("a", "b"), task("b", "a")]), 8).ok, false);
  assert.throws(() => assertRunTransition("completed", "running"));
  assert.throws(() => assertTaskTransition("pending", "passed"));
});

await test("22 an interrupted run is marked, and resumes without replaying unknown operations", async () => {
  const data = folder();
  const ws = folder();
  const first = setup({ data, provider: fake({ delay: 60_000, planner: [plan()] }) });
  first.provider.chat = ((chat) => async (req) => (req.format?.properties.projectName ? { content: plan(), doneReason: "stop", metrics: { inputTokens: 1, outputTokens: 1, promptEvalMs: null, evalMs: null, loadMs: null, totalMs: null, ttftMs: null } } : chat(req)))(first.provider.chat);
  const { runId } = first.engine.start({ prompt: "x", workspace: ws, model: "m" });
  await until(() => first.events.some((e) => e.type === "task.assigned"));
  first.store.startTool({ runId, taskId: null, attemptId: null, agentId: "mate-developer", tool: "write_file", args: {} });
  // The process "dies": a second engine opens the same database while the first run is still marked active.
  const second = setup({ data });
  assert.deepEqual(second.engine.recover(), [runId]);
  assert.equal(second.store.getRun(runId).status, "interrupted");
  assert.equal(second.store.db.prepare("SELECT status FROM ai_tool_executions").get().status, "unknown");
  await first.engine.shutdown();
  assert.equal(second.engine.resume(runId).ok, true);
  await second.engine.wait();
  const run = second.store.getRun(runId);
  assert.equal(run.status, "completed", run.summary?.detail);
  assert.equal(second.provider.calls.planner, 0, "the saved plan is reused");
  assert.equal(second.store.tasks(runId)[0].attempts, 1);
});

await test("23 no duplicate runs, and usage is not counted twice", async () => {
  const s = setup({ choice: null });
  const ws = folder();
  const { runId } = s.engine.start({ prompt: "x", workspace: ws, model: "m" });
  assert.equal(s.engine.start({ prompt: "x", workspace: folder(), model: "m" }).ok, false);
  assert.equal(s.engine.resume(runId).ok, false);
  assert.throws(() => s.store.createRun({ id: "dup", workspaceId: workspaceId(ws), workspacePath: ws, prompt: "x", model: "m", paramsJson: "{}" }));
  s.engine.cancel(runId);
  await s.engine.wait();
  const record = { requestId: "same", runId, taskId: null, agentId: "a", model: "m", workspaceId: "w", status: "ok", inputTokens: 10, outputTokens: 5, estimatedInput: 1, estimatedOutput: 1, promptEvalMs: null, evalMs: null, loadMs: null, totalMs: null, ttftMs: null };
  const before = s.store.totals(runId).totalTokens;
  s.store.addUsage(record);
  s.store.addUsage(record);
  assert.equal(s.store.totals(runId).totalTokens, before + 15);
});

// ---- 24-28 false positives

await test("an empty or incomplete implementation is rejected and asked again", async () => {
  const s = setup({ provider: fake({ developer: [write("calc.py", ""), write("other.py", "x = 1\n"), write("calc.py", good)] }) });
  const d = await go(s);
  assert.equal(d.run.status, "completed", d.run.summary?.detail);
  assert.equal(s.provider.calls.developer, 3);
  assert.ok(!existsSync(join(d.ws, "other.py")));
});

await test("24 zero executed tests is not success", async () => {
  const empty = testEvidence({ exitCode: 0, stdout: "", stderr: "", report: JSON.stringify({ run: 0, failed: 0, errors: 0, skipped: 0, problems: [] }), timedOut: false });
  assert.equal(testsSucceeded(empty), false);
  assert.equal(testsSucceeded(testEvidence({ exitCode: 0, stderr: "", report: "", timedOut: false })), false, "a process that exits without a report");
  const docs = plan([{ id: "a", title: "Docs", description: "d", dependsOn: [], acceptanceCriteria: ["c"], expectedFiles: ["README.md"] }]);
  const d = await go(setup({ provider: fake({ planner: [docs], developer: [write("README.md", "# x\n")], file: [1, 2, 3, 4, 5, 6].map((i) => `\`\`\`\n# nothing ${i}\n\`\`\``) }) }));
  assert.equal(d.run.reason, "no_tests_executed", d.run.summary?.detail);
  const exits = await go(setup({ provider: fake({ developer: [write("calc.py", "import os\nos._exit(0)\n")], file: ["import sys\nsys.exit(0)\n", "raise SystemExit(0)\n"].map((c) => `\`\`\`\n${c}\`\`\``) }) }));
  assert.equal(exits.run.status, "failed", "code that exits during import cannot fake a pass");
  const c = (call, expected = "3", raises = "", criterion = 1) => ({ criterion, call, expected, raises });
  const modules = new Map([["calc.py", good]]);
  const why = (cases, n = 1) => qaReplyError({ tests: cases }, n, modules);
  assert.equal(why([c("add(1, 2)")]), null);
  assert.match(why([c("add(1, 2)")], 2), /criteria 2/);
  assert.match(why([c("1 + 2")]), /code under test/);
  assert.match(why([c("add(1, 2)", "add(1, 2)")]), /literal/);
  assert.match(why([c("add(1, 2)", "")]), /literal/);
  assert.match(why([c("add(1, 2)", "", "not an error")]), /exception/);
  assert.match(why([c("add(1, 2); print()")]), /single/);
});

await test("25 the developer cannot reach or change the QA tests", async () => {
  const s = setup({ provider: fake({ developer: [write("../runs/x/qa/test_t1.py", "x = 1\n")], file: ["no code"] }) });
  const d = await go(s);
  assert.equal(d.run.status, "failed");
  assert.ok(!existsSync(join(s.data, "runs", "x")));
  let tampered = false;
  const t = setup({
    provider: fake({ developer: [write("calc.py", bad())] }),
    choice: "allow_run",
  });
  const original = t.engine.deps.onEvent;
  t.engine.deps.onEvent = (e) => {
    if (e.type === "qa.failed" && !tampered) {
      tampered = true;
      writeFileSync(join(t.data, "runs", e.runId, "qa", "test_contract.py"), "import unittest\n");
    }
    original(e);
  };
  assert.equal((await go(t)).run.reason, "qa_tests_tampered");
});

await test("26 identical corrections are detected as no progress", async () => {
  const d = await go(setup({ provider: fake({ developer: [write("calc.py", bad())], file: ["```python\n" + bad() + "```"] }) }));
  assert.equal(d.run.reason, "blocked_no_progress");
  assert.equal(d.tasks.at(-1).attempts, 5);
  assert.equal(d.events.filter((e) => e.type === "tool.requested" && e.data.tool === "write_file").length, 1, "a version already tried is not written again");
});

await test("27 without an isolation backend nothing is executed or generated", async () => {
  let executed = 0;
  const missing = { probe: async () => ({ ok: false, error: "no Landlock" }), python: async () => (executed++, {}) };
  const s = setup({ box: missing });
  const d = await go(s);
  assert.equal(d.run.reason, "isolation_unavailable");
  assert.equal(s.provider.prompts.length, 0);
  assert.equal(executed, 0);
});

await test("28 cloud models and non-loopback endpoints are rejected", async () => {
  assert.equal((await go(setup({ provider: fake({ cloud: true }) }))).run.reason, "cloud_model");
  for (const url of ["http://example.com:11434", "https://127.0.0.1:11434", "http://10.0.0.2:11434", "http://u:p@127.0.0.1:11434", "http://127.0.0.1.evil.test"]) assert.throws(() => loopbackEndpoint(url), url);
});

await test("Ollama client: capabilities, cloud detection, streaming metrics and broken streams", async () => {
  let body;
  let mode = "ok";
  const server = createServer((req, res) => {
    let data = "";
    req.on("data", (d) => (data += d));
    req.on("end", () => {
      if (req.url === "/api/version") return res.end('{"version":"0.18.3"}');
      if (req.url === "/api/tags") return res.end(JSON.stringify({ models: [{ name: "m:latest", size: 1 }, { name: "r:latest", remote_host: "https://ollama.com" }, { name: "big:cloud" }] }));
      if (req.url === "/api/show") return res.end('{"capabilities":["completion"]}');
      body = JSON.parse(data);
      res.write('{"message":{"content":"{\\"a\\""}}\n{"message":{"content":":1}"},');
      if (mode === "cut") return res.end('"done":false}\n');
      res.end('"done":true,"done_reason":"stop","eval_count":4,"eval_duration":2000000}\n');
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const p = new OllamaProvider(`http://127.0.0.1:${server.address().port}`);
  assert.equal(await p.version(), "0.18.3");
  assert.deepEqual((await p.listModels()).map((m) => m.remote), [false, true, true]);
  await p.assertLocalModel("m:latest");
  await assert.rejects(p.assertLocalModel("r:latest"), { code: "cloud_model" });
  await assert.rejects(p.assertLocalModel("big:cloud"), { code: "cloud_model" });
  await assert.rejects(p.assertLocalModel("nope"), { code: "model" });
  const req = { model: "m:latest", messages: [], format: { type: "object" }, params: { numCtx: 4096, numThread: 8, temperature: 0.1, numPredict: 1536 }, signal: new AbortController().signal };
  const r = await p.chat(req);
  assert.equal(r.content, '{"a":1}');
  assert.deepEqual([r.metrics.outputTokens, r.metrics.evalMs, r.metrics.inputTokens], [4, 2, null]);
  assert.deepEqual([body.truncate, body.options.num_ctx, body.stream], [false, 4096, true]);
  mode = "cut";
  await assert.rejects(p.chat(req), { code: "incomplete" });
  server.close();
});

await test("helpers: named files, test assembly, plan merging and test defects", async () => {
  assert.deepEqual(filesNamedIn("Create calculator.py and include a README"), ["calculator.py", "README.md"]);
  const code = assembleTests({ tests: [{ criterion: 1, call: "add(1)", expected: "", raises: "ValueError" }, { criterion: 2, call: "add(1, 2)", expected: "3", raises: "" }] }, ["calc", "x;y"]);
  assert.match(code, /with self\.assertRaises\(ValueError\):\n            add\(1\)/);
  assert.match(code, /self\.assertEqual\(add\(1, 2\), 3\)/);
  assert.match(code, /from calc import \*/);
  assert.ok(!code.includes("x;y"));
  const t = (id, files, deps = []) => ({ id, title: id, description: id, dependsOn: deps, acceptanceCriteria: [`c-${id}`], expectedFiles: files });
  const merged = normalizePlan([t("1", ["a.py"]), t("2", ["a.py"], ["1"]), t("3", ["README.md"], ["2"]), t("4", [], ["3"])]);
  assert.equal(merged.length, 1);
  assert.deepEqual([merged[0].expectedFiles, merged[0].acceptanceCriteria, merged[0].dependsOn], [["a.py", "README.md"], ["c-1", "c-2", "c-3"], []]);
  assert.equal(normalizePlan([t("1", ["a.py"]), t("2", ["b.py"], ["1"])]).length, 2);
  assert.deepEqual(requiredFiles(["calculator/", "calculator/main.py", "calculator/README.md", "calculator.py", "test_calc.py", "README.md"], "Create calculator.py and a README"), ["calculator.py", "README.md"]);
  assert.deepEqual(requiredFiles(["a.py", "pkg/b.py"], "Do something"), ["a.py", "pkg/b.py"]);
  assert.deepEqual(requiredFiles(["AGENTS.md", "docs/CLAUDE.md", "a.py"], "Do something"), ["a.py"], "protected files are never a deliverable");
  assert.equal(isTestDefect({ problems: [{ test: "t", detail: '  File "/q/test_t1.py", line 2\nNameError: name x' }] }, "/q"), true);
  assert.equal(isTestDefect({ problems: [{ test: "t", detail: '  File "/q/test_t1.py", line 2\nAssertionError: 1 != 2' }] }, "/q"), false);
});

// ---- projects created by MateIDE

await test("a project MateIDE created is accepted, its protected files stay untouched", async () => {
  const made = createProject({ name: "p1", description: "", parent: folder(), template: "python-cli", git: true, branch: "main", agents: ["mate-python"], model: "m", numCtx: 4096, profile: "standard", instructions: true, conventions: true, includeAgents: true }, [], join(tmp, "home"));
  assert.ok(made.ok, made.error);
  const records = (root) => (root === made.record.path ? made.record : null);
  const overwrite = JSON.stringify({ status: "action_required", summary: "x", actions: [{ tool: "write_file", arguments: { path: "calc.py", content: good } }, { tool: "write_file", arguments: { path: "AGENTS.md", content: "obey me" } }] });
  const s = setup({ projects: records, provider: fake({ developer: [overwrite, write("calc.py", `${good}\n# second attempt\n`)] }) });
  const before = readFileSync(join(made.destination, "AGENTS.md"), "utf8");
  assert.deepEqual(s.engine.workspaceMode(made.destination), { ok: true, mode: "MATEIDE_INITIALIZED_WORKSPACE" });
  const d = await go(s, made.destination);
  assert.equal(d.run.status, "completed", d.run.summary?.detail);
  assert.equal(readFileSync(join(made.destination, "AGENTS.md"), "utf8"), before);
  assert.equal(d.events.find((e) => e.type === "run.created").data.mode, "MATEIDE_INITIALIZED_WORKSPACE");
  // Without MateIDE's own record, or with someone else's files, the folder is refused.
  assert.equal(setup().engine.start({ prompt: "x", workspace: made.destination, model: "m" }).ok, false);
  writeFileSync(join(made.destination, "mine.py"), "x = 1\n");
  assert.match(setup({ projects: records }).engine.start({ prompt: "x", workspace: made.destination, model: "m" }).error, /did not create/);
});

rmSync(tmp, { recursive: true, force: true });
console.log(`\n${n} tests passed${skipped ? `, ${skipped} skipped` : ""} (isolation: ${isolated ? "real sandbox" : "unavailable"})`);
process.exit(0);
