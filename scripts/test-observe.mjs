// Tests of the observation layer (FL-01 / FL-02). Run: node scripts/test-observe.mjs
// Synthetic transcripts in temp folders, a controllable clock and no real Claude: nothing here reads ~/.claude or any note.
import assert from "node:assert/strict";
import { appendFileSync, closeSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, statSync, truncateSync, writeFileSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { randomUUID } from "node:crypto";
import { build } from "esbuild";

const tmp = realpathSync(mkdtempSync(join(tmpdir(), "mateide-observe-")));
const cache = join(process.cwd(), "node_modules", ".cache", "mateide-observe-test");
mkdirSync(cache, { recursive: true });
const lib = join(cache, "lib.ts");
const src = (f) => JSON.stringify(join(process.cwd(), "src", f));
writeFileSync(lib, ["main/observe/service", "main/observe/reduce", "main/observe/view", "main/observe/tail", "main/observe/stops", "main/transcript", "renderer/observeSync"].map((f) => `export * from ${src(f + ".ts")};`).join("\n"));
const out = join(cache, "lib.mjs");
await build({ entryPoints: [lib], bundle: true, platform: "node", format: "esm", outfile: out, packages: "external", logLevel: "silent" });
const L = await import(pathToFileURL(out).href);

let n = 0;
const t = async (name, fn) => { await fn(); n++; console.log(`ok  ${name}`); };

// ---------- fixtures ----------
const clock = { t: Date.now() };
const iso = (ms = clock.t) => new Date(ms).toISOString();
const projects = join(tmp, "projects");
mkdirSync(projects);
const dirs = new Map();
const mkRepo = (name, worktrees = []) => {
  const main = join(tmp, name);
  mkdirSync(main, { recursive: true });
  const wts = [{ id: "main", path: main, branch: "main" }];
  for (const w of worktrees) { const p = join(tmp, `${name}-${w}`); mkdirSync(p, { recursive: true }); wts.push({ id: w, path: p, branch: `feat/${w}` }); }
  return { name, main, repoId: `repo-${name}`, wts };
};
const resolverFor = (...repos) => async (root) => { const r = repos.find((x) => x.main === root); return r ? { repoId: r.repoId, worktrees: r.wts } : null; };
const sessionFile = (cwdPath, id) => { const d = L.projectDir(cwdPath, projects); mkdirSync(d, { recursive: true }); return join(d, `${id}.jsonl`); };
const subDir = (cwdPath, id) => { const d = join(L.projectDir(cwdPath, projects), id, "subagents"); mkdirSync(d, { recursive: true }); return d; };
const L1 = (o) => JSON.stringify({ uuid: randomUUID(), timestamp: iso(), ...o }) + "\n";
const prompt = (text, extra = {}) => L1({ type: "user", message: { role: "user", content: text }, cwd: extra.cwd, gitBranch: extra.branch ?? "main", sessionId: extra.sessionId });
const toolUse = (id, name, input, extra = {}) => L1({ type: "assistant", message: { model: "claude-test-1", role: "assistant", content: [{ type: "tool_use", id, name, input }], stop_reason: "tool_use", usage: { input_tokens: 10, output_tokens: 5 } }, ...extra });
const toolResult = (id, text = "ok", isError = false) => L1({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content: text, is_error: isError }] } });
const endTurn = () => L1({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "listo" }], stop_reason: "end_turn", usage: { input_tokens: 1, output_tokens: 1 } } });
const title = (s) => JSON.stringify({ type: "ai-title", aiTitle: s }) + "\n";
const addMain = (repo, wtId, id, lines) => { const wt = repo.wts.find((w) => w.id === wtId); appendFileSync(sessionFile(wt.path, id), lines.join("")); return wt; };
const addSub = (repo, wtId, sessionId, agentId, meta, lines) => {
  const wt = repo.wts.find((w) => w.id === wtId);
  const d = subDir(wt.path, sessionId);
  writeFileSync(join(d, `agent-${agentId}.meta.json`), JSON.stringify(meta));
  appendFileSync(join(d, `agent-${agentId}.jsonl`), lines.join(""));
  return join(d, `agent-${agentId}.jsonl`);
};
const sid = () => randomUUID();
const mkObserver = (repos, extra = {}) => new L.Observer({ projects, resolveScope: resolverFor(...repos), now: () => clock.t, tickMs: 50, ...extra });
const snap = async (obs, root, fresh = true) => (fresh ? obs.sessions(root, 0) : obs.sessions(root));
const agentOf = (s, id) => s.agents.find((a) => a.id === id);

