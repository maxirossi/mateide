// The Execution view: per-run isolation, pause, plan editing, closing and the event stream. The real hook is driven with
// the events Claude Code sends; transcripts are fixtures. No inference, no network, no Electron.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { installNative } from "../src/claudeNative/project.ts";
import { activeMs, editPlan, mergeEvents, parsePlan, percent } from "../src/execution/model.ts";
import { cancelPause, listRuns, reconcile, requestPause, savePlan, snapshot, SILENT_MS } from "../src/execution/store.ts";

const templates = fileURLToPath(new URL("../resources/claude-native", import.meta.url));
const tmp = mkdtempSync(join(tmpdir(), "mate-execution-view-"));
let n = 0;
const t = async (name, fn) => {
  await fn();
  console.log(`ok  ${name}`);
  n++;
};
const none = () => null;

function project(name) {
  const root = join(tmp, name);
  mkdirSync(root);
  installNative(root, templates);
  const hook = join(root, ".claude", "hooks", "mate-hook.mjs");
  const send = (session, hook_event_name, event = {}) =>
    spawnSync(process.execPath, [hook], { input: JSON.stringify({ session_id: session, cwd: root, hook_event_name, ...event }), env: { PATH: process.env.PATH, CLAUDE_PROJECT_DIR: root }, encoding: "utf8" });
  const start = (session, requirement) => {
    const r = send(session, "UserPromptSubmit", { prompt: `/mate-start ${requirement}` });
    return /run id: ([\w-]+)\./.exec(r.stdout)[1];
  };
  const plan = (key, text) => writeFileSync(join(root, ".mateide", "runs", key, "plan.md"), text);
  const delegate = (session, id, task, agent = "mate-backend") => send(session, "PreToolUse", { tool_use_id: id, tool_input: { subagent_type: agent, description: task } });
  const finish = (session, id) => send(session, "PostToolUse", { tool_use_id: id, tool_response: {} });
  const snap = (key, since = 0, analysis = none, now = Date.now()) => snapshot(root, key, since, analysis, now);
  const result = (key) => JSON.parse(readFileSync(join(root, ".mateide", "runs", key, "result.json"), "utf8"));
  return { root, send, start, plan, delegate, finish, snap, result };
}

const tasks = (done, total = 20) => Array.from({ length: total }, (_, i) => `- [${i < done ? "x" : " "}] T${i + 1}: tarea ${i + 1} (owner: mate-backend)`).join("\n");
const PLAN = (done) => `Requisito\n- AC1: entra ✓\n- AC2: sale\n\n${tasks(done)}\n`;

await t("15 of 20 tasks is 75 %, and requirements are counted apart", () => {
  const p = project("progress");
  const a = p.start("s1", "uno");
  p.plan(a, PLAN(15));
  p.delegate("s1", "d1", "T16: tarea 16");
  const { metrics: m } = p.snap(a);
  assert.deepEqual([m.done, m.total, m.percent, m.requirementsPassed, m.requirementsTotal, m.activeAgents], [15, 20, 75, 1, 2, 1]);
  assert.equal(m.currentTask, "T16 · tarea 16");
  assert.equal(percent(0, 0), null);
});

await t("two sessions in one folder never share plan, delegations, events or result", () => {
  const p = project("two");
  const a = p.start("s1", "integración");
  p.plan(a, "- [ ] T1: solo de A\n");
  const b = p.start("s2", "oauth");
  assert.notEqual(a, b);
  p.delegate("s2", "b1", "T1: de B");
  p.delegate("s1", "a1", "T1: de A");
  p.plan(b, "- [ ] T1: solo de B\n- [ ] T2: otra\n");
  p.send("s1", "Stop");
  p.send("s2", "Stop");
  const [x, y] = [p.snap(a), p.snap(b)];
  assert.deepEqual(x.plan.tasks.map((k) => k.text), ["solo de A"]);
  assert.deepEqual(y.plan.tasks.map((k) => k.text), ["solo de B", "otra"]);
  assert.deepEqual([x.agents.map((k) => k.id), y.agents.map((k) => k.id)], [["a1"], ["b1"]]);
  assert.ok(x.events.every((e) => !String(e.detail).includes("de B")));
  assert.deepEqual([x.run.sessions, y.run.sessions], [["s1"], ["s2"]]);
  p.send("s1", "SessionEnd");
  assert.equal(p.result(a).runId, a);
  assert.equal(existsSync(join(p.root, ".mateide", "runs", b, "result.json")), false);
});

await t("a session without a plan shows no data, and never another run's plan", () => {
  const p = project("noplan");
  const a = p.start("s1", "uno");
  p.plan(a, PLAN(3));
  p.delegate("review", "r1", "revisar un PR", "mate-reviewer");
  const stray = listRuns(p.root).find((r) => r.key !== a);
  assert.equal(stray.ambiguous, true);
  assert.equal(stray.requirement, "");
  const s = p.snap(stray.key);
  assert.equal(s.plan, null);
  assert.deepEqual([s.metrics.total, s.metrics.percent, s.metrics.requirementsTotal], [null, null, null]);
  assert.equal(s.controls.pause, "ambiguous");
});

