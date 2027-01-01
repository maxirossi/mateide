// M5.4: the logic behind the graph screen. Validation of files, filters, grouping, stable placing, consistent reads
// while the hook writes, and a large run. Disposable projects and synthetic events; no inference.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { installNative } from "../src/claudeNative/project.ts";
import { checkTrace, toMermaid, traceRun } from "../src/execution/trace.ts";
import { COLLAPSE_OVER, LIMITS, NO_FILTER, filterEdges, groupsOf, groupsToOpen, layout, parseTrace, readTrace, search, visibleGraph } from "../src/execution/traceView.ts";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const tmp = mkdtempSync(join(tmpdir(), "mate-graph-"));
let n = 0;
let count = 0;
const t = async (name, fn) => {
  await fn();
  console.log(`ok  ${name}`);
  count++;
};

function project() {
  const root = join(tmp, `p${++n}`);
  mkdirSync(root);
  installNative(root, join(ROOT, "resources", "claude-native"));
  const hook = join(root, ".claude", "hooks", "mate-hook.mjs");
  const env = { PATH: process.env.PATH, CLAUDE_PROJECT_DIR: root };
  const input = (hook_event_name, e) => JSON.stringify({ session_id: "s1", cwd: root, hook_event_name, ...e });
  const fire = (name, e = {}) => spawnSync(process.execPath, [hook], { input: input(name, e), env, encoding: "utf8" }).stdout;
  const later = (name, e) => new Promise((done) => {
    const c = spawn(process.execPath, [hook], { env, stdio: ["pipe", "ignore", "inherit"] });
    c.stdin.end(input(name, e));
    c.on("close", done);
  });
  const key = /run id: ([\w-]+)\./.exec(fire("UserPromptSubmit", { prompt: "/mate-start graph" }))[1];
  const db = join(root, ".mateide", "native", "state.sqlite");
  return { root, key, db, fire, later };
}
const agent = (i, extra = {}) => ({ tool_name: "Agent", tool_use_id: `A${i}`, tool_input: { subagent_type: `mate-role${i % 3}`, description: "T1 x" }, ...extra });
const launched = (i) => agent(i, { tool_response: { status: "async_launched", agentId: `id-${i}` } });
const send = (i, to, response) => ({ tool_name: "SendMessage", tool_use_id: `S${i}`, tool_input: { to: `id-${to}`, message: "x" }, ...(response && { tool_response: response }) });
const view = (trace, open = true, filter = NO_FILTER) => {
  const groups = groupsOf(trace);
  const expanded = new Set(open ? groups.keys() : []);
  const visible = visibleGraph(trace, groups, expanded, filterEdges(trace.edges, filter));
  return { groups, expanded, visible, at: layout(trace, groups, visibleGraph(trace, groups, expanded, trace.edges)) };
};

const sample = () => {
  const p = project();
  p.fire("PreToolUse", agent(1));
  p.fire("PostToolUse", launched(1));
  p.fire("PreToolUse", send(1, 1));
  p.fire("PostToolUse", send(1, 1, { success: true, resumedAgentId: "id-1" }));
  return p;
};

await t("a file is accepted only with the contract's shape, and extra fields do not survive", () => {
  const p = sample();
  const good = traceRun(p.root, p.key);
  assert.equal(readTrace(good).ok, true);
  const bad = (change, error) => {
    const copy = structuredClone(good);
    change(copy);
    const r = readTrace(copy);
    assert.equal(r.ok ? "accepted" : r.error, error);
  };
  bad((c) => (c.version = 2), "schema");
  bad((c) => (c.schema = "other"), "schema");
  bad((c) => c.nodes.push(c.nodes[0]), "duplicate_id");
  bad((c) => (c.edges[0].to = "nowhere"), "loose_edge");
  bad((c) => (c.edges[0].certainty = "SURE"), "shape");
  bad((c) => (c.nodes[0].code = "<img src=x onerror=alert(1)>"), "shape");
  bad((c) => (c.nodes[0].data.note = "/home/someone/x"), "shape");
  bad((c) => (c.nodes[0].data.note = "a@b.com"), "shape");
  bad((c) => (c.run = "toolu_0123456789"), "sensitive");
  bad((c) => (c.nodes = Array.from({ length: LIMITS.nodes + 1 }, () => c.nodes[0])), "too_large");
  assert.equal(parseTrace("{").error, "not_json");
  assert.equal(parseTrace("x".repeat(LIMITS.bytes + 1)).error, "too_large");
  const extra = structuredClone(good);
  extra.prompt = "SECRET";
  extra.nodes[0].transcript = "SECRET";
  assert.ok(!JSON.stringify(readTrace(extra).trace).includes("SECRET"));
  assert.equal(readTrace({ ...good, fixture: { kind: "counterfactual" } }).trace.fixture.kind, "counterfactual");
  assert.equal(readTrace({ ...good, fixture: { kind: "real" } }).trace.fixture, undefined);
});

