// Tests of FL-04 (Mission Control): the pure model of the screen, driven by synthetic sessions and, end to end, by the real
// observation service over synthetic transcripts. Nothing here reads ~/.claude, a real session or any note.
// Run: node scripts/test-mission.mjs
import assert from "node:assert/strict";
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { pathToFileURL } from "node:url";
import { build } from "esbuild";

const tmp = realpathSync(mkdtempSync(join(tmpdir(), "mateide-mission-")));
const cache = join(process.cwd(), "node_modules", ".cache", "mateide-mission-test");
mkdirSync(cache, { recursive: true });
const src = (f) => JSON.stringify(join(process.cwd(), "src", f));
writeFileSync(join(cache, "lib.ts"), ["renderer/missionModel", "renderer/attentionView", "renderer/liveSort", "main/observe/service", "main/observe/procs", "main/transcript"].map((f) => `export * from ${src(f + ".ts")};`).join("\n"));
await build({ entryPoints: [join(cache, "lib.ts")], bundle: true, platform: "node", format: "esm", outfile: join(cache, "lib.mjs"), packages: "external", logLevel: "silent" });
const M = await import(pathToFileURL(join(cache, "lib.mjs")).href);

let n = 0;
const t = async (name, fn) => { await fn(); n++; console.log(`ok  ${name}`); };

// ---------- synthetic observed sessions ----------
const NOW = Date.UTC(2026, 11, 13, 15, 0, 0);
const f = (value, provenance = "observed") => ({ value, provenance, source: "test" });
const uuid = () => randomUUID();
let seq = 0;
const agent = (o = {}) => ({ id: o.id ?? `a${++seq}`, kind: "subagent", agentType: f("implementor-back"), description: "TASK-010 build", parentId: f(null, "unknown"), childIds: [], orchestrator: f(false), model: f("m"), state: "running", rollup: "running", stateReason: "", activity: null, source: { availability: "available", lastReadMs: NOW, history: "complete" }, startedAt: f(NOW - 60_000), lastActivityMs: NOW, endedAt: f(null, "unknown"), lastAction: "Edit", lastTool: "Edit", lastError: f(null, "unknown"), toolCalls: 3, inputTokens: 1, outputTokens: 1, tasks: f(["TASK-010"]), specId: f(null, "unknown"), cycle: f(null, "unknown"), background: false, activeDescendants: 0, ...o });
const att = (o = {}) => ({ id: o.id ?? `att-${++seq}`, kind: "structured-question", status: "pending", confidence: "confirmed", sessionKey: "k", agentId: "main", parentAgentId: null, toolUseId: "tu", messageId: "m", eventAt: NOW - 5 * 60_000, detectedAt: NOW, closedAt: null, source: "AskUserQuestion sin resultado", questions: [{ text: "¿Qué enfoque usamos?", header: "Enfoque", multiSelect: false, options: [{ label: "A", description: "da" }, { label: "B", description: "db" }] }], excerpt: "", alternatives: [], processEnded: false, ...o });
const sess = (o = {}) => {
  const id = o.id ?? uuid();
  const key = o.key ?? `repo|${o.wt ?? "main"}|${id}`;
  const wt = o.wt ?? "main";
  const attention = (o.attention ?? []).map((a) => ({ ...a, sessionKey: key, agentId: a.agentId === "main" || !a.agentId ? id : a.agentId }));
  return {
    key, id, repoId: "repo", worktreeId: f(wt), worktreePath: f(wt === "main" ? "/w/repo" : `/w/repo-${wt}`), cwd: f(o.cwd ?? (wt === "main" ? "/w/repo" : `/w/repo-${wt}`)), branch: f(`feat/${wt}`),
    title: o.title ?? `Sesión ${id.slice(0, 4)}`, startedAt: NOW - 600_000, lastActivityMs: NOW - 1000, state: "running", stateReason: "", source: { availability: "available", lastReadMs: NOW, history: "complete" },
    process: { presence: "unknown", pid: null, reportedStatus: null, verified: false, source: "" }, ...o, attention,
    agents: o.agents ?? [agent({ id, kind: "main", description: "", agentType: f(null, "unknown"), tasks: f(null, "unknown") })],
  };
};
const asst = (o) => att({ kind: "possible-question", confidence: "inferred", questions: [], excerpt: "¿Aprobás A2 + B1?", alternatives: ["A2", "B1"], source: "texto libre", ...o });

