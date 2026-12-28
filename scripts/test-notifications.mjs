// Tests of FL-06 (notifications): event extraction, preferences, deduplication, grouping, modes, channels, navigation, privacy and
// isolation. SIMULATED: a controllable clock and a fake presenter stand in for timers and for the toast / system notification; no real
// notification is shown here (see scripts/functional-notify.mjs for the one run against real Electron).
// Run: node scripts/test-notifications.mjs
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { build } from "esbuild";

const cache = join(process.cwd(), "node_modules", ".cache", "mateide-notify-test");
mkdirSync(cache, { recursive: true });
const src = (f) => JSON.stringify(join(process.cwd(), "src", f));
writeFileSync(join(cache, "lib.ts"), ["notify/types", "notify/events", "notify/prefs", "notify/engine", "notify/content", "notify/navigate", "notify/crossWindow"].map((f) => `export * from ${src(f + ".ts")};`).join("\n"));
await build({ entryPoints: [join(cache, "lib.ts")], bundle: true, platform: "node", format: "esm", outfile: join(cache, "lib.mjs"), packages: "external", logLevel: "silent" });
const N = await import(pathToFileURL(join(cache, "lib.mjs")).href);

let count = 0;
const t = async (name, fn) => { await fn(); count++; console.log(`ok  ${name}`); };

// ---------- controllable clock ----------
function makeClock(start = Date.UTC(2026, 11, 13, 15, 0, 0)) {
  let now = start; let seq = 0; const timers = new Map();
  return {
    now: () => now,
    setTimeout: (fn, ms) => { const id = ++seq; timers.set(id, { at: now + ms, fn }); return id; },
    clearTimeout: (id) => void timers.delete(id),
    pending: () => timers.size,
    advance(ms) {
      const target = now + ms;
      for (;;) {
        const next = [...timers.entries()].filter(([, v]) => v.at <= target).sort((a, b) => a[1].at - b[1].at)[0];
        if (!next) break;
        timers.delete(next[0]); now = next[1].at; next[1].fn();
      }
      now = target;
    },
    set: (v) => { now = v; },
  };
}
const ROOT = "/work/proj-alpha";
const T0 = Date.UTC(2026, 11, 13, 15, 0, 0);

function rig(over = {}) {
  const clock = over.clock ?? makeClock();
  const log = { toasts: [], natives: [] };
  const flags = { focused: true, supported: true, nativeOk: true };
  let stored = over.stored ?? { v: 1, global: { ...N.DEFAULT_PREFS, kinds: { ...N.DEFAULT_PREFS.kinds } }, perRepo: {} };
  const pending = over.pending ?? (() => null);
  const engine = new N.NotifyEngine({
    clock, prefs: () => stored, stillPending: (e) => pending(e),
    presenter: { focused: () => flags.focused, nativeSupported: () => flags.supported, toast: (d) => log.toasts.push(d), native: async (d) => { log.natives.push(d); return flags.nativeOk; } },
  });
  return { clock, engine, log, flags, get stored() { return stored; }, set: (g) => { stored = { ...stored, global: { ...stored.global, ...g } }; engine.syncMute(); }, setStored: (s) => { stored = s; engine.syncMute(); } };
}
const ev = (o = {}) => ({ id: o.id ?? `decision|${ROOT}|s1|${Math.random()}`, kind: "decision", priority: "high", repo: ROOT, sessionKey: "s1", eventAt: T0, ...o });
const taskEv = (i, spec = "a", o = {}) => ({ id: `context-high|${ROOT}|${spec}|${i}`, kind: "context-high", priority: "low", repo: ROOT, sessionKey: `${spec}-${i}`, eventAt: T0, ...o });
const flush = () => new Promise((r) => setTimeout(r, 0));

// ---------- synthetic observed data ----------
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
const task = (id, status = "pending", dependsOn = []) => ({ id, title: `T ${id}`, status, estimationHours: 1, dependsOn, userStories: ["HU-1"], storyPoints: 1, files: [] });
const cycle = (name, tasks, o = {}) => ({ name, status: "in-progress", flow: "lite", sprint: "", planningOpen: false, tasks, ...o });
const spec = (id, cycles, o = {}) => ({ id, title: id, status: "in-progress", app: "a", author: "u", dependsOn: [], stories: [], cycles, ...o });
const snap = (specs, o = {}) => ({ root: ROOT, ref: null, board: null, specs, ...o });
const step = (st, o = {}) => N.trackStep(st, { root: ROOT, ref: null, observedReady: true, sessions: [], snapshot: null, now: T0, ...o });

