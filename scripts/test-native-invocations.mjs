// M5.2: one run, one delegation, several activations; SendMessage under the pause; adverse order; upgrades.
// The real hook in throwaway folders. Synthetic events and transcripts, no inference.
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { appendFileSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { collectClaude } from "../src/audit/claudeSource.ts";
import { hookCoverage, installNative } from "../src/claudeNative/project.ts";
import { listRuns, requestPause, snapshot } from "../src/execution/store.ts";
import { classifySend, notificationOf } from "../resources/claude-native/mate-state.mjs";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const templates = join(ROOT, "resources", "claude-native");
const tmp = mkdtempSync(join(tmpdir(), "mate-m52-"));
let n = 0;
let count = 0;
const t = async (name, fn) => {
  await fn();
  console.log(`ok  ${name}`);
  count++;
};

function project(install = true) {
  const root = join(tmp, `p${++n}`);
  mkdirSync(root);
  if (install) assert.ok(installNative(root, templates).ok);
  const hook = join(root, ".claude", "hooks", "mate-hook.mjs");
  const transcript = join(root, "transcript.jsonl");
  writeFileSync(transcript, "");
  const env = { PATH: process.env.PATH, CLAUDE_PROJECT_DIR: root };
  const fire = (hook_event_name, event = {}, session = "s1") => {
    const r = spawnSync(process.execPath, [hook], { input: JSON.stringify({ session_id: session, cwd: root, transcript_path: transcript, hook_event_name, ...event }), env, encoding: "utf8" });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout;
  };
  const line = (o) => appendFileSync(transcript, `${JSON.stringify(o)}\n`);
  const sql = (q) => {
    const db = new DatabaseSync(join(root, ".mateide", "native", "state.sqlite"), { readOnly: true });
    try {
      return db.prepare(q).all();
    } finally {
      db.close();
    }
  };
  const p = {
    root, hook, transcript, env, fire, line, sql,
    start: (requirement = "m52", session = "s1") => /run id: ([\w-]+)\./.exec(fire("UserPromptSubmit", { prompt: `/mate-start ${requirement}` }, session))[1],
    agent: (id, session) => fire("PreToolUse", { tool_name: "Agent", tool_use_id: id, tool_input: { subagent_type: "mate-reviewer", description: "T1 sonda" } }, session),
    launched: (id, agent, session) => fire("PostToolUse", { tool_name: "Agent", tool_use_id: id, tool_input: { subagent_type: "mate-reviewer" }, tool_response: { status: "async_launched", agentId: agent } }, session),
    send: (id, to, prompt_id = "p") => fire("PreToolUse", { tool_name: "SendMessage", tool_use_id: id, prompt_id, tool_input: { to, message: "SECRET-BODY" } }),
    answered: (id, to, response, prompt_id = "p") => fire("PostToolUse", { tool_name: "SendMessage", tool_use_id: id, prompt_id, tool_input: { to, message: "SECRET-BODY" }, tool_response: response }),
    stopped: (agent, prompt_id = "p") => fire("SubagentStop", { agent_id: agent, prompt_id, last_assistant_message: "done" }),
    end: (background = [], prompt_id = "p") => fire("Stop", { background_tasks: background.map((id) => ({ id, status: "running" })), prompt_id }),
    notify: (call, task, { origin = "task-notification", status = "completed", at = new Date().toISOString() } = {}) =>
      line({ type: "user", timestamp: at, origin: { kind: origin }, message: { content: `<task-notification><task-id>${task}</task-id><tool-use-id>${call}</tool-use-id><status>${status}</status></task-notification>` } }),
    ops: () => Object.fromEntries(sql("SELECT * FROM operations").map((o) => [o.tool_use_id, o])),
    run: () => sql("SELECT * FROM runs ORDER BY id DESC")[0],
  };
  return p;
}
const resumed = { success: true, message: "Resuming agent", resumedAgentId: "a1" };
const queued = { success: true, message: "Message queued for delivery to a1 at its next tool round." };
const missing = { success: false, message: "No agent named 'x' is reachable." };
const denied = (out) => /"permissionDecision":"deny"/.test(out);

/** A run whose only delegation has been launched and has finished. */
function launched() {
  const p = project();
  const key = p.start();
  p.agent("A0");
  p.launched("A0", "a1");
  p.stopped("a1");
  p.end();
  return { ...p, key };
}

await t("SendMessage never creates a delegation, and each call is kept apart without its text", () => {
  const p = launched();
  for (const id of ["S1", "S2"]) {
    p.send(id, "a1");
    p.answered(id, "a1", resumed);
  }
  p.send("S3", "nobody");
  p.answered("S3", "nobody", missing);
  assert.equal(p.sql("SELECT * FROM delegations").length, 1);
  const o = p.ops();
  assert.deepEqual(["A0", "S1", "S2", "S3"].map((id) => [o[id].tool, o[id].admission, o[id].delegation_id]), [["Agent", "LAUNCHED", "A0"], ["SendMessage", "RESUMED", "A0"], ["SendMessage", "RESUMED", "A0"], ["SendMessage", "REJECTED", null]]);
  assert.equal(o.S3.recipient, null, "a name that is not an agent of the run is not kept");
  assert.ok(!readFileSync(join(p.root, ".mateide", "native", "state.sqlite")).includes("SECRET-BODY"));
});

await t("the first result and end of a delegation survive later stops and messages", () => {
  const p = launched();
  const first = p.sql("SELECT result, ended_at FROM delegations")[0];
  p.send("S1", "a1");
  p.answered("S1", "a1", resumed);
  p.fire("SubagentStop", { agent_id: "a1", last_assistant_message: "another answer" });
  assert.deepEqual(p.sql("SELECT result, ended_at FROM delegations")[0], first);
  assert.equal(p.ops().S1.activity, "open", "an ambiguous stop is not given to the latest activation");
});

await t("only a notification Claude Code marked as such closes an activation, by both ids", () => {
  const p = launched();
  p.send("S1", "a1");
  p.answered("S1", "a1", resumed);
  p.notify("S1", "a1", { origin: "human" });
  p.fire("UserPromptSubmit", { prompt: "<task-notification><task-id>a1</task-id><tool-use-id>S1</tool-use-id><status>completed</status></task-notification>" });
  p.end(["a1"]);
  assert.equal(p.ops().S1.activity, "open", "typed text closes nothing");
  p.notify("S1", "someone-else");
  p.notify("A0", "a1");
  p.end(["a1"]);
  assert.equal(p.ops().S1.activity, "open", "nor does a notification for another call or agent");
  p.notify("S1", "a1");
  p.end(["a1"]);
  assert.deepEqual([p.ops().S1.activity, p.ops().S1.end_source, p.ops().S1.outcome], ["ended", "notification", "completed"]);
});

await t("a queued message has no end of its own and holds the pause until the receiver is proved at rest", () => {
  const p = launched();
  p.send("S9", "a1");
  p.answered("S9", "a1", resumed);
  p.send("S10", "a1");
  p.answered("S10", "a1", queued);
  p.end(["a1"]);
  assert.deepEqual([p.ops().S10.admission, p.ops().S10.activity, p.ops().S10.ended_at], ["QUEUED", "none", null]);
  assert.deepEqual(requestPause(p.root, p.key), { ok: true });
  assert.equal(p.run().status, "running");
  assert.deepEqual(snapshot(p.root, p.key, 0, () => null).pauseBlockers, ["agent_reactivated", "message_unresolved"]);
  p.notify("S9", "a1");
  p.end([]);
  assert.equal(p.run().status, "paused");
  assert.equal(p.ops().S10.end_source, "receiver_idle");
  assert.equal(p.ops().S10.outcome, null);
});

await t("under a pause: Agent and messages to its agents are refused before running; control and other destinations pass", () => {
  const p = launched();
  requestPause(p.root, p.key);
  assert.equal(p.run().status, "paused");
  assert.ok(denied(p.send("S5", "a1")));
  assert.ok(denied(p.agent("A1")));
  assert.ok(denied(p.send("B", "*")));
  assert.ok(!denied(p.send("M", "main")));
  assert.ok(!denied(p.send("U", "uds:/tmp/x.sock")));
  assert.ok(!denied(p.fire("PreToolUse", { tool_name: "SendMessage", tool_use_id: "C", tool_input: { to: "a1", message: { type: "shutdown_request" } } })));
  assert.ok(!denied(p.send("X", "who-is-this")));
  assert.ok(snapshot(p.root, p.key, 0, () => null).coverage.ambiguousRecipient, "and it says the pause does not cover it");
  const o = p.ops();
  assert.deepEqual([o.S5.admission, o.A1.admission, o.B.admission, o.M.recipient_kind, o.C.admission], ["DENIED", "DENIED", "DENIED", "other", "PENDING"]);
  assert.equal(p.sql("SELECT * FROM delegations").length, 1);
});

await t("an agent whose launch failed is still a recipient of the run once it was seen to start", () => {
  const p = project();
  const key = p.start();
  p.agent("A0");
  p.fire("SubagentStart", { agent_id: "a1", agent_type: "mate-reviewer", prompt_id: "p" });
  p.fire("PostToolUseFailure", { tool_name: "Agent", tool_use_id: "A0" });
  p.end([]);
  requestPause(p.root, key);
  assert.equal(p.run().status, "paused");
  assert.ok(denied(p.send("S1", "a1")));
  p.fire("SubagentStart", { agent_id: "helper", agent_type: "" });
  assert.ok(!denied(p.send("S2", "helper")), "a helper of Claude Code is not an agent of the run");
});

await t("a pause asked while a reactivated agent works is not confirmed until it is done", () => {
  const p = launched();
  p.send("S4", "a1");
  p.answered("S4", "a1", resumed);
  p.end(["a1"]);
  requestPause(p.root, p.key);
  assert.equal(p.run().status, "running");
  assert.ok(snapshot(p.root, p.key, 0, () => null).pauseBlockers.includes("agent_reactivated"));
  assert.equal(snapshot(p.root, p.key, 0, () => null).agents[0].status, "running");
  assert.equal(snapshot(p.root, p.key, 0, () => null).metrics.activeAgents, 1);
  p.stopped("a1");
  assert.equal(p.run().status, "running", "the stop alone attributes nothing");
  p.notify("S4", "a1");
  p.end([]);
  assert.equal(p.run().status, "paused");
});

await t("without the list of background tasks, and with the notification lost, the pause stays unconfirmed", () => {
  const p = launched();
  p.send("S1", "a1");
  p.answered("S1", "a1", resumed);
  requestPause(p.root, p.key);
  p.fire("Stop");
  assert.equal(p.run().status, "running");
});

await t("inverted and repeated events: same records, nothing closed by mistake", () => {
  const p = project();
  p.start();
  const flow = () => {
    p.launched("A0", "a1");
    p.agent("A0");
    p.stopped("a1");
    p.answered("S1", "a1", resumed);
    p.send("S1", "a1");
    p.fire("SubagentStart", { agent_id: "a1", prompt_id: "q" });
    p.send("S2", "a1");
    p.answered("S2", "a1", queued);
  };
  flow();
  const before = JSON.stringify([p.sql("SELECT tool_use_id, admission, activity FROM operations"), p.sql("SELECT id, status FROM delegations"), p.sql("SELECT type, dedup FROM events WHERE type != 'turn.started'")]);
  flow();
  assert.equal(JSON.stringify([p.sql("SELECT tool_use_id, admission, activity FROM operations"), p.sql("SELECT id, status FROM delegations"), p.sql("SELECT type, dedup FROM events WHERE type != 'turn.started'")]), before);
  assert.equal(p.ops().S1.activity, "open");
  assert.equal(p.sql("SELECT status FROM delegations")[0].status, "done");
});

await t("a stop heard before the launch answers still ends the delegation", () => {
  const p = project();
  p.start();
  p.agent("A0");
  p.stopped("a1");
  p.launched("A0", "a1");
  assert.deepEqual([p.sql("SELECT status FROM delegations")[0].status, p.ops().A0.activity], ["done", "ended"]);
});

await t("calls another hook or rule refused, and calls never answered, are settled from the transcript or the turn", () => {
  const p = launched();
  p.send("S6", "a1");
  p.line({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "S6", is_error: true, content: "Blocked by a hook rule" }] } });
  p.send("S7", "a1");
  p.end([]);
  assert.deepEqual([p.ops().S6.admission, p.ops().S7.admission], ["DENIED", "UNKNOWN"]);
});