// ---------- tail: incremental reading ----------
await t("tail: complete lines only, a half-written line waits for its newline", async () => {
  const f = join(tmp, "a.jsonl");
  writeFileSync(f, '{"a":1}\n{"b":');
  let r = await L.tailRead(f, null);
  assert.deepEqual(r.lines, ['{"a":1}']);
  appendFileSync(f, '2}\n');
  r = await L.tailRead(f, r.state);
  assert.deepEqual(r.lines, ['{"b":2}']);
  r = await L.tailRead(f, r.state);
  assert.equal(r.changed, false);
});

await t("tail: a UTF-8 character split between two reads is decoded whole", async () => {
  const f = join(tmp, "u.jsonl");
  const bytes = Buffer.from('{"s":"añb€"}\n');
  const cut = bytes.indexOf(0xc3) + 1; // between the two bytes of "ñ"
  writeFileSync(f, bytes.subarray(0, cut));
  let r = await L.tailRead(f, null);
  assert.deepEqual(r.lines, []);
  appendFileSync(f, bytes.subarray(cut));
  r = await L.tailRead(f, r.state);
  assert.equal(JSON.parse(r.lines[0]).s, "añb€");
});

await t("tail: truncation and replacement restart from the beginning; a missing file is reported", async () => {
  const f = join(tmp, "r.jsonl");
  writeFileSync(f, '{"n":1}\n{"n":2}\n{"n":3}\n');
  let r = await L.tailRead(f, null);
  truncateSync(f, 0);
  writeFileSync(f, '{"n":9}\n');
  r = await L.tailRead(f, r.state);
  assert.equal(r.reset, true);
  assert.deepEqual(r.lines, ['{"n":9}']);
  const g = join(tmp, "r2.jsonl");
  writeFileSync(g, '{"other":1}\n{"other":2}\n{"other":3}\n{"other":4}\n');
  renameSync(g, f); // a different file (and a different beginning) now sits under the same name
  r = await L.tailRead(f, r.state);
  assert.equal(r.reset, true);
  assert.equal(r.lines.length, 4);
  rmSync(f);
  assert.equal((await L.tailRead(f, r.state)).kind, "gone");
});

await t("tail: a long file is attached from its head and its end, and bounded per call", async () => {
  const f = join(tmp, "big.jsonl");
  const fd = openSync(f, "w");
  for (let i = 0; i < 4000; i++) writeSync(fd, JSON.stringify({ i, pad: "x".repeat(200) }) + "\n");
  closeSync(fd);
  const lim = { ...L.LIMITS, fullBelow: 100_000, head: 2_000, tail: 50_000, perCall: 100_000, chunk: 8_192 };
  const r = await L.tailRead(f, null, lim);
  assert.equal(r.partial, true);
  assert.ok(r.lines.length < 600, `only the head and the end were read (${r.lines.length} lines)`);
  assert.equal(JSON.parse(r.lines[0]).i, 0);
  assert.equal(JSON.parse(r.lines.at(-1)).i, 3999);
  assert.ok(r.lines.every((l) => { try { JSON.parse(l); return true; } catch { return false; } }), "the cut first line of the window is dropped");
  const fd2 = openSync(f, "a");
  for (let i = 0; i < 1000; i++) writeSync(fd2, JSON.stringify({ i: 4000 + i, pad: "y".repeat(200) }) + "\n");
  closeSync(fd2);
  const r2 = await L.tailRead(f, r.state, lim);
  assert.ok(r2.lines.length <= 500 && r2.lines.length > 0, `one call reads at most perCall bytes (${r2.lines.length})`);
  const r3 = await L.tailRead(f, r2.state, lim);
  assert.equal(JSON.parse(r3.lines[0]).i, JSON.parse(r2.lines.at(-1)).i + 1, "the next call continues exactly where the last one stopped");
});

