// Tests of the prompt history: which transcript lines count as prompts, and the summary of each turn.
// Run: node scripts/test-prompts.mjs
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { build } from "esbuild";

const cache = join(process.cwd(), "node_modules", ".cache", "mateide-prompts-test");
mkdirSync(cache, { recursive: true });
await build({ entryPoints: [join(process.cwd(), "src/main/prompts.ts"), join(process.cwd(), "src/renderer/promptModel.ts")], bundle: true, platform: "node", format: "esm", outdir: cache, outExtension: { ".js": ".mjs" }, packages: "external", logLevel: "silent" });
const P = await import(pathToFileURL(join(cache, "main", "prompts.mjs")).href);
const M = await import(pathToFileURL(join(cache, "renderer", "promptModel.mjs")).href);

let count = 0;
const t = async (name, fn) => { await fn(); count++; console.log(`ok  ${name}`); };

let n = 0;
const at = (s) => new Date(Date.UTC(2026, 11, 10, 12, 0, s)).toISOString();
const base = (o) => ({ uuid: `u${++n}`, sessionId: "s1", cwd: "/repo", gitBranch: "feat/x", version: "2.1.0", entrypoint: "cli", ...o });
const human = (text, s, extra = {}) => base({ type: "user", timestamp: at(s), message: { role: "user", content: text }, origin: { kind: "human" }, promptSource: "typed", permissionMode: "auto", ...extra });
const asst = (id, s, content, usage, extra = {}) => base({ type: "assistant", timestamp: at(s), message: { id, model: "claude-test-1", role: "assistant", content, usage }, effort: "high", ...extra });
const result = (s, isError = false) => base({ type: "user", timestamp: at(s), message: { role: "user", content: [{ type: "tool_result", tool_use_id: "x", content: "ok", is_error: isError }] } });
const u = (i, o) => ({ input_tokens: i, output_tokens: o, cache_read_input_tokens: 100, cache_creation_input_tokens: 5 });

const lines = [
  { type: "ai-title", aiTitle: "Mi sesión" },
  human("Implementá TASK-003 de SPEC-001", 0),
  asst("m1", 1, [{ type: "text", text: "ok" }], u(2, 5)),
  asst("m1", 2, [{ type: "tool_use", id: "t1", name: "Edit", input: { file_path: "/repo/a.ts" } }], u(2, 40)),
  result(3, true),
  asst("m2", 4, [{ type: "tool_use", id: "t2", name: "Agent", input: { subagent_type: "qa" } }, { type: "tool_use", id: "t3", name: "Edit", input: { file_path: "/repo/a.ts" } }], u(3, 10)),
  base({ type: "user", timestamp: at(6), message: { role: "user", content: "<system-reminder>x</system-reminder>" }, isMeta: true }),
  base({ type: "user", timestamp: at(7), message: { role: "user", content: "<task-notification>done</task-notification>" }, origin: { kind: "task-notification" } }),
  human("sí, dale", 20, { promptSource: "suggestion_accepted" }),
  asst("m3", 21, [{ type: "text", text: "listo" }], u(1, 2)),
  base({ type: "user", timestamp: at(22), message: { role: "user", content: "[Request interrupted by user]" } }),
  base({ type: "user", timestamp: at(30), message: { role: "user", content: "<command-name>/compact</command-name><command-args>foco en tests</command-args>" }, origin: { kind: "human" }, promptSource: "typed" }),
  // an older transcript line: no origin marker
  base({ type: "user", timestamp: at(40), message: { role: "user", content: "sin marcador" } }),
];