// ---------- counters ----------
await t("a session with three pending questions is one session needing intervention and three requests", () => {
  const s = sess({ attention: [att(), att(), att()] });
  const c = M.countersOf([s], NOW);
  assert.equal(c.sessionsNeeding, 1);
  assert.equal(c.confirmed, 3);
  assert.equal(c.sessions, 1);
});

await t("sessions, agents and requests are different counts, and the indicators overlap on purpose", () => {
  const id = uuid();
  const s1 = sess({ id, attention: [att({ agentId: "main" })], agents: [agent({ id, kind: "main", state: "running" }), agent({ id: "x1" }), agent({ id: "x2", state: "failed", rollup: "failed" })] });
  const s2 = sess({ state: "inactive", attention: [asst()] });
  const s3 = sess({ state: "completed" });
  const c = M.countersOf([s1, s2, s3], NOW);
  assert.equal(c.sessions, 3);
  assert.equal(c.activeSessions, 1);
  assert.equal(c.inactiveSessions, 1);
  assert.equal(c.workingAgents, 4, "the main thread and x1 of s1, plus the two main threads the fixture leaves running: agents are counted, not sessions");
  assert.equal(c.errorAgents, 1);
  assert.equal(c.errorSessions, 1);
  assert.equal(c.confirmed, 1);
  assert.equal(c.possible, 1);
  assert.equal(c.sessionsNeeding, 2);
  // the same session is counted as active AND as waiting: the indicators are not categories
  assert.ok(M.matchesFocus(s1, "active", NOW) && M.matchesFocus(s1, "confirmed", NOW) && M.matchesFocus(s1, "errors", NOW) && M.matchesFocus(s1, "working", NOW));
  assert.ok(!M.matchesFocus(s2, "confirmed", NOW) && M.matchesFocus(s2, "possible", NOW) && M.matchesFocus(s2, "inactive", NOW));
});

await t("a request that shows up twice (a replayed update, a copy of the session) counts once", () => {
  const a = att({ id: "att-dup" });
  const s = sess({ attention: [a] });
  const copy = { ...s, key: s.key + "x" }; // the same request id carried by another object of the same session
  const c = M.countersOf([s, copy], NOW);
  assert.equal(c.confirmed, 1);
  assert.equal(M.attentionItems([s, copy], null).length, 1);
});

await t("answered, cancelled and superseded requests are not pending and not counted", () => {
  const s = sess({ attention: [att({ status: "resolved" }), att({ status: "cancelled" }), att({ status: "superseded" }), att({ status: "unknown", confidence: "unknown" })] });
  const c = M.countersOf([s], NOW);
  assert.equal(c.confirmed + c.possible, 0);
  assert.equal(c.sessionsNeeding, 0);
});

await t("finished agents count only with an observed end inside the last hour", () => {
  const ok = agent({ state: "completed", rollup: "completed", endedAt: f(NOW - 10 * 60_000) });
  const old = agent({ state: "completed", rollup: "completed", endedAt: f(NOW - 3 * 3600_000) });
  const guess = agent({ state: "completed", rollup: "completed", endedAt: f(NOW - 60_000, "inferred") });
  const none = agent({ state: "completed", rollup: "completed", endedAt: f(null, "unknown") });
  const s = sess({ agents: [agent({ kind: "main" }), ok, old, guess, none] });
  assert.equal(M.countersOf([s], NOW).finishedAgents, 1, "an absence of evidence is not a successful finish");
});