// ---------- reducer ----------
await t("reducer: a response written on several lines counts its usage once, and the context is the latest prompt size", () => {
  const block = (id, out, content, cache = 0) => JSON.parse(L1({ type: "assistant", message: { id, model: "claude-test-1", role: "assistant", content: [content], usage: { input_tokens: 3, output_tokens: out, cache_read_input_tokens: cache, cache_creation_input_tokens: 10 } } }));
  const acc = L.newAcc();
  L.applyLine(acc, block("m1", 5, { type: "text", text: "a" }, 1000)); // streamed: partial output on the first line
  L.applyLine(acc, block("m1", 40, { type: "tool_use", id: "t1", name: "Read", input: { file_path: "/a" } }, 1000));
  L.applyLine(acc, block("m1", 40, { type: "text", text: "b" }, 1000));
  assert.equal(acc.inputTokens, 3, "input counted once, not once per line");
  assert.equal(acc.outputTokens, 40, "output is the final figure of the response");
  assert.equal(acc.contextTokens, 3 + 1000 + 10);
  L.applyLine(acc, block("m2", 7, { type: "text", text: "c" }, 50));
  assert.equal(acc.outputTokens, 47);
  assert.equal(acc.contextTokens, 3 + 50 + 10, "after a compaction the next prompt is smaller");
});
await t("reducer: reprocessing the same lines changes nothing; out-of-order events do not rewrite the present", () => {
  const lines = [prompt("hola", { cwd: "/x" }), toolUse("t1", "Read", { file_path: "/a/b/c.ts" }), toolResult("t1")].map((l) => JSON.parse(l));
  const acc = L.newAcc();
  for (const l of lines) L.applyLine(acc, l);
  const once = JSON.stringify([acc.toolCalls, acc.inputTokens, acc.lines, acc.lastAction]);
  for (const l of lines) assert.equal(L.applyLine(acc, l), false);
  assert.equal(JSON.stringify([acc.toolCalls, acc.inputTokens, acc.lines, acc.lastAction]), once);
  const old = JSON.parse(toolUse("t0", "Edit", { file_path: "/old/file.ts" }, { timestamp: iso(clock.t - 60_000) }));
  old.timestamp = iso(clock.t - 60_000);
  L.applyLine(acc, old);
  assert.match(acc.lastAction, /c\.ts/, "an older event arriving late does not replace the latest action");
});

await t("reducer: a result that arrives before its call is attached when the call shows up", () => {
  const acc = L.newAcc();
  L.applyLine(acc, JSON.parse(toolResult("late", "boom", true)));
  L.applyLine(acc, JSON.parse(toolUse("late", "Bash", { command: "npm test" })));
  assert.equal(acc.procs.get("late").status, "error");
  assert.equal(acc.activity.inFlight, false);
  assert.equal(acc.activity.kind, "testing");
});

// ---------- service: FL-01 ----------
const repoA = mkRepo("alpha", ["wt1", "wt2"]);
const repoB = mkRepo("beta");

await t("one session with one agent: identity, context and provenance", async () => {
  const obs = mkObserver([repoA]);
  const id = sid();
  addMain(repoA, "main", id, [title("Mi sesión"), prompt("empecemos", { cwd: repoA.main, branch: "feat/x", sessionId: id }), toolUse("a1", "Read", { file_path: "/p/q/File.java" })]);
  const s = (await snap(obs, repoA.main)).find((x) => x.id === id);
  assert.equal(s.key, `repo-alpha|main|${id}`);
  assert.equal(s.title, "Mi sesión");
  assert.deepEqual([s.worktreeId.value, s.worktreeId.provenance], ["main", "observed"]);
  assert.deepEqual([s.branch.value, s.branch.provenance], ["feat/x", "observed"]);
  const main = s.agents[0];
  assert.equal(main.kind, "main");
  assert.equal(main.state, "running");
  assert.equal(main.activity.kind, "reading");
  assert.equal(main.activity.inFlight, true);
  assert.equal(main.agentType.provenance, "unknown", "the main thread's agent type is not in the transcript");
  obs.dispose();
});

await t("a session with several subagents: observed parent links, unknown when there is no evidence", async () => {
  const obs = mkObserver([repoA]);
  const id = sid();
  addMain(repoA, "main", id, [prompt("go", { cwd: repoA.main }), toolUse("tu-1", "Agent", { subagent_type: "implementor-back", description: "TASK-010 backend" }), toolUse("tu-2", "Agent", { subagent_type: "reviewer", description: "review" })]);
  addSub(repoA, "main", id, "aaa1", { agentType: "implementor-back", description: "TASK-010 backend", toolUseId: "tu-1", spawnDepth: 1, finished: false }, [prompt("Implement TASK-010 in spec-demo-one cycle-02", { cwd: repoA.main }), toolUse("x1", "Edit", { file_path: "/r/Svc.java" })]);
  addSub(repoA, "main", id, "aaa2", { agentType: "reviewer", description: "review", toolUseId: "tu-2", spawnDepth: 1, finished: true }, [prompt("review", { cwd: repoA.main }), endTurn()]);
  addSub(repoA, "main", id, "aaa3", { agentType: "general-purpose", description: "orphan", toolUseId: "nobody", finished: false }, [prompt("x", { cwd: repoA.main }), toolUse("y1", "Grep", { pattern: "foo" })]);
  const s = (await snap(obs, repoA.main)).find((x) => x.id === id);
  const a1 = agentOf(s, "aaa1");
  assert.deepEqual([a1.parentId.value, a1.parentId.provenance], [id, "observed"]);
  assert.deepEqual(a1.tasks, { value: ["TASK-010"], provenance: "inferred", source: "mención en la descripción o las instrucciones" });
  assert.equal(a1.specId.value, "spec-demo-one");
  assert.equal(a1.cycle.value, "cycle-02");
  assert.equal(agentOf(s, "aaa2").state, "completed");
  const a3 = agentOf(s, "aaa3");
  assert.deepEqual([a3.parentId.value, a3.parentId.provenance], [null, "unknown"], "no launch line and no spawnDepth: the parent is not invented");
  assert.deepEqual(s.agents[0].childIds.sort(), ["aaa1", "aaa2"]);
  obs.dispose();
});

