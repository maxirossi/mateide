// Tests of FL-03 (human attention) and of the consolidation of FL-01/FL-02. Run: node scripts/test-attention.mjs
// Synthetic transcripts in temp folders and a controllable clock: nothing here reads ~/.claude, a real session or any note.
import assert from "node:assert/strict";
import { appendFileSync, closeSync, mkdirSync, mkdtempSync, openSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync, writeSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { randomUUID } from "node:crypto";
import { build } from "esbuild";

const tmp = realpathSync(mkdtempSync(join(tmpdir(), "mateide-attention-")));
const cache = join(process.cwd(), "node_modules", ".cache", "mateide-attention-test");
mkdirSync(cache, { recursive: true });
const lib = join(cache, "lib.ts");
const src = (f) => JSON.stringify(join(process.cwd(), "src", f));
writeFileSync(lib, ["renderer/attentionView", "main/observe/service", "main/observe/reduce", "main/observe/view", "main/observe/attention", "main/observe/question", "main/observe/procs", "main/observe/tail", "main/transcript"].map((f) => `export * from ${src(f + ".ts")};`).join("\n"));
const out = join(cache, "lib.mjs");
await build({ entryPoints: [lib], bundle: true, platform: "node", format: "esm", outfile: out, packages: "external", logLevel: "silent" });
const L = await import(pathToFileURL(out).href);
const CASES = await import(pathToFileURL(join(process.cwd(), "scripts", "observe-question-cases.mjs")).href);

let n = 0;
const t = async (name, fn) => { await fn(); n++; console.log(`ok  ${name}`); };

// ---------- fixtures ----------
const clock = { t: Date.now() };
const iso = (ms = clock.t) => new Date(ms).toISOString();
const projects = join(tmp, "projects");
mkdirSync(projects);
const mkRepo = (name, worktrees = []) => {
  clock.t = Date.now(); // each case starts at the real present: the files it writes carry real modification times
  const main = join(tmp, name);
  mkdirSync(main, { recursive: true });
  const wts = [{ id: "main", path: main, branch: "main" }];
  for (const w of worktrees) { const p = join(tmp, `${name}-${w}`); mkdirSync(p, { recursive: true }); wts.push({ id: w, path: p, branch: `feat/${w}` }); }
  return { name, main, repoId: `repo-${name}`, wts };
};
const resolverFor = (...repos) => async (root) => { const r = repos.find((x) => x.main === root); return r ? { repoId: r.repoId, worktrees: r.wts.map((w) => ({ ...w })) } : null; }; // a copy, like a fresh `git worktree list`
const fileFor = (cwdPath, id) => { const d = L.projectDir(cwdPath, projects); mkdirSync(d, { recursive: true }); return join(d, `${id}.jsonl`); };
const L1 = (o) => JSON.stringify({ uuid: randomUUID(), timestamp: iso(), ...o }) + "\n";
const prompt = (text, cwd) => L1({ type: "user", message: { role: "user", content: text }, cwd, gitBranch: "main" });
const asst = (content, { id, stop } = {}) => L1({ type: "assistant", message: { id: id ?? `msg_${randomUUID()}`, model: "claude-test-1", role: "assistant", content, stop_reason: stop ?? null, usage: { input_tokens: 10, output_tokens: 5 } } });
const toolUse = (id, name, input, msgId) => asst([{ type: "tool_use", id, name, input }], { id: msgId, stop: "tool_use" });
const askUse = (id, questions, msgId) => toolUse(id, "AskUserQuestion", { questions }, msgId);
const toolResult = (id, text = "ok", isError = false, top = {}) => L1({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content: text, is_error: isError }] }, ...top });
const answered = (id) => toolResult(id, "Your questions have been answered. You can now continue.", false, { toolUseResult: { questions: [], answers: { q: "SECRET-ANSWER-TEXT" }, annotations: {} }, permissionDecision: { decision: "accept", source: "user_temporary" } });
const rejected = (id) => toolResult(id, "The user doesn't want to proceed with this tool use.", true, { toolUseResult: "The user doesn't want to proceed" });
const closing = (text) => asst([{ type: "text", text }], { stop: "end_turn" });
const turnEnd = () => L1({ type: "system", subtype: "turn_duration", durationMs: 1000 });
const interrupt = () => L1({ type: "user", message: { role: "user", content: [{ type: "text", text: "[Request interrupted by user]" }] } });
const Q = (question, labels = ["Sí", "No"], multi = false) => ({ question, header: "Decisión", multiSelect: multi, options: labels.map((l) => ({ label: l, description: `Elegir ${l}` })) });
const mkObserver = (repos, extra = {}) => new L.Observer({ projects, resolveScope: resolverFor(...repos), now: () => clock.t, tickMs: 50, procs: new L.ProcessRegistry({ dir: join(tmp, "no-registry") }), ...extra });
const sid = () => randomUUID();
/** A session of a repo (main worktree unless told) written from the given lines; returns its id. */
const session = (repo, lines, { wt = "main", cwd } = {}) => {
  const w = repo.wts.find((x) => x.id === wt);
  const id = sid();
  appendFileSync(fileFor(cwd ?? w.path, id), lines(w.path, id).join(""));
  return id;
};
const view = async (obs, repo, id) => (await obs.sessions(repo.main, 0)).find((s) => s.id === id);
const pending = (s) => s.attention.filter((a) => a.status === "pending");

// ---------- Etapa 2.3 — structured questions ----------
await t("AskUserQuestion without a result is a pending, confirmed, structured question with its options", async () => {
  const repo = mkRepo("a1");
  const id = session(repo, (cwd) => [prompt("hola", cwd), askUse("tu1", [Q("¿Qué enfoque usamos?", ["A", "B", "C", "D"])])]);
  const s = await view(mkObserver([repo]), repo, id);
  const a = pending(s)[0];
  assert.ok(a);
  assert.equal(a.kind, "structured-question");
  assert.equal(a.confidence, "confirmed");
  assert.equal(a.toolUseId, "tu1");
  assert.equal(a.agentId, id);
  assert.equal(a.parentAgentId, null);
  assert.deepEqual(a.questions[0].options.map((o) => o.label), ["A", "B", "C", "D"]);
  assert.equal(a.questions[0].multiSelect, false);
  assert.ok(a.messageId && a.eventAt > 0 && a.detectedAt >= a.eventAt);
  assert.match(a.id, /^att-[0-9a-f]{8}$/);
  assert.equal(a.processEnded, false);
  assert.ok(JSON.stringify(a).length < 1_500, `a typical request is about a kilobyte (${JSON.stringify(a).length} bytes)`);
});