await t("resume sends nothing again and drops what a dead session left", () => {
  const p = launched();
  p.send("S1", "a1");
  p.answered("S1", "a1", resumed);
  const before = p.sql("SELECT COUNT(*) AS n FROM operations")[0].n;
  const db = new DatabaseSync(join(p.root, ".mateide", "native", "state.sqlite"));
  db.exec("UPDATE runs SET pid = 999999999, pid_start = '1', status = 'interrupted'");
  db.close();
  p.fire("UserPromptSubmit", { prompt: `/mate-resume ${p.key}` }, "s2");
  assert.equal(p.sql("SELECT COUNT(*) AS n FROM operations")[0].n, before);
  assert.equal(p.ops().S1.end_source, "superseded");
});

await t("a hook that cannot check the pause does not let the call through", () => {
  const p = launched();
  const db = new DatabaseSync(join(p.root, ".mateide", "native", "state.sqlite"));
  db.exec("BEGIN IMMEDIATE");
  const out = p.send("S1", "a1");
  db.exec("ROLLBACK");
  db.close();
  assert.ok(denied(out));
  assert.match(readFileSync(join(p.root, ".mateide", "native", "hook-errors.log"), "utf8"), /"tool":"SendMessage"/);
});

const pairs = async (p, sessions) => {
  await Promise.all(sessions.map((session, i) => new Promise((done) => {
    const child = spawn(process.execPath, [p.hook], { env: p.env });
    child.stdin.end(JSON.stringify({ session_id: session, cwd: p.root, hook_event_name: "PreToolUse", tool_name: "Agent", tool_use_id: `c${i}`, tool_input: { subagent_type: "mate-qa", description: "T1" } }));
    child.on("close", done);
  })));
};

