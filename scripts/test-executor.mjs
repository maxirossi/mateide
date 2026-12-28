// M4.3.2: the real executor with scripted providers. No model is run and no CLI is launched; every database and
// workspace is temporary.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { HumanControl } from "../src/autonomous/checkpoints.ts";
import { sha256 } from "../src/autonomous/content.ts";
import { ExecutionController } from "../src/autonomous/execution.ts";
import { AgentExecutor } from "../src/autonomous/executor.ts";
import { claudeExecutor, fakeProvider, ollamaExecutor } from "../src/autonomous/executor-providers.ts";
import { AGENTS } from "../src/autonomous/agents.ts";
import { PermissionManager } from "../src/autonomous/permissions.ts";
import { Provenance } from "../src/autonomous/provenance.ts";
import { OllamaExecutionProvider } from "../src/autonomous/providers/ollama-execution.ts";
import { TechnicalDecisions } from "../src/autonomous/registry.ts";
import { Retention } from "../src/autonomous/retention.ts";
import { snapshot } from "../src/autonomous/revision.ts";
import { MIGRATIONS, SCHEMA_VERSION, Store } from "../src/autonomous/store.ts";
import { analyzeRequirement, resolveContract } from "../src/autonomous/validation.ts";

const tmp = mkdtempSync(join(tmpdir(), "mate-m432-"));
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
const APP = "def add(a, b):\n    return a + b\n";
const CAPABILITIES = {
  backend: "test", runners: { unittest: true, node: false }, sockets: false, loopback: false,
  levels: { UNIT: true, INTEGRATION_IN_PROCESS: true, INTEGRATION_HTTP: false, E2E: false },
  smoke: { MODULE_IMPORT: true, IN_PROCESS: true, APPLICATION_START: false, HTTP_LOOPBACK: false, USER_JOURNEY: false }, reasons: {},
};
const PLAN = {
  criteria: [{ id: "A", text: "adds", verification: "test", mandatory: true }],
  tasks: [{ id: "t1", title: "Add", dependsOn: [], criteria: ["A"], files: ["app.py"] }, { id: "t2", title: "Docs", dependsOn: ["t1"], criteria: ["A"], files: ["README.md"] }],
  suites: [{ id: "a", module: "guard_a", level: "UNIT", runner: "unittest", mandatory: true, criteria: ["A"], protected: true }, { id: "smoke", module: "smoke", level: "INTEGRATION_IN_PROCESS", runner: "unittest", mandatory: true, criteria: ["A"], smoke: true }],
};
const USAGE = { inputTokens: 100, outputTokens: 20, cacheReadTokens: null, cacheCreationTokens: null, reportedCostUsd: null, turns: 1, durationMs: 5, model: null, sessionId: null, toolCalls: 0 };
const event = (type, payload = {}) => ({ runId: "", taskId: null, agentId: "", providerId: "fake", timestamp: new Date().toISOString(), type, payload });
const reply = (value) => event("execution.completed", { text: typeof value === "string" ? value : JSON.stringify(value), usage: USAGE });
const WORK = { summary: "done", filesChanged: ["app.py"], claims: [], blockers: [] };
const ANSWERS = {
  planner: { plan: PLAN }, architect: { summary: "layers" }, developer: WORK, debugger: WORK,
  reviewer: { verdicts: [{ criterion: "A", met: true, quote: "def add", file: "app.py" }], findings: [] },
  qa: { cases: [{ criterion: "A", testRef: "a", outcome: "passed" }] },
};

/** An execution with a scripted provider. `x.script` says what the next call does. */
const start = (o = {}) => {
  const clock = { now: 1_000_000 };
  const dbPath = o.dbPath ?? join(tmp, `db${++n}.sqlite`);
  const x = { clock, dbPath, calls: [], script: null, level: "normal", watchers: new Set() };
  x.thermal = { sample: () => ({ temperature: x.level === "normal" ? 50 : 91, level: x.level, record: false }), watch: (on) => (x.watchers.add(on), () => x.watchers.delete(on)) };
  x.fake = fakeProvider(async function* (request, signal) {
    x.calls.push(request);
    yield event("execution.started");
    if (x.script) yield* x.script(request, signal);
    else yield reply(ANSWERS[x.role]);
  }, o.provider);
  x.ws = o.ws ?? folder({ "app.py": APP, "README.md": "# app\n", "other.py": "x = 1\n", ...o.files });
  x.staging = folder();
  const c = new ExecutionController(new Store(dbPath), () => clock.now);
  x.c = c;
  x.id = c.create({ workspaceId: o.workspaceId ?? "w1", workspacePath: x.ws, prompt: o.prompt ?? "add two numbers", model: "m1", provider: "fake", budget: o.budget });
  x.permissions = new PermissionManager(c.store);
  x.grant = (agent, capability) => x.permissions.decide({ workspaceId: o.workspaceId ?? "w1", agentId: agent, capability, resourceScope: x.ws, runId: x.id }, "allow_run");
  if (o.grant !== false) for (const a of AGENTS) for (const k of ["filesystem.read", "filesystem.write"]) x.grant(a.id, k);
  x.executor = new AgentExecutor({ controller: c, providers: { fake: x.fake }, permissions: x.permissions, capabilities: CAPABILITIES, thermal: x.thermal, stagingRoot: x.staging, agents: o.agents, maxContextTokens: o.maxContextTokens });
  x.p = new Provenance(c);
  x.rev = () => snapshot(x.ws, null);
  x.call = (role, more = {}) => {
    x.role = role;
    return x.executor.invoke({ executionId: x.id, role, requestId: `r${++n}`, ...more });
  };
  x.plan = () => {
    c.startPlanning(x.id, x.rev());
    assert.equal(c.acceptPlan(x.id, PLAN, CAPABILITIES), "READY");
  };
  x.running = () => {
    x.plan();
    c.run(x.id);
  };
  x.reviewing = () => {
    x.running();
    c.delivered(x.id, x.rev());
    for (const suiteId of ["a", "smoke"]) c.recordResult(x.id, c.view(x.id).head, { suiteId, level: "UNIT", runner: "unittest", mandatory: true, outcome: "PASSED", total: 1, passed: 1, failed: 0, errors: 0, skipped: 0, exitCode: 0, timedOut: false, detail: "", identity: "i", cases: {}, demonstrated: null });
    assert.equal(c.tested(x.id, false), "REVIEWING");
  };
  /** The provider edits its copy. */
  x.writes = (files, value = WORK) => (x.script = async function* (request) {
    for (const [path, content] of Object.entries(files)) content === null ? rmSync(join(request.cwd, path)) : put(request.cwd, path, content);
    yield reply(value);
  });
  return x;
};
const rowCount = (x, sql, ...p) => x.c.store.db.prepare(sql).get(...p).n;
const read = (x, path) => readFileSync(join(x.ws, path), "utf8");
const events = (x, invocationId) => x.c.store.events(x.id, 2000).filter((e) => e.attemptId === invocationId).map((e) => e.type);
const databaseText = (x) => {
  x.c.store.db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  return readFileSync(x.dbPath, "latin1") + (existsSync(`${x.dbPath}-wal`) ? readFileSync(`${x.dbPath}-wal`, "latin1") : "");
};