// ================= extraction =================
await t("initial snapshot: the baseline produces no events, not even for questions already pending", () => {
  const s = session({ attention: [att()] });
  const r = step(N.emptyTrack(), { sessions: [s] });
  assert.equal(r.events.length, 0);
  const again = step(r.state, { sessions: [s] });
  assert.equal(again.events.length, 0);
});
await t("new confirmed question → high-priority decision, no content in the contract except the excerpt", () => {
  const s0 = session(); const r0 = step(N.emptyTrack(), { sessions: [s0] });
  const s1 = { ...s0, attention: [att({ sessionKey: s0.key, agentId: s0.id })] };
  const r = step(r0.state, { sessions: [s1], now: T0 + 1000 });
  assert.equal(r.events.length, 1);
  const e = r.events[0];
  assert.equal(e.kind, "decision"); assert.equal(e.priority, "high"); assert.equal(e.confidence, "confirmed"); assert.equal(e.alternatives, 3); assert.equal(e.repo, ROOT);
  assert.ok(!/\/home\/ana|sk-abc/.test(JSON.stringify(e)), "extracto sin rutas ni tokens");
});
await t("possible question (inferred) does not notify", () => {
  const s0 = session(); const r0 = step(N.emptyTrack(), { sessions: [s0] });
  const s1 = { ...s0, attention: [att({ kind: "possible-question", confidence: "inferred", questions: [], excerpt: "¿Seguimos con A o con B?", alternatives: ["A", "B"] })] };
  assert.equal(step(r0.state, { sessions: [s1] }).events.length, 0);
});
await t("permission requests, approvals, closed questions and ended processes do not notify", () => {
  const s0 = session(); const r0 = step(N.emptyTrack(), { sessions: [s0] });
  for (const a of [att({ kind: "permission-request" }), att({ kind: "unknown", confidence: "unknown" }), att({ status: "resolved" }), att({ processEnded: true })]) {
    assert.equal(step(r0.state, { sessions: [{ ...s0, attention: [a] }] }).events.filter((e) => e.kind === "decision" || e.kind === "possible-question").length, 0);
  }
});
await t("execution error: only a real agent failure; a failed command (lastError) does not notify", () => {
  const sub = agent({ id: "sub1" });
  const s0 = session({ agents: [session().agents[0], sub] }); const r0 = step(N.emptyTrack(), { sessions: [s0] });
  const recoverable = { ...s0, agents: [s0.agents[0], { ...sub, lastError: f("npm ERR! test failed\n    at stack/trace.js:10", "observed") }] };
  assert.equal(step(r0.state, { sessions: [recoverable] }).events.length, 0);
  const failed = { ...s0, agents: [s0.agents[0], { ...sub, state: "failed", rollup: "failed", lastError: f("boom\n at a.js") }] };
  const r = step(r0.state, { sessions: [failed] });
  assert.equal(r.events.length, 1); assert.equal(r.events[0].kind, "error"); assert.equal(r.events[0].priority, "high");
  assert.ok(!("preview" in r.events[0]) || r.events[0].preview === undefined);
  assert.ok(!/stack|boom|trace\.js/.test(JSON.stringify(r.events[0])));
});
await t("run finished never notifies, even with a verified end of turn", () => {
  const mk = (state, mo) => session({ id: "m1", key: "k1", state, agents: [agent({ kind: "main", id: "m1", ...mo })] });
  const r0 = step(N.emptyTrack(), { sessions: [mk("running", { state: "running" })] });
  assert.equal(step(r0.state, { sessions: [mk("inactive", { state: "inactive", turnEnded: true, lastActivityMs: T0 + 5 })] }).events.length, 0);
});
await t("repository or SDD revision change: new baseline, no carried-over events", () => {
  const a = snap([spec("spec-a", [cycle("cycle-01", [task("TASK-1", "in-progress")])])]);
  let r = step(N.emptyTrack(), { snapshot: a });
  const b = snap([spec("spec-a", [cycle("cycle-01", [task("TASK-1", "done")])])], { root: "/work/proj-beta" });
  r = step(r.state, { root: "/work/proj-beta", snapshot: b });
  assert.equal(r.events.length, 0);
  const c = { ...a, ref: "refs/heads/x", specs: [spec("spec-a", [cycle("cycle-01", [task("TASK-1", "done")])])] };
  let q = step(N.emptyTrack(), { snapshot: a });
  q = step(q.state, { ref: "refs/heads/x", snapshot: c });
  assert.equal(q.events.length, 0);
});
await t("resync: new objects with the same content produce no events; a new question does, once", () => {
  const s0 = session({ id: "x1", key: "kx" });
  let r = step(N.emptyTrack(), { sessions: [s0] });
  const clone = JSON.parse(JSON.stringify(s0));
  assert.equal(step(r.state, { sessions: [clone] }).events.length, 0);
  const q = { ...clone, attention: [att({ sessionKey: "kx", agentId: "x1", toolUseId: "tu-9" })] };
  const e1 = step(r.state, { sessions: [q] }).events;
  assert.equal(e1.length, 1);
  const r2 = step(N.emptyTrack(), { sessions: [s0] });
  const e2 = step(r2.state, { sessions: [q] }).events; // a "restarted" tracker with a fresh baseline taken before the question
  assert.equal(e1[0].id, e2[0].id); // misma identidad: el motor la deduplica
});
await t("a parent replaying a sub-agent's question shares its identity (same tool_use)", () => {
  const s0 = session({ id: "p1", key: "kp" }); const r0 = step(N.emptyTrack(), { sessions: [s0] });
  const q1 = att({ id: "att-sub", toolUseId: "tu-same", agentId: "sub" }), q2 = att({ id: "att-parent", toolUseId: "tu-same", agentId: "p1" });
  const e = step(r0.state, { sessions: [{ ...s0, attention: [q1, q2].map((a) => ({ ...a, sessionKey: "kp" })) }] }).events;
  assert.equal(new Set(e.map((x) => x.id)).size, 1);
  const rig1 = rig(); rig1.engine.ingest(e); assert.equal(rig1.engine.list().length, 1);
});
await t("a session discovered after the baseline only announces what is recent", () => {
  const r0 = step(N.emptyTrack(), { sessions: [] });
  const old = session({ attention: [att({ eventAt: T0 - 3_600_000 })] }), fresh = session({ attention: [att({ eventAt: T0 - 30_000 })] });
  assert.equal(step(r0.state, { sessions: [old] }).events.filter((e) => e.kind === "decision").length, 0);
  assert.equal(step(r0.state, { sessions: [fresh] }).events.filter((e) => e.kind === "decision").length, 1);
});