await t("25 pairs of simultaneous hooks with no run: one automatic run per session each time", async () => {
  for (let i = 0; i < 25; i++) {
    const p = project();
    p.start("otra", "other");
    await pairs(p, ["s1", "s1"]);
    assert.equal(p.sql("SELECT * FROM runs WHERE session_id = 's1'").length, 1, `pair ${i}`);
    assert.equal(p.sql("SELECT * FROM delegations").length, 2);
  }
});

await t("two sessions stay apart, and an explicit restart still opens a new run", async () => {
  const p = project();
  p.start("otra", "other");
  await pairs(p, ["s1", "s2"]);
  assert.equal(p.sql("SELECT DISTINCT run_id FROM delegations").length, 2);
  const again = p.start("otra vez", "other");
  assert.deepEqual(listRuns(p.root).filter((r) => r.requirement.startsWith("otra")).map((r) => r.status).sort(), ["cancelled", "running"]);
  assert.ok(again);
});

// ---- installation and history

const settings = (p) => JSON.parse(readFileSync(join(p.root, ".claude", "settings.json"), "utf8"));
const matchers = (p) => Object.fromEntries(["PreToolUse", "PostToolUse", "PostToolUseFailure"].map((e) => [e, (settings(p).hooks[e] ?? []).map((g) => g.matcher)]));
const old = (rev, path) => execFileSync("git", ["show", `${rev}:${path}`], { cwd: ROOT, encoding: "utf8" });