await t("1. a successful invocation applies the change and records everything", async () => {
  const x = start();
  x.running();
  x.writes({ "app.py": `${APP}# done\n` });
  const r = await x.call("developer", { taskId: "t1" });
  assert.deepEqual([r.status, r.code, r.changedFiles], ["COMPLETED", null, ["app.py"]], r.detail);
  assert.equal(read(x, "app.py"), `${APP}# done\n`);
  assert.notEqual(x.calls[0].cwd, x.ws, "the provider never works in the workspace itself");
  const inv = x.c.ledger.invocation(r.invocationId);
  assert.deepEqual([inv.status, inv.taskId, inv.usage.input, inv.outputRevision !== inv.inputRevision], ["COMPLETED", "t1", 100, true]);
  assert.equal(x.p.snapshot(r.invocationId).effectivePromptHash, sha256(x.calls[0].prompt));
  assert.deepEqual(events(x, r.invocationId), ["invocation.started", "context.prepared", "prompt.prepared", "provider.started", "usage.updated", "artifact.changed", "invocation.completed"]);
  assert.equal(x.c.view(x.id).state, "RUNNING", "the executor moves no state");
  assert.ok(!existsSync(r.stagingPath ?? join(x.staging, x.id, "nothing")));
  x.c.delivered(x.id, x.rev());
  assert.equal(x.c.view(x.id).state, "TESTING");
});

await t("2. an answer of the wrong shape fails and applies nothing, and its usage is kept", async () => {
  const x = start();
  x.running();
  x.writes({ "app.py": "broken" }, { ...WORK, approved: true });
  const r = await x.call("developer", { taskId: "t1" });
  assert.deepEqual([r.status, r.code], ["FAILED", "INVALID_RESPONSE"]);
  assert.equal(read(x, "app.py"), APP);
  assert.equal(x.c.ledger.invocation(r.invocationId).usage.input, 100);
  assert.ok(existsSync(join(r.stagingPath, "work", "app.py")), "the partial work is kept apart");
});

await t("3. cut JSON is an invalid response, not a result", async () => {
  const x = start();
  x.plan();
  x.c.run(x.id);
  x.script = async function* () {
    yield reply('{"summary": "half');
  };
  const r = await x.call("developer", { taskId: "t1" });
  assert.deepEqual([r.status, r.code, r.output], ["FAILED", "INVALID_RESPONSE", null]);
});

await t("4. a provider that never answers times out, even if it ignores the signal", async () => {
  const x = start();
  x.running();
  x.script = async function* () {
    await new Promise(() => {});
  };
  const r = await x.call("developer", { taskId: "t1", timeoutMs: 40 });
  assert.deepEqual([r.status, r.code], ["FAILED", "TIMEOUT"]);
  assert.equal(x.c.ledger.invocation(r.invocationId).status, "FAILED");
});

await t("5. a cancelled invocation is never a success, whatever arrives afterwards", async () => {
  const x = start();
  x.running();
  const person = new AbortController();
  x.script = async function* (request) {
    put(request.cwd, "app.py", "changed");
    person.abort();
    yield reply(WORK);
  };
  const r = await x.call("developer", { taskId: "t1", signal: person.signal });
  assert.deepEqual([r.status, r.code], ["CANCELLED", "CANCELLED"]);
  assert.equal(read(x, "app.py"), APP);
  const hot = start();
  hot.running();
  hot.script = async function* () {
    for (const on of hot.watchers) on({ temperature: 90, level: "stop" });
    await new Promise(() => {});
  };
  assert.equal((await hot.call("developer", { taskId: "t1" })).code, "THERMAL");
  // That provider never confirmed it stopped, so nothing else is started over it.
  assert.equal((await hot.call("developer", { taskId: "t1" })).code, "STILL_RUNNING");
  const cold = start();
  cold.running();
  cold.level = "stop";
  assert.equal((await cold.call("developer", { taskId: "t1" })).code, "THERMAL");
  assert.equal(cold.calls.length, 0, "at the critical temperature nothing is called");
});

