// M5.3: who a message is attributed to, why the hook refused, what the orchestrator declared, and the trace read from it.
// The real hook in throwaway folders, synthetic events, no inference. The F1 case below is synthetic, not history.
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { hookCoverage, installNative } from "../src/claudeNative/project.ts";
import { requestPause, snapshot } from "../src/execution/store.ts";
import { checkTrace, toMermaid, traceRun, traceSession } from "../src/execution/trace.ts";
import { isControl, parseRelations } from "../resources/claude-native/mate-state.mjs";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const templates = join(ROOT, "resources", "claude-native");
const tmp = mkdtempSync(join(tmpdir(), "mate-m53-"));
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
  const env = { PATH: process.env.PATH, CLAUDE_PROJECT_DIR: root };
  const fire = (hook_event_name, e = {}, session = "s1") => {
    const r = spawnSync(process.execPath, [hook], { input: JSON.stringify({ session_id: session, cwd: root, hook_event_name, ...e }), env, encoding: "utf8" });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout;
  };
  const sql = (q) => {
    const db = new DatabaseSync(join(root, ".mateide", "native", "state.sqlite"), { readOnly: true });
    try {
      return db.prepare(q).all();
    } finally {
      db.close();
    }
  };
  const p = {
    root, hook, env, fire, sql,
    start: (req = "m53", session = "s1") => (p.key = /run id: ([\w-]+)\./.exec(fire("UserPromptSubmit", { prompt: `/mate-start ${req}` }, session))[1]),
    pre: (id, to, { message = "SECRET-BODY", summary, session } = {}) => fire("PreToolUse", { tool_name: "SendMessage", tool_use_id: id, tool_input: { to, message, ...(summary && { summary }) } }, session),
    post: (id, to, response, session) => fire("PostToolUse", { tool_name: "SendMessage", tool_use_id: id, tool_input: { to }, tool_response: response }, session),
    agent: (id, agentId, { name, tag, session, role = "mate-qa" } = {}) => {
      const e = { tool_name: "Agent", tool_use_id: id, tool_input: { subagent_type: role, description: `T1 SECRET-DESC${tag ? ` [mate:${tag}]` : ""}`, ...(name && { name }) } };
      const out = fire("PreToolUse", e, session);
      if (agentId) fire("PostToolUse", { ...e, tool_response: { status: "async_launched", agentId } }, session);
      return out;
    },
    stop: (agentId, session) => fire("SubagentStop", { agent_id: agentId }, session),
    end: (background = [], session) => fire("Stop", { background_tasks: background.map((id) => ({ id })), prompt_id: `p${Math.random()}` }, session),
    declare: (...lines) => writeFileSync(join(root, ".mateide", "runs", p.key, "relations.jsonl"), `${lines.map((l) => (typeof l === "string" ? l : JSON.stringify(l))).join("\n")}\n`, { flag: "a" }),
    op: (id) => sql("SELECT * FROM operations").find((o) => o.tool_use_id === id),
    policy: (id) => sql("SELECT * FROM decisions WHERE kind = 'policy'").find((d) => d.object === id),
    trace: () => traceRun(root, p.key),
    run: () => sql("SELECT * FROM runs ORDER BY id DESC")[0],
  };
  return p;
}
const denied = (out) => /"permissionDecision":"deny"/.test(out);
const resumed = (agentId) => ({ success: true, resumedAgentId: agentId });

// ---- attribution

await t("an exact id wins over an alias; a repeated alias names nobody, and the pause still holds the message", () => {
  const p = project();
  p.start();
  p.agent("A", "id-a", { name: "qa" });
  p.agent("B", "id-b", { name: "qa" });
  p.agent("C", "id-c", { name: "id-a" });
  for (const id of ["id-a", "id-b", "id-c"]) p.stop(id);
  p.pre("M1", "qa");
  p.pre("M2", "id-a");
  assert.deepEqual([p.op("M1").recipient, p.op("M1").delegation_id, p.op("M1").recipient_kind], [null, null, "subagent"]);
  assert.deepEqual([p.op("M2").recipient, p.op("M2").delegation_id], ["id-a", "A"]);
  p.end();
  assert.equal(requestPause(p.root, p.key).ok, true);
  assert.ok(denied(p.pre("M3", "qa")));
  assert.equal(p.policy("M3").reason, "paused");
  assert.equal(p.op("M3").recipient, null);
});