// ---------- attention centre ----------
await t("confirmed and inferred are separated; confirmed first, then the longest wait; unknown dates last", () => {
  const a1 = att({ id: "c-new", eventAt: NOW - 60_000 });
  const a2 = att({ id: "c-old", eventAt: NOW - 3600_000 });
  const p1 = asst({ id: "p-older", eventAt: NOW - 7200_000 });
  const u = att({ id: "c-unknown", eventAt: 0 });
  const items = M.attentionItems([sess({ attention: [a1, p1] }), sess({ attention: [a2, u] })], "confirmed-first");
  assert.deepEqual(items.map((x) => x.a.id), ["c-old", "c-new", "c-unknown", "p-older"]);
  const { confirmed, possible } = M.partition(items);
  assert.equal(confirmed.length, 3);
  assert.equal(possible.length, 1);
  const byWait = M.attentionItems([sess({ attention: [a1, p1] }), sess({ attention: [a2, u] })], "wait");
  assert.deepEqual(byWait.map((x) => x.a.id), ["p-older", "c-old", "c-new", "c-unknown"]);
  assert.equal(M.hasDate(u), false);
});

await t("the order does not depend on the clock or on the order the sessions arrive in", () => {
  const A = sess({ attention: [att({ id: "z", eventAt: NOW - 1000 })] }), B = sess({ attention: [att({ id: "y", eventAt: NOW - 9000 })] });
  assert.deepEqual(M.attentionItems([A, B], null).map((x) => x.a.id), M.attentionItems([B, A], null).map((x) => x.a.id));
});



await t("a request that was answered while open stays, marked, until closed; a vanished session keeps the last copy", () => {
  const a = att({ id: "open-1" });
  const s = sess({ attention: [a] });
  const last = new Map();
  const open = new Set(["open-1"]);
  let r = M.holdOpen(M.attentionItems([s], null), [s], open, last, "confirmed-first");
  assert.equal(r.items.length, 1);
  assert.equal(r.held, 0);
  const resolved = sess({ key: s.key, id: s.id, attention: [{ ...a, status: "resolved", closedAt: NOW }] });
  r = M.holdOpen(M.attentionItems([resolved], null), [resolved], open, last, "confirmed-first");
  assert.equal(r.items.length, 1, "it did not disappear");
  assert.equal(r.items[0].a.status, "resolved");
  assert.equal(r.held, 1);
  assert.equal(M.countersOf([resolved], NOW).confirmed, 0, "but it no longer counts as pending");
  r = M.holdOpen([], [], open, last, null, "confirmed-first");
  assert.equal(r.items[0].gone, true);
  r = M.holdOpen([], [], new Set(), last, null, "confirmed-first");
  assert.equal(r.items.length, 0, "closing it releases it");
});

await t("copy helpers return plain text of the question and the options", () => {
  const a = att({ questions: [{ text: "¿A o B?", header: "H", multiSelect: false, options: [{ label: "A", description: "primera" }, { label: "B", description: "" }] }] });
  assert.equal(M.copyQuestion(a), "[H] ¿A o B?");
  assert.equal(M.copyAlternatives(a), "- A: primera\n- B");
  const p = asst();
  assert.equal(M.copyAlternatives(p), "- A2\n- B1");
});

// ---------- scope ----------
await t("scope by workspace filters sessions, counters and requests, and two repos never mix", () => {
  const a = sess({ wt: "main", attention: [att()] }), b = sess({ wt: "feat-b", attention: [att(), att()] });
  const other = { ...sess({ wt: "main", attention: [att()] }), repoId: "other-repo", key: "other-repo|main|zzz" };
  assert.equal(M.inScope([a, b], "feat-b").length, 1);
  assert.equal(M.countersOf(M.inScope([a, b], "feat-b"), NOW).confirmed, 2);
  assert.equal(M.countersOf(M.inScope([a, b], "all"), NOW).confirmed, 3);
  assert.equal(M.countersOf(M.inScope([a, b], "nope"), NOW).sessions, 0);
  assert.ok(other.repoId !== a.repoId && other.key !== a.key);
});

