// Tests of FL-07 (Decision Center): identity, the merge of observed and personal state, the personal store (revisions, atomic writes,
// recovery, future versions, migrations, concurrent windows), postponement reminders through the FL-06 engine, privacy and isolation.
// Part A-D are pure or use a temp folder with the REAL file system; the engine runs with a controllable clock (no real notification).
// Real-Electron checks are in scripts/functional-decisions.mjs.
// Run: node scripts/test-decisions.mjs
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { build as esbuild } from "esbuild";

const cache = join(process.cwd(), "node_modules", ".cache", "mateide-decisions-test");
mkdirSync(cache, { recursive: true });
const src = (f) => JSON.stringify(join(process.cwd(), "src", f));
writeFileSync(join(cache, "lib.ts"), [["decisions/identity", "I"], ["decisions/model", "M"], ["decisions/ops", "O"], ["decisions/schema", "S"], ["decisions/sync", "Y"], ["decisions/reminders", "R"], ["decisions/redact", "X"], ["decisions/types", "T"], ["main/decisionStore", "D"], ["notify/engine", "E"], ["notify/prefs", "P"], ["notify/content", "C"], ["notify/navigate", "V"], ["notify/events", "N"], ["notify/types", "NT"]].map(([f, n]) => `export * as ${n} from ${src(f + ".ts")};`).join("\n"));
await esbuild({ entryPoints: [join(cache, "lib.ts")], bundle: true, platform: "node", format: "esm", outfile: join(cache, "lib.mjs"), packages: "external", logLevel: "silent" });
const L = await import(pathToFileURL(join(cache, "lib.mjs")).href);
const { I, M, O, S, Y, R, X, T, D, E, P, C, V, N, NT } = L;

let count = 0;
const t = async (name, fn) => { await fn(); count++; console.log(`ok  ${name}`); };
const T0 = Date.UTC(2026, 11, 13, 15, 0, 0);
const ROOT = "/work/proj-alpha";
const MIN = 60_000, H = 3_600_000;

function makeClock(start = T0) {
  let now = start, seq = 0; const timers = new Map();
  return {
    now: () => now, setTimeout: (fn, ms) => { const id = ++seq; timers.set(id, { at: now + ms, fn }); return id; }, clearTimeout: (id) => void timers.delete(id), pending: () => timers.size,
    advance(ms) { const target = now + ms; for (;;) { const n = [...timers.entries()].filter(([, v]) => v.at <= target).sort((a, b) => a[1].at - b[1].at)[0]; if (!n) break; timers.delete(n[0]); now = n[1].at; n[1].fn(); } now = target; },
    set: (v) => { now = v; },
  };
}
const f = (value, provenance = "observed") => ({ value, provenance, source: "t" });
let seq = 0;
const agent = (o = {}) => ({ id: o.id ?? `a${++seq}`, kind: "subagent", agentType: f("implementor-back"), description: "x", parentId: f(null, "unknown"), childIds: [], orchestrator: f(false), model: f("m"), state: "running", rollup: "running", stateReason: "", activity: null, source: { availability: "available", lastReadMs: T0, history: "complete" }, startedAt: f(T0), lastActivityMs: T0, endedAt: f(null, "unknown"), lastAction: "", lastTool: null, lastError: f(null, "unknown"), toolCalls: 1, inputTokens: 1, outputTokens: 1, tasks: f(["TASK-010"]), specId: f(null, "unknown"), cycle: f(null, "unknown"), background: false, activeDescendants: 0, turnEnded: false, ...o });
const att = (o = {}) => ({ id: o.id ?? `att-${++seq}`, kind: "structured-question", status: "pending", confidence: "confirmed", sessionKey: "k", agentId: "main", parentAgentId: null, toolUseId: o.toolUseId ?? `tu-${seq}`, messageId: "m", eventAt: T0 - 1000, detectedAt: T0, closedAt: null, source: "AskUserQuestion", questions: [{ text: "¿Qué enfoque usamos? ver /home/ana/secret/plan.md y sk-abcdefghijklmnopqrstuvwxyz0123456789", multiSelect: false, options: [{ label: "A" }, { label: "B" }, { label: "C" }] }], excerpt: "", alternatives: [], processEnded: false, ...o });
const session = (o = {}) => {
  const id = o.id ?? `00000000-0000-4000-8000-${String(++seq).padStart(12, "0")}`;
  const key = o.key ?? `repo|main|${id}`;
  const attention = (o.attention ?? []).map((a) => ({ ...a, sessionKey: key, agentId: a.agentId === "main" || !a.agentId ? id : a.agentId }));
  return { key, id, repoId: "repo", worktreeId: f("main"), worktreePath: f("/w"), cwd: f("/w"), branch: f("b"), title: "T", startedAt: T0 - 600_000, lastActivityMs: T0, state: "running", stateReason: "", source: { availability: "available", lastReadMs: T0, history: "complete" }, process: { presence: "alive", pid: 1, reportedStatus: null, verified: true, source: "" }, ...o, attention, agents: o.agents ?? [agent({ id, kind: "main", description: "", agentType: f(null, "unknown"), tasks: f(null, "unknown") })] };
};

// ---------- helpers ----------
const task = (id, hu = ["HU-1"]) => ({ id, title: `T ${id}`, status: "pending", estimationHours: 1, dependsOn: [], userStories: hu, storyPoints: 1, files: [] });
const snapshot = { root: ROOT, ref: null, board: null, specs: [{ id: "spec-a", title: "A", status: "in-progress", app: "a", author: "u", dependsOn: [], stories: [], cycles: [{ name: "cycle-01", status: "in-progress", flow: "lite", sprint: "", planningOpen: false, tasks: [task("TASK-010")] }] }] };
const sess = (o = {}) => {
  const s = session(o);
  return { ...s, branch: f("feat/x"), title: o.title ?? "Sesión de prueba", agents: o.agents ?? [agent({ id: s.id, kind: "main", tasks: f([]) }), agent({ id: `sub-${s.id}`, kind: "subagent", tasks: f(["TASK-010"]) })] };
};
const withAtt = (s, a) => ({ ...s, attention: [...s.attention, { ...a, sessionKey: s.key, agentId: a.agentId && a.agentId !== "main" ? a.agentId : s.id }] });
const build = (sessions, records = [], now = T0, snap = snapshot) => M.buildDecisions({ root: ROOT, sessions, snapshot: snap, records, now });
const tmpDir = () => mkdtempSync(join(tmpdir(), "lens-dec-"));
const mkStore = (dir, o = {}) => new D.DecisionStore(dir, o.fs ?? D.realFs, o.now ?? (() => T0), o.migrations, o.version);
const seedOf = (a, s) => M.copyOf(a, s, snapshot);
const patchOp = (id, patch, seed) => ({ type: "patch", id, patch, ...(seed ? { seed } : {}) });

// ================= A. identity =================
await t("identity: the same request is the same decision across a restart, a resync and a parent replaying a sub-agent's question", () => {
  const s = sess(); const a = att({ toolUseId: "tu-1", sessionKey: s.key, agentId: s.id });
  const id1 = I.decisionId(ROOT, a);
  assert.equal(I.decisionId(ROOT, { ...a, detectedAt: T0 + 9999 }), id1, "resync / restart: Attention is rebuilt, same origin");
  assert.equal(I.decisionId(ROOT, { ...a, id: "another-attention-id", agentId: "parent-agent", parentAgentId: s.id }), id1, "the parent repeating the sub-agent's question shares the tool call");
});
await t("identity: the text of the question is never the identity (two agents, same question, two decisions)", () => {
  const s1 = sess(), s2 = sess();
  const a1 = att({ toolUseId: "tu-a", sessionKey: s1.key }), a2 = att({ toolUseId: "tu-b", sessionKey: s2.key });
  assert.deepEqual(a1.questions, a2.questions);
  assert.notEqual(I.decisionId(ROOT, a1), I.decisionId(ROOT, a2));
  const sameSessionTwoAgents = [att({ toolUseId: "x1", sessionKey: s1.key }), att({ toolUseId: "x2", sessionKey: s1.key })];
  assert.notEqual(I.decisionId(ROOT, sameSessionTwoAgents[0]), I.decisionId(ROOT, sameSessionTwoAgents[1]));
  assert.notEqual(I.decisionId("/other/project", a1), I.decisionId(ROOT, a1), "projects never mix");
});
await t("identity: confirmed and inferred requests never share an id; manual ids have their own space", () => {
  const s = sess();
  const q = att({ toolUseId: null, messageId: "m1", sessionKey: s.key }), p = att({ kind: "possible-question", confidence: "inferred", toolUseId: null, messageId: "m1", sessionKey: s.key });
  assert.notEqual(I.decisionId(ROOT, q), I.decisionId(ROOT, p));
  const m1 = I.newManualId("u1"), m2 = I.newManualId("u2");
  assert.ok(I.isManualId(m1) && m1 !== m2 && !I.isManualId(I.decisionId(ROOT, q)));
});
await t("identity: notifications use the same origin function (a reminder and a decision notice point at one request)", () => {
  const s0 = sess(); const a = att({ toolUseId: "tu-z", sessionKey: s0.key, agentId: s0.id });
  const r0 = N.trackStep(N.emptyTrack(), { root: ROOT, ref: null, observedReady: true, sessions: [s0], snapshot: null, now: T0 });
  const ev = N.trackStep(r0.state, { root: ROOT, ref: null, observedReady: true, sessions: [withAtt(s0, a)], snapshot: null, now: T0 + 1000 }).events[0];
  assert.ok(ev.id.endsWith(`|${I.questionOrigin(a)}`), ev.id);
});

