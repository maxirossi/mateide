// Milestone 0.6: lifecycle states, notices, token reading and evidence. The base is the sanitized record of the first
// real Claude Code run (scripts/fixtures/lifecycle-run); no inference, no network, no Electron.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { analyzeSession, loopSessions, testRuns, wallMs } from "../src/lifecycle/analyze.ts";
import { engineNotice } from "../src/lifecycle/engineNotice.ts";
import { evidenceFiles, evidenceZip, sanitizer } from "../src/lifecycle/evidence.ts";
import { describe, WorkflowLifecycleManager } from "../src/lifecycle/manager.ts";
import { evaluate, parseResult, planProgress, VALIDATION_INCOMPLETE } from "../src/lifecycle/state.ts";
import { unzip } from "../src/lifecycle/zip.ts";
import { installNative } from "../src/claudeNative/project.ts";

const FIXTURE = fileURLToPath(new URL("./fixtures/lifecycle-run", import.meta.url));
const ID = readdirSync(FIXTURE).find((f) => f.endsWith(".jsonl")).slice(0, -6);
const tmp = mkdtempSync(join(tmpdir(), "mate-lifecycle-"));
let n = 0;
const t = async (name, fn) => {
  await fn();
  console.log(`ok  ${name}`);
  n++;
};

const real = analyzeSession(FIXTURE, ID);
const END = real.lastAt;
const PLAN = "AC1 AC2 AC3 AC4 AC5 AC6 AC7 AC8\n- [x] data\n- [x] backend\n- [x] ui\n- [x] readme\n- [x] review\n";
const plan = planProgress(PLAN);
const result = parseResult({ runId: "r1", status: "completed", requirementsTotal: 8, requirementsPassed: 8, testsExecuted: 78, testsPassed: 78, corrections: 1, summary: "done", pendingIssues: [] });
const state = (a, p = plan, native = null, r = result, now = END + 1000) => evaluate(a, p, native, r, now);
/** The real run cut at a moment: what MateIDE would have seen then. */
const at = (clock) => {
  const limit = Date.parse(`${new Date(END).toISOString().slice(0, 10)}T${clock}Z`);
  const dir = join(tmp, `at-${clock.replaceAll(":", "")}`);
  const cut = (file) => readFileSync(join(FIXTURE, file), "utf8").split("\n").filter((l) => l && Date.parse(JSON.parse(l).timestamp ?? 0) <= limit).join("\n") + "\n";
  mkdirSync(join(dir, ID, "subagents"), { recursive: true });
  writeFileSync(join(dir, `${ID}.jsonl`), cut(`${ID}.jsonl`));
  for (const f of readdirSync(join(FIXTURE, ID, "subagents"))) writeFileSync(join(dir, ID, "subagents", f), f.endsWith(".meta.json") ? readFileSync(join(FIXTURE, ID, "subagents", f)) : cut(join(ID, "subagents", f)));
  return { analysis: analyzeSession(dir, ID), dir, now: limit + 1000 };
};

await t("tokens are counted once per response and match the usage screen", () => {
  const sum = (b) => b.input + b.output + b.cacheRead + b.cacheWrite;
  assert.equal(sum(real.total), 4_972_875);
  assert.equal(real.total.output, 125_072);
  assert.equal(real.total.cacheRead, 4_444_799);
  assert.equal(sum(real.total) - sum(real.own), 1_215_967);
});

await t("agents: eight launches, the stopped one is cancelled, none is left running", () => {
  assert.equal(real.agents.length, 8);
  assert.equal(real.agents.filter((a) => a.status === "cancelled").length, 1);
  assert.equal(real.agents.filter((a) => a.status === "completed").length, 7);
  assert.equal(real.agents.find((a) => a.type === "mate-reviewer").spans.length, 2);
});

await t("parallel durations are not added twice", () => {
  assert.equal(wallMs([[0, 10], [5, 15], [20, 25]]), 20);
});