// ---------- table ----------
await t("the default table shows what runs or waits; the rest is behind 'all'; sorting has a fixed tie-break", () => {
  const run = sess({ title: "b-run" }), idle = sess({ state: "inactive", title: "idle", agents: [agent({ kind: "main", state: "inactive", rollup: "inactive" })] }), done = sess({ state: "completed", title: "done", agents: [agent({ kind: "main", state: "completed", rollup: "completed" })] });
  const waiting = sess({ state: "inactive", title: "waits", agents: [agent({ kind: "main", state: "inactive", rollup: "inactive" })], attention: [att()] });
  const o = { q: "", focus: null, showAll: false, sort: "state", dir: 1 };
  assert.deepEqual(M.tableRows([done, idle, run, waiting], o, NOW).map((s) => s.title).sort(), ["b-run", "waits"]);
  assert.equal(M.tableRows([done, idle, run, waiting], { ...o, showAll: true }, NOW).length, 4);
  assert.deepEqual(M.tableRows([done, idle, run, waiting], { ...o, focus: "inactive" }, NOW).map((s) => s.title).sort(), ["idle", "waits"]);
  const x = M.tableRows([done, idle, run, waiting], { ...o, showAll: true }, NOW).map((s) => s.key);
  const y = M.tableRows([waiting, run, idle, done], { ...o, showAll: true }, NOW).map((s) => s.key);
  assert.deepEqual(x, y, "the arrival order does not change the order of the rows");
  assert.equal(M.tableRows([run, waiting], { ...o, q: "WAITS" }, NOW).length, 1, "search ignores case");
  assert.equal(M.tableRows([run], { ...o, q: "feat/main" }, NOW).length, 1, "search reaches the branch");
});

await t("a session with a pending question and running subagents shows both circumstances", () => {
  const id = uuid();
  const s = sess({ id, state: "inactive", attention: [att()], agents: [agent({ id, kind: "main", state: "inactive", rollup: "running" }), agent({ id: "w1" }), agent({ id: "w2", state: "completed", rollup: "completed" })] });
  assert.ok(M.isLive(s));
  assert.equal(M.subagents(s).filter((a) => a.state === "running").length, 1);
  assert.ok(s.attention.some((a) => a.status === "pending"));
  assert.ok(M.matchesFocus(s, "working", NOW) && M.matchesFocus(s, "confirmed", NOW) && M.matchesFocus(s, "inactive", NOW));
});

// ---------- terminal ----------
await t("focus is offered only for a terminal started for exactly that session id", () => {
  const s = sess();
  assert.equal(M.terminalAction(s, [s.id]).kind, "focus");
  assert.notEqual(M.terminalAction(s, [uuid()]).kind, "focus");
  assert.notEqual(M.terminalAction(sess({ id: uuid() }), [s.id]).kind, "focus", "a similar id is not the same session");
});

await t("resuming is a separate action and is validated: project, worktree, id, process, source", () => {
  const idle = (o = {}) => sess({ state: "inactive", ...o });
  const ok = M.terminalAction(idle(), []);
  assert.equal(ok.kind, "resume");
  assert.match(ok.command, /^claude --resume [0-9a-f-]{36}$/);
  assert.equal(ok.cwd, "/w/repo");
  assert.ok(ok.warn, "an unknown process warns: it may be live in another terminal");
  assert.equal(M.terminalAction(idle({ process: { presence: "ended", pid: 1, reportedStatus: null, verified: true, source: "" } }), [])?.warn, null);
  const none = (s, re) => { const a = M.terminalAction(s, []); assert.equal(a.kind, "none"); assert.match(a.reason, re); };
  none(idle({ id: "not-a-uuid" }), /identificador/);
  none(idle({ worktreeId: f(null, "unknown") }), /worktree/);
  none(idle({ cwd: f("/somewhere/else") }), /fuera de su worktree/);
  none(idle({ cwd: f("/w/repo-evil") }), /fuera de su worktree/);
  none(idle({ source: { availability: "missing", lastReadMs: 0, history: "complete" } }), /transcript/);
  none(idle({ process: { presence: "alive", pid: 4242, reportedStatus: "busy", verified: true, source: "" } }), /segunda ejecución/);
  none(sess({ state: "running" }), /escribiendo ahora/);
  assert.equal(M.terminalAction(idle({ cwd: f("/w/repo/backend/api-core") }), []).kind, "resume", "a sub-folder of the worktree is inside it");
});