await t("several simultaneous sessions keep their identities", async () => {
  const obs = mkObserver([repoA]);
  const ids = Array.from({ length: 6 }, sid);
  ids.forEach((id, i) => addMain(repoA, "main", id, [title(`S${i}`), prompt(`p${i}`, { cwd: repoA.main }), toolUse(`k${i}`, "Bash", { command: `echo ${i}` })]));
  const all = await snap(obs, repoA.main);
  for (const [i, id] of ids.entries()) {
    const s = all.find((x) => x.id === id);
    assert.equal(s.title, `S${i}`);
    assert.equal(s.agents[0].lastAction, `echo ${i}`);
  }
  assert.equal(new Set(all.filter((s) => ids.includes(s.id)).map((s) => s.key)).size, ids.length);
  assert.equal(new Set(all.map((s) => s.key)).size, all.length, "no key appears twice");
  obs.dispose();
});

await t("two projects with the same HU/task ids never mix, and the same session id in two repos stays apart", async () => {
  const obs = mkObserver([repoA, repoB]);
  const shared = sid();
  addMain(repoA, "main", shared, [prompt("TASK-1 HU-1", { cwd: repoA.main }), toolUse("m1", "Agent", { subagent_type: "x", description: "TASK-1 in A" })]);
  addMain(repoB, "main", shared, [prompt("TASK-1 HU-1", { cwd: repoB.main }), toolUse("m2", "Agent", { subagent_type: "x", description: "TASK-1 in B" })]);
  addSub(repoA, "main", shared, "ag1", { agentType: "x", description: "TASK-1 in A", toolUseId: "m1", finished: false }, [prompt("TASK-1", { cwd: repoA.main })]);
  addSub(repoB, "main", shared, "ag1", { agentType: "x", description: "TASK-1 in B", toolUseId: "m2", finished: false }, [prompt("TASK-1", { cwd: repoB.main })]);
  const a = (await snap(obs, repoA.main)).find((x) => x.id === shared);
  const b = (await snap(obs, repoB.main)).find((x) => x.id === shared);
  assert.notEqual(a.key, b.key);
  assert.equal(agentOf(a, "ag1").description, "TASK-1 in A");
  assert.equal(agentOf(b, "ag1").description, "TASK-1 in B");
  assert.equal((await snap(obs, repoA.main)).filter((s) => s.repoId !== "repo-alpha").length, 0);
  obs.dispose();
});

await t("worktrees: each session belongs to the worktree it ran in; a lossy project folder name cannot steal it", async () => {
  const obs = mkObserver([repoA]);
  const a = sid(), b = sid(), stranger = sid();
  addMain(repoA, "wt1", a, [prompt("x", { cwd: repoA.wts[1].path })]);
  addMain(repoA, "wt2", b, [prompt("x", { cwd: repoA.wts[2].path })]);
  // A transcript that sits in wt1's project folder but says it ran somewhere else (two paths that encode to the same folder name).
  addMain(repoA, "wt1", stranger, [prompt("x", { cwd: join(tmp, "somewhere", "else") })]);
  const all = await snap(obs, repoA.main);
  assert.equal(all.find((s) => s.id === a).worktreeId.value, "wt1");
  assert.equal(all.find((s) => s.id === b).worktreeId.value, "wt2");
  assert.equal(all.find((s) => s.id === stranger), undefined, "not attributed to anyone");
  assert.ok((await obs.snapshot(repoA.main)).excluded >= 1);
  obs.dispose();
});