function oldInstall(rev, extra = (x) => x) {
  const p = project(false);
  mkdirSync(join(p.root, ".claude", "hooks"), { recursive: true });
  writeFileSync(p.hook, old(rev, "resources/claude-native/mate-hook.mjs"));
  const command = 'node "${CLAUDE_PROJECT_DIR}/.claude/hooks/mate-hook.mjs"';
  const group = (matcher) => [{ ...(matcher && { matcher }), hooks: [{ type: "command", command }] }];
  writeFileSync(join(p.root, ".claude", "settings.json"), JSON.stringify(extra({ hooks: { UserPromptSubmit: group(), PreToolUse: group("Agent|Task"), PostToolUse: group("Agent|Task"), Stop: group(), SubagentStop: group() } }, command)));
  return p;
}

await t("new install, second install, and upgrade of the two known older hooks", () => {
  const fresh = project();
  assert.deepEqual(matchers(fresh), { PreToolUse: ["Agent|Task|SendMessage"], PostToolUse: ["Agent|Task|SendMessage"], PostToolUseFailure: ["Agent|Task|SendMessage"] });
  assert.equal(hookCoverage(fresh.root), "current");
  assert.deepEqual(installNative(fresh.root, templates).created, []);
  for (const rev of ["39776ab", "7aa3bb6"]) {
    const p = oldInstall(rev);
    assert.equal(hookCoverage(p.root), "outdated");
    assert.ok(installNative(p.root, templates).ok);
    assert.equal(hookCoverage(p.root), "current");
    assert.deepEqual(matchers(p).PreToolUse, ["Agent|Task|SendMessage"]);
    assert.equal(settings(p).hooks.PreToolUse.length, 1);
  }
});