// ---------- activity feed ----------
const feedRun = (steps) => { let st = M.emptyFeed(); for (const s of steps) st = M.feedStep(st, { root: "r", epoch: 1, ready: true, now: NOW, ...s }); return st; };

await t("the first snapshot is a baseline: dozens of sessions produce no events", () => {
  const many = Array.from({ length: 40 }, () => sess({ attention: [att()] }));
  const st = feedRun([{ sessions: many }]);
  assert.equal(st.events.length, 0);
  assert.equal(st.prev.size, 40);
});

await t("transitions between snapshots produce events: new session, agent start/end/error, request new/resolved", () => {
  const id = uuid();
  const base = sess({ id, startedAt: NOW - 3600_000 });
  const withAgent = { ...base, agents: [...base.agents, agent({ id: "ag1" })] };
  const ended = { ...withAgent, agents: withAgent.agents.map((a) => (a.id === "ag1" ? { ...a, state: "completed", rollup: "completed" } : a)) };
  const failed = { ...ended, agents: [...ended.agents, agent({ id: "ag2", state: "failed", rollup: "failed" })] }; // appears already failed: not a transition we saw
  const failing = { ...ended, agents: [...ended.agents, agent({ id: "ag3" })] };
  const failed3 = { ...failing, agents: failing.agents.map((a) => (a.id === "ag3" ? { ...a, state: "failed", rollup: "failed" } : a)) };
  const asked = { ...failed3, attention: [att({ id: "q1", sessionKey: base.key })] };
  const answered = { ...asked, attention: [{ ...asked.attention[0], status: "resolved" }] };
  const fresh = sess({ startedAt: NOW - 20_000, title: "recién" });
  const st = feedRun([{ sessions: [base] }, { sessions: [withAgent] }, { sessions: [ended] }, { sessions: [failing] }, { sessions: [failed3] }, { sessions: [asked] }, { sessions: [answered] }, { sessions: [answered, fresh] }]);
  const kinds = st.events.map((e) => e.kind).reverse();
  assert.deepEqual(kinds, ["agent-start", "agent-end", "agent-start", "agent-error", "attention-new", "attention-closed", "session-new"]);
  assert.match(st.events[0].text, /Sesión iniciada/);
  assert.match(st.events.find((e) => e.kind === "attention-closed").text, /respondida/);
  void failed;
});

await t("a session that appears late is 'in observation', not 'started'; nothing is invented about the past", () => {
  const st = feedRun([{ sessions: [] }, { sessions: [sess({ startedAt: NOW - 5 * 3600_000 })] }]);
  assert.match(st.events[0].text, /en observación/);
});

await t("a removed session produces no event; unchanged sessions produce none", () => {
  const s = sess();
  const st = feedRun([{ sessions: [s] }, { sessions: [s] }, { sessions: [] }]);
  assert.equal(st.events.length, 0);
});

await t("repetitive events of one session are grouped; duplicates are dropped; the buffer is bounded", () => {
  const base = sess();
  let cur = base;
  const steps = [{ sessions: [base] }];
  for (let i = 0; i < 5; i++) { cur = { ...cur, agents: [...cur.agents, agent({ id: `g${i}` })] }; steps.push({ sessions: [cur] });}
  let st = feedRun(steps);
  assert.equal(st.events.length, 1);
  assert.equal(st.events[0].count, 5);
  assert.match(st.events[0].text, /5 agentes iniciados/);
  const e = st.events[0];
  assert.equal(M.pushEvents([e], [{ ...e, count: 1, text: "x" }]).length >= 1, true);
  let buf = [];
  for (let i = 0; i < 400; i++) buf = M.pushEvents(buf, [{ id: `u${i}`, at: NOW + i * 120_000, kind: "attention-new", sessionKey: "s", attentionId: `a${i}`, text: "x", plural: null, subjects: [], count: 1, tone: "att" }]);
  assert.equal(buf.length, M.FEED_CAP);
  const dup = { id: "dup", at: NOW, kind: "attention-new", sessionKey: "s", attentionId: "d", text: "x", plural: null, subjects: [], count: 1, tone: "att" };
  assert.equal(M.pushEvents(M.pushEvents([], [dup]), [dup]).length, 1);
});