await t("a restart does not duplicate records, and re-feeding events changes nothing", async () => {
  const id = sid();
  addMain(repoA, "main", id, [prompt("go", { cwd: repoA.main }), toolUse("r1", "Agent", { subagent_type: "t", description: "d" })]);
  const file = addSub(repoA, "main", id, "rs1", { agentType: "t", description: "d", toolUseId: "r1", finished: false }, [prompt("go", { cwd: repoA.main }), toolUse("w1", "Read", { file_path: "/a/b.ts" })]);
  const first = mkObserver([repoA]);
  const before = (await snap(first, repoA.main)).find((s) => s.id === id);
  first.dispose();
  const second = mkObserver([repoA]); // "the IDE restarted": a brand new service over the same files
  const after = (await snap(second, repoA.main)).filter((s) => s.id === id);
  assert.equal(after.length, 1);
  assert.equal(after[0].agents.length, before.agents.length);
  assert.equal(JSON.stringify(after[0].agents.map((a) => [a.id, a.toolCalls, a.inputTokens])), JSON.stringify(before.agents.map((a) => [a.id, a.toolCalls, a.inputTokens])));
  // The same events written again (same uuids) must not count twice.
  const text = readFileSync(file, "utf8");
  appendFileSync(file, text);
  const again = (await snap(second, repoA.main)).find((s) => s.id === id);
  assert.equal(agentOf(again, "rs1").toolCalls, agentOf(before, "rs1").toolCalls);
  second.dispose();
});

await t("a parent that finished with children still running is not shown as finished", async () => {
  const obs = mkObserver([repoA]);
  const id = sid();
  addMain(repoA, "main", id, [prompt("go", { cwd: repoA.main }), toolUse("p1", "Agent", { subagent_type: "orch", description: "orchestrator" })]);
  addSub(repoA, "main", id, "par", { agentType: "orchestrator", description: "orchestrator", toolUseId: "p1", spawnDepth: 1, finished: true }, [prompt("x", { cwd: repoA.main }), toolUse("c1", "Agent", { subagent_type: "kid", description: "child" }), endTurn()]);
  addSub(repoA, "main", id, "kid", { agentType: "kid", description: "child", toolUseId: "c1", spawnDepth: 2, finished: false }, [prompt("x", { cwd: repoA.main }), toolUse("z", "Bash", { command: "mvn test" })]);
  const s = (await snap(obs, repoA.main)).find((x) => x.id === id);
  const par = agentOf(s, "par");
  assert.equal(par.state, "completed");
  assert.equal(par.rollup, "running");
  assert.equal(par.activeDescendants, 1);
  assert.deepEqual([agentOf(s, "kid").parentId.value, agentOf(s, "kid").parentId.provenance], ["par", "observed"]);
  assert.equal(par.orchestrator.provenance, "inferred");
  assert.equal(agentOf(s, "kid").activity.kind, "testing");
  obs.dispose();
});

await t("errors, cancellations and silence are different states; silence is not a failure", async () => {
  const obs = mkObserver([repoA]);
  const id = sid();
  addMain(repoA, "main", id, [prompt("go", { cwd: repoA.main }), toolUse("e1", "Agent", { subagent_type: "t", description: "fails" }), toolResult("e1", "Agent crashed", true), toolUse("e2", "Agent", { subagent_type: "t", description: "cut" }), toolResult("e2", "[Request interrupted by user for tool use]", true)]);
  addSub(repoA, "main", id, "bad", { agentType: "t", description: "fails", toolUseId: "e1", finished: true }, [prompt("x", { cwd: repoA.main })]);
  addSub(repoA, "main", id, "cut", { agentType: "t", description: "cut", toolUseId: "e2", finished: false }, [prompt("x", { cwd: repoA.main })]);
  addSub(repoA, "main", id, "idle", { agentType: "t", description: "quiet", toolUseId: "none", finished: false }, [prompt("x", { cwd: repoA.main }), toolUse("q", "Read", { file_path: "/a/b" }), toolResult("q")]);
  let s = (await snap(obs, repoA.main)).find((x) => x.id === id);
  assert.equal(agentOf(s, "bad").state, "failed");
  assert.equal(agentOf(s, "cut").state, "cancelled");
  assert.equal(agentOf(s, "idle").state, "running");
  clock.t += 6 * 60_000;
  s = (await snap(obs, repoA.main)).find((x) => x.id === id);
  assert.equal(agentOf(s, "idle").state, "inactive");
  assert.match(agentOf(s, "idle").stateReason, /No implica que esté bloqueado/);
  clock.t -= 6 * 60_000;
  obs.dispose();
});

await t("a tool error is shown as the last known error, not as a failed agent", async () => {
  const obs = mkObserver([repoA]);
  const id = sid();
  addMain(repoA, "main", id, [prompt("go", { cwd: repoA.main }), toolUse("b1", "Bash", { command: "ls /nope" }), toolResult("b1", "No such file", true)]);
  const s = (await snap(obs, repoA.main)).find((x) => x.id === id);
  assert.equal(s.agents[0].lastError.value, "No such file");
  assert.equal(s.agents[0].lastError.provenance, "observed");
  assert.notEqual(s.agents[0].state, "failed");
  obs.dispose();
});