await t("6. a rate limit is recorded as one, with no fallback", async () => {
  const x = start();
  x.running();
  x.script = async function* () {
    yield event("execution.rate_limited", { detail: "usage limit", resetsAt: "2027-01-01T00:00:00Z" });
  };
  const r = await x.call("developer", { taskId: "t1" });
  assert.deepEqual([r.status, r.resetsAt, x.calls.length], ["RATE_LIMITED", "2027-01-01T00:00:00Z", 1]);
  assert.equal(events(x, r.invocationId).at(-1), "invocation.rate_limited");
  const gone = start();
  gone.running();
  gone.c.store.run("UPDATE ai_runs SET params_json = json_set(params_json, '$.provider', 'claude-code') WHERE id = ?", gone.id);
  assert.equal((await gone.call("developer", { taskId: "t1" })).code, "PROVIDER_UNAVAILABLE");
  assert.equal(gone.calls.length, 0);
});

await t("7. no invocation once the budget is spent", async () => {
  const x = start({ budget: { maxInvocations: 1, maxCorrections: 0, maxMinutes: 10, maxTokens: 1000 } });
  x.running();
  assert.equal((await x.call("developer", { taskId: "t1" })).status, "COMPLETED");
  const r = await x.call("developer", { taskId: "t2" });
  assert.deepEqual([r.status, r.code, x.calls.length], ["REFUSED", "BUDGET", 1]);
  const tokens = start({ budget: { maxInvocations: 9, maxCorrections: 9, maxMinutes: 10, maxTokens: 50 } });
  tokens.running();
  await tokens.call("developer", { taskId: "t1" });
  assert.match((await tokens.call("developer", { taskId: "t2" })).detail, /observed tokens/);
  const time = start({ budget: { maxInvocations: 9, maxCorrections: 9, maxMinutes: 1, maxTokens: 1000 } });
  time.running();
  time.clock.now += 61_000;
  assert.match((await time.call("developer", { taskId: "t1" })).detail, /minutes/);
});

await t("8. without permission the provider is not called", async () => {
  const x = start({ grant: false });
  x.running();
  assert.equal((await x.call("developer", { taskId: "t1" })).code, "PERMISSION");
  x.grant("mate-developer", "filesystem.read");
  assert.match((await x.call("developer", { taskId: "t1" })).detail, /filesystem.write/);
  assert.equal(x.calls.length, 0);
});

await t("9. changes outside the task are refused whole", async () => {
  const x = start();
  x.running();
  x.writes({ "app.py": `${APP}# ok\n`, "other.py": "x = 2\n", "sneaky/.env": "A=1" });
  const r = await x.call("developer", { taskId: "t1" });
  assert.deepEqual([r.status, r.code, r.violations.sort()], ["FAILED", "OUT_OF_SCOPE", ["other.py", "sneaky/.env"]]);
  assert.deepEqual([read(x, "app.py"), read(x, "other.py")], [APP, "x = 1\n"]);
  const link = start();
  link.running();
  link.script = async function* (request) {
    rmSync(join(request.cwd, "app.py"));
    symlinkSync("/etc/hostname", join(request.cwd, "app.py"));
    yield reply(WORK);
  };
  assert.equal((await link.call("developer", { taskId: "t1" })).code, "OUT_OF_SCOPE");
  assert.equal(read(link, "app.py"), APP);
});

await t("10. a reviewer that edits files approves nothing", async () => {
  const x = start();
  x.reviewing();
  x.writes({ "app.py": "# fixed it myself\n" }, ANSWERS.reviewer);
  const r = await x.call("reviewer");
  assert.deepEqual([r.status, r.code], ["FAILED", "READ_ONLY_VIOLATION"]);
  assert.equal(read(x, "app.py"), APP);
  assert.equal(rowCount(x, "SELECT COUNT(*) AS n FROM ai_review_results"), 0);
  x.script = null;
  assert.equal((await x.call("reviewer")).status, "COMPLETED");
  assert.equal(x.c.reviewed(x.id), "QA");
  assert.equal((await x.call("qa")).status, "COMPLETED");
  assert.equal(x.calls.at(-1).tools.includes("Write"), false);
});

await t("11. an interruption before saving leaves an unknown result that is not repeated", async () => {
  const x = start();
  x.running();
  x.writes({ "app.py": `${APP}# done\n` });
  // The process "dies" right after the files are back: nothing else can be written.
  x.executor.onApply = () => x.c.store.close();
  await assert.rejects(x.call("developer", { taskId: "t1", requestId: "the-one" }));
  const y = start({ dbPath: join(tmp, `spare${++n}.sqlite`) });
  const c = new ExecutionController(new Store(x.dbPath), () => x.clock.now);
  const executor = new AgentExecutor({ controller: c, providers: { fake: y.fake }, permissions: new PermissionManager(c.store), capabilities: CAPABILITIES, thermal: x.thermal, stagingRoot: x.staging });
  assert.equal(executor.recover().unknown.length, 1);
  assert.deepEqual([c.view(x.id).state, c.ledger.invocations(x.id)[0].status], ["PAUSED", "UNKNOWN"]);
  const again = await executor.invoke({ executionId: x.id, role: "developer", taskId: "t1", requestId: "the-one" });
  assert.deepEqual([again.status, again.reused, y.calls.length], ["UNKNOWN", true, 0]);
  assert.deepEqual(c.resume(x.id, snapshot(x.ws, null)), { state: "TESTING", changed: true, reconciled: 1 });
});