// ================= B. merge of observed and personal state =================
await t("a pending confirmed question becomes a decision with its context; nothing is persisted for it", () => {
  const s = withAtt(sess(), att({ toolUseId: "tu-1", questions: [{ text: "¿Cómo manejamos el cambio de contrato?", multiSelect: false, options: [{ label: "A — Mantener", description: "no cambia nada" }, { label: "B — Adaptador" }, { label: "C — Persistir en SQLite" }, { label: "D — Otra" }] }] }));
  const [d] = build([s]);
  assert.equal(d.origin, "observed"); assert.equal(d.confidence, "confirmed"); assert.equal(d.optionCount, 4); assert.equal(d.observed.status, "pending"); assert.equal(d.open, true);
  assert.equal(d.priority, "normal"); assert.equal(d.work, "pending"); assert.equal(d.personal, null);
  assert.equal(d.workspace, "principal"); assert.equal(d.branch, "feat/x"); assert.equal(d.questions[0].options[0].description, "no cambia nada");
  assert.equal(d.recommended, null, "no recommendation is invented");
});
await t("an explicit recommendation by the agent is identified; without one nothing is marked", () => {
  const s = withAtt(sess(), att({ questions: [{ text: "¿?", multiSelect: false, options: [{ label: "A" }, { label: "B (Recommended)" }, { label: "C" }] }] }));
  assert.equal(build([s])[0].recommended, 1);
  const es = withAtt(sess(), att({ questions: [{ text: "¿?", multiSelect: false, options: [{ label: "A" }, { label: "B", description: "Recomendada: es la más simple" }] }] }));
  assert.equal(build([es])[0].recommended, 1);
  assert.equal(build([withAtt(sess(), att())])[0].recommended, null);
});
await t("an inferred question is labelled inferred and keeps the original text; structured alternatives only when extracted", () => {
  const s = withAtt(sess(), att({ kind: "possible-question", confidence: "inferred", toolUseId: null, messageId: "m9", questions: [], excerpt: "Tengo dos caminos.\n\n¿Seguimos con A (adaptador) o con B (versionado)?", alternatives: ["A (adaptador)", "B (versionado)"], source: "Posible pregunta: cierre con signo de pregunta y frase de decisión" }));
  const [d] = build([s]);
  assert.equal(d.confidence, "inferred"); assert.equal(d.kind, "possible-question"); assert.equal(d.optionCount, 2); assert.match(d.excerpt, /Seguimos con A/); assert.match(d.title, /Seguimos con A/); assert.match(d.observed.source, /Posible pregunta/);
  const bare = withAtt(sess(), att({ kind: "possible-question", confidence: "inferred", toolUseId: null, messageId: "m10", questions: [], excerpt: "¿Seguimos?", alternatives: [] }));
  assert.equal(build([bare])[0].optionCount, 0);
});
await t("duplicate events: the same attention twice, or replayed by a parent, is ONE decision; a pending copy wins over a closed one", () => {
  const s = sess(); const a = att({ toolUseId: "dup", sessionKey: s.key, agentId: s.id });
  const withDup = { ...s, attention: [a, { ...a }, { ...a, id: "replay", agentId: "parent", status: "resolved" }] };
  const out = build([withDup]); assert.equal(out.length, 1); assert.equal(out[0].observed.status, "pending");
});
await t("personal state never changes the observed side: postponed, investigating and archived decisions still wait for the answer", () => {
  const s = withAtt(sess(), att({ toolUseId: "tu-p" })); const id = I.decisionId(ROOT, s.attention[0]);
  const rec = { ...S.blankRecord(id, "observed", T0), archived: true, investigating: true, snooze: { until: T0 + H, fired: false }, observed: seedOf(s.attention[0], s) };
  const [d] = build([s], [rec]);
  assert.equal(d.observed.status, "pending"); assert.equal(d.open, true, "the agent still waits, whatever the person organised");
  assert.equal(d.work, "archived"); assert.equal(d.archived, true);
  assert.equal(s.attention[0].status, "pending", "the observed object was not touched");
});
await t("working state is derived from independent properties: snoozing does not lose the draft or the investigating mark", () => {
  const base = { ...S.blankRecord("x", "manual", T0), manual: { title: "t", question: "q", options: [] }, investigating: true, draft: { text: "mi borrador", updatedAt: T0 }, draftRev: 1 };
  assert.equal(M.workStatusOf(base, T0).work, "investigating");
  const sn = { ...base, snooze: { until: T0 + H, fired: false } };
  assert.equal(M.workStatusOf(sn, T0).work, "snoozed");
  assert.equal(sn.investigating, true); assert.equal(sn.draft.text, "mi borrador");
  assert.equal(M.workStatusOf({ ...sn, snooze: null }, T0).work, "investigating", "cancelling the postponement restores the previous state");
  assert.equal(M.workStatusOf(sn, T0 + 2 * H).work, "investigating", "an expired postponement restores it too");
  assert.equal(M.workStatusOf({ ...base, investigating: false }, T0).work, "draft");
  assert.equal(M.workStatusOf({ ...base, investigating: false, draft: null }, T0).work, "pending");
  assert.equal(M.workStatusOf({ ...sn, archived: true }, T0).work, "archived");
  assert.equal(M.workStatusOf({ ...sn, snooze: { until: null, fired: false } }, T0).snoozed, true, "postponed with no date");
  assert.equal(M.workStatusOf({ ...base, investigating: false, draft: { text: "   ", updatedAt: 1 } }, T0).work, "pending", "a blank draft is not a draft");
});
await t("transcript deleted: a managed decision stays, from its saved copy, marked unavailable (not resolved, not lost)", () => {
  const s = withAtt(sess(), att({ toolUseId: "tu-gone" })); const a = s.attention[0]; const id = I.decisionId(ROOT, a);
  const rec = { ...S.blankRecord(id, "observed", T0), observed: seedOf(a, s), draft: { text: "mi respuesta", updatedAt: T0 }, draftRev: 1, lastSeen: { status: "pending", at: T0 } };
  const [d] = build([], [rec]);
  assert.equal(d.observed.status, "unavailable"); assert.equal(d.open, false); assert.equal(d.closed, false); assert.match(d.questions[0].text, /Qué enfoque usamos/); assert.equal(d.hasDraft, true); assert.equal(d.observed.lastSeen, "pending"); assert.equal(d.session, null);
  const [alive] = build([s], [rec]); assert.equal(alive.observed.status, "pending", "when the session is observed again the live data wins");
});
await t("partial transcript: an unknown status is shown as unknown, not as pending or resolved", () => {
  const s = withAtt(sess(), att({ toolUseId: "tu-unk", status: "unknown" }));
  const [d] = build([s]); assert.equal(d.observed.status, "unknown"); assert.equal(d.open, false); assert.equal(d.closed, false);
});
await t("manual decisions: identified as manual, never derived from a session, closed only by the person", () => {
  const rec = { ...S.blankRecord(I.newManualId("u1"), "manual", T0), manual: { title: "Estrategia de caché", question: "¿Qué estrategia?", options: [{ label: "TTL corto" }, { label: "Invalidación por evento" }] } };
  const [d] = build([], [rec]);
  assert.equal(d.origin, "manual"); assert.equal(d.confidence, "manual"); assert.equal(d.open, true); assert.equal(d.observed.status, "none"); assert.equal(d.optionCount, 2);
  const [done] = build([], [{ ...rec, doneAt: T0 + 5 }]); assert.equal(done.closed, true); assert.equal(done.open, false);
});
await t("counters overlap on purpose, exclude archived, and 'recent' only counts closed items inside 24 h", () => {
  const mk = (i, o = {}) => ({ ...S.blankRecord(I.newManualId(`m${i}`), "manual", T0), manual: { title: `t${i}`, question: "q", options: [] }, ...o });
  const recs = [mk(1), mk(2, { investigating: true, draft: { text: "x", updatedAt: T0 }, draftRev: 1 }), mk(3, { snooze: { until: T0 + H, fired: false } }), mk(4, { archived: true, investigating: true }), mk(5, { doneAt: T0 - 2 * H }), mk(6, { doneAt: T0 - 30 * H })];
  const c = M.countersOf(build([], recs), T0);
  assert.deepEqual({ open: c.open, investigating: c.investigating, snoozed: c.snoozed, drafts: c.drafts, recent: c.recent, total: c.total }, { open: 3, investigating: 1, snoozed: 1, drafts: 1, recent: 1, total: 6 });
  assert.ok(c.open + c.investigating + c.snoozed + c.drafts > c.total - 3, "the indicators are not a partition");
});
await t("order is fixed by priority, age and id: elapsed time and state changes do not reshuffle it; unknown dates go last", () => {
  const mk = (i, o = {}) => ({ ...S.blankRecord(I.newManualId(`s${i}`), "manual", T0 - i * MIN), manual: { title: `t${i}`, question: "q", options: [] }, ...o });
  const recs = [mk(1, { priority: "low" }), mk(2, { priority: "urgent" }), mk(3), mk(4, { priority: "urgent" })];
  const order = (now) => M.sortDecisions(build([], recs, now), "priority").map((d) => d.personal.manual.title).join();
  assert.equal(order(T0), "t4,t2,t3,t1"); assert.equal(order(T0 + 5 * H), order(T0), "time passing does not reorder");
  const changed = recs.map((r) => (r.id.endsWith("s3") ? { ...r, investigating: true, draft: { text: "x", updatedAt: 1 }, draftRev: 1 } : r));
  assert.equal(M.sortDecisions(build([], changed), "priority").map((d) => d.personal.manual.title).join(), "t4,t2,t3,t1", "working state does not reorder");
  assert.equal(M.sortDecisions(build([], recs), "wait").map((d) => d.personal.manual.title).join(), "t4,t3,t2,t1");
  assert.equal(M.sortDecisions(build([], recs), "wait", -1).map((d) => d.personal.manual.title).join(), "t1,t2,t3,t4");
});
await t("filters: state, indicator, priority, agent, workspace, origin, confidence, accent-insensitive search; the open one never vanishes", () => {
  const sA = withAtt(sess({ title: "A" }), att({ toolUseId: "fa", questions: [{ text: "¿Migración de arquitectura?", multiSelect: false, options: [{ label: "A" }, { label: "B" }] }] }));
  const sB = withAtt({ ...sess({ title: "B" }), worktreeId: f("wt-b"), worktreePath: f("/w/wt-b") }, att({ toolUseId: "fb", kind: "possible-question", confidence: "inferred", questions: [], excerpt: "¿Seguimos con caché?" }));
  const mrec = { ...S.blankRecord(I.newManualId("f1"), "manual", T0), manual: { title: "Inconsistencia entre servicios", question: "?", options: [] }, priority: "high" };
  const closedRec = { ...S.blankRecord(I.newManualId("f2"), "manual", T0), manual: { title: "Vieja", question: "?", options: [] }, doneAt: T0 - 1000 };
  const all = build([sA, sB], [mrec, closedRec]);
  const F = (o) => M.filterDecisions(all, { ...M.DEFAULT_FILTERS, ...o }, T0).map((d) => d.title);
  assert.equal(F({}).length, 3, "active excludes the closed one"); assert.equal(F({ state: "closed" }).length, 1); assert.equal(F({ state: "all" }).length, 4); assert.equal(F({ state: "archived" }).length, 0);
  assert.deepEqual(F({ priority: "high" }), ["Inconsistencia entre servicios"]);
  assert.equal(F({ origin: "manual" }).length, 1); assert.equal(F({ origin: "observed" }).length, 2); assert.equal(F({ confidence: "inferred" }).length, 1); assert.equal(F({ confidence: "confirmed" }).length, 1);
  assert.deepEqual(F({ workspace: "wt-b" }).length, 1); assert.equal(F({ agent: "principal" }).length, 2);
  assert.equal(F({ q: "MIGRACION arquitectura" }).length, 1, "search ignores case and accents"); assert.equal(F({ q: "caché" }).length, 1); assert.equal(F({ q: "nada de esto" }).length, 0);
  assert.equal(F({ flag: "recent" }).length, 1);
  const pinned = M.filterDecisions(all, { ...M.DEFAULT_FILTERS, q: "no existe" }, T0, all[0].id).map((d) => d.id); assert.deepEqual(pinned, [all[0].id]);
});