await t("test counts come from runner output, never from a sentence", () => {
  assert.equal(testRuns("all 52 tests pass", 1, "x").length, 0);
  assert.deepEqual(testRuns("Ran 52 tests in 0.8s\n\nFAILED (failures=2, errors=1)", 1, "x")[0].passed, 49);
});

await t("the real run without result.json is finished with incomplete validation", () => {
  const v = state(real, plan, null, null);
  assert.equal(v.state, "COMPLETED_WITH_WARNINGS");
  assert.equal(v.label, VALIDATION_INCOMPLETE);
});

await t("full completion needs a result that matches what was observed", () => {
  assert.equal(state(real).state, "COMPLETED");
  assert.equal(state(real, plan, null, { ...result, testsExecuted: 500, testsPassed: 500 }).label, VALIDATION_INCOMPLETE);
  assert.equal(state(real, plan, null, { ...result, pendingIssues: ["no Firefox"] }).label, "COMPLETED_WITH_WARNINGS");
  assert.equal(state(real, plan, null, { ...result, status: "failed" }).state, "FAILED");
  assert.equal(parseResult({ status: "completed", requirementsTotal: 1, requirementsPassed: 2, testsExecuted: 0, testsPassed: 0 }), null);
});

await t("turn ended with a subagent working is still running", () => {
  const mid = at("12:53:00");
  assert.equal(mid.analysis.turnOpen, false);
  assert.equal(state(mid.analysis, { done: 1, total: 5, requirements: 8 }, null, null, mid.now).state, "RUNNING");
});

await t("reviewer working is validating; a fix after the review is correcting", () => {
  const review = at("13:00:30");
  assert.equal(state(review.analysis, { done: 4, total: 5, requirements: 8 }, null, null, review.now).state, "VALIDATING");
  const fix = at("13:02:00");
  assert.equal(state(fix.analysis, { done: 4, total: 5, requirements: 8 }, null, null, fix.now).state, "CORRECTING");
});

await t("turn ended with pending tasks waits for the person, not completed", () => {
  assert.equal(state(real, { done: 3, total: 5, requirements: 8 }).state, "WAITING_USER");
});

await t("a lost ending never becomes success", () => {
  const mid = at("12:53:00");
  assert.equal(state(mid.analysis, plan, null, result, mid.now + 3_600_000).state, "INTERRUPTED");
  assert.equal(state(mid.analysis, plan, { status: "interrupted", waiting: null, reason: null }, result, mid.now).state, "INTERRUPTED");
});

await t("permission, usage limit and cancellation come from the hook", () => {
  assert.equal(state(real, plan, { status: "running", waiting: "permission", reason: null }).state, "WAITING_PERMISSION");
  assert.equal(state(real, plan, { status: "paused_usage_limit", waiting: null, reason: null }).state, "PAUSED_USAGE_LIMIT");
  assert.equal(state(real, plan, { status: "cancelled", waiting: null, reason: null }).state, "CANCELLED");
});

/** A project folder, a transcript folder that can be advanced, and a manager over both. */
function rig(name) {
  const root = join(tmp, name, "mate-notes");
  const transcripts = join(tmp, name, "transcripts");
  mkdirSync(join(root, ".mateide", "native"), { recursive: true });
  const notices = [];
  const box = { now: 0 };
  const open = () => new WorkflowLifecycleManager({ file: join(tmp, name, "lifecycle.sqlite"), projectDir: () => transcripts, notify: (x) => notices.push(x), now: () => box.now });
  const load = (clock, planText) => {
    const step = at(clock);
    rmSync(transcripts, { recursive: true, force: true });
    cpSync(step.dir, transcripts, { recursive: true });
    writeFileSync(join(root, ".mateide", "native", "plan.md"), planText);
    box.now = step.now;
  };
  return { root, transcripts, notices, box, open, load };
}

