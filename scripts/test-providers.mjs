// Milestone 0.5: providers. Claude Code is a FAKE CLI (scripts/fixtures/fake-claude.mjs) and Ollama a fake object: no
// inference, no network. The engine, the permissions, the files and the sandbox are real.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { ClaudeBillingPolicy } from "../src/billing/claudeBillingPolicy.ts";
import { Engine } from "../src/autonomous/engine.ts";
import { ProviderError } from "../src/autonomous/ollama.ts";
import { ClaudeCodeProvider, claudeArgs } from "../src/autonomous/providers/claude-cli.ts";
import { defaultAIConfig, sanitizeAIConfig } from "../src/autonomous/providers/config.ts";
import { ConsentStore } from "../src/autonomous/providers/consent.ts";
import { OllamaExecutionProvider } from "../src/autonomous/providers/ollama-execution.ts";
import { StreamJsonParser } from "../src/autonomous/providers/stream-json.ts";
import { LinuxSandbox } from "../src/autonomous/sandbox.ts";
import { Store } from "../src/autonomous/store.ts";
import { createProject } from "../src/project/initializer.ts";
import { ProjectRegistry } from "../src/project/registry.ts";

const sandbox = new LinuxSandbox();
if (!(await sandbox.probe()).ok) {
  console.log("SKIP provider tests: they need the Linux sandbox");
  process.exit(0);
}

const FAKE = fileURLToPath(new URL("./fixtures/fake-claude.mjs", import.meta.url));
const tmp = mkdtempSync(join(tmpdir(), "mate-providers-"));
for (const k of Object.keys(process.env)) if (/^(ANTHROPIC_|CLAUDE_CODE_|CLAUDE_CONFIG|AWS_BEARER)/.test(k)) delete process.env[k];
let n = 0;
let dirs = 0;
const folder = () => {
  const d = join(tmp, `d${++dirs}`);
  mkdirSync(d);
  return d;
};
const test = async (name, fn) => {
  for (const k of ["FAKE_CLAUDE", "FAKE_CLAUDE_LOG", "FAKE_CLAUDE_FILES", "FAKE_CLAUDE_ANSWERS", "FAKE_CLAUDE_AUTH"]) delete process.env[k];
  await confirmBilling();
  await fn();
  console.log(`ok  ${name}`);
  n++;
};