await t("after a resynchronisation a large burst of differences is one line, not dozens of false events", () => {
  const ss = Array.from({ length: 30 }, () => sess({ startedAt: NOW - 20_000 }));
  let st = M.feedStep(M.emptyFeed(), { root: "r", epoch: 1, ready: true, sessions: [], now: NOW });
  st = M.feedStep(st, { root: "r", epoch: 2, ready: true, sessions: ss, now: NOW });
  assert.equal(st.events.length, 1);
  assert.equal(st.events[0].kind, "resync");
  // but a new pending question found after the resync is still reported
  const q = sess({ attention: [att()] });
  st = M.feedStep(M.emptyFeed(), { root: "r", epoch: 1, ready: true, sessions: [], now: NOW });
  st = M.feedStep(st, { root: "r", epoch: 2, ready: true, sessions: [...ss, q], now: NOW });
  assert.ok(st.events.some((e) => e.kind === "attention-new"));
});

await t("a change of repo restarts the feed, and sessions of the previous repo are never compared with the new one", () => {
  const a = sess({ attention: [att()] });
  let st = M.feedStep(M.emptyFeed(), { root: "r1", epoch: 1, ready: true, sessions: [a], now: NOW });
  st = M.feedStep(st, { root: "r2", epoch: 0, ready: false, sessions: [a], now: NOW + 1 }); // stale sessions during the transition
  assert.equal(st.events.length, 0);
  assert.equal(st.prev, null, "not ready: no baseline taken from the old repo's sessions");
  st = M.feedStep(st, { root: "r2", epoch: 1, ready: true, sessions: [sess()], now: NOW + 2 });
  assert.equal(st.events.length, 0);
  assert.equal(st.prev.size, 1);
});

// ---------- end to end with the real observation service ----------
const hashTree = (dir) => {
  const h = createHash("sha256");
  const walk = (d) => { for (const e of readdirSync(d, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) { const p = join(d, e.name); if (e.isDirectory()) walk(p); else { h.update(p); h.update(readFileSync(p)); h.update(String(statSync(p).mtimeMs)); } } };
  walk(dir);
  return h.digest("hex");
};
const projects = join(tmp, "projects");
mkdirSync(projects);
const iso = () => new Date().toISOString();
const line = (o) => JSON.stringify({ uuid: randomUUID(), timestamp: iso(), ...o }) + "\n";
const mkRepo = (name) => { const p = join(tmp, name); mkdirSync(p, { recursive: true }); return { name, main: p, repoId: `repo-${name}` }; };
const mkObs = (...repos) => new M.Observer({ projects, resolveScope: async (root) => { const r = repos.find((x) => x.main === root); return r ? { repoId: r.repoId, worktrees: [{ id: "main", path: r.main, branch: "main" }] } : null; }, tickMs: 50, procs: new M.ProcessRegistry({ dir: join(tmp, "no-registry") }) });
const write = (repo, id, lines) => { const d = M.projectDir(repo.main, projects); mkdirSync(d, { recursive: true }); appendFileSync(join(d, `${id}.jsonl`), lines.join("")); };
const prompt = (cwd, text = "hola") => line({ type: "user", message: { role: "user", content: text }, cwd, gitBranch: "main" });
const ask = (tu) => line({ type: "assistant", message: { id: `m${tu}`, model: "m", role: "assistant", content: [{ type: "tool_use", id: tu, name: "AskUserQuestion", input: { questions: [{ question: "¿Qué enfoque usamos?", header: "H", multiSelect: false, options: [{ label: "A", description: "a" }, { label: "B", description: "b" }, { label: "C", description: "c" }, { label: "D", description: "d" }] }] } }], stop_reason: "tool_use", usage: { input_tokens: 1, output_tokens: 1 } } });
const answered = (tu) => line({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: tu, content: "Your questions have been answered. SECRET" }] }, toolUseResult: { questions: [], answers: { q: "SECRET" }, annotations: {} } });