await t("one completion notice, none per subagent, and none again after a restart", () => {
  const r = rig("done");
  r.load("12:53:00", "- [x] a\n- [ ] b\n");
  let m = r.open();
  m.watch(r.root);
  for (const clock of ["12:53:00", "12:55:00", "12:58:40", "13:02:00"]) {
    r.load(clock, "- [x] a\n- [ ] b\n");
    m.scan();
    m.scan();
  }
  assert.equal(r.notices.length, 0);
  r.load("13:10:00", PLAN);
  m.scan();
  assert.equal(r.notices.length, 0, "a final state is confirmed by a second look");
  m.scan();
  m.scan();
  assert.equal(r.notices.length, 1);
  assert.equal(r.notices[0].kind, "completion");
  assert.match(r.notices[0].body, /sin validación suficiente.*8 delegaciones · 131 herramientas/);
  m.close();
  m = r.open();
  m.scan();
  m.scan();
  assert.equal(r.notices.length, 1);
  assert.equal(m.list(r.root)[0].state, "COMPLETED_WITH_WARNINGS");
  m.close();
});

await t("a run that ended while MateIDE was closed is told after restarting", () => {
  const r = rig("closed");
  r.load("12:55:00", "- [ ] b\n");
  let m = r.open();
  m.watch(r.root);
  m.scan();
  m.close();
  r.load("13:10:00", PLAN);
  m = r.open();
  m.scan();
  m.scan();
  assert.equal(r.notices.length, 1);
  m.close();
});

await t("history found on first sight is not announced", () => {
  const r = rig("history");
  r.load("13:10:00", PLAN);
  r.box.now += 86_400_000;
  const m = r.open();
  m.watch(r.root);
  m.scan();
  m.scan();
  assert.equal(r.notices.length, 0);
  m.close();
});

await t("a later run's plan does not rewrite what an earlier one did", () => {
  const r = rig("older");
  r.load("13:10:00", "- [ ] the next requirement\n");
  const db = new DatabaseSync(join(r.root, ".mateide", "native", "state.sqlite"));
  db.exec("CREATE TABLE runs (id INTEGER PRIMARY KEY, session_id TEXT, status TEXT, reason TEXT, plan TEXT, updated_at TEXT)");
  const add = db.prepare("INSERT INTO runs (session_id, status, plan, updated_at) VALUES (?,?,?,?)");
  add.run(ID, "finished", PLAN, new Date(END).toISOString());
  add.run("other-session", "running", "- [ ] the next requirement", new Date(END).toISOString());
  db.close();
  const w = describe(r.root, analyzeSession(r.transcripts, ID), r.box.now);
  assert.equal(`${w.tasksDone}/${w.tasksTotal}`, "5/5");
});

await t("notification settings are respected and saved", () => {
  const r = rig("prefs");
  const m = r.open();
  m.setPrefs({ completion: false });
  m.send({ key: "a", kind: "completion", title: "t", body: "b", root: "r", workflow: "w" });
  m.send({ key: "b", kind: "error", title: "t", body: "b", root: "r", workflow: "w" });
  assert.deepEqual(r.notices.map((x) => x.kind), ["error"]);
  assert.equal(m.prefs().completion, false);
  m.setPrefs({ desktop: false });
  m.send({ key: "c", kind: "error", title: "t", body: "b", root: "r", workflow: "w" });
  assert.equal(r.notices.length, 1);
  m.close();
});

await t("the automatic loop only announces what is worth it", () => {
  const event = (type) => ({ eventId: type, runId: "r", type, data: {} });
  assert.equal(engineNotice(event("agent.completed"), "/x/p"), null);
  assert.equal(engineNotice(event("run.completed"), "/x/p").kind, "completion");
  assert.equal(engineNotice(event("permission.requested"), "/x/p").kind, "intervention");
});