await t("only what the person typed is a prompt: tool results, reminders, notifications and interruptions are not", () => {
  const e = P.parseTranscript(lines, "s1");
  assert.deepEqual(e.map((x) => x.text), ["Implementá TASK-003 de SPEC-001", "sí, dale", "/compact foco en tests", "sin marcador"]);
  assert.deepEqual(e.map((x) => x.source), ["typed", "suggestion", "command", "other"]);
  assert.equal(e[2].command, "/compact");
  assert.equal(e[0].sessionTitle, "Mi sesión");
  assert.equal(e[0].branch, "feat/x"); assert.equal(e[0].permissionMode, "auto"); assert.equal(e[0].version, "2.1.0");
});
await t("a turn sums what ran until the next prompt, counting each response once", () => {
  const [a, b] = P.parseTranscript(lines, "s1");
  assert.equal(a.turn.tokens.output, 40 + 10, "m1 spans two lines: its fullest figure, once");
  assert.equal(a.turn.tokens.input, 2 + 3);
  assert.equal(a.turn.toolCalls, 3);
  assert.deepEqual(a.turn.agents, ["qa"]);
  assert.equal(a.turn.filesEdited, 1, "the same file edited twice counts once");
  assert.equal(a.turn.errors, 1);
  assert.equal(a.turn.durationMs, 4000);
  assert.equal(a.turn.model, "claude-test-1"); assert.equal(a.turn.effort, "high");
  assert.equal(b.turn.interrupted, true);
});
await t("sanitizing: empty greetings and app-sent SDK prompts are dropped; escapes, paste wrappers and secrets are cleaned", () => {
  const e = P.parseTranscript([
    human(".", 0), human("…", 1), human("/", 2),
    human("pregunta del SDK", 3, { entrypoint: "sdk-cli", promptSource: undefined }),
    human("\u001b[31mrojo\u001b[0m <pasted_content id=\"a1\">dato</pasted_content>\n\n\n\nfin  ", 4),
    human("usá password=SuperSecreto123 y Bearer abcdefghijklmnopqrstuvwxyz0123", 5),
  ], "s1");
  assert.equal(e.length, 2, "only the two with content stay");
  assert.equal(e[0].text, "rojo dato\n\nfin");
  assert.equal(e[0].pastes, 1);
  assert.ok(!/SuperSecreto123|abcdefghijklmnopqrstuvwxyz0123/.test(e[1].text), "credentials are masked before they are held");
});
await t("the answer is the closing text of the turn, joined across the lines of one response and cleaned", () => {
  const ls = [
    human("preguntá algo", 0),
    asst("m1", 1, [{ type: "text", text: "voy a mirar" }, { type: "tool_use", id: "t1", name: "Read", input: {} }], u(1, 1)),
    result(2),
    asst("m2", 3, [{ type: "text", text: "Primera parte" }], u(1, 1)),
    asst("m2", 4, [{ type: "text", text: "Segunda parte con token=ABCDEFGHIJKLMNOP" }], u(1, 2)),
    human("otra", 10),
    asst("m3", 11, [{ type: "tool_use", id: "t9", name: "Bash", input: {} }], u(1, 1)),
  ];
  const [a, b] = P.parseTranscript(ls, "s1");
  assert.equal(a.response, "Primera parte\n\nSegunda parte con token=[omitido]", "not the narration before the tools, and masked");
  assert.equal(b.response, "", "a turn that only used tools has no text answer");
});
await t("long prompts are clipped but keep their real length", () => {
  const e = P.parseTranscript([human("x".repeat(9000), 0)], "s1")[0];
  assert.ok(e.text.length < 4100 && e.length === 9000);
});
await t("history: newest first, limited, worktrees tagged, files read only when needed", () => {
  const home = mkdtempSync(join(tmpdir(), "prompts-"));
  const prev = process.env.HOME;
  process.env.HOME = home; // projectsRoot() is under the home folder
  return import(pathToFileURL(join(cache, "main", "prompts.mjs")).href + "?h=" + Date.now()).then((Q) => {
    const root = join(home, "repo"); const wt = join(home, "repo-wt");
    const dirFor = (p) => join(home, ".claude", "projects", p.replace(/[^a-zA-Z0-9]/g, "-"));
    const w = (dir, id, ls) => { mkdirSync(dir, { recursive: true }); writeFileSync(join(dir, `${id}.jsonl`), ls.map((l) => JSON.stringify(l)).join("\n") + "\n"); };
    w(dirFor(root), "11111111-1111-1111-1111-111111111111", [human("a", 0, { cwd: root }), human("b", 10, { cwd: root })]);
    w(dirFor(wt), "22222222-2222-2222-2222-222222222222", [human("c", 5, { cwd: wt })]);
    const r = Q.promptHistory(root, [{ path: wt }], 500);
    assert.ok(r.ok);
    assert.deepEqual(r.prompts.map((p) => p.text), ["b", "c", "a"]);
    assert.equal(r.prompts[1].worktree, "repo-wt"); assert.equal(r.prompts[0].worktree, null);
    assert.deepEqual(Q.promptHistory(root, [{ path: wt }], 2).prompts.map((p) => p.text), ["b", "c"]);
    process.env.HOME = prev;
  });
});
await t("screen model: filters by text, session, branch, and source; groups by day", () => {
  const all = P.parseTranscript(lines, "s1");
  assert.equal(M.filterPrompts(all, { ...M.NO_FILTER, q: "IMPLEMENTA" }).length, 1, "accent- and case-insensitive");
  assert.equal(M.filterPrompts(all, { ...M.NO_FILTER, source: "command" }).length, 1);
  assert.equal(M.filterPrompts(all, { ...M.NO_FILTER, branch: "nope" }).length, 0);
  assert.equal(M.groupByDay(all).length, 1);
});
console.log(`\n${count} tests passed`);