await t("end to end: a question appears, shows in the model, and resolves; the feed reports both; sources are never modified", async () => {
  const repo = mkRepo("e2e");
  const id = randomUUID();
  write(repo, id, [prompt(repo.main), ask("tu1")]);
  const before = hashTree(projects);
  const obs = mkObs(repo);
  let sessions = await obs.sessions(repo.main, 0);
  assert.equal(M.countersOf(sessions, Date.now()).confirmed, 1);
  const [it] = M.attentionItems(sessions, null);
  assert.equal(it.options, 4);
  assert.equal(it.a.questions[0].text, "¿Qué enfoque usamos?");
  let st = M.feedStep(M.emptyFeed(), { root: repo.main, epoch: 1, ready: true, sessions, now: Date.now() });
  assert.equal(st.events.length, 0, "a question that was already pending at start is not announced as an event");
  assert.equal(hashTree(projects), before, "reading changed nothing in the observed folders");
  write(repo, id, [answered("tu1")]);
  sessions = await obs.sessions(repo.main, 0);
  assert.equal(M.countersOf(sessions, Date.now()).confirmed, 0);
  st = M.feedStep(st, { root: repo.main, epoch: 1, ready: true, sessions, now: Date.now() });
  assert.deepEqual(st.events.map((e) => e.kind), ["attention-closed"]);
  assert.ok(!JSON.stringify(st.events).includes("SECRET"), "answers never reach the feed");
  obs.dispose();
});

await t("end to end: two repos observed together stay isolated in counters, items and feed", async () => {
  const r1 = mkRepo("iso1"), r2 = mkRepo("iso2");
  write(r1, randomUUID(), [prompt(r1.main), ask("a")]);
  write(r2, randomUUID(), [prompt(r2.main), ask("b"), ask("c")]);
  const obs = mkObs(r1, r2);
  const s1 = await obs.sessions(r1.main, 0), s2 = await obs.sessions(r2.main, 0);
  assert.equal(M.countersOf(s1, Date.now()).confirmed, 1);
  assert.equal(M.countersOf(s2, Date.now()).confirmed, 1 + 0, "two asks in one transcript: the earlier one is superseded by the later assistant message, one stays pending");
  const ids1 = new Set(M.attentionItems(s1, null).map((x) => x.a.id)), ids2 = new Set(M.attentionItems(s2, null).map((x) => x.a.id));
  for (const i of ids1) assert.ok(!ids2.has(i));
  obs.dispose();
});

await t("the restart of the app does not reset the wait: eventAt comes from the transcript", async () => {
  const repo = mkRepo("restart");
  const id = randomUUID();
  const old = new Date(Date.now() - 40 * 60_000).toISOString();
  write(repo, id, [JSON.stringify({ uuid: randomUUID(), timestamp: old, type: "user", message: { role: "user", content: "x" }, cwd: repo.main, gitBranch: "main" }) + "\n", JSON.stringify({ uuid: randomUUID(), timestamp: old, type: "assistant", message: { id: "mm", model: "m", role: "assistant", content: [{ type: "tool_use", id: "t", name: "AskUserQuestion", input: { questions: [{ question: "¿Sí?", header: "h", multiSelect: false, options: [{ label: "a", description: "" }, { label: "b", description: "" }] }] } }], stop_reason: "tool_use", usage: {} } }) + "\n"]);
  const first = M.attentionItems(await mkObs(repo).sessions(repo.main, 0), null)[0];
  await new Promise((r) => setTimeout(r, 30));
  const second = M.attentionItems(await mkObs(repo).sessions(repo.main, 0), null)[0]; // a fresh service: the app restarted
  assert.equal(first.a.id, second.a.id);
  assert.equal(first.a.eventAt, second.a.eventAt);
  assert.ok(Date.now() - second.a.eventAt >= 39 * 60_000);
});