// ================= deduplication and bounded structures =================
await t("duplicate and out-of-order events: one notification per transition", () => {
  const r = rig(); const e = ev({ id: "d1" });
  r.engine.ingest([e, e, { ...e }]); r.engine.ingest([e]);
  assert.equal(r.engine.list().length, 1); assert.equal(r.log.toasts.length, 1); assert.equal(r.engine.stats.deduped, 3);
  const r2 = rig(); r2.engine.ingest([ev({ id: "b", kind: "error", priority: "high" }), ev({ id: "a" })]);
  assert.equal(r2.engine.list().length, 2);
});
await t("bounded memory: 1,000 events → centre ≤ 100, dedupe ≤ 1,000; no timers left behind", () => {
  const r = rig();
  for (let i = 0; i < 1500; i++) { r.engine.ingest([taskEv(i, `spec-${i % 7}`)]); if (i % 50 === 0) r.clock.advance(1000); }
  assert.ok(r.engine.list().length <= 100); assert.ok(r.engine.seenCount() <= 1000);
  r.clock.advance(120_000);
  assert.equal(r.engine.activeTimers(), 0); assert.equal(r.clock.pending(), 0);
});

// ================= modes and preferences =================
await t("normal mode: honours per-kind preferences; what is disabled is not recorded", () => {
  const r = rig(); r.set({ kinds: { ...N.DEFAULT_PREFS.kinds, "run-finished": false } });
  r.engine.ingest([ev({ id: "x", kind: "run-finished", priority: "medium" }), ev({ id: "y" })]);
  assert.deepEqual(r.engine.list().map((i) => i.event.id), ["y"]);
  const off = rig(); off.set({ enabled: false }); off.engine.ingest([ev()]); assert.equal(off.engine.list().length, 0);
});
await t("focus mode: only confirmed decisions and errors pop up; the rest stays in the centre; never re-enables what is off", () => {
  const r = rig(); r.set({ mode: "focus", kinds: { ...N.DEFAULT_PREFS.kinds, error: false } });
  r.engine.ingest([ev({ id: "d" }), ev({ id: "e", kind: "error" }), ev({ id: "p", kind: "possible-question", priority: "medium" }), ev({ id: "f", kind: "run-finished", priority: "medium" })]);
  r.clock.advance(60_000);
  assert.deepEqual(r.log.toasts.map((x) => x.kind), ["decision"]);
  assert.deepEqual(r.engine.list().map((i) => i.event.id).sort(), ["d", "f", "p"].sort()); // el error deshabilitado ni se registra
});
await t("do not disturb: no pop-ups, centre and counters continue; timer with an absolute end", () => {
  const r = rig(); r.set({ mode: "dnd", mutedUntil: r.clock.now() + 15 * 60_000 });
  r.engine.ingest([ev({ id: "d" }), ev({ id: "e", kind: "error" })]);
  assert.equal(r.log.toasts.length + r.log.natives.length, 0); assert.equal(r.engine.unread(), 2);
  assert.equal(r.engine.activeTimers(), 1);
  assert.equal(N.remainingText(r.stored.global.mutedUntil, r.clock.now()), "15 min 00 s");
  assert.equal(N.effectiveMode(r.stored.global, r.clock.now() + 15 * 60_000), "normal");
});
await t("mute expiry: ONE summary of what is still relevant, not a replay of everything", () => {
  const live = new Set(["d1", "d2"]);
  const r = rig({ pending: (e) => (e.kind === "decision" ? live.has(e.id) : null) });
  r.set({ mode: "dnd", mutedUntil: r.clock.now() + 30 * 60_000 });
  r.engine.ingest([ev({ id: "d1" }), ev({ id: "d2" }), ev({ id: "d3" }), ev({ id: "e1", kind: "error" }), taskEv(1), taskEv(2)]);
  r.clock.advance(30 * 60_000 + 1);
  assert.equal(r.log.toasts.length, 1); assert.equal(r.engine.stats.summaries, 1);
  assert.match(r.log.toasts[0].body, /2 decisiones pendientes/); assert.match(r.log.toasts[0].body, /1 error/);
  assert.ok(!/tarea/i.test(r.log.toasts[0].body)); // low priority is not re-sent
  r.clock.advance(120_000); assert.equal(r.log.toasts.length, 1);
});
await t("do not disturb switched off by hand also sends a single summary; nothing pending sends nothing", () => {
  const r = rig(); r.set({ mode: "dnd", mutedUntil: null });
  r.engine.ingest([ev({ id: "d1" })]);
  r.set({ mode: "normal" });
  assert.equal(r.log.toasts.length, 1); assert.equal(r.engine.stats.summaries, 1);
  const q = rig({ pending: () => false }); q.set({ mode: "dnd" }); q.engine.ingest([ev({ id: "z" })]); q.set({ mode: "normal" });
  assert.equal(q.log.toasts.length, 0);
});
await t("restart during mute: the persisted remaining time is respected", () => {
  const clock = makeClock(); const until = clock.now() + 20 * 60_000;
  const first = rig({ clock }); first.set({ mode: "dnd", mutedUntil: until });
  const saved = JSON.stringify(first.stored); first.engine.dispose();
  clock.advance(5 * 60_000); // la app estuvo cerrada 5 minutos
  const loaded = N.loadPrefs((k) => (k === N.PREFS_KEY ? saved : null));
  const second = rig({ clock, stored: loaded.stored }); second.engine.syncMute();
  second.engine.ingest([ev({ id: "d" })]);
  assert.equal(second.log.toasts.length, 0);
  assert.equal(N.remainingText(loaded.stored.global.mutedUntil, clock.now()), "15 min 00 s");
  clock.advance(15 * 60_000 + 1);
  assert.equal(N.effectiveMode(loaded.stored.global, clock.now()), "normal");
  assert.equal(second.engine.stats.summaries, 1);
});
await t("global and per-project preferences (sparse exceptions)", () => {
  const stored = { v: 1, global: { ...N.DEFAULT_PREFS, kinds: { ...N.DEFAULT_PREFS.kinds } }, perRepo: { "/work/proj-beta": { kinds: { decision: false } }, "/work/proj-gamma": { enabled: false } } };
  const r = rig({ stored });
  r.engine.ingest([ev({ id: "a" }), ev({ id: "b", repo: "/work/proj-beta" }), ev({ id: "c", repo: "/work/proj-gamma" }), ev({ id: "d", repo: "/work/proj-beta", kind: "error" })]);
  assert.deepEqual(r.engine.list().map((i) => i.event.id).sort(), ["a", "d"]);
  assert.equal(N.resolvePrefs(stored, "/work/proj-beta").kinds.error, true);
});
await t("preferences: versioned, defaults, migration of the previous setting, future version left intact", () => {
  const d = N.loadPrefs(() => null);
  assert.equal(d.stored.v, 1); assert.equal(d.writable, true);
  assert.deepEqual(Object.entries(d.stored.global.kinds).filter(([, v]) => v).map(([k]) => k).sort(), ["context-high", "decision", "decision-reminder", "error", "possible-question", "run-finished"]);
  assert.equal(d.stored.global.preview, false); assert.equal(d.stored.global.mode, "normal"); assert.equal(d.stored.global.groupWindowSec, 10);
  assert.equal(N.loadPrefs((k) => (k === N.LEGACY_DONE_KEY ? "off" : null)).stored.global.kinds["run-finished"], false);
  const future = JSON.stringify({ v: 9, global: { enabled: false, newThing: 1 }, perRepo: {} });
  const writes = []; const lf = N.loadPrefs(() => future);
  assert.equal(lf.writable, false); assert.equal(lf.stored.global.enabled, false);
  assert.equal(N.savePrefs(lf, (k, v) => writes.push([k, v])), false); assert.equal(writes.length, 0);
  const bad = N.loadPrefs(() => "{no json"); assert.equal(bad.writable, false);
  const partial = N.loadPrefs(() => JSON.stringify({ v: 1, global: { kinds: { decision: "yes" }, groupWindowSec: 9999, mode: "zzz" } }));
  assert.equal(partial.stored.global.kinds.decision, true); assert.equal(partial.stored.global.groupWindowSec, 10); assert.equal(partial.stored.global.mode, "normal");
  const w = []; assert.equal(N.savePrefs(d, (k, v) => w.push([k, v])), true); assert.equal(JSON.parse(w[0][1]).v, 1);
});