await t("Stopped from Mate: cancelled until the session writes again; a later run is never hidden; isolated by session", async () => {
  const stops = L.createStopStore(() => join(tmp, "stops.json"), () => clock.t);
  const obs = mkObserver([repoA], { stops });
  const id = sid(), other = sid();
  const wt = addMain(repoA, "main", id, [prompt("go", { cwd: repoA.main }), toolUse("s1", "Bash", { command: "sleep 100" })]);
  addMain(repoA, "main", other, [prompt("go", { cwd: repoA.main }), toolUse("s2", "Bash", { command: "sleep 100" })]);
  await snap(obs, repoA.main);
  obs.markStopped(repoA.main, id);
  await new Promise((r) => setTimeout(r, 30));
  let all = await snap(obs, repoA.main);
  assert.equal(all.find((s) => s.id === id).agents[0].state, "cancelled");
  assert.equal(all.find((s) => s.id === other).agents[0].state, "running", "another session is untouched");
  clock.t += 10_000;
  appendFileSync(sessionFile(wt.path, id), toolUse("s3", "Bash", { command: "echo again" }));
  all = await snap(obs, repoA.main);
  assert.equal(all.find((s) => s.id === id).agents[0].state, "running", "activity after the stop is a new run");
  await stops.flush();
  const saved = JSON.parse(readFileSync(join(tmp, "stops.json"), "utf8"));
  assert.equal(saved.version, 1);
  assert.deepEqual(Object.keys(saved.stops), [`repo-alpha|main|${id}`], "keyed by repo, worktree and session");
  const reopened = L.createStopStore(() => join(tmp, "stops.json"), () => clock.t);
  assert.ok(reopened.at(`repo-alpha|main|${id}`) !== null);
  assert.equal(reopened.at(`repo-beta|main|${id}`), null);
  obs.dispose();
});

await t("a deleted transcript is disconnected (not completed) and recovers when it comes back", async () => {
  const obs = mkObserver([repoA]);
  const id = sid();
  const wt = addMain(repoA, "main", id, [prompt("go", { cwd: repoA.main }), toolUse("d1", "Bash", { command: "echo hi" })]);
  const file = sessionFile(wt.path, id);
  await snap(obs, repoA.main);
  const saved = readFileSync(file);
  rmSync(file);
  let s = (await snap(obs, repoA.main)).find((x) => x.id === id);
  assert.equal(s.agents[0].state, "disconnected");
  assert.equal(s.source.availability, "missing");
  writeFileSync(file, saved);
  appendFileSync(file, toolUse("d2", "Bash", { command: "echo back" }));
  s = (await snap(obs, repoA.main)).find((x) => x.id === id);
  assert.equal(s.agents[0].state, "running");
  assert.equal(s.source.availability, "available");
  assert.equal(s.agents[0].lastAction, "echo back");
  obs.dispose();
});

await t("an incomplete JSONL line is ignored until it is complete", async () => {
  const obs = mkObserver([repoA]);
  const id = sid();
  const wt = addMain(repoA, "main", id, [prompt("go", { cwd: repoA.main })]);
  const file = sessionFile(wt.path, id);
  const full = toolUse("h1", "Edit", { file_path: "/a/Half.java" });
  appendFileSync(file, full.slice(0, 40));
  let s = (await snap(obs, repoA.main)).find((x) => x.id === id);
  assert.equal(s.agents[0].toolCalls, 0);
  appendFileSync(file, full.slice(40));
  s = (await snap(obs, repoA.main)).find((x) => x.id === id);
  assert.equal(s.agents[0].toolCalls, 1);
  assert.match(s.agents[0].lastAction, /Half\.java/);
  obs.dispose();
});

await t("not enough information: no timestamps, no cwd and no meta stay unknown instead of invented", async () => {
  const obs = mkObserver([repoA]);
  const id = sid();
  addMain(repoA, "main", id, ['{"type":"user","message":{"role":"user","content":"hi"}}\n']);
  const s = (await snap(obs, repoA.main)).find((x) => x.id === id);
  assert.equal(s.cwd.provenance, "unknown");
  assert.equal(s.branch.provenance, "unknown");
  assert.equal(s.worktreeId.provenance, "inferred", "the worktree is only the folder it was found in");
  assert.equal(s.agents[0].model.provenance, "unknown");
  assert.equal(s.agents[0].tasks.provenance, "unknown");
  assert.equal(s.agents[0].endedAt.provenance, "unknown");
  obs.dispose();
});

await t("a session that stops writing is inactive, never completed", async () => {
  const obs = mkObserver([repoA]);
  const id = sid();
  addMain(repoA, "main", id, [prompt("go", { cwd: repoA.main }), toolUse("i1", "Read", { file_path: "/a/b" }), toolResult("i1"), endTurn()]);
  const s = (await snap(obs, repoA.main)).find((x) => x.id === id);
  assert.equal(s.agents[0].state, "inactive");
  assert.equal(s.agents[0].activity.kind, "idle");
  assert.notEqual(s.state, "completed");
  obs.dispose();
});