const good = "def add(a, b):\n    return a + b\n";
const bad = "def add(a, b):\n    return a - b\n";
const plan = { projectName: "p", summary: "s", tasks: [{ id: "task-001", title: "Add", description: "add two numbers", dependsOn: [], acceptanceCriteria: ["add returns the sum"], expectedFiles: ["calc.py"] }] };
const cases = { c1: { call: "add(2, 3)", expected: "5", raises: "" } };
const approve = { approved: true, requirements: [], correctiveTasks: [] };
const script = (code = good) => {
  process.env.FAKE_CLAUDE_FILES = JSON.stringify({ "calc.py": code });
  process.env.FAKE_CLAUDE_ANSWERS = JSON.stringify({ "Mate Planner": plan, "Mate QA": cases, "Mate Reviewer": approve, "Mate Debugger": { cause: "c", instructions: "i", check: "k", rootCauseFile: "calc.py" }, "Mate Validator": { classification: "IMPLEMENTATION_ERROR", confidence: 1, evidence: "e", expected: "5" } });
  const log = join(folder(), "cli.log");
  process.env.FAKE_CLAUDE_LOG = log;
  return () => (existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").map((l) => JSON.parse(l)) : []);
};

// A confirmed subscription, with nothing of the real user's configuration.
const billing = new ClaudeBillingPolicy({ file: join(tmp, "billing.json"), home: join(tmp, "home"), managedSettings: join(tmp, "none.json") });
const confirmBilling = async () => billing.confirm((await billing.inspect({ executable: FAKE, env: process.env, cwd: tmp })).fingerprint);
const claude = () => new ClaudeCodeProvider({ executable: FAKE, billing });
function ollama(overrides = {}) {
  const asked = [];
  return {
    asked,
    version: async () => "fake",
    listModels: async () => [{ name: "m", remote: false }],
    assertLocalModel: async () => {},
    chat: async ({ messages, format }) => {
      asked.push(/You are (Mate \w+)/.exec(messages[0].content)?.[1]);
      const p = format?.properties ?? {};
      const content = JSON.stringify(p.projectName ? plan : p.c1 ? cases : approve);
      return { content, doneReason: "stop", metrics: { inputTokens: 10, outputTokens: 5, promptEvalMs: 1, evalMs: 1, loadMs: null, totalMs: 2, ttftMs: 1 } };
    },
    ...overrides,
  };
}

async function run({ provider = ollama(), cli = claude(), request = {}, choice = "allow_run", authorized = () => true, limits } = {}) {
  const data = folder();
  const events = [];
  const engine = new Engine({
    store: new Store(join(data, "ai.sqlite")), provider, providers: { "claude-code": cli }, authorized, sandbox, dataDir: data, limits, home: join(tmp, "home"),
    onEvent: (e) => {
      events.push(e);
      if (e.type === "permission.requested") setImmediate(() => engine.decide(e.data.requestId, typeof choice === "function" ? choice(e) : choice));
    },
  });
  const ws = folder();
  const started = engine.start({ prompt: "add numbers", workspace: ws, model: "default", provider: "claude-code", ...request });
  if (!started.ok) return { started, events, ws, engine };
  await engine.wait();
  const detail = engine.detail(started.runId);
  return { started, events, ws, engine, ...detail, of: (type) => events.filter((e) => e.type === type), why: () => `${detail.run.status} ${detail.run.reason} ${detail.run.summary?.detail}` };
}

const request = (more = {}) => ({ runId: "r", taskId: null, agentId: "mate-planner", attemptId: null, cwd: tmp, system: "s", prompt: "p", model: "default", tools: [], maxTurns: 3, ...more });
const collect = async (events) => {
  const out = [];
  for await (const e of events) out.push(e);
  return out;
};

await test("1-3 detection: installed, missing, signed out, incompatible; no personal data kept", async () => {
  const ok = await claude().detect();
  assert.deepEqual([ok.state, ok.version, ok.authentication], ["AVAILABLE", "2.1.999", { authenticated: true, method: "claude.ai" }]);
  assert.ok(!JSON.stringify(ok).includes("example.com"));
  assert.equal((await new ClaudeCodeProvider({ executable: join(tmp, "nothing") }).detect()).state, "CONFIGURATION_ERROR");
  const none = new ClaudeCodeProvider();
  none.locate = () => null;
  assert.equal((await none.detect()).state, "NOT_INSTALLED");
  process.env.FAKE_CLAUDE = "logged-out";
  assert.equal((await claude().detect()).state, "AUTHENTICATION_REQUIRED");
  process.env.FAKE_CLAUDE = "old";
  assert.equal((await claude().detect()).state, "INCOMPATIBLE_VERSION");
});

await test("4-5 Ollama available and unavailable", async () => {
  assert.equal((await new OllamaExecutionProvider(ollama()).detect()).state, "AVAILABLE");
  const down = ollama({ version: async () => Promise.reject(new ProviderError("unavailable", "Ollama is not reachable.")) });
  assert.equal((await new OllamaExecutionProvider(down).detect()).state, "UNAVAILABLE");
  const events = await collect(new OllamaExecutionProvider(ollama()).execute(request({ model: "m" }), new AbortController().signal));
  assert.deepEqual(events.map((e) => e.type), ["execution.started", "execution.usage", "execution.completed"]);
});

await test("6-8, 25 project settings: saved, changed, sanitized and optional", async () => {
  const base = { name: "p1", description: "", parent: folder(), template: "python-cli", git: false, branch: "main", agents: [], model: null, numCtx: 4096, profile: "standard", instructions: false, conventions: false, includeAgents: false };
  const made = createProject({ ...base, ai: defaultAIConfig("claude-code", "default", "python") }, [], join(tmp, "home"));
  assert.equal(made.ok, true, made.error);
  assert.equal(made.record.ai.defaultProvider, "claude-code");
  assert.equal(made.record.ai.allowProviderFallback, false);
  const written = readFileSync(join(made.destination, ".mateide", "project.json"), "utf8");
  assert.ok(!/token|secret|authoriz|permission/i.test(written), "no secrets or grants in the project");
  const registry = new ProjectRegistry(join(folder(), "projects.json"));
  registry.save(made.record);
  registry.save({ ...made.record, ai: defaultAIConfig("ollama", "qwen2.5-coder:7b") });
  assert.equal(registry.get(made.record.path).ai.defaultProvider, "ollama");
  assert.equal(sanitizeAIConfig({ defaultProvider: "anthropic-api", defaultModel: "x" }), null);
  assert.equal(sanitizeAIConfig({ defaultProvider: "ollama", defaultModel: "m", agents: { "mate-qa": { provider: "evil", model: "m" } }, allowProviderFallback: true }).allowProviderFallback, false);
  const old = createProject({ ...base, name: "p2" }, [], join(tmp, "home"));
  assert.equal(old.record.ai, undefined);
  const consent = new ConsentStore(join(folder(), "consent.json"));
  assert.equal(consent.has("claude-code", made.destination), false, "a project's own settings authorize nothing");
  consent.grant("claude-code", made.destination);
  assert.equal(consent.has("claude-code", made.destination), true);
  consent.revoke("claude-code", made.destination);
  assert.equal(consent.has("claude-code", made.destination), false);
});

await test("11 stream-json: partial chunks, several events per chunk, unknown and broken lines, no private reasoning", async () => {
  const lines = [
    { type: "system", subtype: "init", model: "x", session_id: "s1" },
    { type: "something_new" },
    { type: "assistant", message: { content: [{ type: "thinking", thinking: "SECRET" }, { type: "tool_use", id: "a", name: "Read", input: { file_path: "f.py" } }] } },
    { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "a", is_error: false }] } },
    { type: "result", subtype: "success", is_error: false, result: "ok", usage: { input_tokens: 3, output_tokens: 4 } },
  ].map((l) => JSON.stringify(l)).join("\n");
  const text = `${lines.replace("\n", "\nnot json\n")}`;
  const parser = new StreamJsonParser();
  const out = [];
  for (let i = 0; i < text.length; i += 7) out.push(...parser.push(text.slice(i, i + 7)));
  out.push(...parser.end());
  assert.deepEqual(out.map((s) => s.kind), ["init", "tool_requested", "tool_completed", "result"]);
  assert.equal(parser.invalidLines, 1);
  assert.ok(!JSON.stringify(out).includes("SECRET"));
  assert.deepEqual([out.at(-1).result.usage.inputTokens, out.at(-1).result.usage.toolCalls], [3, 1]);
});