// ================= C. personal store (real file system) =================
const obsSession = () => withAtt(sess(), att({ toolUseId: "tu-store", sessionKey: "k" }));
const obsId = (s) => I.decisionId(ROOT, s.attention[0]);

await t("store: managing an observed decision keeps a minimal copy; a restart (new store object) finds it and nothing is duplicated", () => {
  const dir = tmpDir(); const s = obsSession(); const id = obsId(s);
  const st = mkStore(dir);
  const r = st.apply(ROOT, patchOp(id, { type: "priority", value: "urgent" }, seedOf(s.attention[0], s)));
  assert.ok(r.result.ok && r.result.changed); assert.equal(r.change.rev, 1); assert.equal(r.change.base, 0); assert.equal(r.change.upserts[0].id, id);
  const again = mkStore(dir); // "Electron restart"
  const v = again.view(ROOT); assert.equal(v.records.length, 1); assert.equal(v.records[0].priority, "urgent"); assert.equal(v.records[0].observed.questions[0].options.length, 3);
  const r2 = again.apply(ROOT, patchOp(id, { type: "priority", value: "urgent" }, seedOf(s.attention[0], s)));
  assert.ok(r2.result.ok && !r2.result.changed); assert.equal(again.view(ROOT).records.length, 1); assert.equal(again.stats.writes, 0, "a repeated identical action writes nothing");
  const f1 = JSON.parse(readFileSync(join(dir, readdirSync(dir).find((x) => x.endsWith(".json"))), "utf8")); assert.equal(f1.schemaVersion, 1); assert.equal(f1.repoRoot, ROOT);
  rmSync(dir, { recursive: true, force: true });
});
await t("store: agent updates cause NO writes; only a real change of personal state writes (and a no-op never creates a record)", () => {
  const dir = tmpDir(); const st = mkStore(dir); const s = obsSession(); const id = obsId(s);
  for (let i = 0; i < 200; i++) build([{ ...s, lastActivityMs: T0 + i }], st.view(ROOT).records); // 200 observed updates: the view model is pure
  assert.equal(st.stats.writes, 0);
  const noop = st.apply(ROOT, patchOp(id, { type: "priority", value: "normal" }, seedOf(s.attention[0], s)));
  assert.ok(noop.result.ok && !noop.result.changed); assert.equal(st.view(ROOT).records.length, 0, "normal is the default: nothing to remember"); assert.equal(st.stats.writes, 0);
  assert.equal(st.apply(ROOT, patchOp(id, { type: "investigating", value: true }, seedOf(s.attention[0], s))).result.changed, true); assert.equal(st.stats.writes, 1);
  rmSync(dir, { recursive: true, force: true });
});
await t("store: projects are isolated (one file each, ids never leak between them)", () => {
  const dir = tmpDir(); const st = mkStore(dir);
  st.apply("/p/one", { type: "create-manual", id: I.newManualId("a"), manual: { title: "uno", question: "q", options: [] } });
  st.apply("/p/two", { type: "create-manual", id: I.newManualId("b"), manual: { title: "dos", question: "q", options: [] } });
  assert.equal(st.view("/p/one").records.length, 1); assert.equal(st.view("/p/two").records.length, 1); assert.equal(st.view("/p/three").records.length, 0);
  assert.equal(readdirSync(dir).filter((x) => x.endsWith(".json")).length, 2);
  assert.equal(st.apply("/p/one", { type: "purge" }).result.ok, true); assert.equal(st.view("/p/two").records.length, 1, "purging one project leaves the other");
  rmSync(dir, { recursive: true, force: true });
});
await t("store: revisions advance by one per committed change and deltas carry the base they follow", () => {
  const dir = tmpDir(); const st = mkStore(dir); const revs = [];
  for (let i = 0; i < 4; i++) { const r = st.apply(ROOT, { type: "create-manual", id: I.newManualId(`r${i}`), manual: { title: `t${i}`, question: "q", options: [] } }); revs.push([r.change.base, r.change.rev]); }
  assert.deepEqual(revs, [[0, 1], [1, 2], [2, 3], [3, 4]]);
  const id = I.newManualId("r0"); const a = st.apply(ROOT, patchOp(id, { type: "priority", value: "high" })); assert.equal(a.result.record.rev, 2, "the record has its own revision"); assert.equal(st.view(ROOT).rev, 5);
  rmSync(dir, { recursive: true, force: true });
});
await t("two windows editing the same draft: the stale one gets a conflict with the current text and loses nothing; identical text is no conflict", () => {
  const dir = tmpDir(); const st = mkStore(dir); const id = I.newManualId("c1");
  st.apply(ROOT, { type: "create-manual", id, manual: { title: "t", question: "q", options: [] } });
  const A = (text, base) => st.apply(ROOT, patchOp(id, { type: "draft", text, baseDraftRev: base })).result;
  const a1 = A("versión de la ventana A", 0); assert.ok(a1.ok && a1.record.draftRev === 1);
  const b1 = A("versión de la ventana B", 0); assert.equal(b1.ok, false); assert.equal(b1.code, "conflict"); assert.equal(b1.current.draft.text, "versión de la ventana A"); assert.equal(st.view(ROOT).records[0].draft.text, "versión de la ventana A", "nothing was overwritten");
  const same = A("versión de la ventana A", 0); assert.ok(same.ok && !same.changed, "identical text is not a conflict");
  const forced = A("versión de la ventana B", 1); assert.ok(forced.ok && forced.record.draftRev === 2, "the person chose to keep theirs");
  rmSync(dir, { recursive: true, force: true });
});
await t("a priority change from one window does not block the draft of another (field-level patches)", () => {
  const dir = tmpDir(); const st = mkStore(dir); const id = I.newManualId("c2");
  st.apply(ROOT, { type: "create-manual", id, manual: { title: "t", question: "q", options: [] } });
  const d1 = st.apply(ROOT, patchOp(id, { type: "draft", text: "uno", baseDraftRev: 0 })).result; assert.ok(d1.ok);
  assert.ok(st.apply(ROOT, patchOp(id, { type: "priority", value: "high" })).result.ok);
  const d2 = st.apply(ROOT, patchOp(id, { type: "draft", text: "uno dos", baseDraftRev: d1.record.draftRev })).result;
  assert.ok(d2.ok, "the draft revision, not the record revision, guards the draft"); assert.equal(st.view(ROOT).records[0].priority, "high");
  rmSync(dir, { recursive: true, force: true });
});
await t("a refresh never overwrites a draft: seeding/updating an existing record keeps draft, priority and postponement", () => {
  const dir = tmpDir(); const st = mkStore(dir); const s = obsSession(); const id = obsId(s);
  st.apply(ROOT, patchOp(id, { type: "draft", text: "mi borrador", baseDraftRev: 0 }, seedOf(s.attention[0], s)));
  st.apply(ROOT, patchOp(id, { type: "snooze", until: T0 + H }));
  const reseeded = st.apply(ROOT, patchOp(id, { type: "seen", status: "resolved", at: T0 }, seedOf(s.attention[0], { ...s, title: "otro título" })));
  assert.ok(reseeded.result.ok); const rec = st.view(ROOT).records[0];
  assert.equal(rec.draft.text, "mi borrador"); assert.equal(rec.snooze.until, T0 + H); assert.equal(rec.lastSeen.status, "resolved"); assert.equal(rec.observed.sessionTitle, "Sesión de prueba", "the first copy is kept");
  rmSync(dir, { recursive: true, force: true });
});
await t("write error: nothing is stored, memory and disk stay consistent, the draft text stays with the caller, and the next write works", () => {
  const dir = tmpDir(); let fail = false;
  const fs = { ...D.realFs, writeAtomic: (p, text) => { if (fail) throw new Error("ENOSPC: no space left"); return D.realFs.writeAtomic(p, text); } };
  const st = mkStore(dir, { fs }); const id = I.newManualId("e1");
  assert.ok(st.apply(ROOT, { type: "create-manual", id, manual: { title: "t", question: "q", options: [] } }).result.ok);
  fail = true;
  const r = st.apply(ROOT, patchOp(id, { type: "draft", text: "no se pudo guardar", baseDraftRev: 0 }));
  assert.equal(r.result.ok, false); assert.equal(r.result.code, "io"); assert.match(r.result.message, /No se pudo guardar/); assert.equal(r.change, null);
  assert.equal(st.view(ROOT).records[0].draft, null, "memory matches disk"); assert.equal(mkStore(dir).view(ROOT).records[0].draft, null);
  assert.equal(readdirSync(dir).filter((x) => x.includes(".tmp")).length, 0, "no temp file left behind");
  fail = false;
  assert.ok(st.apply(ROOT, patchOp(id, { type: "draft", text: "ahora sí", baseDraftRev: 0 })).result.ok); assert.equal(mkStore(dir).view(ROOT).records[0].draft.text, "ahora sí");
  rmSync(dir, { recursive: true, force: true });
});
await t("atomic write: a crash between the temp file and the rename leaves the previous complete file", () => {
  const dir = tmpDir(); const id = I.newManualId("a1");
  const st = mkStore(dir); st.apply(ROOT, { type: "create-manual", id, manual: { title: "original", question: "q", options: [] } });
  const crash = mkStore(dir, { fs: { ...D.realFs, writeAtomic: (p, text) => { writeFileSync(`${p}.9.tmp`, text.slice(0, 20)); throw new Error("power cut"); } } });
  assert.equal(crash.apply(ROOT, patchOp(id, { type: "priority", value: "urgent" })).result.ok, false);
  const fresh = mkStore(dir).view(ROOT); assert.equal(fresh.records[0].manual.title, "original"); assert.equal(fresh.problem, null);
  rmSync(dir, { recursive: true, force: true });
});
await t("invalid file: it is set aside (never overwritten), the problem is reported, the store starts empty and keeps working", () => {
  const dir = tmpDir(); const key = D.projectKey(ROOT); writeFileSync(join(dir, `${key}.json`), "{ not json at all");
  const st = mkStore(dir, { now: () => 12345 }); const v = st.view(ROOT);
  assert.equal(v.records.length, 0); assert.match(v.problem, /no se pudo leer/); assert.ok(existsSync(join(dir, `${key}.json.corrupt-12345`)), "the original is kept aside");
  assert.ok(st.apply(ROOT, { type: "create-manual", id: I.newManualId("n1"), manual: { title: "nueva", question: "q", options: [] } }).result.ok);
  assert.equal(mkStore(dir).view(ROOT).records.length, 1);
  for (const bad of ['{"schemaVersion":1}', '{"schemaVersion":"x","records":[]}', "[]", '{"records":[]}']) { writeFileSync(join(dir, `${key}.json`), bad); assert.ok(mkStore(dir).view(ROOT).problem, bad); }
  rmSync(dir, { recursive: true, force: true });
});
await t("invalid file with a valid rolling backup: the backup is recovered and the damaged original is kept aside", () => {
  const dir = tmpDir(); let now = T0; const st = mkStore(dir, { now: () => now });
  st.apply(ROOT, { type: "create-manual", id: I.newManualId("b1"), manual: { title: "uno", question: "q", options: [] } });
  now += 60_000; st.apply(ROOT, { type: "create-manual", id: I.newManualId("b2"), manual: { title: "dos", question: "q", options: [] } }); // makes the .bak (copy of the previous file)
  const key = D.projectKey(ROOT); assert.ok(existsSync(join(dir, `${key}.json.bak`)));
  writeFileSync(join(dir, `${key}.json`), "garbage");
  const v = mkStore(dir, { now: () => now }).view(ROOT); assert.equal(v.records.length, 1); assert.match(v.problem, /recuperó la copia anterior/);
  rmSync(dir, { recursive: true, force: true });
});
await t("future version: shown but never modified, mutations are refused, the file bytes are untouched", () => {
  const dir = tmpDir(); const key = D.projectKey(ROOT); const p = join(dir, `${key}.json`);
  const rec = { ...S.blankRecord(I.newManualId("f1"), "manual", T0), manual: { title: "del futuro", question: "q", options: [] }, novedad: { de: "v2" } };
  const body = JSON.stringify({ schemaVersion: 2, repoRoot: ROOT, rev: 7, updatedAt: T0, records: [rec], extra: true }); writeFileSync(p, body);
  const st = mkStore(dir); const v = st.view(ROOT);
  assert.equal(v.readOnly, true); assert.equal(v.records.length, 1); assert.match(v.problem, /versión más nueva/);
  for (const op of [{ type: "create-manual", id: "x", manual: { title: "t", question: "q", options: [] } }, patchOp(rec.id, { type: "priority", value: "high" }), { type: "purge" }, { type: "delete", id: rec.id }]) { const r = st.apply(ROOT, op).result; assert.equal(r.ok, false); assert.equal(r.code, "readonly"); }
  assert.equal(readFileSync(p, "utf8"), body, "not a byte changed"); assert.equal(readdirSync(dir).length, 1);
  rmSync(dir, { recursive: true, force: true });
});
await t("migration: an older file is migrated step by step, the original is kept as pre-migration, and the result is persisted", () => {
  const dir = tmpDir(); const key = D.projectKey(ROOT); const p = join(dir, `${key}.json`);
  const v1 = { schemaVersion: 1, repoRoot: ROOT, rev: 3, updatedAt: T0, records: [{ ...S.blankRecord(I.newManualId("m1"), "manual", T0), manual: { title: "vieja", question: "q", options: [] } }] }; writeFileSync(p, JSON.stringify(v1));
  const migrations = { 2: (file) => ({ ...file, records: file.records.map((r) => ({ ...r, priority: r.priority === "normal" ? "high" : r.priority })) }) };
  const st = mkStore(dir, { migrations, version: 2 }); const v = st.view(ROOT);
  assert.equal(v.records[0].priority, "high"); assert.equal(v.readOnly, false);
  assert.equal(JSON.parse(readFileSync(p, "utf8")).schemaVersion, 2); assert.equal(JSON.parse(readFileSync(`${p}.pre-migration`, "utf8")).schemaVersion, 1);
  assert.equal(mkStore(dir, { migrations, version: 2 }).view(ROOT).records[0].priority, "high", "stable after reload");
  assert.equal(S.parseFile(JSON.stringify(v1), ROOT, {}, 2).kind, "invalid", "a missing migration is reported, not skipped");
  rmSync(dir, { recursive: true, force: true });
});
await t("records that cannot be validated are quarantined, not deleted; unknown extra fields of a valid record survive a rewrite", () => {
  const dir = tmpDir(); const key = D.projectKey(ROOT); const p = join(dir, `${key}.json`);
  const good = { ...S.blankRecord(I.newManualId("g1"), "manual", T0), manual: { title: "ok", question: "q", options: [] }, campoNuevo: { a: 1 } };
  writeFileSync(p, JSON.stringify({ schemaVersion: 1, repoRoot: ROOT, rev: 1, updatedAt: T0, records: [good, { id: "roto", origin: "observed" }, "basura", { ...good, id: good.id }] }));
  const st = mkStore(dir); assert.equal(st.view(ROOT).records.length, 1);
  st.apply(ROOT, patchOp(good.id, { type: "priority", value: "low" }));
  const disk = JSON.parse(readFileSync(p, "utf8")); assert.equal(disk.quarantine.length, 3, "invalid and duplicated records were kept aside"); assert.deepEqual(disk.records[0].campoNuevo, { a: 1 }); assert.equal(disk.records[0].priority, "low");
  rmSync(dir, { recursive: true, force: true });
});
await t("limits: an oversized draft, an empty manual decision and the record cap are refused with a reason", () => {
  const dir = tmpDir(); const st = mkStore(dir); const id = I.newManualId("l1");
  st.apply(ROOT, { type: "create-manual", id, manual: { title: "t", question: "q", options: [] } });
  assert.equal(st.apply(ROOT, patchOp(id, { type: "draft", text: "x".repeat(T.LIMITS.draftChars + 1), baseDraftRev: 0 })).result.code, "invalid");
  assert.equal(st.apply(ROOT, { type: "create-manual", id: I.newManualId("l2"), manual: { title: " ", question: "  ", options: [] } }).result.code, "invalid");
  assert.equal(st.apply(ROOT, { type: "nope" }).result.code, "invalid"); assert.equal(st.apply(ROOT, patchOp("missing-id", { type: "priority", value: "high" })).result.code, "missing");
  assert.equal(st.apply(ROOT, patchOp(id, { type: "snooze", until: "tomorrow" })).result.code, "invalid");
  const big = { schemaVersion: 1, repoRoot: "/big", rev: 0, updatedAt: 0, records: Array.from({ length: T.LIMITS.records }, (_, i) => ({ ...S.blankRecord(I.newManualId(`b${i}`), "manual", T0), manual: { title: `t${i}`, question: "q", options: [] } })) };
  writeFileSync(join(dir, `${D.projectKey("/big")}.json`), JSON.stringify(big));
  assert.equal(st.apply("/big", { type: "create-manual", id: I.newManualId("over"), manual: { title: "uno más", question: "q", options: [] } }).result.code, "limit");
  rmSync(dir, { recursive: true, force: true });
});
await t("privacy of what is kept: secrets in the copied question are replaced before they reach disk; the person's own draft is theirs, and only warned about", () => {
  const dir = tmpDir(); const st = mkStore(dir);
  const s = withAtt(sess(), att({ toolUseId: "tu-sec", questions: [{ text: "¿Uso la clave sk-abcdefghijklmnopqrstuvwxyz0123456789 o el password=hunter2xyz con el CBU 0170099220000067797370?", multiSelect: false, options: [{ label: "Token ghp_abcdefghijklmnopqrstuvwxyz0123456789 A" }, { label: "B" }] }], excerpt: "Authorization: Bearer abcdefghijklmnopqrstuvwxyz0123456789" }));
  const id = obsId(s);
  st.apply(ROOT, patchOp(id, { type: "draft", text: "mi borrador menciona token=abc123456", baseDraftRev: 0 }, seedOf(s.attention[0], s)));
  const raw = readFileSync(join(dir, readdirSync(dir).find((x) => x.endsWith(".json"))), "utf8");
  for (const secret of ["sk-abcdefghijklmnopqrstuvwxyz", "hunter2xyz", "0170099220000067797370", "ghp_abcdefghijklmnopqrstuvwxyz", "Bearer abcdefghijklmnopqrstuvwxyz"]) assert.ok(!raw.includes(secret), `${secret} must not be stored`);
  assert.ok(raw.includes("[token omitido]") && raw.includes("[omitido]"));
  assert.ok(raw.includes("token=abc123456"), "the draft is the person's own text, stored as typed");
  assert.equal(X.looksSensitive("mi borrador menciona token=abc123456"), true); assert.equal(X.looksSensitive("Preferimos B por simplicidad"), false);
  rmSync(dir, { recursive: true, force: true });
});
await t("the data can be removed: delete one decision or purge a project, and nothing about it stays on disk", () => {
  const dir = tmpDir(); const st = mkStore(dir); const id = I.newManualId("d1");
  st.apply(ROOT, { type: "create-manual", id, manual: { title: "Secreto-ZZZ", question: "texto-confidencial-ZZZ", options: [] } });
  st.apply(ROOT, patchOp(id, { type: "draft", text: "borrador-ZZZ", baseDraftRev: 0 }));
  const file = () => readFileSync(join(dir, readdirSync(dir).find((x) => x.endsWith(".json"))), "utf8");
  assert.ok(file().includes("borrador-ZZZ"));
  const del = st.apply(ROOT, { type: "delete", id }); assert.ok(del.result.ok && del.change.removed[0] === id); assert.ok(!file().includes("ZZZ"));
  st.apply(ROOT, { type: "create-manual", id: I.newManualId("d2"), manual: { title: "otra-ZZZ", question: "q", options: [] } });
  assert.ok(st.apply(ROOT, { type: "purge" }).result.ok); assert.equal(st.view(ROOT).records.length, 0); assert.ok(!file().includes("ZZZ"));
  rmSync(dir, { recursive: true, force: true });
});
await t("the store file lives in Mate's own folder with private permissions, not in the observed repository", () => {
  const dir = join(tmpDir(), "decisions"); const st = mkStore(dir);
  st.apply(ROOT, { type: "create-manual", id: I.newManualId("p1"), manual: { title: "t", question: "q", options: [] } });
  const file = join(dir, readdirSync(dir).find((x) => x.endsWith(".json")));
  assert.equal(statSync(file).mode & 0o777, 0o600); assert.equal(statSync(dir).mode & 0o777, 0o700); assert.ok(!file.startsWith(ROOT));
  rmSync(join(dir, ".."), { recursive: true, force: true });
});
await t("manual decisions: create, edit, close, reopen, delete; a retried create does not duplicate", () => {
  const dir = tmpDir(); const st = mkStore(dir); const id = I.newManualId("m1");
  const mk = { type: "create-manual", id, manual: { title: "Estrategia de caché", question: "¿TTL o eventos?", options: [{ label: "TTL" }, { label: "Eventos" }] }, priority: "high" };
  assert.ok(st.apply(ROOT, mk).result.changed); assert.equal(st.apply(ROOT, mk).result.changed, false); assert.equal(st.view(ROOT).records.length, 1); assert.equal(st.view(ROOT).records[0].priority, "high");
  assert.ok(st.apply(ROOT, patchOp(id, { type: "manual", content: { title: "Estrategia de caché v2", question: "¿TTL o eventos?", options: [{ label: "TTL" }] } })).result.changed);
  assert.equal(st.apply(ROOT, patchOp(id, { type: "done", value: true })).result.record.doneAt, T0); assert.equal(st.apply(ROOT, patchOp(id, { type: "done", value: false })).result.record.doneAt, null);
  assert.equal(st.apply(ROOT, patchOp(id, { type: "manual", content: { title: "", question: "" } })).result.code, "invalid");
  assert.ok(st.apply(ROOT, { type: "delete", id }).result.ok); assert.equal(st.view(ROOT).records.length, 0);
  rmSync(dir, { recursive: true, force: true });
});
await t("window sync: deltas apply in order, our own echo is ignored, a gap asks for a full reload", () => {
  const dir = tmpDir(); const st = mkStore(dir); let local = Y.EMPTY; local = Y.fromView(st.view(ROOT));
  const c1 = st.apply(ROOT, { type: "create-manual", id: I.newManualId("s1"), manual: { title: "uno", question: "q", options: [] } });
  const c2 = st.apply(ROOT, { type: "create-manual", id: I.newManualId("s2"), manual: { title: "dos", question: "q", options: [] } });
  let r = Y.applyChange(local, c1.change); assert.equal(r.reload, false); assert.equal(r.state.records.length, 1); local = r.state;
  r = Y.applyChange(local, c1.change); assert.equal(r.state, local, "the same delta twice changes nothing");
  const c3 = st.apply(ROOT, { type: "create-manual", id: I.newManualId("s3"), manual: { title: "tres", question: "q", options: [] } });
  r = Y.applyChange(local, c3.change); assert.equal(r.reload, true, "missed c2: resync instead of guessing");
  r = Y.applyChange(Y.applyChange(local, c2.change).state, c3.change); assert.equal(r.state.records.length, 3);
  const own = Y.applyResult(local, c2.result); assert.equal(own.records.length, 2); assert.equal(Y.applyResult(own, c2.result), own, "our own answer and then its event are not applied twice");
  const del = st.apply(ROOT, { type: "delete", id: I.newManualId("s1") }); assert.equal(Y.applyChange(r.state, del.change).state.records.length, 2);
  rmSync(dir, { recursive: true, force: true });
});

