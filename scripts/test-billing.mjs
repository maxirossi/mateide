// The subscription-only policy, the managed-command gate and the native-terminal installer and hook. Fake CLI, no inference.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { BillingError, ClaudeBillingPolicy, credentialVariables } from "../src/billing/claudeBillingPolicy.ts";
import { isManagedClaudeCommand, refusalCommand } from "../src/billing/claudeGate.ts";
import { installNative, nativeState } from "../src/claudeNative/project.ts";

const FAKE = fileURLToPath(new URL("./fixtures/fake-claude.mjs", import.meta.url));
const ROOT = fileURLToPath(new URL("..", import.meta.url));
const tmp = mkdtempSync(join(tmpdir(), "mate-billing-"));
let n = 0;
let dirs = 0;
const folder = () => {
  const d = join(tmp, `d${++dirs}`);
  mkdirSync(d);
  return d;
};
const test = async (name, fn) => {
  await fn();
  console.log(`ok  ${name}`);
  n++;
};

const setup = () => {
  const dir = folder();
  const home = join(dir, "home");
  const cwd = join(dir, "project");
  mkdirSync(join(home, ".claude"), { recursive: true });
  mkdirSync(join(cwd, ".claude"), { recursive: true });
  const policy = new ClaudeBillingPolicy({ file: join(dir, "billing.json"), home, managedSettings: join(dir, "managed.json") });
  const env = { PATH: process.env.PATH };
  const inspect = (more = {}, executable = FAKE) => policy.inspect({ executable, env: { ...env, ...more }, cwd });
  const confirm = async () => policy.confirm((await inspect()).fingerprint);
  return { dir, home, cwd, policy, inspect, confirm, env };
};
const codes = (r) => r.blocks.map((b) => b.code);
const auth = (value) => ({ FAKE_CLAUDE_AUTH: JSON.stringify(value) });

await test("a Max account is allowed only after the person confirms; nothing personal is kept", async () => {
  const s = setup();
  const before = await s.inspect();
  assert.deepEqual([before.allowed, before.plan, before.authentication, before.apiKey, before.usageCredits, codes(before)], [false, "Max 5x", "claude.ai", "not_detected", "unconfirmed", ["unconfirmed"]]);
  await s.confirm();
  const after = await s.inspect();
  assert.deepEqual([after.allowed, after.usageCredits, after.mode], [true, "user_confirmed_disabled", "subscription-only"]);
  assert.doesNotMatch(readFileSync(join(s.dir, "billing.json"), "utf8") + JSON.stringify(after), /someone@|example\.com/);
  s.policy.revoke();
  assert.equal((await s.inspect()).allowed, false);
});

await test("API keys, other tokens and cloud providers block, showing names only", async () => {
  for (const name of ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_BASE_URL", "ANTHROPIC_PROFILE", "CLAUDE_CODE_USE_BEDROCK", "CLAUDE_CODE_USE_VERTEX", "CLAUDE_CODE_USE_FOUNDRY", "CLAUDE_CODE_OAUTH_TOKEN", "AWS_BEARER_TOKEN_BEDROCK"]) {
    const s = setup();
    await s.confirm();
    const r = await s.inspect({ [name]: "secret-value-123" });
    assert.equal(r.allowed, false, name);
    assert.ok(codes(r).includes("credential_env"), name);
    assert.doesNotMatch(JSON.stringify(r), /secret-value/);
    assert.equal((await s.inspect()).usageCredits, "unconfirmed", "a change of configuration drops the confirmation");
  }
  assert.deepEqual(credentialVariables({ CLAUDE_CODE_USE_POWERSHELL_TOOL: "1", ANTHROPIC_MODEL: "x", ANTHROPIC_API_KEY: "" }), []);
});

await test("settings that move the bill, and unreadable ones, block", async () => {
  for (const [where, content] of [["user", '{"apiKeyHelper":"x"}'], ["project", '{"env":{"ANTHROPIC_API_KEY":"x"}}'], ["managed", '{"awsAuthRefresh":"x"}'], ["project", "{ broken"]]) {
    const s = setup();
    writeFileSync(where === "user" ? join(s.home, ".claude", "settings.json") : where === "managed" ? join(s.dir, "managed.json") : join(s.cwd, ".claude", "settings.local.json"), content);
    assert.equal((await s.inspect()).allowed, false, content);
  }
});