await t("12. the person's instruction is in the prompt the architect receives, and the old decision stays", async () => {
  const x = start();
  x.c.startPlanning(x.id, x.rev());
  const architect = AGENTS.find((a) => a.role === "architect");
  x.executor = new AgentExecutor({ controller: x.c, providers: { fake: x.fake }, permissions: x.permissions, capabilities: CAPABILITIES, thermal: x.thermal, stagingRoot: x.staging, agents: [{ ...architect, enabled: true }] });
  x.script = async function* () {
    yield reply({ summary: "s", decisions: [{ category: "DATABASE", title: "Storage", decision: "Use MongoDB", rationale: "Documents." }] });
  };
  const first = await x.call("architect");
  assert.equal(first.decisionIds.length, 1, first.detail);
  const decisions = new TechnicalDecisions(x.c.store);
  decisions.autoApprove(x.id, first.decisionIds[0]);
  x.c.pause(x.id, "user");
  new HumanControl(x.c).intervene({ executionId: x.id, action: "REPLAN", instructions: "Utilizar PostgreSQL.", createdBy: "maxi" });
  x.c.resume(x.id, x.rev());
  assert.ok(!x.calls[0].prompt.includes("PostgreSQL"));
  x.script = async function* () {
    yield reply({ summary: "s" });
  };
  const second = await x.call("architect");
  assert.match(x.calls[1].prompt, /Instructions of the person:\n- \[REPLAN, REMAINING_EXECUTION\] Utilizar PostgreSQL\./);
  assert.equal(x.p.snapshot(second.invocationId).interventionIds.length, 1);
  assert.deepEqual(decisions.list(x.id).map((d) => d.decision), ["Use MongoDB"]);
});

await t("13 and 14. a new agent version and a different prompt are told apart", async () => {
  const x = start();
  x.running();
  const developer = AGENTS.find((a) => a.id === "mate-developer");
  const make = (agent) => new AgentExecutor({ controller: x.c, providers: { fake: x.fake }, permissions: x.permissions, capabilities: CAPABILITIES, thermal: x.thermal, stagingRoot: x.staging, agents: [agent] });
  const one = x.p.snapshot((await x.call("developer", { taskId: "t1" })).invocationId);
  put(x.ws, "app.py", `${APP}# changed by hand\n`);
  assert.equal((await x.call("developer", { taskId: "t1" })).code, "REVISION_CHANGED");
  x.c.pause(x.id, "user");
  x.c.resume(x.id, x.rev());
  x.c.tested(x.id, true);
  const two = x.p.snapshot((await x.call("developer", { taskId: "t1" })).invocationId);
  assert.notEqual(two.effectivePromptHash, one.effectivePromptHash);
  assert.equal(two.agentDefinitionHash, one.agentDefinitionHash);
  x.executor = make({ ...developer, systemPrompt: `${developer.systemPrompt}\nBe brief.` });
  const three = x.p.snapshot((await x.call("developer", { taskId: "t1" })).invocationId);
  assert.deepEqual([three.agentVersion, three.effectivePromptHash === two.effectivePromptHash], [2, false]);
});

await t("15. what looks like a secret is not stored, in any table", async () => {
  const secret = "sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789ABCDEF";
  const x = start({ prompt: `connect with ${secret}`, provider: { external: true } });
  x.running();
  x.writes({ "app.py": `${APP}# k\n` }, { ...WORK, summary: `used ${secret}` });
  const r = await x.call("developer", { taskId: "t1" });
  assert.equal(r.status, "COMPLETED", r.detail);
  assert.ok(x.calls[0].prompt.includes(secret), "what the person wrote is what the provider gets");
  for (const table of ["ai_runs", "ai_blobs", "ai_invocations", "ai_invocation_results", "ai_run_events", "ai_invocation_snapshots"]) {
    const text = x.c.store.db.prepare(`SELECT * FROM ${table}`).all().map((row) => Object.values(row).map((v) => (v instanceof Uint8Array ? Buffer.from(v).toString() : String(v))).join(" ")).join("\n");
    assert.ok(!text.includes(secret), table);
  }
  const hidden = start({ provider: { external: true }, files: { "keys.py": `API_KEY = "${secret}"\n` } });
  hidden.running();
  let seen;
  hidden.script = async function* (request) {
    seen = existsSync(join(request.cwd, "keys.py"));
    put(request.cwd, "keys.py", "gone");
    yield reply(WORK);
  };
  const blocked = await hidden.call("developer", { taskId: "t1" });
  assert.deepEqual([seen, blocked.code, read(hidden, "keys.py").includes(secret)], [false, "OUT_OF_SCOPE", true]);
});