await t("pause is requested, blocks new delegations and is confirmed only at a safe point", () => {
  const p = project("pause");
  const a = p.start("s1", "uno");
  p.plan(a, PLAN(1));
  p.delegate("s1", "d1", "T2: tarea 2");
  assert.deepEqual(requestPause(p.root, a), { ok: true });
  assert.equal(p.snap(a).run.status, "pause_requested");
  assert.equal(savePlan(p.root, a, 1, [{ id: "T3", text: "x" }], false).ok, false, "no editing before the confirmation");
  const denied = p.delegate("s1", "d2", "T3: tarea 3");
  assert.equal(JSON.parse(denied.stdout).hookSpecificOutput.permissionDecision, "deny");
  p.send("s1", "Stop");
  assert.equal(p.snap(a).run.status, "pause_requested", "an agent is still working");
  p.finish("s1", "d1");
  p.send("s1", "Stop");
  assert.equal(p.snap(a).run.status, "paused");
});

await t("an idle run is paused at once, and a request can be cancelled", () => {
  const p = project("idle");
  const a = p.start("s1", "uno");
  requestPause(p.root, a);
  assert.equal(p.snap(a).run.status, "pause_requested");
  assert.deepEqual(cancelPause(p.root, a), { ok: true });
  assert.equal(p.snap(a).run.status, "running");
  p.plan(a, PLAN(1));
  p.send("s1", "Stop");
  requestPause(p.root, a);
  assert.equal(p.snap(a).run.status, "paused");
});

await t("editing: pending only, expected version, started tasks replaced, criteria untouched; then resume", () => {
  const p = project("edit");
  const a = p.start("s1", "uno");
  p.plan(a, PLAN(2));
  p.delegate("s1", "d3", "T3: tarea 3");
  p.finish("s1", "d3");
  requestPause(p.root, a);
  p.send("s1", "Stop");
  const v = p.snap(a).plan.version;
  assert.equal(savePlan(p.root, a, v, [{ id: "T1", text: "otra" }], false).error, "approved");
  assert.equal(savePlan(p.root, a, v, [{ id: "T3", text: "rehacer" }], false).error, "started");
  assert.equal(savePlan(p.root, a, v, [{ id: "T4", text: "dos\nlíneas" }], false).error, "invalid");
  assert.deepEqual(savePlan(p.root, a, v, [{ id: "T4", text: "nueva cuatro" }, { id: "T3", text: "rehacer" }], true), { ok: true });
  assert.equal(savePlan(p.root, a, v, [{ id: "T5", text: "tarde" }], false).error, "conflict");
  const s = p.snap(a);
  assert.equal(s.plan.version, v + 1);
  assert.deepEqual(s.plan.tasks.slice(2, 4).map((k) => [k.id, k.text]), [["T21", "rehacer"], ["T4", "nueva cuatro"]]);
  assert.equal(s.plan.tasks.length, 20, "nothing duplicated");
  assert.equal(s.plan.history[0].changes.find((c) => c.id === "T3").replacedBy, "T21");
  assert.ok(readFileSync(join(p.root, ".mateide", "runs", a, "plan.md"), "utf8").includes("- AC1: entra ✓\n- AC2: sale"));

  // The orchestrator changing the file behind the screen is a conflict too.
  p.plan(a, PLAN(3));
  assert.equal(savePlan(p.root, a, v + 1, [{ id: "T9", text: "x" }], false).error, "conflict");

  const resumed = p.send("s2", "UserPromptSubmit", { prompt: `/mate-resume ${a}` });
  assert.match(resumed.stdout, new RegExp(`run id: ${a}\\..*Resume from plan version ${v + 2}`, "s"));
  const after = p.snap(a);
  assert.deepEqual([after.run.status, after.run.sessions.sort()], ["running", ["s1", "s2"]]);
  assert.equal(listRuns(p.root).length, 1);
});

await t("resume with several open runs refuses to guess", () => {
  const p = project("resume");
  const a = p.start("s1", "uno");
  const b = p.start("s2", "dos");
  const r = p.send("s3", "UserPromptSubmit", { prompt: "/mate-resume" });
  assert.equal(r.status, 2);
  assert.ok(r.stderr.includes(a) && r.stderr.includes(b));
});

await t("closing writes one result.json per run and never replaces it", () => {
  const p = project("close");
  const a = p.start("s1", "uno");
  p.plan(a, PLAN(2));
  p.send("s1", "SessionEnd");
  const first = p.result(a);
  assert.deepEqual([first.status, first.closedBy, first.requirementsPassed, first.requirementsTotal], ["partial", "mateide", 1, 2]);
  p.send("s1", "SessionEnd");
  assert.deepEqual(p.result(a), first);
  p.send("s2", "UserPromptSubmit", { prompt: "/mate-resume" });
  assert.equal(existsSync(join(p.root, ".mateide", "runs", a, "result.json")), false, "the stub gives way");
});