await t("other hooks keep their matcher and stay", () => {
  const p = oldInstall("39776ab", (s) => {
    s.hooks.PreToolUse[0].hooks.push({ type: "command", command: "theirs.sh" });
    s.hooks.PreToolUse.push({ matcher: "Bash", hooks: [{ type: "command", command: "guard.sh" }] });
    return s;
  });
  installNative(p.root, templates);
  assert.deepEqual(settings(p).hooks.PreToolUse.map((g) => [g.matcher, g.hooks.map((h) => h.command.slice(-9))]), [["Agent|Task", ["theirs.sh"]], ["Bash", ["guard.sh"]], ["Agent|Task|SendMessage", ['hook.mjs"']]]);
});

await t("a hook the person edited is kept and gets no wider matcher", () => {
  const p = oldInstall("39776ab");
  appendFileSync(p.hook, "// mine\n");
  const r = installNative(p.root, templates);
  assert.ok(r.kept.includes(".claude/hooks/mate-hook.mjs"));
  assert.deepEqual(matchers(p), { PreToolUse: ["Agent|Task"], PostToolUse: ["Agent|Task"], PostToolUseFailure: [] });
  assert.equal(hookCoverage(p.root), "outdated");
  const edited = project(false);
  mkdirSync(join(edited.root, ".claude", "hooks"), { recursive: true });
  writeFileSync(edited.hook, "// only mine\n");
  installNative(edited.root, templates);
  assert.deepEqual(matchers(edited).PreToolUse, ["Agent|Task"]);
});

await t("a database of an older hook is migrated without inventing activations, and offers no pause until it is observed", () => {
  const p = oldInstall("39776ab");
  const key = p.start("viejo");
  p.agent("A0");
  p.launched("A0", "a1");
  installNative(p.root, templates);
  assert.equal(snapshot(p.root, key, 0, () => null).coverage.state, "configured");
  assert.equal(snapshot(p.root, key, 0, () => null).controls.pause, "old_hook");
  assert.equal(requestPause(p.root, key).ok, false);
  p.end([]);
  assert.equal(p.sql("SELECT * FROM operations").length, 0);
  assert.equal(snapshot(p.root, key, 0, () => null).coverage.state, "observed");
  assert.deepEqual(requestPause(p.root, key), { ok: true });
});