// ================= D. postponement and reminders (through the FL-06 engine) =================
function rig(o = {}) {
  const clock = o.clock ?? makeClock(); const log = { toasts: [], natives: [] }; const flags = { focused: o.focused ?? false };
  let stored = o.stored ?? { v: 1, global: { ...P.DEFAULT_PREFS, kinds: { ...P.DEFAULT_PREFS.kinds } }, perRepo: {} };
  const engine = new E.NotifyEngine({ clock, prefs: () => stored, stillPending: (e) => (o.pending ? o.pending(e) : null), presenter: { focused: () => flags.focused, nativeSupported: () => true, toast: (d) => log.toasts.push(d), native: async (d) => { log.natives.push(d); return true; } } });
  return { clock, engine, log, flags, setGlobal: (g) => { stored = { ...stored, global: { ...stored.global, ...g } }; engine.syncMute(); }, get stored() { return stored; } };
}
const shown = (r) => r.log.toasts.length + r.log.natives.length;
const manualRec = (n, o = {}) => ({ ...S.blankRecord(I.newManualId(`r${n}`), "manual", T0), manual: { title: `Decisión ${n}`, question: "q", options: [] }, ...o });
const snoozedRec = (n, until, o = {}) => manualRec(n, { snooze: { until, fired: false }, ...o });