await t("15b. HASH_ONLY and DISABLED keep no prompt and no response anywhere", async () => {
  for (const mode of ["HASH_ONLY", "DISABLED"]) {
    const x = start({ workspaceId: mode });
    x.running();
    new Retention(x.c.store).set(mode, { mode, maxAgeDays: null });
    x.writes({ "app.py": `${APP}# m\n` }, { ...WORK, summary: "ZEBRA-RESPONSE" });
    x.c.pause(x.id, "user");
    x.c.resume(x.id, x.rev());
    const r = await x.call("developer", { taskId: "t1" });
    assert.equal(r.status, "COMPLETED", r.detail);
    const snap = x.p.snapshot(r.invocationId);
    assert.equal(snap.retention, mode);
    assert.equal(snap.effectivePromptHash, mode === "HASH_ONLY" ? sha256(x.calls[0].prompt) : null);
    const stored = x.c.store.db.prepare("SELECT data FROM ai_blobs").all().map((b) => Buffer.from(b.data).toString()).join("\n");
    assert.ok(!stored.includes("Current task t1") && !stored.includes("ZEBRA"), mode);
    assert.ok(!databaseText(x).includes("ZEBRA-RESPONSE"), mode);
    const provider = start({ workspaceId: mode });
    provider.running();
    new Retention(provider.c.store).set(mode, { mode, maxAgeDays: null });
    provider.script = async function* () {
      yield event("execution.failed", { detail: "rejected: ZEBRA-ECHO of your prompt" });
    };
    await provider.call("developer", { taskId: "t1" });
    assert.ok(!databaseText(provider).includes("ZEBRA-ECHO"), mode);
  }
});

await t("16. deleting an execution keeps what another one shares, and removes the rest", async () => {
  const x = start();
  x.running();
  const first = await x.call("developer", { taskId: "t1" });
  const shared = x.p.snapshot(first.invocationId);
  const cp = new HumanControl(x.c).checkpoint(x.id, x.rev());
  const child = new HumanControl(x.c).fork({ executionId: x.id, checkpointId: cp.id, name: "alt", reason: "try", createdBy: "maxi", workspaceId: "w2", workspacePath: folder() });
  const other = start({ dbPath: x.dbPath, ws: folder({ "app.py": APP }), workspaceId: "w3", prompt: "ONLY-IN-THE-DELETED-ONE" });
  other.running();
  const second = await other.call("developer", { taskId: "t1" });
  const mine = x.p.snapshot(second.invocationId);
  const retention = new Retention(x.c.store);
  assert.throws(() => retention.deleteExecution(x.id), /branch/);
  assert.ok(databaseText(x).includes("ONLY-IN-THE-DELETED-ONE"));
  retention.deleteExecution(other.id, other.staging);
  assert.ok(!databaseText(x).includes("ONLY-IN-THE-DELETED-ONE"), "gone from the file, not only from the tables");
  assert.equal(x.p.content(mine.effectivePromptHash), null);
  assert.ok(x.p.content(shared.systemPromptHash).length > 0, "the system prompt both used is still there");
  assert.ok(x.p.content(shared.effectivePromptHash));
  retention.deleteExecution(child.executionId);
  retention.deleteExecution(x.id);
  assert.equal(rowCount(x, "SELECT COUNT(*) AS n FROM ai_invocation_snapshots"), 0);
  assert.deepEqual(x.c.store.db.prepare("PRAGMA foreign_key_check").all(), []);
});

await t("16b. retention removes old prompt text and keeps hashes and history", async () => {
  const x = start();
  x.running();
  const r = await x.call("developer", { taskId: "t1" });
  const snap = x.p.snapshot(r.invocationId);
  const retention = new Retention(x.c.store);
  assert.equal(retention.expire("w1"), 0);
  retention.set("w1", { mode: "FULL_REDACTED", maxAgeDays: 30 });
  assert.equal(retention.expire("w1"), 0);
  assert.ok(retention.expire("w1", new Date(Date.now() + 31 * 86_400_000)) > 0);
  assert.equal(x.p.content(snap.effectivePromptHash), "[content removed by retention]");
  assert.equal(x.p.snapshot(r.invocationId).effectivePromptHash, snap.effectivePromptHash);
  assert.ok(x.p.content(snap.agentDefinitionHash).includes("mate-developer"));
  assert.throws(() => x.c.store.run("UPDATE ai_contents SET bytes = 0"), /immutable/);
});

await t("17. the same request id calls the provider once", async () => {
  const x = start();
  x.running();
  let release;
  x.script = async function* () {
    await new Promise((done) => (release = done));
    yield reply(WORK);
  };
  const one = x.call("developer", { taskId: "t1", requestId: "same" });
  while (!release) await new Promise((done) => setTimeout(done, 5));
  assert.equal((await x.call("developer", { taskId: "t1", requestId: "same" })).code, "DUPLICATE");
  assert.equal((await x.call("developer", { taskId: "t2", requestId: "another" })).code, "BUSY");
  release();
  const first = await one;
  const again = await x.call("developer", { taskId: "t1", requestId: "same" });
  assert.deepEqual([again.status, again.reused, again.invocationId, x.calls.length], ["COMPLETED", true, first.invocationId, 1]);
  assert.equal((await x.call("developer", { taskId: "t2", requestId: "same" })).code, "DUPLICATE");
  assert.throws(() => x.c.ledger.begin({ executionId: x.id, agentId: "a", role: "developer", provider: "fake", model: "m", inputRevision: x.c.view(x.id).head, requestKey: "same" }), /UNIQUE/);
});

await t("18. a provider without what the role needs is not used", async () => {
  const x = start({ provider: { capabilities: { structuredOutput: false, nativeFileTools: true } } });
  x.running();
  assert.equal((await x.call("developer", { taskId: "t1" })).code, "CAPABILITY");
  assert.equal(x.calls.length, 0);
});