// ---------- the screen's own source: privacy and safety ----------
const code = (f) => readFileSync(join(process.cwd(), "src", f), "utf8");
await t("the screen and its model do not touch notes, the database, process records, credentials or the shell", () => {
  for (const f of ["renderer/MissionControl.tsx", "renderer/missionModel.ts", "renderer/useMissionFeed.ts"]) {
    const c = code(f);
    for (const bad of [/from "\.\.?\/(?:main\/)?(?:notes|db)"/, /noteContext/, /\.key["'`]/, /child_process/, /process\.env/, /readFile|writeFile|appendFile/, /dangerouslySetInnerHTML|innerHTML/, /console\.(log|info|debug)/, /localStorage/]) assert.ok(!bad.test(c), `${f} must not match ${bad}`);
    assert.ok(!/window\.mate\.(?!observeDetail)/.test(c), `${f} may only call the existing observeDetail IPC`);
  }
});

await t("selecting or opening anything never runs a command: the only way to start a terminal is an explicit click on the resume button", () => {
  // since FL-05 the policy lives in the control shared with Live Tasks; the screen itself never runs anything
  const c = code("renderer/MissionControl.tsx"), ctl = code("renderer/TerminalControl.tsx");
  assert.equal((c.match(/api\.run\(/g) ?? []).length, 0);
  assert.equal((ctl.match(/api\.run\(/g) ?? []).length, 1, "a single call site");
  assert.match(ctl, /const go = \(\) => \{ api\.run\(act\.command/);
  assert.ok(/const click = \(e: \{ stopPropagation: \(\) => void \}\) => \{ stop\(e\); if \(act\.warn\) setConfirm\(true\); else go\(\); \}/.test(ctl), "go() is reached only from the button's click handler");
  assert.ok(!/api\.goTerminal\([^)]*\)[^;]*onSelect/.test(c));
  assert.ok(!/\.write\(|sendKeys|pty/i.test(c), "nothing writes to a terminal");
});

await t("the feed hook and the model add no subscription, timer or reader", () => {
  const c = code("renderer/useMissionFeed.ts") + code("renderer/missionModel.ts");
  assert.ok(!/setInterval|setTimeout|addEventListener|observeSubscribe|observeSnapshot|ipcRenderer/.test(c));
});

await t("Live Tasks grid: most recent first by default; a header click sorts, flips and returns to the default; empty values stay last", () => {
  const rows = [{ n: "a", act: 100, dur: 5, ws: "x" }, { n: "b", act: 300, dur: null, ws: "" }, { n: "c", act: 200, dur: 50, ws: "z" }];
  const val = (r, k) => ({ act: r.act, dur: r.dur, ws: r.ws, agent: r.n, state: 0, action: "" })[k];
  const tie = (x, y) => y.act - x.act;
  const order = (spec) => [...rows].sort(M.comparator(spec, val, tie)).map((r) => r.n).join("");
  assert.equal(order(M.DEFAULT_SORT), "bca", "newest activity first");
  assert.equal(order({ key: "act", dir: "asc" }), "acb");
  assert.equal(order({ key: "dur", dir: "asc" }), "acb", "a missing duration is last in either direction");
  assert.equal(order({ key: "dur", dir: "desc" }), "cab");
  assert.equal(order({ key: "ws", dir: "asc" }), "acb");
  assert.equal(order({ key: "state", dir: "asc" }), "bca", "ties fall back to the most recent");
  assert.deepEqual(M.nextSort(null, "ws"), { key: "ws", dir: "asc" });
  assert.deepEqual(M.nextSort({ key: "ws", dir: "asc" }, "ws"), { key: "ws", dir: "desc" });
  assert.equal(M.nextSort({ key: "act", dir: "asc" }, "act"), null, "flipping activity back lands on the default");
  assert.deepEqual(M.nextSort(null, "act"), { key: "act", dir: "asc" });
});

console.log(`\n${n} tests passed`);