await t("reminders: due items, the next expiry and the single timer delay (bounded, no overflow for far dates)", () => {
  const recs = [snoozedRec(1, T0 - 1), snoozedRec(2, T0 + 10 * MIN), snoozedRec(3, T0 + 5 * MIN), snoozedRec(4, null), manualRec(5, { snooze: { until: T0 - 5, fired: true } }), snoozedRec(6, T0 - 9, { archived: true })];
  assert.deepEqual(R.dueItems(recs, T0).map((d) => d.id), [I.newManualId("r1")]); assert.equal(R.nextDue(recs, T0), T0 + 5 * MIN);
  assert.equal(R.delayFor(T0 + 5 * MIN, T0), 5 * MIN); assert.equal(R.delayFor(T0 + 90 * 24 * H, T0), R.MAX_TIMER_MS); assert.equal(R.delayFor(T0 - 1, T0), 0);
  assert.equal(R.nextDue([snoozedRec(1, null)], T0), null, "no date: no timer");
});
await t("postponing: absolute time persisted; 'Mañana' and custom dates are absolute local times; no date is allowed; cancelling restores", () => {
  const dir = tmpDir(); const st = mkStore(dir); const id = I.newManualId("s1");
  st.apply(ROOT, { type: "create-manual", id, manual: { title: "t", question: "q", options: [] } });
  const until = T0 + 2 * H; st.apply(ROOT, patchOp(id, { type: "snooze", until }));
  assert.equal(mkStore(dir).view(ROOT).records[0].snooze.until, until, "absolute and persisted across a restart");
  assert.equal(st.apply(ROOT, patchOp(id, { type: "snooze", until })).result.changed, false, "the same postponement writes nothing");
  assert.equal(st.apply(ROOT, patchOp(id, { type: "snooze", until: null })).result.record.snooze.until, null);
  assert.equal(st.apply(ROOT, patchOp(id, { type: "unsnooze" })).result.record.snooze, null);
  assert.equal(M.workStatusOf(st.view(ROOT).records[0], T0).work, "pending");
  rmSync(dir, { recursive: true, force: true });
});
await t("a postponement does not hide the wait: the decision stays open with its original date while postponed", () => {
  const s = withAtt(sess(), att({ toolUseId: "tu-w", eventAt: T0 - 40 * MIN })); const id = obsId(s);
  const rec = { ...S.blankRecord(id, "observed", T0), observed: seedOf(s.attention[0], s), snooze: { until: T0 + H, fired: false } };
  const [d] = build([s], [rec]); assert.equal(d.snoozed, true); assert.equal(d.open, true); assert.equal(d.eventAt, T0 - 40 * MIN, "the wait is still measured from when the agent asked");
});
await t("claim is atomic: of two windows exactly one gets an expiry; a new postponement can be claimed again; cancelled ones cannot", () => {
  const dir = tmpDir(); const st = mkStore(dir); const id = I.newManualId("k1");
  st.apply(ROOT, { type: "create-manual", id, manual: { title: "t", question: "q", options: [] } }); st.apply(ROOT, patchOp(id, { type: "snooze", until: T0 + MIN }));
  const winA = st.apply(ROOT, { type: "claim", items: [{ id, until: T0 + MIN }] }).result, winB = st.apply(ROOT, { type: "claim", items: [{ id, until: T0 + MIN }] }).result;
  assert.deepEqual(winA.claimed, [id]); assert.deepEqual(winB.claimed, [], "the second window gets nothing: no duplicate");
  assert.equal(R.dueItems(st.view(ROOT).records, T0 + 2 * MIN).length, 0, "fired: not due any more");
  st.apply(ROOT, patchOp(id, { type: "snooze", until: T0 + 5 * MIN })); assert.deepEqual(st.apply(ROOT, { type: "claim", items: [{ id, until: T0 + 5 * MIN }] }).result.claimed, [id]);
  st.apply(ROOT, patchOp(id, { type: "snooze", until: T0 + 9 * MIN })); st.apply(ROOT, patchOp(id, { type: "unsnooze" }));
  assert.deepEqual(st.apply(ROOT, { type: "claim", items: [{ id, until: T0 + 9 * MIN }] }).result.claimed, [], "cancelled postponement");
  st.apply(ROOT, patchOp(id, { type: "snooze", until: T0 + 20 * MIN })); assert.deepEqual(st.apply(ROOT, { type: "claim", items: [{ id, until: T0 + MIN }] }).result.claimed, [], "a stale expiry does not claim the new one");
  rmSync(dir, { recursive: true, force: true });
});
const claimed = (recs, now) => R.dueItems(recs, now);
const decisionsOf = (recs, sessions = [], now = T0) => build(sessions, recs, now);