await test("12-15 crash, cancellation, timeout and usage limit end the execution honestly", async () => {
  const last = async (mode, signal = new AbortController().signal) => {
    process.env.FAKE_CLAUDE = mode;
    return (await collect(claude().execute(request(), signal))).at(-1);
  };
  const crash = await last("crash");
  assert.equal(crash.type, "execution.failed");
  assert.match(crash.payload.detail, /boom/);
  const cancel = new AbortController();
  setTimeout(() => cancel.abort(), 200);
  assert.equal((await last("hang", cancel.signal)).type, "execution.cancelled");
  assert.equal((await last("hang", AbortSignal.timeout(200))).type, "execution.cancelled");
  assert.equal((await last("rate-limit")).type, "execution.rate_limited");
  process.env.FAKE_CLAUDE = "rate-limit";
  const limited = await run();
  assert.deepEqual([limited.run.status, limited.run.reason], ["paused_usage_limit", "rate_limited"], limited.why());
});

await test("plan quota: pause with a checkpoint, no other provider, resume after renewal", async () => {
  script();
  process.env.FAKE_CLAUDE = "rate-limit";
  const local = ollama();
  const paused = await run({ provider: local });
  assert.equal(paused.run.status, "paused_usage_limit", paused.why());
  assert.equal(paused.run.endedAt, null, "not finished");
  assert.equal(local.asked.length, 0, "no fallback");
  const [event] = paused.of("run.paused_usage_limit");
  assert.equal(event.data.lastAgent, "mate-planner");
  assert.match(event.data.detail, /Resets at 2027-/);
  delete process.env.FAKE_CLAUDE;
  // A resume the billing policy refuses leaves the run waiting, not finished.
  billing.revoke();
  assert.ok(paused.engine.resume(paused.started.runId).ok);
  await paused.engine.wait();
  assert.equal(paused.engine.detail(paused.started.runId).run.status, "paused_usage_limit");
  await confirmBilling();
  assert.ok(paused.engine.resume(paused.started.runId).ok);
  await paused.engine.wait();
  const after = paused.engine.detail(paused.started.runId);
  assert.equal(after.run.status, "completed", `${after.run.reason} ${after.run.summary?.detail}`);
});

await test("billing: nothing runs unconfirmed, and usage credits or an API key reported mid-run stop it", async () => {
  script();
  billing.revoke();
  const unconfirmed = await run();
  assert.deepEqual([unconfirmed.run.status, unconfirmed.run.reason], ["blocked", "billing_blocked"], unconfirmed.why());
  for (const mode of ["overage", "api-key-init"]) {
    await confirmBilling();
    process.env.FAKE_CLAUDE = mode;
    const end = (await collect(claude().execute(request(), AbortSignal.timeout(20_000)))).at(-1);
    assert.equal(end.payload.code, "billing", mode);
    assert.equal((await claude().execute(request(), new AbortController().signal)[Symbol.asyncIterator]().next()).value.payload.code, "billing", "the confirmation was dropped");
  }
});