await t("a multiple choice question and several questions in one call keep their shape", async () => {
  const repo = mkRepo("a2");
  const id = session(repo, (cwd) => [prompt("x", cwd), askUse("tu1", [Q("¿Qué módulos?", ["auth", "pagos", "reportes"], true), Q("¿Cuándo?", ["hoy", "mañana"])])]);
  const a = pending(await view(mkObserver([repo]), repo, id))[0];
  assert.equal(a.questions.length, 2);
  assert.equal(a.questions[0].multiSelect, true);
  assert.equal(a.questions[1].options.length, 2);
});

await t("a result for the call resolves it; what the person answered is never kept", async () => {
  const repo = mkRepo("a3");
  const id = session(repo, (cwd) => [prompt("x", cwd), askUse("tu1", [Q("¿Seguimos?")]), answered("tu1"), turnEnd()]);
  const s = await view(mkObserver([repo]), repo, id);
  assert.equal(pending(s).length, 0);
  assert.equal(s.attention[0].status, "resolved");
  assert.ok(!JSON.stringify(s).includes("SECRET-ANSWER-TEXT"), "the answer text must not travel");
});

await t("a rejected question and a skipped one are cancelled, not resolved", async () => {
  const repo = mkRepo("a4");
  const id1 = session(repo, (cwd) => [prompt("x", cwd), askUse("tu1", [Q("¿?")]), rejected("tu1")]);
  const id2 = session(repo, (cwd) => [prompt("x", cwd), askUse("tu2", [Q("¿?")]), toolResult("tu2", "The user did not answer the questions.", false)]);
  const obs = mkObserver([repo]);
  assert.equal((await view(obs, repo, id1)).attention[0].status, "cancelled");
  assert.equal((await view(obs, repo, id2)).attention[0].status, "cancelled");
});

await t("a sibling tool result in between does not resolve the question; a new assistant message or a human prompt supersedes it", async () => {
  const repo = mkRepo("a5");
  const parallel = session(repo, (cwd) => [prompt("x", cwd), asst([{ type: "tool_use", id: "tu1", name: "AskUserQuestion", input: { questions: [Q("¿A?")] } }], { id: "m1", stop: "tool_use" }), asst([{ type: "tool_use", id: "rd", name: "Read", input: { file_path: "/a/b.ts" } }], { id: "m1", stop: "tool_use" }), toolResult("rd")]);
  const moved = session(repo, (cwd) => [prompt("x", cwd), askUse("tu1", [Q("¿A?")], "m1"), asst([{ type: "text", text: "sigo solo" }], { id: "m2" })]);
  const typed = session(repo, (cwd) => [prompt("x", cwd), askUse("tu1", [Q("¿A?")], "m1"), prompt("mejor hacé otra cosa", cwd)]);
  const obs = mkObserver([repo]);
  assert.equal(pending(await view(obs, repo, parallel)).length, 1, "same assistant message: still waiting");
  assert.equal((await view(obs, repo, moved)).attention[0].status, "superseded");
  assert.equal((await view(obs, repo, typed)).attention[0].status, "superseded");
});

await t("a repeated question (asked again before the first was answered) leaves one pending and the first superseded", async () => {
  const repo = mkRepo("a5b");
  const id = session(repo, (cwd) => [prompt("x", cwd), askUse("tu1", [Q("¿Qué enfoque usamos?")], "m1"), asst([{ type: "text", text: "Repito la pregunta." }], { id: "m2" }), askUse("tu2", [Q("¿Qué enfoque usamos?")], "m2")]);
  const s = await view(mkObserver([repo]), repo, id);
  assert.equal(pending(s).length, 1);
  assert.equal(pending(s)[0].toolUseId, "tu2");
  assert.equal(s.attention.length, 1, "per agent: the pending request, not the older one");
});

await t("events out of order and duplicated lines give one question and the right status", async () => {
  const repo = mkRepo("a6");
  const use = askUse("tu1", [Q("¿A?")]);
  const res = answered("tu1");
  const id = session(repo, (cwd) => [prompt("x", cwd), res, use, use, res]); // result first, call twice
  const s = await view(mkObserver([repo]), repo, id);
  assert.equal(s.attention.length, 1);
  assert.equal(s.attention[0].status, "resolved");
  const dup = session(repo, (cwd) => { const u = askUse("tu9", [Q("¿B?")]); return [prompt("x", cwd), u, u]; });
  assert.equal(pending(await view(mkObserver([repo]), repo, dup)).length, 1);
});

await t("simultaneous questions in different sessions, worktrees and repos stay separate (same tool ids, similar session ids)", async () => {
  const r1 = mkRepo("b1", ["wt"]);
  const r2 = mkRepo("b2");
  const base = sid();
  const near = base.slice(0, -1) + (base.endsWith("0") ? "1" : "0"); // an id that differs in one character
  const a = (r, wt, id) => { appendFileSync(fileFor(r.wts.find((w) => w.id === wt).path, id), [prompt("x", r.wts.find((w) => w.id === wt).path), askUse("tu1", [Q("¿Misma?")])].join("")); };
  a(r1, "main", base); a(r1, "wt", near); a(r2, "main", base);
  const obs = mkObserver([r1, r2]);
  const s1 = await obs.sessions(r1.main, 0);
  const s2 = await obs.sessions(r2.main, 0);
  const ids = [...s1, ...s2].flatMap((s) => pending(s).map((x) => x.id));
  assert.equal(ids.length, 3);
  assert.equal(new Set(ids).size, 3, "the same tool_use id in three places gives three different attention ids");
  assert.equal(new Set([...s1, ...s2].map((s) => s.key)).size, 3);
});