await t("the answer that names the agent settles an ambiguous alias; one that never does rests with everyone", () => {
  const p = project();
  p.start();
  p.agent("A", "id-a", { name: "qa" });
  p.agent("B", "id-b", { name: "qa" });
  p.pre("M1", "qa");
  p.post("M1", "qa", resumed("id-a"));
  assert.deepEqual([p.op("M1").recipient, p.op("M1").delegation_id], ["id-a", "A"]);
  p.pre("M2", "qa");
  p.post("M2", "qa", { success: true, message: "Message queued for delivery." });
  p.end(["id-b"]);
  assert.equal(p.op("M2").ended_at, null);
  p.end([]);
  assert.equal(p.op("M2").end_source, "receiver_idle");
});

await t("another session's agent is not a recipient; an alias left by an earlier session of the run is not resolved", () => {
  const p = project();
  p.start("one", "other");
  p.agent("X", "id-x", { name: "worker", session: "other" });
  p.start("two", "s1");
  p.agent("A", "id-a", { name: "qa" });
  p.pre("M1", "worker");
  p.pre("M2", "id-x");
  assert.deepEqual([p.op("M1").recipient_kind, p.op("M2").recipient_kind], ["ambiguous", "ambiguous"]);
  p.fire("UserPromptSubmit", { prompt: `/mate-resume ${p.key}` }, "s9");
  p.pre("M3", "qa", { session: "s9" });
  p.pre("M4", "id-a", { session: "s9" });
  assert.deepEqual([p.op("M3").delegation_id, p.op("M4").delegation_id], [null, "A"]);
});

// ---- policy decisions

await t("only control types that are listed pass a pause; every answer under it is recorded with its reason", () => {
  const p = project();
  p.start();
  p.agent("A", "id-a");
  p.stop("id-a");
  p.pre("before", "id-a");
  p.post("before", "id-a", { success: false });
  assert.equal(p.policy("before"), undefined, "nothing to decide while not paused");
  p.end();
  requestPause(p.root, p.key);
  assert.ok(!denied(p.pre("C", "id-a", { message: { type: "shutdown_request" } })));
  assert.ok(denied(p.pre("U", "id-a", { message: { type: "something_new" } })));
  assert.ok(denied(p.pre("N", "id-a")));
  assert.ok(!denied(p.pre("E", "uds:/tmp/x.sock")));
  assert.ok(!denied(p.pre("Q", "stranger")));
  assert.ok(denied(p.agent("A2")));
  assert.deepEqual(["C", "U", "N", "E", "Q", "A2"].map((id) => `${p.policy(id).result}:${p.policy(id).reason}`),
    ["allowed:control_message", "denied:paused", "denied:paused", "allowed:external_recipient", "allowed:unidentified_recipient", "denied:paused"]);
  assert.equal(snapshot(p.root, p.key, 0, () => null).coverage.ambiguousRecipient, true, "a partial scope says so");
  assert.equal(isControl("shutdown_request"), false);
});

await t("pause requested and quota are told apart, and a repeated call keeps one decision", () => {
  const p = project();
  p.start();
  p.agent("A", "id-a");
  requestPause(p.root, p.key);
  p.pre("M", "id-a");
  p.pre("M", "id-a");
  assert.equal(p.policy("M").reason, "pause_requested");
  assert.equal(p.sql("SELECT * FROM decisions WHERE kind = 'policy'").length, 1);
  p.fire("StopFailure", { error: "rate_limit" });
  p.pre("Q", "id-a");
  assert.equal(p.policy("Q").reason, "usage_limit");
});

await t("a run without a run folder still gets its turn end recorded", () => {
  const p = project();
  p.start();
  p.agent("A", "id-a");
  const db = new DatabaseSync(join(p.root, ".mateide", "native", "state.sqlite"));
  db.exec("UPDATE runs SET run_key = NULL");
  db.close();
  p.end();
  assert.equal(p.op("A").end_source, "receiver_idle");
  assert.ok(!existsSync(join(p.root, ".mateide", "native", "hook-errors.log")));
});

await t("the screen tells a launch from a reactivation and shows no agent ids", () => {
  const p = project();
  p.start();
  p.agent("A", "id-a");
  requestPause(p.root, p.key);
  const blockers = () => snapshot(p.root, p.key, 0, () => null).pauseBlockers;
  assert.deepEqual(blockers(), ["agent_running", "turn_open"]);
  p.stop("id-a");
  assert.ok(!snapshot(p.root, p.key, 0, () => null).events.some((e) => String(e.detail).includes("id-a")));
});

await t("a refusal the call outlived is marked, not presented as a block", () => {
  const p = project();
  p.start();
  p.agent("A", "id-a");
  p.stop("id-a");
  p.end();
  requestPause(p.root, p.key);
  p.pre("M", "id-a");
  assert.equal(p.trace().nodes.find((x) => x.kind === "policy").data.effect, null);
  p.post("M", "id-a", resumed("id-a"));
  assert.equal(p.trace().nodes.find((x) => x.kind === "policy").data.effect, "call_ran_anyway");
});