await t("18b. a provider with no file tools gets the files and answers with them", async () => {
  const x = start({ provider: { capabilities: { structuredOutput: true, nativeFileTools: false } } });
  x.running();
  x.script = async function* () {
    yield reply({ ...WORK, files: [{ path: "app.py", content: `${APP}# local\n` }] });
  };
  const r = await x.call("developer", { taskId: "t1" });
  assert.deepEqual([r.status, r.changedFiles], ["COMPLETED", ["app.py"]], r.detail);
  assert.match(x.calls[0].prompt, /File app\.py:/);
  assert.deepEqual(x.calls[0].tools, []);
  x.script = async function* () {
    yield reply({ ...WORK, files: [{ path: "../outside.py", content: "x" }] });
  };
  const escaped = await x.call("developer", { taskId: "t1" });
  assert.equal(escaped.status, "FAILED");
  assert.ok(!existsSync(join(x.staging, x.id, "outside.py")) && !existsSync(join(x.ws, "..", "outside.py")));
});

await t("19. if the result cannot be saved, it is unknown and never completed", async () => {
  const x = start();
  x.running();
  x.c.store.db.exec("CREATE TRIGGER fail_save BEFORE UPDATE ON ai_invocations WHEN NEW.status = 'COMPLETED' BEGIN SELECT RAISE(ABORT, 'disk full'); END;");
  x.writes({ "app.py": `${APP}# done\n` });
  const r = await x.call("developer", { taskId: "t1" });
  assert.deepEqual([r.status, r.code], ["UNKNOWN", "PERSISTENCE"]);
  assert.equal(x.c.ledger.invocation(r.invocationId).status, "UNKNOWN");
  assert.equal((await x.call("developer", { taskId: "t1" })).code, "UNKNOWN_PENDING");
  assert.equal(x.calls.length, 1);
});

await t("20. a half-applied change is undone, and one left by a crash is reconciled", async () => {
  const x = start();
  x.plan();
  x.c.run(x.id);
  x.c.pause(x.id, "user");
  x.c.resume(x.id, x.rev());
  const two = { ...PLAN, tasks: [{ ...PLAN.tasks[0], files: ["app.py", "README.md"] }] };
  x.c.store.run("UPDATE ai_plans SET plan_json = ? WHERE run_id = ?", JSON.stringify(two), x.id);
  x.writes({ "app.py": "new", "README.md": "new" });
  let applied = 0;
  x.executor.onApply = () => {
    if (++applied === 2) throw new Error("disk full");
  };
  const r = await x.call("developer", { taskId: "t1" });
  assert.deepEqual([r.status, read(x, "app.py"), read(x, "README.md")], ["FAILED", APP, "# app\n"]);
  // A crash between two files cannot undo anything: the next start has to notice.
  const call = x.c.ledger.begin({ executionId: x.id, agentId: "mate-developer", role: "developer", taskId: "t1", provider: "fake", model: "m", inputRevision: x.c.view(x.id).head });
  x.c.ledger.running(call);
  put(x.ws, "app.py", "half");
  x.executor.recover();
  assert.equal(x.c.ledger.invocation(call).status, "UNKNOWN");
  assert.deepEqual(x.c.resume(x.id, x.rev()), { state: "TESTING", changed: true, reconciled: 1 });
});

await t("a finding cannot widen what the debugger may write beyond the plan", async () => {
  const x = start();
  x.running();
  x.c.delivered(x.id, x.rev());
  const report = (file) => x.c.findings.report({ executionId: x.id, source: "review", severity: "high", message: `broken ${file}`, file, foundAtRevision: x.c.view(x.id).head }).id;
  const findingIds = [report("app.py"), report("other.py")];
  x.c.store.run("UPDATE ai_runs SET state = 'FIXING' WHERE id = ?", x.id);
  x.writes({ "other.py": "x = 2\n" });
  const bad = await x.call("debugger", { findingIds });
  assert.deepEqual([bad.code, bad.violations], ["OUT_OF_SCOPE", ["other.py"]]);
  x.writes({ "app.py": `${APP}# fixed\n` });
  assert.equal((await x.call("debugger", { findingIds })).status, "COMPLETED");
  assert.deepEqual(x.c.findings.list(x.id).map((f) => f.status), ["CORRECTED", "CORRECTED"]);
});

await t("review and result records stay readable when they quote something that looks like a password", async () => {
  const x = start();
  x.reviewing();
  const tricky = 'password = ", then more text';
  x.script = async function* () {
    yield reply({ verdicts: [{ criterion: "A", met: true, quote: tricky, file: "app.py" }], findings: [] });
  };
  const r = await x.call("reviewer", { requestId: "quoted" });
  assert.equal(r.status, "COMPLETED", r.detail);
  assert.equal(x.c.reviewed(x.id), "QA");
  assert.equal((await x.call("reviewer", { requestId: "quoted" })).output.verdicts[0].criterion, "A");
});

await t("a local model is cut at the pause temperature, an external one is not", async () => {
  for (const [external, code] of [[false, "THERMAL"], [true, null]]) {
    const x = start({ provider: { external } });
    x.running();
    x.script = async function* () {
      for (const on of x.watchers) on({ temperature: 87, level: "pause" });
      yield reply(WORK);
    };
    assert.equal((await x.call("developer", { taskId: "t1" })).code, code);
  }
});