await t("reading a run does not write to its database", () => {
  const p = sample();
  const hash = () => createHash("sha256").update(readFileSync(p.db)).digest("hex");
  const before = hash();
  traceRun(p.root, p.key);
  traceRun(p.root, p.key);
  assert.equal(hash(), before);
});

await t("filters hide relations, never nodes or positions, and asked-for connections come back", () => {
  const p = sample();
  const trace = traceRun(p.root, p.key);
  trace.edges[0] = { ...trace.edges[0], certainty: "UNKNOWN" };
  const all = view(trace);
  const only = view(trace, true, { ...NO_FILTER, verifiedOnly: true });
  assert.equal(only.visible.nodes.length, all.visible.nodes.length);
  assert.equal(only.visible.edges.length, all.visible.edges.length - 1);
  assert.deepEqual([...only.at], [...all.at]);
  assert.equal(filterEdges(trace.edges, { ...NO_FILTER, verifiedOnly: true }, new Set([trace.edges[0].from])).length, trace.edges.length);
  assert.ok(filterEdges(trace.edges, { ...NO_FILTER, types: ["activates"] }).every((e) => e.type === "activates"));
  assert.ok(filterEdges(trace.edges, { ...NO_FILTER, provenances: ["declared"] }).length === 0);
});

await t("a collapsed delegation stands for its calls and counts what it holds", () => {
  const p = sample();
  const trace = traceRun(p.root, p.key);
  const closed = view(trace, false);
  const delegation = closed.visible.nodes.find((v) => v.group);
  assert.deepEqual(delegation.counts, { calls: 2, activations: 2, policies: 0, delegations: 0 });
  assert.ok(closed.visible.nodes.length < trace.nodes.length);
  assert.ok(closed.visible.inside > 0);
  const call = trace.nodes.find((x) => x.kind === "call");
  assert.deepEqual(groupsToOpen(closed.groups, call.id), [delegation.id]);
  assert.ok(search(trace, "role1").length >= 1);
});

await t("incremental replay with duplicates and late events: ids hold and nothing already placed moves", () => {
  const p = project();
  const events = [
    ["PreToolUse", agent(1)], ["PostToolUse", launched(1)], ["PreToolUse", agent(2)], ["PreToolUse", send(1, 1)], ["PostToolUse", launched(2)],
    ["PostToolUse", send(1, 1, { success: true, resumedAgentId: "id-1" })], ["PreToolUse", send(1, 1)], ["SubagentStop", { agent_id: "id-2" }],
    ["PreToolUse", send(2, 2)], ["PostToolUse", send(2, 2, { success: true, message: "Message queued for delivery." })], ["SubagentStop", { agent_id: "id-1" }],
    ["Stop", { background_tasks: [] }], ["PostToolUse", launched(1)],
  ];
  let before = new Map();
  let ids = new Set();
  for (const [name, e] of events) {
    p.fire(name, e);
    const trace = traceRun(p.root, p.key);
    assert.deepEqual(checkTrace(trace), []);
    const now = view(trace).at;
    for (const id of ids) assert.ok(trace.nodes.some((x) => x.id === id), `${name}: ${id} disappeared`);
    // Whatever was placed stays where it was: new things are added after it.
    for (const [id, pos] of before) assert.deepEqual(now.get(id), pos, `${name}: ${trace.nodes.find((x) => x.id === id)?.kind} moved`);
    before = now;
    ids = new Set(trace.nodes.map((x) => x.id));
  }
  const final = traceRun(p.root, p.key);
  assert.equal(final.nodes.filter((x) => x.kind === "delegation").length, 2);
  assert.equal(final.nodes.filter((x) => x.kind === "call").length, 4);
});

await t("reads taken while the hook writes are whole: no relation without its ends", async () => {
  const p = project();
  let writing = true;
  const writes = (async () => {
    for (let i = 0; i < 12; i++) await Promise.all([p.later("PreToolUse", agent(i)), p.later("PostToolUse", launched(i)), p.later("PreToolUse", send(i, i))]);
    writing = false;
  })();
  let reads = 0;
  while (writing) {
    const trace = traceRun(p.root, p.key);
    assert.equal(readTrace(trace).ok, true);
    reads++;
    await new Promise((r) => setTimeout(r, 2));
  }
  await writes;
  assert.ok(reads > 5);
  assert.equal(traceRun(p.root, p.key).nodes.filter((x) => x.kind === "delegation").length, 12);
});