await t("reminder when it expires: only if the question is still pending; the engine delivers one notice with minimal content", async () => {
  const s = withAtt(sess(), att({ toolUseId: "tu-r", questions: [{ text: "¿Pregunta con /home/ana/x.ts y sk-abcdefghijklmnopqrstuvwxyz0123456789?", multiSelect: false, options: [{ label: "A" }, { label: "B" }] }] })); const id = obsId(s);
  const rec = { ...S.blankRecord(id, "observed", T0), observed: seedOf(s.attention[0], s), snooze: { until: T0 + H, fired: false } };
  const now = T0 + H + 5; const due = claimed([rec], now); assert.equal(due.length, 1);
  const evs = R.reminderEvents(ROOT, due, decisionsOf([rec], [s], now)); assert.equal(evs.length, 1);
  assert.equal(evs[0].kind, "decision-reminder"); assert.equal(evs[0].priority, "medium"); assert.equal(evs[0].decisionId, id); assert.equal(evs[0].id, R.reminderId(ROOT, id, T0 + H)); assert.equal(evs[0].confidence, "confirmed");
  const r = rig({ pending: () => true }); r.engine.ingest(evs, []); await new Promise((x) => setTimeout(x, 0));
  assert.equal(shown(r), 1); const msg = r.log.natives[0]; assert.match(msg.title, /Decisión pospuesta/); assert.ok(!/home\/ana|sk-abc|Pregunta con/.test(msg.title + msg.body), "no question text, paths or tokens by default"); assert.equal(r.engine.unread(), 1);
  r.engine.dispose();
});
await t("answered elsewhere before the reminder: the reminder is cancelled (nothing announced); archived ones neither", () => {
  const s = withAtt(sess(), att({ toolUseId: "tu-ans" })); const id = obsId(s);
  const rec = { ...S.blankRecord(id, "observed", T0), observed: seedOf(s.attention[0], s), snooze: { until: T0 + H, fired: false }, draft: { text: "mi borrador", updatedAt: T0 }, draftRev: 1 };
  const answered = { ...s, attention: [{ ...s.attention[0], status: "resolved", closedAt: T0 + 30 * MIN }] };
  const now = T0 + H + 1;
  assert.equal(R.reminderEvents(ROOT, claimed([rec], now), decisionsOf([rec], [answered], now)).length, 0);
  assert.equal(decisionsOf([rec], [answered], now)[0].hasDraft, true, "the draft is kept");
  assert.equal(R.reminderEvents(ROOT, [{ id, until: T0 + H }], decisionsOf([{ ...rec, archived: true }], [s], now)).length, 0);
  assert.equal(R.reminderEvents(ROOT, [{ id: "unknown-id", until: 1 }], decisionsOf([rec], [s], now)).length, 0);
});
await t("restart before it expires: the absolute time survives; after it, exactly one reminder (claimed once), not a second one on the next restart", () => {
  const dir = tmpDir(); const id = I.newManualId("q1"); let now = T0;
  const a = mkStore(dir, { now: () => now }); a.apply(ROOT, { type: "create-manual", id, manual: { title: "t", question: "q", options: [] } }); a.apply(ROOT, patchOp(id, { type: "snooze", until: T0 + 30 * MIN }));
  now = T0 + 10 * MIN; const b = mkStore(dir, { now: () => now }); assert.equal(R.dueItems(b.view(ROOT).records, now).length, 0, "not yet"); assert.equal(R.nextDue(b.view(ROOT).records, now), T0 + 30 * MIN);
  now = T0 + 2 * H; const c = mkStore(dir, { now: () => now }); // the app was closed past the expiry
  const due = R.dueItems(c.view(ROOT).records, now); assert.equal(due.length, 1);
  const got = c.apply(ROOT, { type: "claim", items: due }).result.claimed; assert.equal(got.length, 1);
  const d = mkStore(dir, { now: () => now + H }); assert.equal(R.dueItems(d.view(ROOT).records, now + H).length, 0, "no reminder again after another restart");
  assert.equal(M.workStatusOf(d.view(ROOT).records[0], now).work, "pending", "the working state is restored");
  rmSync(dir, { recursive: true, force: true });
});
await t("no historical storm: 30 expiries found at start-up become ONE grouped notice, not 30", async () => {
  const recs = Array.from({ length: 30 }, (_, i) => snoozedRec(i, T0 - (i + 1) * MIN)); const now = T0;
  const evs = R.reminderEvents(ROOT, claimed(recs, now), decisionsOf(recs, [], now)); assert.equal(evs.length, 30); assert.ok(evs.every((e) => e.priority === "low"), "several at once are low priority: the engine groups them");
  const r = rig({ pending: () => true }); r.engine.ingest(evs, []); r.clock.advance(11_000); await new Promise((x) => setTimeout(x, 0));
  assert.equal(shown(r), 1, "one notice"); assert.match((r.log.natives[0] ?? r.log.toasts[0]).title, /^30 decisiones pospuestas/); assert.equal(r.engine.unread(), 30, "all stay in the centre");
  r.engine.dispose(); assert.equal(r.clock.pending(), 0);
});
await t("modes: Normal notifies; Concentración lets a confirmed reminder through but not an inferred one; No molestar only records it in the centre", async () => {
  const conf = { id: "decision-reminder|a", kind: "decision-reminder", priority: "medium", repo: ROOT, decisionId: "d1", eventAt: T0, confidence: "confirmed" };
  const inf = { ...conf, id: "decision-reminder|b", decisionId: "d2", confidence: "inferred" };
  let r = rig({ pending: () => true }); r.engine.ingest([conf], []); await new Promise((x) => setTimeout(x, 0)); assert.equal(shown(r), 1);
  r = rig({ pending: () => true }); r.setGlobal({ mode: "focus" }); r.engine.ingest([inf], []); await new Promise((x) => setTimeout(x, 0)); assert.equal(shown(r), 0, "inferred stays in the centre"); assert.equal(r.engine.unread(), 1);
  r.engine.ingest([conf], []); await new Promise((x) => setTimeout(x, 0)); assert.equal(shown(r), 1, "confirmed passes");
  r = rig({ pending: () => true }); r.setGlobal({ mode: "dnd", mutedUntil: T0 + 30 * MIN }); r.engine.ingest([conf, inf], []); await new Promise((x) => setTimeout(x, 0));
  assert.equal(shown(r), 0); assert.equal(r.engine.unread(), 2); r.clock.advance(31 * MIN); await new Promise((x) => setTimeout(x, 0));
  assert.equal(shown(r), 0, "nothing is replayed when the mute ends: a reminder waits in the centre (unread badge) instead of popping up late"); assert.equal(r.engine.unread(), 2);
  r.engine.dispose();
});
await t("a reminder kind disabled in the preferences is not recorded, and no mode turns it back on", async () => {
  const conf = { id: "decision-reminder|x", kind: "decision-reminder", priority: "medium", repo: ROOT, decisionId: "d1", eventAt: T0, confidence: "confirmed" };
  const r = rig({ pending: () => true }); r.setGlobal({ kinds: { ...P.DEFAULT_PREFS.kinds, "decision-reminder": false } }); r.engine.ingest([conf], []); r.setGlobal({ mode: "focus" }); r.engine.ingest([{ ...conf, id: "decision-reminder|y" }], []);
  await new Promise((x) => setTimeout(x, 0)); assert.equal(shown(r), 0); assert.equal(r.engine.unread(), 0); r.engine.dispose();
  assert.equal(P.DEFAULT_PREFS.kinds["decision-reminder"], true, "on by default");
  const old = JSON.stringify({ v: 1, global: { ...P.DEFAULT_PREFS, kinds: Object.fromEntries(Object.entries(P.DEFAULT_PREFS.kinds).filter(([k]) => k !== "decision-reminder")) }, perRepo: {} });
  assert.equal(P.loadPrefs((k) => (k === P.PREFS_KEY ? old : null)).stored.global.kinds["decision-reminder"], true, "preferences saved before FL-07 gain the new kind with its default");
});
await t("duplicate reminder events (two windows, a retried claim) are one notification: stable ids per expiry", async () => {
  const e = { id: R.reminderId(ROOT, "d1", T0 + H), kind: "decision-reminder", priority: "medium", repo: ROOT, decisionId: "d1", eventAt: T0 + H, confidence: "confirmed" };
  const r = rig({ pending: () => true }); r.engine.ingest([e], []); r.engine.ingest([{ ...e }], []); await new Promise((x) => setTimeout(x, 0)); assert.equal(shown(r), 1); assert.equal(r.engine.unread(), 1);
  r.engine.dispose();
  assert.notEqual(R.reminderId(ROOT, "d1", T0 + H), R.reminderId(ROOT, "d1", T0 + 2 * H), "a later postponement of the same decision notifies again (legitimate)");
});
await t("navigation of a reminder: to the Decision Center item; a deleted decision says so; another project asks for an explicit switch", () => {
  const e = { id: "decision-reminder|n", kind: "decision-reminder", priority: "medium", repo: ROOT, decisionId: I.newManualId("n1"), eventAt: T0 };
  const ctx = { root: ROOT, sessions: [], snapshot: null };
  assert.deepEqual(V.navigationFor(e, ctx), { ok: true, target: { section: "decisions", decision: I.newManualId("n1") } });
  assert.equal(V.navigationFor({ ...e, decisionId: undefined }, ctx).ok, false); assert.equal(V.navigationFor(e, { ...ctx, root: "/other" }).reason, "other-project");
  assert.ok(NT.KINDS.includes("decision-reminder") && NT.PRIORITY["decision-reminder"] === "medium");
});