await t("old sessions are not followed and are released from memory", async () => {
  const obs = mkObserver([repoA]);
  const id = sid();
  const wt = addMain(repoA, "main", id, [prompt("go", { cwd: repoA.main })]);
  await snap(obs, repoA.main);
  assert.ok((await snap(obs, repoA.main)).some((s) => s.id === id));
  clock.t += 60 * 60_000;
  assert.ok(!(await snap(obs, repoA.main)).some((s) => s.id === id), "outside the window");
  const scope = obs.scopes.get(repoA.main);
  assert.ok(![...scope.sessions.values()].some((e) => e.id === id), "no accumulator kept for it");
  clock.t -= 60 * 60_000;
  void wt;
  obs.dispose();
});

// ---------- service: stream (FL-02) ----------
await t("stream: subscribe first, then snapshot; deltas carry contiguous revisions and nothing is sent without changes", async () => {
  const obs = mkObserver([repoA]);
  const events = [];
  const off = obs.subscribe(repoA.main, (e) => events.push(e));
  const snapshot = await obs.snapshot(repoA.main);
  assert.equal(snapshot.ok, true);
  const id = sid();
  const wt = addMain(repoA, "main", id, [prompt("go", { cwd: repoA.main })]);
  await obs.sessions(repoA.main, 0);
  const deltas = events.filter((e) => e.type === "delta");
  assert.ok(deltas.length >= 1);
  let last = deltas[0].base;
  for (const d of deltas) { assert.equal(d.base, last); assert.ok(d.seq > d.base); last = d.seq; }
  assert.ok(deltas.some((d) => d.upserts.some((s) => s.id === id)));
  const count = events.filter((e) => e.type === "delta").length;
  await obs.sessions(repoA.main, 0);
  await obs.sessions(repoA.main, 0);
  assert.equal(events.filter((e) => e.type === "delta").length, count, "no change, no message");
  appendFileSync(sessionFile(wt.path, id), toolUse("st1", "Read", { file_path: "/a/b.ts" }));
  await obs.sessions(repoA.main, 0);
  const d2 = events.filter((e) => e.type === "delta").at(-1);
  assert.equal(d2.upserts.length, 1, "only the session that changed travels");
  assert.equal(d2.upserts[0].id, id);
  off();
  obs.dispose();
});

await t("stream: time alone moves a session to inactive and that is announced; the heartbeat carries the revision", async () => {
  const obs = mkObserver([repoA]);
  const id = sid();
  addMain(repoA, "main", id, [prompt("go", { cwd: repoA.main }), toolUse("tm", "Read", { file_path: "/a/b" }), toolResult("tm")]);
  const events = [];
  obs.subscribe(repoA.main, (e) => events.push(e));
  await obs.snapshot(repoA.main);
  clock.t += 5 * 60_000;
  await obs.sessions(repoA.main, 0);
  const d = events.filter((e) => e.type === "delta").at(-1);
  assert.equal(d.upserts.find((s) => s.id === id).agents[0].state, "inactive");
  obs.tick();
  clock.t += 31_000;
  obs.tick();
  assert.ok(events.some((e) => e.type === "hb" && typeof e.seq === "number"));
  clock.t -= 5 * 60_000 + 31_000;
  obs.dispose();
});

await t("switching workspace: scopes are independent and an unwatched one is released", async () => {
  const obs = mkObserver([repoA, repoB]);
  const idA = sid(), idB = sid();
  addMain(repoA, "main", idA, [prompt("a", { cwd: repoA.main })]);
  addMain(repoB, "main", idB, [prompt("b", { cwd: repoB.main })]);
  const offA = obs.subscribe(repoA.main, () => {});
  const sa = await obs.snapshot(repoA.main);
  const sb = await obs.snapshot(repoB.main);
  assert.ok(sa.sessions.some((s) => s.id === idA) && !sa.sessions.some((s) => s.id === idB));
  assert.ok(sb.sessions.some((s) => s.id === idB) && !sb.sessions.some((s) => s.id === idA));
  offA();
  clock.t += 2 * 60_000;
  obs.tick();
  assert.equal(obs.scopes.size, 0, "no subscribers and idle: nothing stays in memory");
  clock.t -= 2 * 60_000;
  obs.dispose();
});