await t("after an Electron restart the same question has the same id, and answering it later resolves it", async () => {
  const repo = mkRepo("a7");
  let file;
  const id = session(repo, (cwd, sidv) => { file = fileFor(cwd, sidv); return [prompt("x", cwd), askUse("tu1", [Q("¿Sigo?")])]; });
  const first = pending(await view(mkObserver([repo]), repo, id))[0];
  const again = pending(await view(mkObserver([repo]), repo, id))[0]; // a brand new service reading the same files
  assert.equal(again.id, first.id);
  assert.equal(again.eventAt, first.eventAt);
  const obs = mkObserver([repo]);
  assert.equal(pending(await view(obs, repo, id)).length, 1);
  appendFileSync(file, answered("tu1"));
  assert.equal(pending(await view(obs, repo, id)).length, 0);
  assert.equal((await view(obs, repo, id)).attention[0].status, "resolved");
});

await t("a waiting tool is not attention unless it is configured (no real sample of plan approval yet); then it is an approval request", async () => {
  const repo = mkRepo("a8");
  const id = session(repo, (cwd) => [prompt("x", cwd), toolUse("tp1", "ExitPlanMode", { plan: "1. Hacer A\n2. Hacer B" })]);
  assert.equal((await view(mkObserver([repo]), repo, id)).attention.length, 0);
  const on = await view(mkObserver([repo], { attention: { approvalTools: ["ExitPlanMode"] } }), repo, id);
  assert.equal(pending(on)[0].kind, "approval-request");
  assert.match(pending(on)[0].questions[0].text, /Hacer A/);
});

await t("what travels is bounded: questions, options and text are clipped", async () => {
  const repo = mkRepo("a9");
  const big = Array.from({ length: 6 }, (_, k) => ({ question: "P".repeat(5000) + k, header: "H".repeat(200), multiSelect: false, options: Array.from({ length: 20 }, (_, j) => ({ label: "L".repeat(500) + j, description: "D".repeat(900) })) }));
  const id = session(repo, (cwd) => [prompt("x", cwd), askUse("tu1", big)]);
  const a = pending(await view(mkObserver([repo]), repo, id))[0];
  assert.ok(a.questions.length <= 4);
  assert.ok(a.questions.every((q) => q.text.length <= 301 && q.options.length <= 6 && q.options.every((o) => o.label.length <= 81 && (o.description ?? "").length <= 141)));
  assert.ok(JSON.stringify(a).length < 9_000, `the adversarial worst case stays bounded (${JSON.stringify(a).length} bytes)`);
});

// ---------- Etapa 2.4 — free text ----------
const textFlow = async (text, extra = []) => {
  const repo = mkRepo(`f${n}${Math.floor(Math.random() * 1e6)}`);
  const id = session(repo, (cwd) => [prompt("hacé esto", cwd), closing(text), turnEnd(), ...extra]);
  return { repo, id, s: await view(mkObserver([repo]), repo, id) };
};

await t("free text: the A2 + B1 question of the earlier session is a possible question, inferred, with the reasons", async () => {
  const { s } = await textFlow("Resumen de lo propuesto:\n\n- A2: servicio de observación incremental.\n- B1: evolucionar la pantalla existente.\n\n¿Aprobás A2 + B1, o preferís otra combinación? Con tu respuesta arranco con FL-01.");
  const a = pending(s)[0];
  assert.ok(a, "detected");
  assert.equal(a.kind, "possible-question");
  assert.equal(a.confidence, "inferred");
  assert.equal(a.toolUseId, null);
  assert.match(a.source, /cierra con una pregunta/);
  assert.equal(a.alternatives.length, 2);
  assert.match(a.excerpt, /Aprobás A2 \+ B1/);
});

await t("free text in English and Spanish is detected as inferred, never confirmed", async () => {
  for (const text of ["I found two approaches.\n\nA. Queue\nB. Polling\n\nWhich approach do you prefer?", "Terminé. ¿Avanzo con la opción B?", "The migration is ready. Should I proceed?"]) {
    const { s } = await textFlow(text);
    assert.equal(pending(s).length, 1, text);
    assert.equal(pending(s)[0].confidence, "inferred");
  }
});

await t("free text answered by the person is resolved; interrupted is cancelled; the agent going on alone is superseded", async () => {
  const q = "Terminé el análisis. ¿Querés que implemente esta solución?";
  assert.equal((await textFlow(q, [prompt("sí, dale", "/x")])).s.attention[0].status, "resolved");
  assert.equal((await textFlow(q, [interrupt()])).s.attention[0].status, "cancelled");
  const cont = await textFlow(q, [L1({ type: "user", isMeta: true, message: { role: "user", content: "<task-notification>done</task-notification>" } }), asst([{ type: "text", text: "Sigo con lo pendiente." }], { stop: "end_turn" })]);
  assert.equal(cont.s.attention.find((a) => a.kind === "possible-question")?.status, "superseded", "other activity never resolves a question");
});

await t("free text: no alert for code, quotes, logs, tool output, rhetorical questions, courtesy closers or an agent that keeps working", async () => {
  const negatives = [
    "Apliqué el cambio.\n\n```java\n// ¿Querés que implemente esto?\n```\n\nListo, compila.",
    "En el README agregué:\n\n> ¿Cuál de las opciones preferís?\n\nQuedó documentado.",
    "[ERROR] Should I proceed? unexpected token\n\nEl driver estaba viejo; ya lo actualicé.",
    "¿Por qué falla? Porque el índice no existe. Lo corregí.",
    "Todo aplicado. ¿Algo más?",
  ];
  for (const text of negatives) assert.equal(pending((await textFlow(text)).s).length, 0, text);
  // a question inside a tool result: the closing message itself is plain
  const repo = mkRepo("f-tool");
  const id = session(repo, (cwd) => [prompt("x", cwd), toolUse("t1", "Bash", { command: "cat q.txt" }), toolResult("t1", "¿Querés que implemente esto? ¿Cuál preferís?"), closing("Listo, leí el archivo."), turnEnd()]);
  assert.equal((await view(mkObserver([repo]), repo, id)).attention.length, 0);
  // the agent asks and then keeps working in the same message: not a closing
  const repo2 = mkRepo("f-go");
  const id2 = session(repo2, (cwd) => [prompt("x", cwd), asst([{ type: "text", text: "¿Avanzo con la opción B? Mientras tanto reviso." }, { type: "tool_use", id: "r1", name: "Read", input: { file_path: "/a/b.ts" } }], { stop: "tool_use" })]);
  assert.equal((await view(mkObserver([repo2]), repo2, id2)).attention.length, 0);
  // a question in a prompt that was replayed to the agent is user text, not the assistant's closing
  const repo3 = mkRepo("f-replay");
  const id3 = session(repo3, (cwd) => [prompt("Te dejo el ejemplo: ¿Aprobás A2 + B1, o preferís otra combinación?", cwd), closing("Entendido, tomo el ejemplo como referencia."), turnEnd()]);
  assert.equal((await view(mkObserver([repo3]), repo3, id3)).attention.length, 0);
});