await t("hook: ids, background agents, a second start and waiting are recorded", () => {
  const root = join(tmp, "hook");
  mkdirSync(root);
  const hook = fileURLToPath(new URL("../resources/claude-native/mate-hook.mjs", import.meta.url));
  const env = { PATH: process.env.PATH, CLAUDE_PROJECT_DIR: root };
  const send = (event) => execFileSync(process.execPath, [hook], { env, input: JSON.stringify({ session_id: "s1", ...event }), stdio: ["pipe", "pipe", "ignore"] }).toString();
  send({ hook_event_name: "UserPromptSubmit", prompt: "/mate-start" });
  send({ hook_event_name: "PreToolUse", tool_use_id: "t0", tool_input: { subagent_type: "mate-database" } });
  const out = send({ hook_event_name: "UserPromptSubmit", prompt: "/mate-start build it" });
  assert.match(out, /MateIDE run id: [\w-]+\./);
  writeFileSync(join(root, ".mateide", "runs", /run id: ([\w-]+)\./.exec(out)[1], "plan.md"), "- [x] a\n");
  send({ hook_event_name: "PreToolUse", tool_use_id: "t1", tool_input: { subagent_type: "mate-backend" } });
  send({ hook_event_name: "PreToolUse", tool_use_id: "t1", tool_input: { subagent_type: "mate-backend" } }); // a hook delivered twice
  send({ hook_event_name: "PostToolUse", tool_use_id: "t1", tool_response: { status: "async_launched", agentId: "ag1" } });
  send({ hook_event_name: "PostToolUse", tool_use_id: "t1", tool_response: { status: "async_launched", agentId: "ag1" } });
  const rows = () => {
    const code = `const {DatabaseSync}=require("node:sqlite");const d=new DatabaseSync(${JSON.stringify(join(root, ".mateide/native/state.sqlite"))});console.log(JSON.stringify({runs:d.prepare("select status,waiting,run_key from runs order by id").all(),del:d.prepare("select status from delegations order by rowid").all()}))`;
    return JSON.parse(execFileSync(process.execPath, ["-e", code], { stdio: ["ignore", "pipe", "ignore"] }).toString());
  };
  send({ hook_event_name: "Stop" });
  assert.deepEqual(rows().runs.map((x) => x.status), ["cancelled", "running"]);
  assert.deepEqual(rows().del.map((x) => x.status), ["cancelled", "running"]);
  send({ hook_event_name: "Notification", notification_type: "permission_prompt" });
  assert.equal(rows().runs[1].waiting, "permission");
  send({ hook_event_name: "SubagentStop", agent_id: "ag1" });
  send({ hook_event_name: "Stop" });
  assert.equal(rows().del[1].status, "done");
  assert.equal(rows().runs[1].status, "finished");
});

await t("the installer refreshes only files of its own that nobody edited", () => {
  const root = join(tmp, "install");
  mkdirSync(join(root, ".claude", "hooks"), { recursive: true });
  writeFileSync(join(root, ".claude", "hooks", "mate-hook.mjs"), "// mine\n");
  const res = installNative(root, fileURLToPath(new URL("../resources/claude-native", import.meta.url)));
  assert.ok(res.ok && res.kept.includes(".claude/hooks/mate-hook.mjs"));
});

await t("evidence: complete, sanitized and limited to the project", () => {
  const r = rig("evidence");
  r.load("13:10:00", PLAN);
  writeFileSync(join(r.root, "app.py"), `# ${r.root}\nAPI_KEY = "abcdefgh12345678"\n# someone@example.com\n`);
  writeFileSync(join(r.root, ".env"), "SECRET=1\n");
  const a = analyzeSession(r.transcripts, ID);
  const w = { ...describe(r.root, a, r.box.now), files: ["app.py", ".env"] };
  const files = unzip(evidenceZip(w, a));
  assert.equal(files.size, evidenceFiles(w, a).length);
  const all = [...files.values()].join("\n");
  assert.ok(!all.includes(r.root) && !all.includes("someone@example.com") && !all.includes("abcdefgh12345678"));
  assert.ok(files.has("10-project-files/app.py") && !files.has("10-project-files/.env"));
  for (const name of ["01-prompt.md", "03-events.json", "04-delegations.json", "07-requirements.md", "08-tests.json", "11-tokens.json", "13-final-report.md", "14-workflow.mmd"]) assert.ok(files.has(name), name);
  assert.equal(sanitizer(r.root)("Bearer abcdefghijklmnop1234"), "Bearer <secret>");
  assert.ok(existsSync(r.root) && loopSessions(r.transcripts).includes(ID));
});

rmSync(tmp, { recursive: true, force: true });
console.log(`\n${n} lifecycle tests passed`);