// ================= channels =================
await t("focused window: in-app toast, never also a system notification", () => {
  const r = rig(); r.engine.ingest([ev({ id: "a" })]);
  assert.equal(r.log.toasts.length, 1); assert.equal(r.log.natives.length, 0);
});
await t("minimized or unfocused window: native notification, no toast; silent and without actions", async () => {
  const r = rig(); r.flags.focused = false; r.engine.ingest([ev({ id: "a" })]); await flush();
  assert.equal(r.log.natives.length, 1); assert.equal(r.log.toasts.length, 0);
  assert.deepEqual(Object.keys(r.log.natives[0]).sort(), ["body", "count", "id", "kind", "repo", "title"].sort());
  // Silent unless the person turned sound on for run notifications; this renderer-driven path never asks for sound.
  const main = readFileSync("src/main/notify.ts", "utf8"); assert.match(main, /silent: !options\.sound/); assert.match(readFileSync("src/main/index.ts", "utf8"), /showNative\(e\.sender, payload\)\)/);
});
await t("no system support: no error and no attempts; centre and counters continue", async () => {
  const r = rig(); r.flags.focused = false; r.flags.supported = false;
  r.engine.ingest([ev({ id: "a" }), ev({ id: "b" })]); await flush(); r.clock.advance(10_000);
  assert.equal(r.log.natives.length, 0); assert.equal(r.engine.unread(), 2);
  assert.equal(await r.engine.test("native"), "unsupported");
});
await t("permission refused or system failure: not retried on every event until the person asks", async () => {
  const r = rig(); r.flags.focused = false; r.flags.nativeOk = false;
  r.engine.ingest([ev({ id: "a", kind: "error" })]); await flush();
  r.clock.advance(5000); r.engine.ingest([ev({ id: "b", kind: "error" })]); await flush();
  assert.equal(r.log.natives.length, 1); assert.equal(r.engine.unread(), 2);
  r.flags.nativeOk = true; r.engine.retryNative(); r.clock.advance(5000); r.engine.ingest([ev({ id: "c", kind: "error" })]); await flush();
  assert.equal(r.log.natives.length, 2);
});
await t("toasts disabled while focused: nothing pops up (and no native one either)", () => {
  const r = rig(); r.set({ toasts: false }); r.engine.ingest([ev({ id: "a" })]);
  assert.equal(r.log.toasts.length + r.log.natives.length, 0); assert.equal(r.engine.unread(), 1);
});
await t("Test notification: synthetic content, not recorded in the centre", async () => {
  const r = rig(); assert.equal(await r.engine.test("toast"), "toast"); assert.equal(await r.engine.test("native"), "native");
  assert.match(r.log.toasts[0].body, /sintético/); assert.equal(r.engine.list().length, 0);
});