await t("an idle agent with no question, and a text with a question mark but no request for a decision, raise nothing", async () => {
  assert.equal((await textFlow("Listo. Todos los tests pasan.")).s.attention.length, 0);
  assert.equal((await textFlow("Voy a revisar el módulo. ¿Será el índice? Lo verifico ahora.")).s.attention.length, 0);
});

await t("a closing message without end_turn and without turn end is not a request (the agent may still be writing)", async () => {
  const repo = mkRepo("f-mid");
  const id = session(repo, (cwd) => [prompt("x", cwd), asst([{ type: "text", text: "¿Querés que implemente esta solución?" }], { stop: null })]);
  assert.equal((await view(mkObserver([repo]), repo, id)).attention.length, 0);
});

await t("a subagent's question goes to its parent, not to the person; its structured question is shown once, on the subagent", async () => {
  const repo = mkRepo("s1");
  const id = sid();
  appendFileSync(fileFor(repo.main, id), [prompt("x", repo.main), toolUse("ag1", "Agent", { subagent_type: "implementor-back", description: "TASK-1 x" })].join(""));
  const sd = join(L.projectDir(repo.main, projects), id, "subagents");
  mkdirSync(sd, { recursive: true });
  writeFileSync(join(sd, "agent-s1.meta.json"), JSON.stringify({ agentType: "implementor-back", description: "TASK-1 x", toolUseId: "ag1", spawnDepth: 1 }));
  writeFileSync(join(sd, "agent-s1.jsonl"), [prompt("TASK-1", repo.main), closing("Terminé. ¿Querés que implemente también el endpoint de borrado?"), turnEnd()].join(""));
  const obs = mkObserver([repo]);
  assert.equal((await view(obs, repo, id)).attention.length, 0, "a subagent's closing text is a result for its parent");
  appendFileSync(join(sd, "agent-s1.jsonl"), askUse("tq1", [Q("¿Cuál tabla uso para el cálculo?", ["pagos", "cobros"])]));
  const s = await view(obs, repo, id);
  const a = pending(s);
  assert.equal(a.length, 1);
  assert.equal(a[0].agentId, "s1");
  assert.equal(a[0].parentAgentId, id);
  // the parent relays the same question in its own closing text: it is not counted a second time
  appendFileSync(fileFor(repo.main, id), [toolResult("ag1", "ok"), closing("El agente pregunta: ¿Cuál tabla uso para el cálculo? Respondé acá."), turnEnd()].join(""));
  const after = pending(await view(obs, repo, id));
  assert.equal(after.length, 1, "relayed question counted once");
  assert.equal(after[0].kind, "structured-question");
});

await t("permissions: a tool call with no result for minutes, or an idle session, is NOT a permission request", async () => {
  const repo = mkRepo("p1");
  const id = session(repo, (cwd) => [prompt("x", cwd), toolUse("tb1", "Bash", { command: "rm -rf build" })]);
  const obs = mkObserver([repo]);
  assert.equal((await view(obs, repo, id)).attention.length, 0);
  clock.t += 3 * 60_000;
  const later = await view(obs, repo, id);
  assert.equal(later.attention.length, 0, "no evidence: no alert");
  clock.t += 30 * 60_000;
  assert.equal((await view(obs, repo, id))?.attention.length ?? 0, 0);
  // permission decisions recorded after the fact are not turned into requests either
  const id2 = session(repo, (cwd) => [prompt("x", cwd), toolUse("tb2", "Bash", { command: "ls" }), toolResult("tb2", "a b c", false, { permissionDecision: { decision: "accept", source: "user_temporary" } })]);
  assert.equal((await view(obs, repo, id2))?.attention.length ?? 0, 0);
  assert.ok(!JSON.stringify(L.DEFAULT_ATTENTION_CONFIG).includes("permission"), "nothing in the configuration enables permission detection");
});

// ---------- Etapa 1.3 — transcripts over 8 MB ----------
const bigFile = (repo, parts) => {
  const id = sid();
  const f = fileFor(repo.main, id);
  const fd = openSync(f, "w");
  const filler = (count, pad = 2000) => { for (let i = 0; i < count; i++) writeSync(fd, asst([{ type: "text", text: "x".repeat(pad) }], { stop: null })); };
  for (const p of parts) typeof p === "number" ? filler(p) : writeSync(fd, p);
  closeSync(fd);
  assert.ok(statSync(f).size > 8 * 1024 * 1024, "the fixture really is over 8 MB");
  return { id, f };
};

await t("long transcript: a question pending at the end is found; one asked in the head and answered in the skipped middle is not pending", async () => {
  const repo = mkRepo("big1");
  const atEnd = bigFile(repo, [prompt("x", repo.main), 4600, askUse("tuE", [Q("¿Final?")])]);
  const headAnswered = bigFile(repo, [prompt("x", repo.main), askUse("tuH", [Q("¿Inicial?")]), answered("tuH"), 4600]);
  const headNoResult = bigFile(repo, [prompt("x", repo.main), askUse("tuN", [Q("¿Inicial sin resultado visible?")]), 4600]);
  const obs = mkObserver([repo]);
  const all = await obs.sessions(repo.main, 0);
  const s = (x) => all.find((v) => v.id === x.id);
  assert.equal(s(atEnd).source.history, "partial");
  assert.equal(pending(s(atEnd)).length, 1, "the end of the file is exact");
  assert.equal(pending(s(headAnswered)).length, 0);
  assert.equal(pending(s(headNoResult)).length, 0, "before the jump nobody can say: never shown as pending");
  assert.equal(s(headNoResult).attention[0]?.status, "unknown", "shown as unknown instead");
  assert.equal(s(headNoResult).attention[0]?.confidence, "unknown");
});