await test("account changes and unknown configurations block", async () => {
  const s = setup();
  await s.confirm();
  const other = await s.inspect(auth({ email: "other@example.com" }));
  assert.deepEqual([other.allowed, codes(other)], [false, ["unconfirmed"]]);
  assert.equal((await s.inspect()).usageCredits, "unconfirmed", "switching back asks again");
  for (const [change, code] of [[{ authMethod: "api_key" }, "not_claude_ai"], [{ apiProvider: "bedrock" }, "not_first_party"], [{ apiProvider: null }, "not_first_party"], [{ subscriptionType: null }, "no_subscription"], [{ subscriptionType: "enterprise" }, "no_subscription"], [{ loggedIn: false }, "not_signed_in"], [{ apiKeySource: "ANTHROPIC_API_KEY" }, "credential_env"], [{ email: null }, "unknown"]]) {
    assert.ok(codes(await s.inspect(auth(change))).includes(code), JSON.stringify(change));
  }
  assert.ok(codes(await s.inspect({}, null)).includes("not_installed"));
  assert.ok(codes(await s.inspect({}, "/bin/true")).includes("unknown"));
  await assert.rejects(s.policy.assert({ executable: FAKE, env: s.env, cwd: s.cwd }), BillingError);
  const bare = new ClaudeBillingPolicy({ home: s.home, managedSettings: join(s.dir, "managed.json") });
  assert.equal(bare.confirm((await s.inspect()).fingerprint), false, "with nowhere to keep it, nothing is confirmed");
});