await t("an empty run, a run from before operations, and an unreadable database", () => {
  const p = project();
  const empty = traceRun(p.root, p.key);
  assert.deepEqual(empty.nodes.map((x) => x.kind), ["run"]);
  assert.equal(view(empty).visible.nodes.length, 1);
  p.fire("PreToolUse", agent(1));
  const db = new DatabaseSync(p.db);
  db.exec("DROP TABLE operations; DROP TABLE decisions");
  db.close();
  const old = traceRun(p.root, p.key);
  assert.deepEqual(old.nodes.map((x) => x.kind).sort(), ["delegation", "run"]);
  assert.equal(traceRun(p.root, "no-such-run"), null);
  writeFileSync(p.db, "not a database");
  assert.throws(() => traceRun(p.root, p.key));
});

await t("182 delegations: opens collapsed by role, expands step by step, and is measured", () => {
  const p = project();
  p.fire("PreToolUse", agent(0));
  const db = new DatabaseSync(p.db);
  const run = db.prepare("SELECT id FROM runs").get().id;
  db.exec("BEGIN; DELETE FROM operations; DELETE FROM delegations");
  const d = db.prepare("INSERT INTO delegations (id, run_id, agent, task, status, started_at, agent_id) VALUES (?,?,?,?,'done',?,?)");
  const o = db.prepare("INSERT INTO operations (session_id, tool_use_id, run_id, tool, delegation_id, recipient, recipient_kind, admission, activity, requested_at, ended_at) VALUES ('s1',?,?,?,?,?,'subagent',?,'ended',?,?)");
  const roles = ["mate-qa", "mate-backend", "mate-frontend", "mate-database", "mate-debugger", "mate-reviewer", "mate-security"];
  const at = (s) => new Date(Date.parse("2026-12-29T10:00:00Z") + s * 1000).toISOString();
  for (let i = 0; i < 182; i++) {
    d.run(`D${i}`, run, roles[i % roles.length], "T1 x", at(i * 10), `ag${i}`);
    o.run(`D${i}`, run, "Agent", `D${i}`, `ag${i}`, "LAUNCHED", at(i * 10), at(i * 10 + 5));
    for (const k of [1, 2]) o.run(`D${i}-${k}`, run, "SendMessage", `D${i}`, `ag${i}`, k === 1 ? "RESUMED" : "QUEUED", at(i * 10 + k), at(i * 10 + 6));
  }
  db.exec("COMMIT");
  db.close();
  const ms = {};
  const timed = (name, fn) => {
    const start = performance.now();
    const out = fn();
    ms[name] = Math.round((performance.now() - start) * 10) / 10;
    return out;
  };
  const trace = timed("read", () => traceRun(p.root, p.key));
  timed("validate", () => assert.equal(readTrace(trace).ok, true));
  const closed = timed("openCollapsed", () => view(trace, false));
  assert.ok(trace.nodes.length > COLLAPSE_OVER);
  assert.equal(closed.visible.nodes.filter((v) => v.group).length, roles.length);
  assert.ok(closed.visible.nodes.length < 20, String(closed.visible.nodes.length));
  timed("expandOneRole", () => {
    const expanded = new Set(["role:mate-qa"]);
    const visible = visibleGraph(trace, closed.groups, expanded, trace.edges);
    layout(trace, closed.groups, visible);
    assert.equal(visible.nodes.filter((v) => v.group?.level === "delegation").length, 26);
  });
  const full = timed("expandAll", () => view(trace, true));
  assert.equal(full.visible.nodes.length, trace.nodes.length + roles.length);
  assert.equal(new Set([...full.at.values()].map((v) => `${v.x},${v.y}`)).size, full.at.size, "no two nodes on the same spot");
  timed("search", () => search(trace, "backend"));
  timed("mermaid", () => toMermaid(trace));
  console.log(`    ${trace.nodes.length} nodes, ${trace.edges.length} relations; collapsed ${closed.visible.nodes.length} nodes; ms ${JSON.stringify(ms)}`);
  if (process.env.GRAPH_BIG) {
    writeFileSync(process.env.GRAPH_BIG, JSON.stringify({ ...trace, fixture: { kind: "demo" } }));
  }
});

rmSync(tmp, { recursive: true, force: true });
console.log(`\n${count} graph checks passed`);