// ================= grouping =================
await t("15 low-priority events → ONE grouped notification", () => {
  const r = rig();
  for (let i = 0; i < 15; i++) r.engine.ingest([taskEv(i, `spec-${i % 3}`)]);
  assert.equal(r.log.toasts.length, 0); // esperando la ventana
  r.clock.advance(10_001);
  assert.equal(r.log.toasts.length, 1);
  assert.equal(r.log.toasts[0].count, 15);
  assert.equal(r.engine.list().length, 15);
});
await t("low priority never delays high; a burst of decisions sends the first at once and the rest grouped", () => {
  const r = rig(); r.engine.ingest([taskEv(1)]);
  r.engine.ingest([ev({ id: "d1" })]);
  assert.equal(r.log.toasts.length, 1); assert.equal(r.log.toasts[0].kind, "decision");
  for (const id of ["d2", "d3", "d4"]) r.engine.ingest([ev({ id })]);
  assert.equal(r.log.toasts.length, 1);
  r.clock.advance(2001);
  assert.equal(r.log.toasts.length, 2); assert.equal(r.log.toasts[1].title, "3 decisiones pendientes");
});
await t("inferred and confirmed questions, and different projects, are never mixed", () => {
  const r = rig();
  r.engine.ingest([ev({ id: "d1" }), ev({ id: "p1", kind: "possible-question", priority: "medium" }), ev({ id: "d9", repo: "/work/proj-beta" })]);
  assert.deepEqual(r.log.toasts.map((x) => x.kind + "|" + x.repo), [`decision|${ROOT}`, `possible-question|${ROOT}`, "decision|/work/proj-beta"]);
});
await t("question resolved before the grouped notice is delivered: it is dropped", () => {
  const live = new Set(["d2"]);
  const r = rig({ pending: (e) => (e.kind === "decision" ? live.has(e.id) : null) });
  r.engine.ingest([ev({ id: "d1" })]); r.engine.ingest([ev({ id: "d2" }), ev({ id: "d3" })]);
  r.clock.advance(2001);
  assert.equal(r.log.toasts.length, 2); assert.equal(r.log.toasts[1].count, 1); // solo d2 sigue pendiente
});
await t("storm: more than 5 pop-ups per minute collapse into one overflow notice", () => {
  const r = rig();
  for (let i = 0; i < 20; i++) { r.engine.ingest([ev({ id: `e${i}`, kind: "error", repo: `/work/p${i}` })]); }
  assert.equal(r.log.toasts.length, 5); assert.equal(r.engine.list().length, 20);
  r.clock.advance(60_001);
  assert.equal(r.log.toasts.length, 6); assert.match(r.log.toasts[5].title, /15 novedades más/);
});
await t("the grouping window is configurable and without grouping every event goes out", () => {
  const a = rig(); a.set({ groupWindowSec: 5 }); a.engine.ingest([taskEv(1), taskEv(2)]); a.clock.advance(5001); assert.equal(a.log.toasts.length, 1);
  const b = rig(); b.set({ grouping: false }); b.engine.ingest([taskEv(1), taskEv(2)]); assert.equal(b.log.toasts.length, 2);
});