await t("disabled hooks are not coverage", () => {
  const p = project();
  writeFileSync(join(p.root, ".claude", "settings.local.json"), JSON.stringify({ disableAllHooks: true }));
  assert.equal(hookCoverage(p.root), "disabled");
});

await t("answers: success alone proves neither a reactivation nor a queue", () => {
  assert.deepEqual([resumed, queued, missing, { success: true }].map((r) => classifySend(r).admission), ["RESUMED", "QUEUED", "REJECTED", "UNKNOWN"]);
  assert.equal(notificationOf({ type: "user", origin: { kind: "human" }, message: { content: "<task-notification><task-id>a</task-id></task-notification>" } }), null);
});

// SYNTHETIC transcript: mirrors what 2.1.358 writes, including the api-request-blob copy of every tool_use.
await t("history: messages are matched by id; copies, denials, refusals and queues shift nothing", () => {
  const dir = join(tmp, "history");
  const session = "hist";
  mkdirSync(join(dir, session, "subagents"), { recursive: true });
  let clock = Date.parse("2026-12-29T12:00:00Z");
  const lines = [];
  const at = () => new Date((clock += 1000)).toISOString();
  const call = (id, name, input) => {
    const message = { role: "assistant", content: [{ type: "tool_use", id, name, input }] };
    lines.push({ type: "assistant", timestamp: at(), message }, { type: "api-request-blob", timestamp: at(), message });
  };
  const result = (id, content, extra = {}, isError = false) => lines.push({ type: "user", timestamp: at(), toolUseResult: extra, message: { content: [{ type: "tool_result", tool_use_id: id, content, is_error: isError }] } });
  const notice = (id) => lines.push({ type: "user", timestamp: at(), origin: { kind: "task-notification" }, message: { content: `<task-notification><task-id>a1</task-id><tool-use-id>${id}</tool-use-id><status>completed</status></task-notification>` } });
  call("A0", "Agent", { subagent_type: "mate-reviewer", description: "sonda", prompt: "A0" });
  result("A0", "launched", { status: "async_launched", agentId: "a1" });
  notice("A0");
  const answers = { S1: resumed, S2: resumed, S3: missing, S4: resumed, S5: resumed, S6: null, S7: missing, S8: resumed, S9: resumed, S10: queued };
  for (const [id, answer] of Object.entries(answers)) {
    call(id, "SendMessage", { to: "a1", message: id });
    if (answer) result(id, JSON.stringify(answer), answer);
    else result(id, "Denied by a hook rule", {}, true);
    if (answer === resumed && id !== "S9") notice(id);
  }
  notice("S9");
  call("A1", "Agent", { subagent_type: "mate-reviewer", description: "sonda 2", prompt: "A1" });
  result("A1", "PreToolUse:Agent hook error: PAUSE requested", {}, true);
  writeFileSync(join(dir, `${session}.jsonl`), lines.map((l) => JSON.stringify(l)).join("\n"));
  writeFileSync(join(dir, session, "subagents", "agent-a1.meta.json"), JSON.stringify({ toolUseId: "A0" }));
  writeFileSync(join(dir, session, "subagents", "agent-a1.jsonl"), "");
  const d = collectClaude(join(tmp, "history"), session, dir);
  assert.deepEqual(d.invocations.filter((i) => i.status === "COMPLETED").map((i) => [i.trigger, i.instruction]), ["A0", "S1", "S2", "S4", "S5", "S8", "S9"].map((x) => [x, x]));
  assert.deepEqual(d.invocations.filter((i) => i.status === "DENIED").map((i) => i.trigger), ["A1"]);
});

rmSync(tmp, { recursive: true, force: true });
console.log(`\n${count} native invocation checks passed`);