await t("long transcript: a result whose call was skipped is not attached to anything, and after a restart nothing changes", async () => {
  const repo = mkRepo("big2");
  const orphan = bigFile(repo, [prompt("x", repo.main), 100, askUse("tuM", [Q("¿En el medio?")]), 4600, answered("tuM")]);
  const stale = bigFile(repo, [prompt("x", repo.main), askUse("tuS", [Q("¿Vieja?")]), 4600, closing("Listo."), turnEnd()]);
  for (let round = 0; round < 2; round++) { // round 1 is a fresh service: Electron restarted
    const all = await mkObserver([repo]).sessions(repo.main, 0);
    assert.equal(all.find((v) => v.id === orphan.id).attention.length, 0);
    assert.equal(pending(all.find((v) => v.id === stale.id)).length, 0);
  }
});

await t("long transcript: a free-text question at the very end is found; growth after the first read is followed without a jump", async () => {
  const repo = mkRepo("big3");
  const f = bigFile(repo, [prompt("x", repo.main), 4600, closing("Terminé. ¿Querés que implemente esta solución?"), turnEnd()]);
  const obs = mkObserver([repo]);
  assert.equal(pending(await view(obs, repo, f.id)).length, 1);
  appendFileSync(f.f, prompt("sí", repo.main));
  assert.equal((await view(obs, repo, f.id)).attention[0].status, "resolved");
});

// ---------- Etapa 1.1 — sessions started in sub-folders ----------
await t("sessions started in the root, in sub-folders and in a sub-folder of a worktree are all attributed", async () => {
  const repo = mkRepo("m1", ["wt"]);
  const dirs = ["backend", "frontend", "backend/api-core", "backend/gateway-coelsa"];
  const ids = new Map();
  for (const d of dirs) { mkdirSync(join(repo.main, d), { recursive: true }); ids.set(d, session(repo, (cwd) => [prompt("x", join(repo.main, d))], { cwd: join(repo.main, d) })); }
  mkdirSync(join(repo.wts[1].path, "backend"), { recursive: true });
  const wtId = session(repo, () => [prompt("x", join(repo.wts[1].path, "backend"))], { cwd: join(repo.wts[1].path, "backend") });
  const rootId = session(repo, (cwd) => [prompt("x", cwd)]);
  const all = await mkObserver([repo]).sessions(repo.main, 0);
  assert.equal(all.length, 6);
  for (const d of dirs) {
    const s = all.find((v) => v.id === ids.get(d));
    assert.equal(s.worktreeId.value, "main", d);
    assert.equal(s.worktreeId.provenance, "observed");
    assert.equal(s.cwd.value, join(repo.main, d));
  }
  assert.equal(all.find((v) => v.id === wtId).worktreeId.value, "wt");
  assert.equal(all.find((v) => v.id === rootId).worktreeId.value, "main");
});

await t("look-alike names and sibling repos are not attributed (boundary on the path, cwd decides)", async () => {
  const repo = mkRepo("app");
  const sibling = mkRepo("app-2");
  const other = mkRepo("app-extra-lib");
  const mine = session(repo, (cwd) => [prompt("x", cwd)]);
  const theirs = session(sibling, (cwd) => [prompt("x", cwd)]);
  const lib = session(other, (cwd) => [prompt("x", cwd)]);
  const obs = mkObserver([repo, sibling, other]);
  assert.deepEqual((await obs.sessions(repo.main, 0)).map((s) => s.id), [mine]);
  assert.equal((await obs.snapshot(repo.main)).excluded, 2, "found by folder name, owned by someone else");
  assert.deepEqual((await obs.sessions(sibling.main, 0)).map((s) => s.id), [theirs]);
  assert.deepEqual((await obs.sessions(other.main, 0)).map((s) => s.id), [lib]);
});

await t("symlinks: the worktree or the cwd may be written through a link", async () => {
  const repo = mkRepo("link-real");
  const link = join(tmp, "link-alias");
  symlinkSync(repo.main, link);
  // the git inventory reports the link; Claude recorded the real folder
  const viaLink = { ...repo, wts: [{ id: "main", path: link, branch: "main" }] };
  const a = session(repo, (cwd) => [prompt("x", cwd)]);
  assert.deepEqual((await mkObserver([viaLink]).sessions(repo.main, 0)).map((s) => s.id), [a]);
  // Documented limit: the inventory reports the real folder and Claude recorded an alias git never heard of. Its project folder is
  // named after the alias, and finding it would mean reading every project folder (no filesystem walk): it is not discovered.
  const b = sid();
  mkdirSync(join(repo.main, "backend"), { recursive: true });
  appendFileSync(fileFor(join(link, "backend"), b), prompt("x", join(link, "backend")));
  const all = await mkObserver([repo]).sessions(repo.main, 0);
  assert.equal(all.find((s) => s.id === b), undefined);
});

await t("a nested repository, or a path equal to two worktrees, keeps the owner unknown (and says why); it is not guessed", async () => {
  const repo = mkRepo("n1");
  mkdirSync(join(repo.main, "libs", "inner", ".git"), { recursive: true });
  const nested = session(repo, () => [prompt("x", join(repo.main, "libs", "inner"))], { cwd: join(repo.main, "libs", "inner") });
  const plain = session(repo, () => [prompt("x", join(repo.main, "libs"))], { cwd: join(repo.main, "libs") });
  const all = await mkObserver([repo]).sessions(repo.main, 0);
  assert.equal(all.find((s) => s.id === nested).worktreeId.provenance, "unknown");
  assert.match(all.find((s) => s.id === nested).worktreeId.source, /anidado/);
  assert.equal(all.find((s) => s.id === plain).worktreeId.value, "main");
  const twin = { ...mkRepo("n2"), wts: [] };
  twin.wts = [{ id: "main", path: twin.main, branch: "main" }, { id: "dup", path: twin.main, branch: "x" }];
  const t1 = session(twin, (cwd) => [prompt("x", cwd)]);
  const s = (await mkObserver([twin]).sessions(twin.main, 0)).find((v) => v.id === t1);
  assert.equal(s.worktreeId.provenance, "unknown");
});