// ================= centre: read, dismissed, answered =================
await t("read ≠ answered ≠ dismissed: marking as read only changes the notification", () => {
  const r = rig(); const e = ev({ id: "d1", sessionKey: "k1", attentionId: "a1" });
  r.engine.ingest([e]); assert.equal(r.engine.unread(), 1);
  const s = session({ key: "k1", attention: [att({ id: "a1" })] }); s.attention[0].sessionKey = "k1";
  const ctx = { root: ROOT, sessions: [s], snapshot: null };
  assert.equal(N.currentStatus(e, ctx), "pendiente");
  r.engine.markRead("d1");
  assert.equal(r.engine.unread(), 0); assert.equal(r.engine.list().length, 1);
  assert.equal(N.currentStatus(e, ctx), "pendiente"); assert.equal(s.attention[0].status, "pending");
  const answered = { ...s, attention: [{ ...s.attention[0], status: "resolved" }] };
  assert.equal(N.currentStatus(e, { ...ctx, sessions: [answered] }), "respondida"); assert.equal(r.engine.list()[0].read, true);
  r.engine.dismiss("d1"); assert.equal(r.engine.list().length, 0);
});
await t("the centre is bounded (100) and 'mark all read' / 'clear' work", () => {
  const r = rig(); r.set({ grouping: false });
  for (let i = 0; i < 130; i++) r.engine.ingest([taskEv(i)]);
  assert.equal(r.engine.list().length, 100); assert.equal(r.engine.unread(), 100);
  r.engine.markAllRead(); assert.equal(r.engine.unread(), 0); r.engine.clear(); assert.equal(r.engine.list().length, 0);
});

// ================= navigation =================
await t("navigation: decision → attention centre; error → Live Tasks; finished → session", () => {
  const sub = agent({ id: "sb" });
  const s = session({ key: "k1", agents: [session().agents[0], sub], attention: [att({ id: "a1" })] });
  const sn = snap([spec("spec-a", [cycle("cycle-01", [task("TASK-1")])])]);
  const ctx = { root: ROOT, sessions: [s], snapshot: sn };
  assert.deepEqual(N.navigationFor(ev({ sessionKey: "k1", attentionId: "a1" }), ctx).target, { section: "mission", attention: "a1" });
  assert.deepEqual(N.navigationFor(ev({ kind: "error", sessionKey: "k1", agentId: "sb" }), ctx).target, { section: "live", session: "k1", agent: "sb" });
  assert.deepEqual(N.navigationFor(ev({ kind: "run-finished", sessionKey: "k1" }), ctx).target, { section: "mission", session: "k1" });
});
await t("navigation: an already answered decision shows the session; a missing target says so; another project needs an explicit action", () => {
  const s = session({ key: "k1" }); const ctx = { root: ROOT, sessions: [s], snapshot: snap([spec("spec-a", [cycle("cycle-01", [task("TASK-1")])])]) };
  assert.deepEqual(N.navigationFor(ev({ sessionKey: "k1", attentionId: "gone" }), ctx).target, { section: "mission", session: "k1" });
  const miss = N.navigationFor(ev({ sessionKey: "nope" }), ctx); assert.equal(miss.ok, false); assert.equal(miss.reason, "missing");
  const other = N.navigationFor(ev({ repo: "/work/proj-beta" }), ctx); assert.equal(other.ok, false); assert.equal(other.reason, "other-project"); assert.equal(other.repo, "/work/proj-beta");
});