await test("every Claude process MateIDE starts goes through the gate", () => {
  for (const c of ["claude", "claude --continue", "claude --resume abc", "claude --agent mate-help 'x'", "  claude 'do it'"]) assert.ok(isManagedClaudeCommand(c), c);
  for (const c of ["claude auth login", "claude --version", "ls", "claudex", undefined]) assert.ok(!isManagedClaudeCommand(c), String(c));
  assert.match(refusalCommand("a'; rm -rf $(x) `y`"), /^echo '[^'"`$;&|]*'$/);
  const source = (dir) => readdirSync(dir).flatMap((f) => (statSync(join(dir, f)).isDirectory() ? source(join(dir, f)) : /\.tsx?$/.test(f) ? [join(dir, f)] : []));
  for (const file of source(join(ROOT, "src", "main"))) {
    const text = readFileSync(file, "utf8");
    if (!/resolveClaude\(\)/.test(text) || !/\bspawn\(/.test(text)) continue;
    assert.match(text, /claudeGate\(/, file);
    assert.match(text, /env: \{ \.\.\.gate\.env/, file);
  }
  assert.match(readFileSync(join(ROOT, "src", "main", "index.ts"), "utf8"), /isManagedClaudeCommand\(req\?\.command\)/);
  assert.match(readFileSync(join(ROOT, "src", "autonomous", "providers", "claude-cli.ts"), "utf8"), /inspect\(\{ executable, env, cwd: req\.cwd \}\)/);
});

await test("native install: agents, skills and hook, keeping what exists and refusing links out", () => {
  const root = folder();
  mkdirSync(join(root, ".claude", "agents"), { recursive: true });
  writeFileSync(join(root, ".claude", "agents", "mate-backend.md"), "mine");
  writeFileSync(join(root, ".claude", "settings.json"), JSON.stringify({ permissions: { deny: ["x"] }, hooks: { Stop: [{ hooks: [{ type: "command", command: "mine.sh" }] }] } }));
  const templates = join(ROOT, "resources", "claude-native");
  const first = installNative(root, templates);
  assert.ok(first.ok);
  assert.deepEqual(first.kept, [".claude/agents/mate-backend.md"]);
  assert.equal(readFileSync(join(root, ".claude", "agents", "mate-backend.md"), "utf8"), "mine");
  assert.match(readFileSync(join(root, ".claude", "agents", "mate-developer.md"), "utf8"), /^---\nname: mate-developer\n/);
  assert.ok(existsSync(join(root, ".claude", "skills", "mate-start", "SKILL.md")));
  const settings = JSON.parse(readFileSync(join(root, ".claude", "settings.json"), "utf8"));
  assert.deepEqual([settings.permissions.deny, settings.hooks.Stop.length], [["x"], 2]);
  const again = installNative(root, templates);
  assert.ok(again.ok && !again.created.length, "installing twice changes nothing");
  const linked = folder();
  symlinkSync(folder(), join(linked, ".claude"));
  assert.equal(installNative(linked, templates).ok, false);
});

await test("native loop state: start, delegations, quota pause, no new delegations, resume", async () => {
  const root = folder();
  installNative(root, join(ROOT, "resources", "claude-native"));
  const hook = (event, env = {}) => spawnSync(process.execPath, [join(root, ".claude", "hooks", "mate-hook.mjs")], { input: JSON.stringify({ session_id: "s1", cwd: root, ...event }), env: { PATH: process.env.PATH, CLAUDE_PROJECT_DIR: root, ...env }, encoding: "utf8" });
  const run = () => nativeState(root).runs[0];
  hook({ hook_event_name: "Stop" });
  assert.equal(existsSync(join(root, ".mateide", "native")), false, "no loop, no files");

  const refused = hook({ hook_event_name: "UserPromptSubmit", prompt: "/mate-start x" }, { ANTHROPIC_API_KEY: "secret-value" });
  assert.equal(refused.status, 2);
  assert.match(refused.stderr, /ANTHROPIC_API_KEY/);
  assert.doesNotMatch(refused.stderr, /secret-value/);

  const started = hook({ hook_event_name: "UserPromptSubmit", prompt: "/mate-start build notes" });
  assert.equal(started.status, 0);
  const planFile = join(root, ".mateide", "runs", /run id: ([\w-]+)\./.exec(started.stdout)[1], "plan.md");
  writeFileSync(planFile, "- [x] one\n- [ ] two\n");
  const delegation = { tool_name: "Agent", tool_use_id: "t1", tool_input: { subagent_type: "mate-developer", description: "two" } };
  hook({ hook_event_name: "PreToolUse", ...delegation });
  hook({ hook_event_name: "StopFailure", error: "rate_limit" });
  assert.deepEqual([run().status, run().lastAgent, run().done, run().total, run().delegations, run().requirement], ["paused_usage_limit", "mate-developer", 1, 2, 1, "build notes"]);
  const denied = hook({ hook_event_name: "PreToolUse", ...delegation, tool_use_id: "t2" });
  assert.equal(JSON.parse(denied.stdout).hookSpecificOutput.permissionDecision, "deny");
  hook({ hook_event_name: "UserPromptSubmit", session_id: "s2", prompt: "/mate-resume" });
  assert.equal(run().status, "running");
  writeFileSync(planFile, "- [x] one\n- [x] two\n");
  hook({ hook_event_name: "Stop", session_id: "s2" });
  assert.equal(run().status, "finished");
});

await test("native loop state is recorded even if the slash command never reaches the hook", () => {
  const root = folder();
  installNative(root, join(ROOT, "resources", "claude-native"));
  mkdirSync(join(root, ".mateide", "native"), { recursive: true });
  writeFileSync(join(root, ".mateide", "native", "plan.md"), "Requirement: notes\n- [ ] one\n");
  spawnSync(process.execPath, [join(root, ".claude", "hooks", "mate-hook.mjs")], { input: JSON.stringify({ session_id: "s9", hook_event_name: "PreToolUse", tool_use_id: "t", tool_input: { subagent_type: "mate-developer", description: "one" } }), env: { PATH: process.env.PATH, CLAUDE_PROJECT_DIR: root } });
  assert.deepEqual([nativeState(root).runs[0]?.status, nativeState(root).runs[0]?.delegations], ["running", 1]);
});

await test("the hook refuses the same variables as the policy", async () => {
  const hook = readFileSync(join(ROOT, "resources", "claude-native", "mate-hook.mjs"), "utf8");
  const policy = readFileSync(join(ROOT, "src", "billing", "claudeBillingPolicy.ts"), "utf8");
  const rule = (text) => /CREDENTIAL_ENV = (\/.*\/);/.exec(text)[1];
  assert.equal(rule(hook), rule(policy));
});

rmSync(tmp, { recursive: true, force: true });
console.log(`\n${n} tests passed`);
process.exit(0);