await t("25 pairs of simultaneous denied calls: each has its call and its reason, and sessions stay apart", async () => {
  const p = project();
  p.start("other", "s2");
  p.agent("Z", "id-z", { session: "s2" });
  p.start("m53", "s1");
  p.agent("A", "id-a");
  p.stop("id-a");
  p.end();
  requestPause(p.root, p.key);
  const call = (id, session) => new Promise((done) => {
    const child = spawn(process.execPath, [p.hook], { env: p.env, stdio: ["pipe", "ignore", "inherit"] });
    child.stdin.end(JSON.stringify({ session_id: session, cwd: p.root, hook_event_name: "PreToolUse", tool_name: "SendMessage", tool_use_id: id, tool_input: { to: session === "s1" ? "id-a" : "id-z", message: "x" } }));
    child.on("close", done);
  });
  for (let i = 0; i < 25; i++) await Promise.all([call(`a${i}`, "s1"), call(`b${i}`, "s2")]);
  assert.equal(p.sql("SELECT * FROM operations WHERE admission = 'DENIED'").length, 25);
  assert.equal(p.sql("SELECT * FROM decisions WHERE kind = 'policy' AND result = 'denied' AND session_id = 's1'").length, 25);
  assert.equal(p.sql("SELECT * FROM decisions WHERE session_id = 's2' AND kind = 'policy'").length, 0);
});

// ---- declarations (synthetic)

const F = { v: 1, type: "finding", id: "F1", source: "C1" };
const FIX = { v: 1, type: "correction", finding: "F1", call: "C2" };
const PASS = { v: 1, type: "verification", finding: "F1", call: "C3", result: "passed" };
const finding = (trace) => trace.nodes.find((x) => x.kind === "finding");
const edgesOf = (trace, type) => trace.edges.filter((e) => e.type === type);

/** QA declares F1, the coordinator asks for its fix and also asks a plain question, QA checks it. */
function scenario() {
  const p = project();
  p.start();
  p.agent("QA", "qa-1", { tag: "C1" });
  p.stop("qa-1");
  p.agent("BE", "be-1", { role: "mate-backend" });
  p.stop("be-1");
  p.pre("FIX", "be-1", { summary: "T1 [mate:C2] fix" });
  p.post("FIX", "be-1", resumed("be-1"));
  p.pre("ASK", "be-1", { summary: "a question about F1" });
  p.post("ASK", "be-1", resumed("be-1"));
  p.agent("CHK", "qa-2", { tag: "C3" });
  return p;
}

await t("only the declared correction is linked to F1, not a question to the same agent; no free text is kept", () => {
  const p = scenario();
  p.declare(F, FIX);
  p.end();
  const trace = p.trace();
  assert.deepEqual(checkTrace(trace), []);
  assert.equal(edgesOf(trace, "correction_requested").length, 1);
  assert.equal(finding(trace).data.status, "verification_pending", "the fix ending is not a verification");
  assert.ok(!JSON.stringify(trace).includes("SECRET"));
  assert.equal(edgesOf(trace, "correction_requested")[0].provenance, "declared");
});

await t("a verdict counts once its check ran and ended; it changes no run state", () => {
  const p = scenario();
  p.declare(F, FIX, PASS);
  p.end(["qa-2"]);
  assert.equal(finding(p.trace()).data.status, "verification_pending");
  assert.equal(p.trace().pending[0].why, "check_not_finished");
  const before = p.run().status;
  p.stop("qa-2");
  p.end();
  const trace = p.trace();
  assert.equal(finding(trace).data.status, "declared_passed");
  assert.equal(finding(trace).data.humanAcceptance, null);
  assert.equal(edgesOf(trace, "verification_of").length, 1);
  assert.equal(p.run().status, before);
  p.declare({ ...PASS, result: "failed" });
  p.end();
  assert.equal(finding(p.trace()).data.status, "conflicting");
});

await t("closing without proof, a check that is the fix itself, and a denied check stay pending", () => {
  const p = scenario();
  p.declare(F, FIX, { v: 1, type: "verification", finding: "F1", result: "passed" }, { ...PASS, call: "C9" }, { ...PASS, call: "C2" });
  p.end(["be-1"]);
  assert.equal(finding(p.trace()).data.status, "verification_pending");
  assert.deepEqual(p.trace().pending.map((x) => `${x.call}:${x.why}`), ["C2:check_not_finished", "C9:call_unknown"]);
  p.stop("be-1");
  p.end();
  assert.equal(finding(p.trace()).data.status, "verification_pending", "the fix cannot vouch for itself");
  assert.ok(p.trace().pending.some((x) => x.call === "C2" && x.why === "check_is_the_correction"));
  requestPause(p.root, p.key);
  p.agent("LATE", null, { tag: "C4" });
  p.declare({ ...PASS, call: "C4" });
  p.end();
  assert.ok(p.trace().pending.some((x) => x.call === "C4" && x.why === "check_did_not_run"));
});