// ================= E. isolation and privacy =================
const read = (p) => readFileSync(p, "utf8");
const files = (dir, re) => readdirSync(dir).filter((f) => re.test(f)).map((f) => join(dir, f));
await t("isolation: the Decision Center never touches personal notes, the notes database or session key files", () => {
  const code = [...files("src/decisions", /\.ts$/), "src/main/decisionStore.ts", ...["DecisionCenter", "DecisionDetail", "useDecisions", "decisionStore"].map((n) => `src/renderer/${n}.ts${n.startsWith("Decision") && n !== "decisionStore" ? "x" : ""}`)];
  for (const f of code) {
    const s = read(f);
    assert.ok(!/from ["'][^"']*(\/Notes|noteContext|\/db|notes)["']/i.test(s), `${f} imports notes/db`);
    assert.ok(!/noteContext|addNote|mateide\.notes|mateide\.sqlite|node:sqlite/.test(s), `${f} mentions the notes store`);
    assert.ok(!/\.claude\/sessions|\.key["'`]|readdirSync\(.*sessions/.test(s), `${f} reads session files`);
  }
});
await t("no side effects: no command, resume, terminal write, network or AI call anywhere in the Decision Center; a draft goes to Claude only through the explicit, opt-in api.answer call", () => {
  const code = [...files("src/decisions", /\.ts$/), "src/main/decisionStore.ts", "src/renderer/DecisionCenter.tsx", "src/renderer/DecisionDetail.tsx", "src/renderer/useDecisions.ts", "src/renderer/decisionStore.ts"];
  for (const f of code) {
    const s = read(f);
    assert.ok(!/api\.run\(|termWrite|termCreate|child_process|spawn\(|exec\(|fetch\(|XMLHttpRequest|claude --resume|claude -p|\.send\(.*enter|sendKeys|\\r"|\\n"\s*\)/.test(s), `${f} has a side effect`);
    assert.ok(!/console\.(log|info|warn|error)\(/.test(s), `${f} logs`);
    assert.ok(!/dangerouslySetInnerHTML|innerHTML/.test(s), `${f} renders HTML`);
  }
  const detail = read("src/renderer/DecisionDetail.tsx"); assert.match(detail, /TerminalControl/, "terminal navigation goes through the shared control"); assert.ok(!/useContext\(ContinueContext\)[\s\S]{0,200}api\.run/.test(detail));
  assert.match(detail, /no responde nada/, "copying says it does not answer");
  // The one allowed path to a terminal: a single api.answer call, inside the click handler, gated by the checkbox and by the shared terminalAction policy.
  assert.equal((detail.match(/api\.answer\(/g) ?? []).length, 1, "exactly one send site");
  assert.match(detail, /const send = async[\s\S]{0,400}terminalAction|target\.kind === "none"\) return/, "send respects the shared policy");
  assert.match(detail, /sendOn && target\.kind !== "none"/, "the send button only exists while the checkbox is on");
  for (const f of code.filter((x) => x !== "src/renderer/DecisionDetail.tsx")) assert.ok(!/api\.answer\(/.test(read(f)), `${f} must not send`);

});
await t("copying or editing a draft does not change the observed status of the question", () => {
  const s = withAtt(sess(), att({ toolUseId: "tu-copy" })); const id = obsId(s);
  const before = JSON.stringify(s.attention);
  const rec = { ...S.blankRecord(id, "observed", T0), observed: seedOf(s.attention[0], s), draft: { text: "Me inclino por B", updatedAt: T0 }, draftRev: 1, investigating: true, archived: true };
  const [d] = build([s], [rec]); assert.equal(d.observed.status, "pending"); assert.equal(d.open, true); assert.equal(JSON.stringify(s.attention), before);
});
await t("Mission Control reflects personal state and links to the Decision Center without duplicating it", () => {
  const mc = read("src/renderer/MissionControl.tsx");
  assert.match(mc, /Abrir en Decision Center/); assert.match(mc, /decisionId\(c\.root, a\)/); assert.match(mc, /section: "decisions"/); assert.match(mc, /Claude sigue esperando igual/);
  assert.ok(!/DraftEditor|ManualDialog|SnoozeMenu/.test(mc), "the tray is not rebuilt inside Mission Control");
  assert.match(mc, /Borrador disponible/); assert.match(mc, /Investigando/); assert.match(mc, /Pospuesta/);
});
await t("the Decision Center services are global: records, reminders and notifications live in the App", () => {
  const app = read("src/renderer/App.tsx"); assert.match(app, /useDecisionLifecycle\(/);
  const life = read("src/renderer/useDecisions.ts"); assert.ok(!/setInterval/.test(life), "no polling"); assert.equal([...life.matchAll(/setTimeout\(/g)].length, 2);
});
await t("drafts are saved with a debounce, not on every keystroke, and flushed when leaving", () => {
  const d = read("src/renderer/DecisionDetail.tsx");
  assert.match(d, /AUTOSAVE_MS = 700/); assert.match(d, /Guardando…/); assert.match(d, /Guardado/); assert.match(d, /Error al guardar/); assert.match(d, /Cambios concurrentes/);
  assert.match(d, /Conservar el mío/); assert.match(d, /Usar el de la otra ventana/); assert.match(d, /¿Borrar el borrador\?/);
});

console.log(`\n${count} tests passed`);