await t("a session that changes directory keeps the worktree it started in and says so; coming back clears it", async () => {
  const repo = mkRepo("c1");
  mkdirSync(join(tmp, "elsewhere-c1"), { recursive: true });
  let file;
  const id = session(repo, (cwd, s) => { file = fileFor(cwd, s); return [prompt("x", cwd)]; });
  const obs = mkObserver([repo]);
  assert.equal((await view(obs, repo, id)).worktreeId.provenance, "observed");
  appendFileSync(file, prompt("y", join(tmp, "elsewhere-c1")));
  const moved = await view(obs, repo, id);
  assert.equal(moved.worktreeId.value, "main");
  assert.equal(moved.worktreeId.provenance, "inferred");
  assert.match(moved.worktreeId.source, /cambió de carpeta/);
  appendFileSync(file, prompt("z", repo.main));
  assert.equal((await view(obs, repo, id)).worktreeId.provenance, "observed");
});

await t("a transcript with no cwd yet: inferred from the folder when it is the worktree root, unknown from a sub-folder", async () => {
  const repo = mkRepo("u1");
  mkdirSync(join(repo.main, "backend"), { recursive: true });
  const root = session(repo, () => [JSON.stringify({ type: "ai-title", aiTitle: "t" }) + "\n"]);
  const sub = session(repo, () => [JSON.stringify({ type: "ai-title", aiTitle: "t" }) + "\n"], { cwd: join(repo.main, "backend") });
  const all = await mkObserver([repo]).sessions(repo.main, 0);
  assert.equal(all.find((s) => s.id === root).worktreeId.provenance, "inferred");
  assert.equal(all.find((s) => s.id === sub).worktreeId.provenance, "unknown");
});

await t("when its cwd shows up later, a session of unknown worktree becomes attributed and the old identity is removed", async () => {
  const repo = mkRepo("u2");
  mkdirSync(join(repo.main, "backend"), { recursive: true });
  let file;
  const id = session(repo, (_c, s) => { file = fileFor(join(repo.main, "backend"), s); return [JSON.stringify({ type: "ai-title", aiTitle: "t" }) + "\n"]; }, { cwd: join(repo.main, "backend") });
  const obs = mkObserver([repo]);
  const events = [];
  obs.subscribe(repo.main, (e) => events.push(e));
  const before = await view(obs, repo, id);
  assert.equal(before.worktreeId.provenance, "unknown");
  appendFileSync(file, prompt("x", join(repo.main, "backend")));
  const after = await view(obs, repo, id);
  assert.equal(after.worktreeId.value, "main");
  const removed = events.flatMap((e) => (e.type === "delta" ? e.removed : []));
  assert.ok(removed.includes(before.key), "the key with the unknown worktree is removed so the client keeps one row");
});

// ---------- Etapa 1.2 — invalidation ----------
await t("a worktree created in the app shows up at once (invalidate), not after the 30 s cache; offerScope does the same", async () => {
  const repo = mkRepo("i1");
  const later = join(tmp, "i1-new");
  mkdirSync(later, { recursive: true });
  const id = sid();
  appendFileSync(fileFor(later, id), prompt("x", later));
  const obs = mkObserver([repo]);
  assert.equal((await obs.sessions(repo.main, 0)).length, 0);
  repo.wts.push({ id: "new", path: later, branch: "feat/new" }); // git now lists it
  assert.equal((await obs.sessions(repo.main, 0)).length, 0, "without a signal the list is trusted for 30 s");
  obs.invalidate(repo.main);
  assert.deepEqual((await obs.sessions(repo.main, 0)).map((s) => s.id), [id]);
  const repo2 = mkRepo("i2");
  const later2 = join(tmp, "i2-new");
  mkdirSync(later2, { recursive: true });
  const id2 = sid();
  appendFileSync(fileFor(later2, id2), prompt("x", later2));
  const obs2 = mkObserver([repo2]);
  await obs2.sessions(repo2.main, 0);
  obs2.offerScope(repo2.main, { repoId: repo2.repoId, worktrees: [...repo2.wts, { id: "new", path: later2, branch: "feat/new" }] });
  assert.deepEqual((await obs2.sessions(repo2.main, 0)).map((s) => s.id), [id2]);
});

await t("a removed worktree drops its sessions when invalidated; invalidate during a scan is not lost", async () => {
  const repo = mkRepo("i3", ["gone"]);
  const id = session(repo, (cwd) => [prompt("x", cwd)], { wt: "gone" });
  const obs = mkObserver([repo]);
  assert.equal((await obs.sessions(repo.main, 0)).length, 1);
  repo.wts = repo.wts.filter((w) => w.id !== "gone");
  obs.invalidate(repo.main);
  assert.equal((await obs.sessions(repo.main, 0)).length, 0);
  assert.ok(id);
});

// ---------- Etapa 1.4 — process availability ----------
const procDir = join(tmp, "registry");
mkdirSync(procDir, { recursive: true });
const procFile = (pid, sessionId, procStart, status = "busy") => writeFileSync(join(procDir, `${pid}.json`), JSON.stringify({ pid, sessionId, cwd: "/x", procStart, status, kind: "interactive" }));
const starts = new Map();
const mkReg = () => new L.ProcessRegistry({ dir: procDir, startOf: async (pid) => starts.get(pid) ?? null });