await t("any order, repeats, restarts and bad lines: one record of each, and the same trace", () => {
  const p = project();
  p.start();
  p.declare(FIX, F, FIX, "not json", { v: 2, type: "finding", id: "F9", source: "C1" }, { v: 1, type: "finding", id: "a sentence, not an id", source: "C1" });
  p.end();
  assert.deepEqual(p.trace().pending.map((x) => x.why), ["call_unknown", "call_unknown"]);
  p.agent("QA", "qa-1", { tag: "C1" });
  p.stop("qa-1");
  p.agent("BE", "be-1", { tag: "C2" });
  p.end();
  p.end();
  assert.equal(p.trace().pending.length, 0);
  assert.equal(p.sql("SELECT * FROM decisions WHERE origin = 'declared' AND kind != 'label'").length, 2);
  assert.equal(JSON.stringify(p.trace()), JSON.stringify(p.trace()));
  assert.equal(parseRelations("x\n{}\n").rejected, 2);
});

await t("labels of another run do not resolve, and a label used twice names nothing", () => {
  const p = project();
  p.start("first", "s2");
  p.agent("X", "id-x", { tag: "C1", session: "s2" });
  p.start();
  p.agent("A", "id-a", { tag: "C2" });
  p.agent("B", "id-b", { tag: "C2" });
  p.declare(F, FIX);
  p.end();
  assert.deepEqual(p.trace().pending.map((x) => x.why), ["label_not_unique", "call_unknown"]);
  assert.equal(edgesOf(p.trace(), "correction_requested").length, 0);
});

await t("the export: filtered Mermaid of verified relations, codes only", () => {
  const p = scenario();
  p.declare(F, FIX);
  p.end();
  const trace = p.trace();
  const mermaid = toMermaid(trace, true);
  assert.match(mermaid, /correction_requested declared/);
  assert.ok(!/SECRET|toolu_|\/tmp\//.test(mermaid));
  const inferred = { ...trace, edges: [...trace.edges, { ...trace.edges[0], type: "depends_on", certainty: "INFERRED" }] };
  assert.ok(!toMermaid(inferred, true).includes("depends_on"));
  assert.ok(toMermaid(inferred).includes("depends_on INFERRED"));
});

await t("history has no reasons to invent; a queued message has no activation", () => {
  const trace = traceSession({ sessionId: "s", messages: [{ id: "q", at: 2, text: "SECRET", admission: "QUEUED" }, { id: "d", at: 3, text: "", admission: "DENIED" }, { id: "r", at: 4, text: "", admission: "RESUMED" }],
    agents: [{ toolUseId: "a", type: "mate-qa", status: "done", startedAt: 1, spans: [[1, 2], [4, 5]], triggers: ["a", "r"] }] }, "synthetic");
  assert.deepEqual(checkTrace(trace), []);
  assert.equal(trace.nodes.filter((x) => x.kind === "activation").length, 2);
  assert.equal(trace.nodes.filter((x) => x.kind === "policy").length, 0);
  assert.ok(!JSON.stringify(trace).includes("SECRET"));
});

// ---- older installs and data

await t("an M5.2 install is brought up to date; its data reads without invented reasons or declarations", () => {
  // M5.2 registered the same hook events: only the files differ.
  const p = project();
  const old = (f) => execFileSync("git", ["show", `d39cc84:resources/claude-native/${f}`], { cwd: ROOT, encoding: "utf8" });
  for (const f of ["mate-hook.mjs", "mate-state.mjs"]) writeFileSync(join(p.root, ".claude", "hooks", f), old(f));
  writeFileSync(join(p.root, ".claude", "skills", "mate-start", "SKILL.md"), old("mate-start.md"));
  p.start("old");
  p.agent("A", "id-a");
  p.stop("id-a");
  p.end();
  assert.equal(requestPause(p.root, p.key).ok, true);
  assert.equal(traceRun(p.root, p.key).nodes.filter((x) => x.kind === "policy").length, 0, "before the upgrade: no table");
  const r = installNative(p.root, templates);
  assert.equal(r.kept.filter((x) => /mate-(hook|state|start)|mate-start/.test(x)).length, 0, JSON.stringify(r.kept));
  assert.equal(hookCoverage(p.root), "current");
  assert.deepEqual(installNative(p.root, templates).created, []);
  assert.ok(denied(p.pre("M", "id-a")));
  assert.equal(p.policy("M").reason, "paused");
});

rmSync(tmp, { recursive: true, force: true });
console.log(`\n${count} trace checks passed`);