await test("arguments: confined, no permission bypass, no shell, prompt off the command line", async () => {
  const args = claudeArgs(request({ tools: ["Read", "Write"], prompt: "PROMPT; rm -rf /" }));
  for (const flag of ["--restricted", "--safe-mode", "--strict-mcp-config", "--no-session-persistence"]) assert.ok(args.includes(flag), flag);
  assert.equal(args[args.indexOf("--permission-mode") + 1], "dontAsk");
  assert.ok(!args.join(" ").includes("skip-permissions") && !args.join(" ").includes("PROMPT"));
  assert.ok(!args.includes("--resume") && !args.includes("--continue"));
});

await test("17-21, 23 full loop on the fake CLI: separate sessions, staged files, tokens, independent validation", async () => {
  const calls = script();
  const d = await run();
  assert.equal(d.run.status, "completed", d.why());
  assert.equal(d.run.provider, "claude-code");
  assert.equal(d.tokenBudget, 600_000, "the screen shows the budget the run really has");
  assert.equal(readFileSync(join(d.ws, "calc.py"), "utf8"), good);
  assert.ok(!existsSync(join(d.ws, "extra")), "a file that was not assigned never reaches the project");
  assert.ok(d.of("execution.permission_required").some((e) => e.data.target === "extra/not-assigned.txt"));
  assert.ok(d.of("execution.file_changed").some((e) => e.data.target === "calc.py"));
  assert.ok(d.of("tool.completed").some((e) => e.data.tool === "write_file"), "written by MateIDE's own tool");
  const made = calls();
  assert.equal(made.length, 4, "planner, developer, QA and reviewer, one process each");
  assert.equal(new Set(made.map((c) => c.session)).size, 4);
  const tools = made.map((c) => c.args[c.args.indexOf("--tools") + 1]);
  assert.deepEqual(tools, ["", "Read,Glob,Grep,Edit,Write", "", ""], "only the developer gets file tools, and no shell");
  assert.ok(made.every((c) => c.cwd !== d.ws && !existsSync(c.cwd)), "never in the project itself; the copies are removed");
  assert.equal(d.usage.total.inputTokens, 400, "taken once, from each result");
  assert.equal(d.usage.total.cacheReadTokens, 2000);
  assert.ok(Math.abs(d.usage.total.reportedCostUsd - 0.04) < 1e-9);
  assert.ok(!JSON.stringify(d.events).includes("private"));

  script(bad);
  const wrong = await run({ limits: { maxCorrections: 2, maxStalledCorrections: 2 } });
  assert.notEqual(wrong.run.status, "completed", "the provider saying done is not success");
});

await test("9-10 an agent with its own provider uses it; the rest inherit", async () => {
  const calls = script();
  const local = ollama();
  const d = await run({ provider: local, request: { overrides: { "mate-qa": { provider: "ollama", model: "m" } } } });
  assert.equal(d.run.status, "completed", d.why());
  assert.deepEqual(local.asked, ["Mate QA"]);
  assert.equal(calls().length, 3);
  assert.equal(d.usage.byAgent["mate-qa"].totalTokens, 15);
});

await test("16, 22 without authorization or permission nothing happens, and there is no fallback", async () => {
  const calls = script();
  const refused = await run({ authorized: () => false });
  assert.equal(refused.started.ok, false);
  assert.match(refused.started.error, /not authorized/);
  assert.equal(calls().length, 0);
  process.env.FAKE_CLAUDE = "logged-out";
  const local = ollama();
  const out = await run({ provider: local });
  assert.deepEqual([out.run.status, out.run.reason], ["blocked", "model_unavailable"], out.why());
  assert.equal(local.asked.length, 0, "it never moved to another provider");
  const external = script();
  const down = ollama({ assertLocalModel: async () => Promise.reject(new ProviderError("unavailable", "down")) });
  const unreachable = await run({ provider: down, request: { provider: "ollama", model: "m" } });
  assert.equal(unreachable.run.status, "blocked");
  assert.equal(external().length, 0, "a local failure never goes to an external service");
  script();
  const denied = await run({ choice: "deny_once" });
  assert.notEqual(denied.run.status, "completed");
  assert.ok(!existsSync(join(denied.ws, "calc.py")));
});

await test("24 after a provider failure the next run works", async () => {
  script();
  process.env.FAKE_CLAUDE = "crash";
  const failed = await run();
  assert.notEqual(failed.run.status, "completed");
  assert.match(failed.run.summary.detail, /boom/);
  delete process.env.FAKE_CLAUDE;
  assert.equal((await run()).run.status, "completed");
});

rmSync(tmp, { recursive: true, force: true });
console.log(`\n${n} tests passed`);
process.exit(0);