await t("reconnecting a source: a snapshot after a gap equals the state the deltas would have built", async () => {
  const obs = mkObserver([repoA]);
  const mirror = new Map();
  const apply = (e) => { if (e.type === "delta") { for (const s of e.upserts) mirror.set(s.key, s); for (const k of e.removed) mirror.delete(k); } };
  obs.subscribe(repoA.main, apply);
  const first = await obs.snapshot(repoA.main);
  for (const s of first.sessions) mirror.set(s.key, s);
  const id = sid();
  const wt = addMain(repoA, "main", id, [prompt("go", { cwd: repoA.main })]);
  await obs.sessions(repoA.main, 0);
  appendFileSync(sessionFile(wt.path, id), toolUse("g1", "Bash", { command: "echo 1" }));
  await obs.sessions(repoA.main, 0);
  const truth = (await obs.snapshot(repoA.main)).sessions;
  assert.equal(JSON.stringify([...mirror.values()].sort((a, b) => a.key.localeCompare(b.key))), JSON.stringify(truth.slice().sort((a, b) => a.key.localeCompare(b.key))));
  obs.dispose();
});


// ---------- client sync (FL-02) ----------
const fake = (key, extra = {}) => ({ key, id: key, ...extra });
await t("client sync: snapshot + buffered updates, duplicates ignored, gaps and heartbeat mismatches ask for a resync", () => {
  const base = L.fromSnapshot({ ok: true, root: "r", repoId: "x", seq: 5, generatedAt: 0, excluded: 0, sessions: [fake("a"), fake("b")] });
  const delta = (seq, baseSeq, upserts = [], removed = []) => ({ type: "delta", root: "r", seq, base: baseSeq, upserts, removed });
  // updates that arrived while the snapshot was in flight: one already inside the snapshot (4->5), then 5->6 and 6->7, out of order
  const r = L.replay(base, [delta(7, 6, [fake("c")]), delta(4, 3, [fake("zzz")]), delta(6, 5, [fake("a", { v: 2 })], ["b"])]);
  assert.equal(r.resync, false);
  assert.equal(r.next.seq, 7);
  assert.deepEqual([...r.next.byKey.keys()].sort(), ["a", "c"]);
  assert.equal(r.next.byKey.get("a").v, 2);
  assert.equal(L.applyEvent(r.next, delta(7, 6, [fake("c", { dup: true })])).changed, false, "an update already applied is ignored");
  assert.equal(L.applyEvent(r.next, delta(9, 8)).resync, true, "a lost update is detected by its base");
  assert.equal(L.applyEvent(r.next, { type: "hb", root: "r", seq: 7 }).resync, false);
  assert.equal(L.applyEvent(r.next, { type: "hb", root: "r", seq: 8 }).resync, true, "a heartbeat ahead of us means we missed something");
  assert.equal(L.replay(base, [delta(8, 7)]).resync, true);
});

await t("client sync: sessions that did not change keep their object identity (memoised rows do not re-render)", () => {
  const a = fake("a"), b = fake("b");
  const s0 = L.fromSnapshot({ ok: true, root: "r", repoId: "x", seq: 1, generatedAt: 0, excluded: 0, sessions: [a, b] });
  const r = L.applyEvent(s0, { type: "delta", root: "r", seq: 2, base: 1, upserts: [fake("b", { v: 2 })], removed: [] });
  assert.equal(r.next.byKey.get("a"), a);
  assert.notEqual(r.next.byKey.get("b"), b);
});

// ---------- task association (no arbitrary pick) ----------
const sdd = (specs) => ({ specs });
const task = (id, status = "pending", stories = ["HU-1"]) => ({ id, title: id, status, userStories: stories, dependsOn: [] });

// ---------- notes isolation ----------
await t("the observation layer never imports the database, the notes or the renderer's note context", () => {
  const files = [];
  const walk = (d) => { for (const f of readdirSync(d)) { const p = join(d, f); statSync(p).isDirectory() ? walk(p) : /\.tsx?$/.test(f) && files.push(p); } };
  walk(join(process.cwd(), "src/main/observe"));
  for (const f of ["src/main/live.ts", "src/main/transcript.ts", "src/taskAssoc.ts", "src/renderer/useObserved.ts", "src/renderer/LiveTasks.tsx", "src/renderer/liveState.ts"]) files.push(join(process.cwd(), f));
  const banned = /from\s+["'][^"']*(\/db|\/Notes|noteContext|\/trace|memory)["']|\baddNote\b|\blistNotes\b|\bnoteText\b|notes:(list|add|reveal)/;
  for (const f of files) {
    let text = "";
    try { text = readFileSync(f, "utf8"); } catch { continue; }
    assert.ok(!banned.test(text.replace(/\/\/.*$/gm, "")), `${f} must not touch the notes or the database`);
  }
  assert.ok(files.length >= 8);
});

rmSync(tmp, { recursive: true, force: true });
console.log(`\n${n} tests passed`);