await t("20 of 20 is not final approval", () => {
  const p = project("qa");
  const a = p.start("s1", "uno");
  p.plan(a, PLAN(20));
  p.delegate("s1", "q1", "T20: QA", "mate-qa");
  let s = p.snap(a);
  assert.deepEqual([s.metrics.percent, s.run.status, s.approval.approved], [100, "running", false]);
  p.finish("s1", "q1");
  p.send("s1", "Stop");
  s = p.snap(a);
  assert.equal(s.run.status, "finished");
  assert.equal(s.approval.approved, false);
  assert.ok(s.approval.missing.length);
});

await t("events: a snapshot, then only the new ones; repeated and late ones are placed once", () => {
  const p = project("events");
  const a = p.start("s1", "uno");
  p.delegate("s1", "d1", "T1: a");
  p.delegate("s1", "d1", "T1: a"); // the same hook event twice
  const first = p.snap(a);
  assert.equal(first.events.filter((e) => e.type === "delegation.started").length, 1);
  p.finish("s1", "d1");
  const next = p.snap(a, first.lastSeq);
  assert.deepEqual(next.events.map((e) => e.type), ["delegation.finished"]);
  const e = (id, seq, at) => ({ id, seq, at, type: "x", agent: null, task: null, detail: null, evidence: null });
  assert.deepEqual(mergeEvents([e("a", 1, 10), e("c", 3, 30)], [e("c", 3, 30), e("b", 4, 20)]).map((x) => x.id), ["a", "b", "c"]);
});

await t("active time leaves pauses out", () => {
  const e = (type, at) => ({ id: type + at, seq: at, at, type, agent: null, task: null, detail: null, evidence: null });
  assert.equal(activeMs([e("run.started", 0), e("turn.ended", 100), e("run.paused", 100), e("run.resumed", 1000)], 1050), 150);
  assert.equal(activeMs([], 5), null);
});

await t("silence says nothing about success; a process that is gone is closed once", () => {
  const p = project("gone");
  const a = p.start("s1", "uno");
  p.delegate("s1", "d1", "T1: a");
  // Whatever process ran the hook here, this run has none recorded.
  const forget = new DatabaseSync(join(p.root, ".mateide", "native", "state.sqlite"));
  forget.exec("UPDATE runs SET pid = NULL, pid_start = NULL");
  forget.close();
  const late = p.snap(a, 0, none, Date.now() + SILENT_MS + 1000);
  assert.deepEqual([late.run.status, late.life.silent, late.metrics.activeAgents, late.agents[0].status], ["running", true, null, "unknown"]);
  assert.deepEqual(reconcile(p.root), [], "an unknown process is left alone");
  if (process.platform !== "linux") return;
  const db = new DatabaseSync(join(p.root, ".mateide", "native", "state.sqlite"));
  db.prepare("UPDATE runs SET pid = 999999999, pid_start = '1'").run();
  db.close();
  assert.deepEqual(reconcile(p.root), [a]);
  assert.deepEqual(reconcile(p.root), []);
  assert.deepEqual([p.snap(a).run.status, p.result(a).closedBy], ["interrupted", "mateide"]);
});

await t("secrets are not shown", () => {
  const p = project("secrets");
  const a = p.start("s1", "usar API_KEY=abcdefgh12345678");
  p.delegate("s1", "d1", "T1: token=abcdefgh12345678");
  assert.ok(!JSON.stringify(p.snap(a)).includes("abcdefgh12345678"));
});

await t("a database from an earlier hook is history: no pause, and it says why", () => {
  const root = join(tmp, "old");
  mkdirSync(join(root, ".mateide", "native"), { recursive: true });
  const db = new DatabaseSync(join(root, ".mateide", "native", "state.sqlite"));
  db.exec(`CREATE TABLE runs (id INTEGER PRIMARY KEY, session_id TEXT, requirement TEXT, status TEXT, reason TEXT, last_agent TEXT, plan TEXT, started_at TEXT, updated_at TEXT);
    CREATE TABLE delegations (id TEXT PRIMARY KEY, run_id INTEGER, agent TEXT, task TEXT, status TEXT, result TEXT, started_at TEXT, ended_at TEXT);
    INSERT INTO runs VALUES (1,'s','viejo','running',NULL,NULL,'- [ ] a','2026-12-28T00:00:00Z','2026-12-28T00:00:00Z');`);
  db.close();
  const [run] = listRuns(root);
  assert.equal(run.ambiguous, true);
  const s = snapshot(root, run.key, 0, none);
  assert.equal(s.controls.pause, "old_hook");
  assert.equal(requestPause(root, run.key).ok, false);
  assert.deepEqual(listRuns(join(tmp, "nothing")), [], "another project has no runs");
});

await t("editPlan keeps every line it was not asked about", () => {
  const text = "# t\n- AC1: x\n- [ ] sin id\nnota\n";
  const r = editPlan(text, [{ id: "#1", text: "con texto" }], new Set(), false);
  assert.equal(r.content, "# t\n- AC1: x\n- [ ] con texto\nnota\n");
  assert.equal(parsePlan(r.content).tasks[0].text, "con texto");
});

rmSync(tmp, { recursive: true, force: true });
console.log(`\n${n} execution view checks passed`);