// ---- context
await t("mandatory context is never cut: it fits whole or says why not", async () => {
  const x = start({ prompt: "requirement ".repeat(4000) });
  x.running();
  const r = await x.call("developer", { taskId: "t1", maxContextTokens: 500 });
  assert.deepEqual([r.status, r.code, r.invocationId], ["REFUSED", "CONTEXT_TOO_LARGE", null]);
  assert.ok(r.context.requiredTokens > 500 && r.context.sections.some((s) => s.name === "requirement"));
  const y = start();
  y.running();
  const { requiredTokens } = (await y.call("developer", { taskId: "t1", maxContextTokens: 1 })).context;
  const ok = await y.call("developer", { taskId: "t1", maxContextTokens: requiredTokens });
  assert.equal(ok.status, "COMPLETED", ok.detail);
  const sent = events(y, ok.invocationId).includes("context.prepared") && y.c.store.events(y.id).find((e) => e.type === "context.prepared").data.sections;
  assert.ok(sent.some((s) => !s.included && !s.mandatory && s.reason === "over the context limit"), JSON.stringify(sent));
  assert.ok(sent.every((s) => !s.mandatory || s.included));
});

await t("state and dependencies are checked before anything", async () => {
  const x = start();
  x.plan();
  assert.equal((await x.call("developer", { taskId: "t1" })).code, "INVALID_STATE");
  x.c.run(x.id);
  assert.equal((await x.call("developer", { taskId: "t2" })).code, "TASK_BLOCKED");
  assert.equal((await x.call("developer", { taskId: "t9" })).code, "UNKNOWN_TASK");
  await x.call("developer", { taskId: "t1" });
  assert.equal((await x.call("developer", { taskId: "t2" })).status, "COMPLETED");
});

// ---- providers
await t("the Ollama and Claude adapters speak the same contract, without running a model", async () => {
  const chats = [];
  const local = new OllamaExecutionProvider({
    version: async () => "0", listModels: async () => [], assertLocalModel: async (m) => { if (m !== "m1") throw new Error("not installed"); },
    chat: async (req) => (chats.push(req), { content: JSON.stringify({ ...WORK, files: [] }), doneReason: "stop", metrics: { inputTokens: 5, outputTokens: 2, totalMs: 1 } }),
  });
  const x = start();
  x.running();
  x.executor = new AgentExecutor({ controller: x.c, providers: { fake: ollamaExecutor(local) }, permissions: x.permissions, capabilities: CAPABILITIES, thermal: x.thermal, stagingRoot: x.staging });
  const r = await x.call("developer", { taskId: "t1" });
  assert.deepEqual([r.status, chats.length, x.c.ledger.invocation(r.invocationId).usage.input], ["COMPLETED", 1, 5], r.detail);
  let allowed = false;
  let launched = 0;
  const cli = {
    async assertLocalModel() { if (!allowed) throw Object.assign(new Error("usage credits are not confirmed off"), { code: "billing" }); },
    async *execute() { launched++; yield event("execution.message", { detail: "SECRET-PROGRESS" }); yield event("execution.usage", { quota: { utilization: 0.5, window: "5h" } }); yield reply(WORK); },
  };
  let consent = false;
  const y = start();
  y.running();
  y.executor = new AgentExecutor({ controller: y.c, providers: { fake: claudeExecutor(cli, { consent: () => consent }) }, permissions: y.permissions, capabilities: CAPABILITIES, thermal: y.thermal, stagingRoot: y.staging });
  assert.equal((await y.call("developer", { taskId: "t1" })).code, "CONSENT");
  consent = true;
  assert.equal((await y.call("developer", { taskId: "t1" })).code, "BILLING");
  assert.equal(launched, 0);
  allowed = true;
  const done = await y.call("developer", { taskId: "t1" });
  assert.equal(done.status, "COMPLETED", done.detail);
  assert.deepEqual(events(y, done.invocationId).filter((e) => e.startsWith("provider.") || e === "usage.updated"), ["provider.started", "provider.progress", "usage.updated", "usage.updated"]);
  assert.ok(!databaseText(y).includes("SECRET-PROGRESS"), "what a model says in passing is not logged");
});

// ---- validation contract
await t("what the requirement asks is read with its negations, in Spanish and English", () => {
  const needs = (text) => analyzeRequirement(text).needs;
  assert.deepEqual(needs("No hace falta E2E"), { E2E: "NOT_REQUIRED" });
  assert.deepEqual(needs("E2E is not required"), { E2E: "NOT_REQUIRED" });
  assert.deepEqual(needs("Es obligatorio realizar E2E"), { E2E: "REQUIRED" });
  assert.deepEqual(needs("No puede faltar el test E2E"), { E2E: "REQUIRED" });
  assert.deepEqual(needs("You must not skip end-to-end tests"), { E2E: "REQUIRED" });
  assert.deepEqual(needs("HTTP real es opcional"), { INTEGRATION_HTTP: "OPTIONAL" });
  assert.deepEqual(needs("Real HTTP is optional"), { INTEGRATION_HTTP: "OPTIONAL" });
  assert.deepEqual(needs("No utilizar sockets"), { INTEGRATION_HTTP: "NOT_REQUIRED" });
  assert.deepEqual(needs("Do not use sockets"), { INTEGRATION_HTTP: "NOT_REQUIRED" });
  assert.deepEqual(needs("Debe iniciar un servidor HTTP real"), { APPLICATION_START: "REQUIRED", INTEGRATION_HTTP: "REQUIRED" });
  assert.deepEqual(needs("It must start a real HTTP server"), { APPLICATION_START: "REQUIRED", INTEGRATION_HTTP: "REQUIRED" });
  assert.deepEqual(needs("No hace falta E2E, pero debe iniciar un servidor HTTP real").E2E, "NOT_REQUIRED");
  assert.deepEqual(needs("quizás E2E más adelante"), { E2E: "UNKNOWN" });
  for (const text of ["Es obligatorio realizar E2E. No hace falta E2E.", "No utilizar sockets. Debe iniciar un servidor HTTP real."]) assert.ok(analyzeRequirement(text).conflicts.length, text);
});