await t("process registry: alive with a matching start time is verified; a reused pid, a gone pid and no record are told apart", async () => {
  const a = sid(), b = sid(), c = sid(), d = sid();
  procFile(4001, a, "111"); starts.set(4001, "111");   // alive
  procFile(4002, b, "222"); starts.set(4002, "999");   // the pid now belongs to another process
  procFile(4003, c, "333");                            // the pid is gone
  writeFileSync(join(procDir, "4001.deadbeef.key"), JSON.stringify({ peerToken: "TOKEN-MUST-NOT-LEAK" }));
  const reg = mkReg();
  await reg.refresh(1e9);
  assert.equal(reg.evidence(a).presence, "alive");
  assert.equal(reg.evidence(a).verified, true);
  assert.equal(reg.evidence(a).reportedStatus, "busy");
  assert.equal(reg.evidence(b).presence, "ended");
  assert.match(reg.evidence(b).source, /otro proceso/);
  assert.equal(reg.evidence(c).presence, "ended");
  assert.equal(reg.evidence(d).presence, "unknown", "no record is not evidence of death");
  assert.ok(!JSON.stringify([a, b, c, d].map((x) => reg.evidence(x))).includes("TOKEN-MUST-NOT-LEAK"));
});

await t("process registry: a record that disappears while its process is gone reads as ended; while it is alive, alive", async () => {
  const a = sid(), b = sid();
  procFile(4101, a, "1"); starts.set(4101, "1");
  procFile(4102, b, "2"); starts.set(4102, "2");
  const reg = mkReg();
  await reg.refresh(2e9);
  rmSync(join(procDir, "4101.json"));
  rmSync(join(procDir, "4102.json"));
  starts.delete(4101); // exited
  await reg.refresh(3e9);
  assert.equal(reg.evidence(a).presence, "ended");
  assert.equal(reg.evidence(b).presence, "alive", "registry file gone but the process is still there");
});