// ================= privacy =================
await t("native notifications carry no questions, paths, tokens or stack traces by default", () => {
  const dirty = ev({ id: "d", repo: "/home/ana/clientes/acme-secret", preview: "¿Usamos /home/ana/secret/plan.md con sk-abcdefghijklmnopqrstuvwxyz0123456789?", agentLabel: "implementor-back", alternatives: 3 });
  const c = N.contentFor("decision", [dirty], false);
  const text = `${c.title} ${c.body}`;
  assert.ok(!/home|ana|sk-|plan\.md|¿Usamos/.test(text.replace("acme-secret", "")), text);
  assert.match(text, /acme-secret/); assert.match(text, /3 alternativas/); // solo el nombre del proyecto, nunca la ruta
  const err = N.contentFor("error", [ev({ kind: "error", preview: "Error: ENOENT /etc/passwd\n at x.js:1", agentLabel: "implementor" })], true);
  assert.ok(!/ENOENT|passwd|x\.js/.test(`${err.title} ${err.body}`));
});
await t("preview on: limited and scrubbed (no paths, links or opaque strings)", () => {
  const e = ev({ preview: N.scrub("¿Usamos /home/ana/secret/plan.md o https://x.io/t?k=abcdef con sk-abcdefghijklmnopqrstuvwxyz0123456789 y una explicación muy muy larga para que se recorte del todo ahora mismo?") });
  const c = N.contentFor("decision", [e], true);
  assert.ok(!/home\/ana|https|sk-abc/.test(c.body)); assert.ok(c.body.length < 220); assert.match(c.body, /«/);
});