await t("the planner cannot lower what the requirement asks; the person can, and it is recorded", async () => {
  const resolved = (text, planner = {}, person = {}) => resolveContract(analyzeRequirement(text), planner, person);
  assert.equal(resolved("Es obligatorio realizar E2E", { E2E: "NOT_REQUIRED" }).levels.E2E.need, "REQUIRED");
  assert.ok(resolved("Es obligatorio realizar E2E", { E2E: "NOT_REQUIRED" }).conflicts.length);
  assert.ok(resolved("No utilizar sockets", { INTEGRATION_HTTP: "REQUIRED" }).conflicts.length);
  assert.ok(resolved("quizás E2E").conflicts.length);
  assert.equal(resolved("sumar", { UNIT: "REQUIRED" }).levels.UNIT.source, "planner");
  const x = start({ prompt: "Debe iniciar un servidor HTTP real" });
  x.c.startPlanning(x.id, x.rev());
  assert.equal(x.c.contract(x.id).smoke, "HTTP_LOOPBACK");
  assert.equal(x.c.acceptPlan(x.id, PLAN, CAPABILITIES), "BLOCKED");
  assert.match(x.c.view(x.id).reason, /APPLICATION_START is required/);
  assert.throws(() => x.c.correctValidation(x.id, { E2E: "NOT_REQUIRED" }, "agent:x", "r"), /person/);
  x.c.correctValidation(x.id, { APPLICATION_START: "NOT_REQUIRED", INTEGRATION_HTTP: "NOT_REQUIRED" }, "maxi", "the MVP does not start it");
  x.c.resume(x.id, x.rev());
  assert.equal(x.c.acceptPlan(x.id, PLAN, CAPABILITIES), "READY");
  assert.equal(x.c.contract(x.id).smoke, "IN_PROCESS");
});

await t("the planner's proposal is taken through the executor", async () => {
  const x = start();
  x.c.startPlanning(x.id, x.rev());
  x.script = async function* () {
    yield reply({ plan: PLAN, validation: { UNIT: "REQUIRED" } });
  };
  const r = await x.call("planner");
  assert.equal(r.status, "COMPLETED", r.detail);
  assert.deepEqual(x.c.validation(x.id).levels.UNIT, { need: "REQUIRED", source: "planner" });
  assert.equal(x.c.acceptPlan(x.id, r.output.plan, CAPABILITIES), "READY");
});

// ---- migrations
const oldDb = (version) => {
  const path = join(tmp, `v${version}-${++n}.sqlite`);
  const db = new DatabaseSync(path);
  db.exec("PRAGMA journal_mode = WAL;");
  for (const m of MIGRATIONS.slice(0, version)) db.exec(m);
  db.exec(`PRAGMA user_version = ${version}`);
  db.prepare("INSERT INTO ai_runs (id, workspace_id, workspace_path, prompt, model, params_json, status, created_at) VALUES ('old','w','/w','keep me','m','{}','completed','2026-01-01')").run();
  db.close();
  return path;
};
const version = (path) => {
  const db = new DatabaseSync(path, { readOnly: true });
  const v = [db.prepare("PRAGMA user_version").get().user_version, db.prepare("SELECT COUNT(*) AS n FROM ai_runs").get().n];
  db.close();
  return v;
};

await t("every earlier version migrates, keeping history and references", () => {
  for (let v = 1; v < SCHEMA_VERSION; v++) {
    const path = oldDb(v);
    const store = new Store(path);
    assert.equal(store.getRun("old").prompt, "keep me");
    assert.deepEqual(store.db.prepare("PRAGMA foreign_key_check").all(), []);
    assert.equal(store.db.prepare("PRAGMA integrity_check").get().integrity_check, "ok");
    store.close();
    assert.deepEqual(version(path), [SCHEMA_VERSION, 1]);
    assert.deepEqual(version(`${path}.pre-migration`), [v, 1]);
  }
});

await t("an interrupted migration changes nothing from that step on, and the original copy survives", () => {
  const path = oldDb(4);
  const good = MIGRATIONS[SCHEMA_VERSION - 1];
  MIGRATIONS[SCHEMA_VERSION - 1] = `${good}; INSERT INTO nowhere VALUES (1);`;
  try {
    assert.throws(() => new Store(path), /nowhere/);
  } finally {
    MIGRATIONS[SCHEMA_VERSION - 1] = good;
  }
  assert.deepEqual(version(path), [SCHEMA_VERSION - 1, 1]);
  const half = new DatabaseSync(path, { readOnly: true });
  assert.equal(half.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE name = 'ai_workflows'").get().n, 0);
  half.close();
  new Store(path).close();
  assert.deepEqual(version(path), [SCHEMA_VERSION, 1]);
  assert.deepEqual(version(`${path}.pre-migration-v4`), [4, 1]);
  assert.deepEqual(version(`${path}.pre-migration`), [SCHEMA_VERSION - 1, 1]);
});

await t("the backup can be put back and opened again", () => {
  const path = oldDb(4);
  new Store(path).close();
  for (const suffix of ["", "-wal", "-shm"]) rmSync(`${path}${suffix}`, { force: true });
  writeFileSync(path, readFileSync(`${path}.pre-migration`));
  assert.deepEqual(version(path), [4, 1]);
  const store = new Store(path);
  assert.equal(store.getRun("old").prompt, "keep me");
  store.close();
});

rmSync(tmp, { recursive: true, force: true });
console.log(`\n${count} executor tests passed`);