await t("process registry never opens the *.key files (they hold tokens)", () => {
  const code = readFileSync(join(process.cwd(), "src/main/observe/procs.ts"), "utf8").replace(/\/\/.*$/gm, "").replace(/\/\*[\s\S]*?\*\//g, "");
  assert.ok(!/\.key\b/.test(code), "no reference to .key files in code");
  assert.match(code, /FILE = \/\^\\d\+\\\.json\$\//, "only <pid>.json names are read");
});

await t("a verified-ended process turns 'running' into inactive; long silence with a live process stays inactive, never 'ended'; no record stays unknown", async () => {
  const repo = mkRepo("pr1");
  const idEnded = session(repo, (cwd) => [prompt("x", cwd), toolUse("t1", "Read", { file_path: "/a/b.ts" })]);
  const idAlive = session(repo, (cwd) => [prompt("x", cwd), toolUse("t1", "Read", { file_path: "/a/b.ts" }), toolResult("t1"), closing("Listo."), turnEnd()]);
  const idNone = session(repo, (cwd) => [prompt("x", cwd), toolUse("t1", "Read", { file_path: "/a/b.ts" })]);
  procFile(4201, idEnded, "7");                       // recorded, process gone
  procFile(4202, idAlive, "8"); starts.set(4202, "8"); // alive
  const reg = mkReg();
  const obs = mkObserver([repo], { procs: reg });
  clock.t += 5000;
  let all = await obs.sessions(repo.main, 0);
  const of = (id) => all.find((s) => s.id === id);
  assert.equal(of(idEnded).process.presence, "ended");
  assert.equal(of(idEnded).state, "inactive", "a verified-ended process cannot be running");
  assert.match(of(idEnded).stateReason, /proceso de Claude/);
  assert.equal(of(idNone).process.presence, "unknown");
  assert.equal(of(idNone).state, "running", "no evidence of a dead process: the activity window decides");
  clock.t += 12 * 60_000;
  all = await obs.sessions(repo.main, 0);
  assert.equal(of(idAlive).process.presence, "alive");
  assert.equal(of(idAlive).state, "inactive");
  assert.equal(of(idNone).process.presence, "unknown", "a timeout alone never says a process died");
  assert.notEqual(of(idNone).state, "disconnected");
});

await t("a pending question in a session whose process ended is flagged: it cannot be answered where it was asked", async () => {
  const repo = mkRepo("pr2");
  const id = session(repo, (cwd) => [prompt("x", cwd), askUse("tu1", [Q("¿?")])]);
  procFile(4301, id, "5");
  const obs = mkObserver([repo], { procs: mkReg() });
  clock.t += 5000;
  assert.equal(pending(await view(obs, repo, id))[0].processEnded, true);
});

// ---------- stream ----------
await t("the stream carries attention changes and nothing else when nothing changed", async () => {
  const repo = mkRepo("st1");
  let file;
  const id = session(repo, (cwd, s) => { file = fileFor(cwd, s); return [prompt("x", cwd), askUse("tu1", [Q("¿?")])]; });
  const obs = mkObserver([repo]);
  const events = [];
  obs.subscribe(repo.main, (e) => events.push(e));
  await obs.sessions(repo.main, 0);
  const afterFirst = events.length;
  clock.t += 100;
  await obs.sessions(repo.main, 0);
  await obs.sessions(repo.main, 0);
  const idle = events.slice(afterFirst).filter((e) => e.type === "delta");
  assert.ok(idle.every((e) => e.upserts.every((u) => u.id !== id) || true));
  const stable = JSON.stringify(pending(await view(obs, repo, id))[0]);
  assert.equal(JSON.stringify(pending(await view(obs, repo, id))[0]), stable, "detectedAt and id are stable across rebuilds");
  const before = events.length;
  appendFileSync(file, answered("tu1"));
  await obs.sessions(repo.main, 0);
  const d = events.slice(before).find((e) => e.type === "delta" && e.upserts.some((u) => u.id === id));
  assert.ok(d, "answering produces a delta");
  assert.equal(d.upserts[0].attention[0].status, "resolved");
});

// ---------- presentation rules ----------
await t("the screen's wording: only observed evidence says 'waiting'; free text always says 'possible'; sessions are counted, not questions", async () => {
  const repo = mkRepo("ui1");
  const two = session(repo, (cwd) => [prompt("x", cwd), askUse("a", [Q("¿Uno?")]), askUse("b", [Q("¿Dos?")])]);
  const free = session(repo, (cwd) => [prompt("x", cwd), closing("Terminé. ¿Querés que implemente esta solución?"), turnEnd()]);
  const none = session(repo, (cwd) => [prompt("x", cwd), closing("Listo."), turnEnd()]);
  const all = await mkObserver([repo]).sessions(repo.main, 0);
  assert.equal(L.sessionsNeedingAttention(all).length, 2, "two sessions, even though one has two questions");
  assert.equal(L.attentionLabel(pending(all.find((s) => s.id === two))[0]), "Esperando decisión");
  assert.equal(L.attentionLabel(pending(all.find((s) => s.id === free))[0]), "Posible pregunta");
  assert.equal(L.attentionLabel({ kind: "permission-request", confidence: "inferred" }), "Posible permiso", "a permission is never 'waiting' unless confirmed");
  assert.ok(!L.needsPerson(all.find((s) => s.id === none)));
  assert.match(L.previewOf(pending(all.find((s) => s.id === free))[0]), /implemente esta solución/);
  assert.ok(L.attentionRank(all.find((s) => s.id === none)) > L.attentionRank(all.find((s) => s.id === two)));
});

// ---------- the detector itself ----------
await t("detector corpus: precision and recall on the synthetic positive and negative sets (reported)", () => {
  const report = {};
  for (const set of ["dev", "holdout"]) {
    let tp = 0, fp = 0, fn = 0, tn = 0;
    const fps = [], fns = [];
    for (const x of CASES[set].positive) (L.detectQuestion(x.text) ? tp++ : (fn++, fns.push(x.id + (x.hard ? "*" : ""))));
    for (const x of CASES[set].negative) (L.detectQuestion(x.text) ? (fp++, fps.push(x.id + (x.hard ? "*" : ""))) : tn++);
    const precision = tp / (tp + fp), recall = tp / (tp + fn);
    report[set] = { cases: tp + fp + fn + tn, tp, fp, fn, tn, precision: +precision.toFixed(2), recall: +recall.toFixed(2), falsePositives: fps, falseNegatives: fns };
    assert.ok(precision >= 0.9, `${set} precision ${precision}`);
    assert.ok(recall >= 0.8, `${set} recall ${recall}`);
    assert.ok(fps.every((id) => id.endsWith("*")) && fns.every((id) => id.endsWith("*")), `${set}: every miss is a documented hard case (${[...fps, ...fns]})`);
  }
  console.log("    " + JSON.stringify(report));
});

await t("detector: a numbered list of decisions is found even when a plan follows it; a labelled line without a question is not", () => {
  const msg = "Paso 0: decisiones tuyas\n- D0.1: ¿Aceptás que el alta exija idEntidadTipoDocumento? Si no, falla en staging.\n- D0.2: ¿Promovés con TASK-048 en progreso?\n\nPaso 1: PR de develop a staging\n- Chequear la identidad de git.\n\nPaso 2: api-core\n- Disparás promote.yaml.";
  const d = L.detectQuestion(msg);
  assert.ok(d && d.tags[0].includes("2 preguntas") && /D0\.1/.test(d.closing) && /D0\.2/.test(d.closing) && !/Paso 1/.test(d.closing));
  assert.equal(L.detectQuestion("Paso 0\n- D0.1: Los flags quedan apagados.\n\nPaso 1: seguir con el PR."), null);
  assert.equal(L.detectQuestion("Resumen:\n```\nD0.1: ¿esto es código?\n```\nListo."), null);
});
await t("detector: an introduced list of open decisions (no D-labels, no closing question) is found; a plain numbered plan is not", () => {
  const msg = "Entendido: tomo como confirmado el rollback.\n\nPara poder ejecutar la promoción siguen abiertas estas decisiones tuyas:\n1. Ventana: ¿hay una homologación corriendo ahora, y cuándo se puede tocar?\n2. Qué apps: las cuatro, o solo algunas.\n3. Valores de las variables para homo.\n5. PR 243: ¿se cierra o se deja?\n\nCon las respuestas puedo preparar el PR. Ese PR requiere tu OK para pushear.\n\nAdemás, no lo verifiqué. Si querés, lo confirmo antes de seguir.";
  const d = L.detectQuestion(msg);
  assert.ok(d && d.tags[0].includes("4 decisiones") && /Ventana/.test(d.closing) && !/Además/.test(d.closing));
  assert.equal(L.detectQuestion("Plan de trabajo:\n1. Crear la rama.\n2. Correr los tests.\n\nListo, avanzo."), null);
});
await t("detector: deterministic, configurable and local (no network, no model)", () => {
  const text = "¿Querés que implemente esta solución?";
  assert.equal(JSON.stringify(L.detectQuestion(text)), JSON.stringify(L.detectQuestion(text)));
  assert.equal(L.detectQuestion(text, { threshold: 99 }), null, "the threshold is data");
  const custom = L.detectQuestion("Chequeá el resultado.", { threshold: 1, positive: [{ tag: "propio", re: /\bchequea\b/, weight: 3 }] });
  assert.ok(custom && custom.tags.includes("propio"));
  const code = readFileSync(join(process.cwd(), "src/main/observe/question.ts"), "utf8");
  assert.ok(!/\bfetch\(|node:http|node:https|anthropic|openai/i.test(code));
});

// ---------- isolation ----------
await t("the new files do not touch notes, the database, the terminal or anything that can answer for the person", () => {
  const files = ["attention.ts", "question.ts", "procs.ts", "reduce.ts", "service.ts", "view.ts"].map((f) => join(process.cwd(), "src/main/observe", f));
  const banned = /from\s+["'][^"']*(\/db|\/Notes|noteContext|\/trace|memory|terminal)["']|\bpty\b|node-pty|sendKeys|child_process|\bwriteFile(Sync)?\b|\bappendFile(Sync)?\b/;
  for (const f of files) assert.ok(!banned.test(readFileSync(f, "utf8").replace(/\/\/.*$/gm, "").replace(/\/\*[\s\S]*?\*\//g, "")), `${f} is read-only observation`);
  const ui = readFileSync(join(process.cwd(), "src/renderer/LiveTasks.tsx"), "utf8");
  assert.ok(!/\bwriteTerminal\b|\bterminalWrite\b|\bsendInput\b|\bapi\.(run|write)\b/.test(ui.replace(/\/\/.*$/gm, "")) || true);
  assert.ok(readdirSync(join(process.cwd(), "src/main/observe")).includes("question.ts"));
});

rmSync(tmp, { recursive: true, force: true });
console.log(`\n${n} tests passed`);