// ================= isolation =================
const files = ["src/notify/types.ts", "src/notify/events.ts", "src/notify/prefs.ts", "src/notify/engine.ts", "src/notify/content.ts", "src/notify/navigate.ts", "src/main/notify.ts", "src/renderer/useNotifications.ts", "src/renderer/notifyStore.ts", "src/renderer/NotificationBell.tsx"];
await t("isolation: no notes, no db, no session key files, no transcripts, no file reads", () => {
  for (const f of files) {
    const c = readFileSync(f, "utf8");
    assert.ok(!/from "[^"]*(\/notes|noteContext|\/db)"/.test(c), `${f} importa notas/db`);
    assert.ok(!/\.key["'`]|\.claude\/sessions/.test(c), `${f} toca claves de sesión`);
    assert.ok(!/readFileSync|readdirSync|createReadStream|sessionTrace|relatedSessions|loadRepo|readyRevisions|\.state\//.test(c.replace(/\/\/.*$/gm, "").replace(/\/\*[\s\S]*?\*\//g, "")), `${f} lee archivos`);
  }
});
await t("no automatic execution: no notification runs commands, resumes sessions, writes to terminals or answers decisions", () => {
  for (const f of files) {
    const c = readFileSync(f, "utf8").replace(/\/\/.*$/gm, "").replace(/\/\*[\s\S]*?\*\//g, "");
    assert.ok(!/api\.run\(|claude --resume|termWrite|goTerminal|child_process|execFile|spawn\(|openExternal|fetch\(|XMLHttpRequest|webhook/i.test(c), `${f} ejecuta algo`);
  }
});
await t("no own polling or new observation: the hook only compares received states and creates no intervals", () => {
  const hook = readFileSync("src/renderer/useNotifications.ts", "utf8");
  assert.ok(!/setInterval|observeSubscribe|observeSnapshot|loadRepo|readyRevisions/.test(hook));
  assert.ok(!/setInterval/.test(readFileSync("src/notify/engine.ts", "utf8")));
  assert.equal((hook.match(/window\.mate\./g) ?? []).length, 3); // notifySupport, notifyNative, onNotifyClick
  const app = readFileSync("src/renderer/App.tsx", "utf8");
  assert.ok(/useNotifications\(/.test(app) && !/new Notification\(/.test(app));
});
await t("the contract holds no sensitive content: only identities, counts and reduced hints", () => {
  const types = readFileSync("src/notify/types.ts", "utf8");
  assert.ok(!/questions|options|stack|transcript|cwd|path|env/i.test(types.split("export interface NotificationEvent")[1].split("/** What a click")[0].replace(/\/\*\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "")));
});

// ================= resource release =================
await t("dispose releases every timer and subscriber", () => {
  const r = rig(); let calls = 0; r.engine.subscribe(() => calls++);
  r.set({ mode: "dnd", mutedUntil: r.clock.now() + 60_000 });
  r.engine.ingest([taskEv(1), ev({ id: "d1" }), ev({ id: "d2" })]);
  assert.ok(r.clock.pending() > 0);
  r.engine.dispose(); assert.equal(r.clock.pending(), 0); const before = calls;
  r.engine.ingest([ev({ id: "late" })]); assert.equal(calls, before); assert.equal(r.log.toasts.length, 0);
});

// ================= two windows on the same project =================
await t("two windows, same project: each keeps its own centre and badge, but the desktop receives ONE system notification", async () => {
  const dedupe = new N.NativeDedupe(); const shownByDesktop = [];
  const A = rig(); const B = rig({ clock: A.clock });
  const mainShow = (d) => { if (!dedupe.isDuplicate(N.nativeKey(d), A.clock.now())) shownByDesktop.push(d); return true; }; // what main/notify.ts does
  const mk = (r) => new N.NotifyEngine({ clock: A.clock, prefs: () => r.stored, stillPending: () => null, presenter: { focused: () => false, nativeSupported: () => true, toast() {}, native: async (d) => mainShow(d) } });
  const ea = mk(A), eb = mk(B);
  const e = ev({ id: `decision|${ROOT}|s1|tu-1` });
  ea.ingest([e], []); eb.ingest([e], []); await flush();
  assert.equal(shownByDesktop.length, 1, "one OS notification");
  assert.equal(ea.unread(), 1); assert.equal(eb.unread(), 1, "internal indicators are independent");
  ea.dispose(); eb.dispose();
});
await t("cross-window dedupe never mixes projects, kinds or groupings, never swallows the synthetic test, expires, and is bounded", () => {
  const d = new N.NativeDedupe(1000, 5); const k = (o = {}) => N.nativeKey({ repo: "/a", kind: "decision", id: "x", count: 1, ...o });
  assert.equal(d.isDuplicate(k(), 0), false); assert.equal(d.isDuplicate(k(), 10), true);
  assert.equal(d.isDuplicate(k({ repo: "/b" }), 11), false, "another project"); assert.equal(d.isDuplicate(k({ kind: "error" }), 12), false); assert.equal(d.isDuplicate(k({ count: 3 }), 13), false, "different grouping");
  assert.equal(N.nativeKey({ repo: "", kind: "summary", id: "", count: 1 }), ""); assert.equal(d.isDuplicate("", 14), false); assert.equal(d.isDuplicate("", 15), false);
  assert.equal(d.isDuplicate(k(), 2000), false, "after the window it can notify again (a legitimate later transition)");
  for (let i = 0; i < 50; i++) d.isDuplicate(k({ id: `n${i}` }), 3000 + i); assert.ok(d.size <= 6);
});
await t("the main process dedupes by key before creating the OS notification (source)", () => {
  const m = readFileSync("src/main/notify.ts", "utf8"); assert.match(m, /dedupe\.isDuplicate\(payload\.key/);
  assert.match(readFileSync("src/renderer/useNotifications.ts", "utf8"), /key: nativeKey\(d\)/);
});

await t("context-high: announces each level once per climb, re-arms after a compaction, ignores baselines and stale sessions", () => {
  const now = Date.UTC(2026, 11, 13, 15, 0, 0);
  const mk = (tokens, last = now) => ({ key: "k", id: "i", worktreeId: { value: null }, lastActivityMs: last, startedAt: last, attention: [], agents: [{ id: "i", kind: "main", contextTokens: tokens, state: "running" }] });
  let st = N.emptyTrack();
  const step = (sessions) => { const r = N.trackStep(st, { root: "/r", ref: null, observedReady: true, sessions, snapshot: null, now }); st = r.state; return r; };
  const ids = (r) => r.events.filter((e) => e.kind === "context-high").map((e) => e.id.split("|").pop());
  assert.deepEqual(ids(step([mk(250_000)])), [], "the first state is a baseline");
  assert.deepEqual(ids(step([mk(260_000)])), [], "still above a level already seen");
  st = N.emptyTrack(); step([mk(100_000)]);
  assert.deepEqual(ids(step([mk(150_000)])), []);
  assert.deepEqual(ids(step([mk(210_000)])), ["200000"]);
  assert.deepEqual(ids(step([mk(260_000)])), [], "no repeat while it stays in the same level");
  assert.deepEqual(ids(step([mk(550_000)])), ["500000"], "the next level announces itself");
  const r = step([mk(30_000)]);
  assert.equal(r.forget.length, 2, "a compaction re-arms both levels");
  assert.deepEqual(ids(step([mk(210_000)])), ["200000"]);
  st = N.emptyTrack(); step([]);
  assert.deepEqual(ids(step([mk(300_000)])), ["200000"], "an active session discovered already big is news");
  st = N.emptyTrack(); step([]);
  assert.deepEqual(ids(step([mk(300_000, now - 3_600_000)])), [], "a stale one is history");
  const e = N.trackStep(N.emptyTrack(), { root: "/r", ref: null, observedReady: true, sessions: [], snapshot: null, now }).events;
  assert.deepEqual(e, []);
  assert.match(N.contentFor("context-high", [{ id: "x", kind: "context-high", priority: "medium", repo: "/r", eventAt: now, contextTokens: 230_000 }], false).body, /230k tokens/);
});

console.log(`\n${count} tests passed`);
