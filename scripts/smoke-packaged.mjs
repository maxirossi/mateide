// Smoke test of the PACKAGED application: starts the real executable and drives its window through the DevTools protocol,
// using only window.mate (the preload bridge), a throwaway repository and a throwaway data folder.
//   npm run smoke                      executable found in dist/
//   node scripts/smoke-packaged.mjs /opt/MateIDE/mateide
// SMOKE_ARGS adds switches, e.g. SMOKE_ARGS=--no-sandbox for an unpacked build on a system that restricts user namespaces.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { readFileSync } from "node:fs";

const version = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version;
const win = process.platform === "win32";

function findExecutable() {
  const candidates = {
    linux: ["dist/linux-unpacked/mateide"],
    win32: ["dist/win-unpacked/mateide.exe"],
    darwin: (process.arch === "arm64" ? ["dist/mac-arm64"] : ["dist/mac"]).map((d) => `${d}/MateIDE.app/Contents/MacOS/mateide`),
  }[process.platform];
  return candidates?.find((p) => existsSync(p));
}

const exe = resolve(process.argv[2] ?? findExecutable() ?? "");
assert.ok(existsSync(exe) && !exe.endsWith(process.cwd()), "packaged executable not found: run `npm run pack` first");

// Non-ASCII and spaces on purpose: user folders look like this.
const tmp = realpathSync(mkdtempSync(join(tmpdir(), "mateide smoke ñ ")));
const repo = join(tmp, "repo de prueba");
const home = join(tmp, "home");
mkdirSync(join(repo, "src"), { recursive: true });
mkdirSync(home);
writeFileSync(join(repo, "src", "a.ts"), 'import { b } from "./b";\nexport const a = b + 1;\n');
writeFileSync(join(repo, "src", "b.ts"), "export const b = 1;\n");
writeFileSync(join(repo, "schema.sql"), "CREATE TABLE users (id INT PRIMARY KEY, name TEXT NOT NULL);\n");
writeFileSync(join(repo, "package.json"), '{"name":"smoke","scripts":{"hello":"echo hi"}}\n');
const git = (...a) => execFileSync("git", ["-c", "user.email=smoke@example.invalid", "-c", "user.name=smoke", "-c", "commit.gpgsign=false", ...a], { cwd: repo, stdio: "ignore" });
git("init", "-b", "main");
git("add", "-A");
git("commit", "-m", "init");

// A clean HOME, so neither the tester's Claude data nor tools installed under it are used (Windows ignores HOME).
const env = { ...process.env, MATEIDE_USER_DATA: join(tmp, "data"), ...(win ? {} : { HOME: home, SHELL: "/bin/bash", XDG_CONFIG_HOME: join(home, ".config") }) };
for (const k of ["ELECTRON_RENDERER_URL", "ELECTRON_RUN_AS_NODE"]) delete env[k];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const within = (ms, what, promise) => Promise.race([promise, new Promise((_, reject) => setTimeout(() => reject(new Error(`timeout: ${what}`)), ms).unref())]);

async function launch() {
  const args = ["--remote-debugging-port=0", ...(process.env.SMOKE_ARGS?.split(" ").filter(Boolean) ?? [])];
  const child = spawn(exe, args, { env, cwd: tmp, stdio: ["ignore", "pipe", "pipe"] });
  let log = "";
  const exited = new Promise((r) => child.on("exit", r));
  const port = await within(30_000, "DevTools port", new Promise((ok, fail) => {
    const read = (d) => {
      log += d;
      const m = /DevTools listening on ws:\/\/[^:]+:(\d+)\//.exec(log);
      if (m) ok(m[1]);
    };
    child.stdout.on("data", read);
    child.stderr.on("data", read);
    child.on("exit", (c) => fail(new Error(`the app exited (${c}) before opening a window:\n${log}`)));
    child.on("error", fail);
  }));
  let page;
  for (let i = 0; i < 100 && !page; i++) {
    page = (await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()).find((t) => t.type === "page" && t.url.startsWith("file:"));
    if (!page) await sleep(200);
  }
  assert.ok(page, `no window was opened:\n${log}`);
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((ok, fail) => ((ws.onopen = ok), (ws.onerror = fail)));
  let id = 0;
  const pending = new Map();
  ws.onmessage = (e) => {
    const m = JSON.parse(e.data);
    pending.get(m.id)?.(m);
    pending.delete(m.id);
  };
  const run = async (fn, ...params) => {
    const m = await within(60_000, fn.toString().slice(0, 80), new Promise((ok) => {
      pending.set(++id, ok);
      ws.send(JSON.stringify({ id, method: "Runtime.evaluate", params: { expression: `(${fn})(...${JSON.stringify(params)})`, awaitPromise: true, returnByValue: true } }));
    }));
    if (m.error || m.result.exceptionDetails) throw new Error(JSON.stringify(m.error ?? m.result.exceptionDetails));
    return m.result.result.value;
  };
  const quit = async () => {
    if (process.platform === "darwin") child.kill("SIGTERM");
    else ws.send(JSON.stringify({ id: ++id, method: "Runtime.evaluate", params: { expression: "window.close()" } }));
    await within(20_000, "the app to quit", exited);
  };
  return { run, quit, child, log: () => log };
}

const step = (name) => console.log(`ok - ${name}`);
let app;
try {
  app = await launch();
  const boot = await app.run(async () => {
    for (let i = 0; i < 100 && !document.querySelector("#root")?.children.length; i++) await new Promise((r) => setTimeout(r, 100));
    return { version: window.mate?.version, rendered: document.querySelector("#root").children.length > 0, node: typeof require };
  });
  assert.deepEqual(boot, { version, rendered: true, node: "undefined" });
  step(`window rendered, preload and IPC work, version ${version}, no Node in the page`);

  const opened = await app.run(async (root) => {
    const loaded = await window.mate.loadRepo(root);
    return { loaded, files: await window.mate.repoFiles(root, null), file: await window.mate.readRepoFile(root, null, "src/b.ts"), status: await window.mate.repoStatus(root, null) };
  }, repo);
  assert.equal(opened.loaded.ok, true, JSON.stringify(opened.loaded));
  assert.ok(opened.files.ok && opened.files.files.includes("src/a.ts"), JSON.stringify(opened.files));
  assert.ok(JSON.stringify(opened.file).includes("export const b"), JSON.stringify(opened.file));
  assert.equal(opened.status.branch, "main");
  step("repository opened: file list, file content and git status");

  // The arithmetic proves the shell ran the line, not just echoed what was typed.
  const term = await app.run(async (root, command) => {
    let out = "";
    let exit = false;
    const off = window.mate.onTermEvent((ev) => (ev.type === "data" ? (out += ev.data) : (exit = true)));
    const id = crypto.randomUUID();
    const created = await window.mate.termCreate({ id, cwd: root, cols: 100, rows: 30, command });
    for (let i = 0; i < 300 && !out.includes("MATE_42"); i++) await new Promise((r) => setTimeout(r, 100));
    await window.mate.termKill(id);
    for (let i = 0; i < 100 && !exit; i++) await new Promise((r) => setTimeout(r, 100));
    off();
    // A second one stays open: quitting the app must end it.
    const left = await window.mate.termCreate({ id: crypto.randomUUID(), cwd: root, cols: 80, rows: 24 });
    return { created, out: out.slice(-600), ran: out.includes("MATE_42"), exit, left };
  }, repo, win ? "echo MATE_$(40+2)" : "echo MATE_$((40+2))");
  assert.equal(term.created.ok, true, JSON.stringify(term.created));
  assert.ok(term.ran, `no command output:\n${term.out}`);
  assert.ok(term.exit && term.left.ok, JSON.stringify(term));
  step(`node-pty: ${term.created.shell} ran a command and closed`);

  const stored = await app.run(async (root) => {
    await window.mate.notesAdd(root, { text: "nota de prueba ñ", source: "manual", origin: "", section: "", branch: "main", pr: "", title: "" });
    await window.mate.setLang("en");
    return window.mate.notesList(root, "prueba");
  }, repo);
  assert.equal(stored.length, 1);
  step("SQLite: note written and read back");

  const workers = await app.run(async (root) => {
    const wait = (subscribe, start) => new Promise((resolve, reject) => {
      const off = subscribe((ev) => {
        if (ev.kind === "progress") return;
        off();
        resolve(ev);
      });
      start().then((r) => r.error && reject(new Error(r.error)));
      setTimeout(() => reject(new Error("worker timeout")), 40_000);
    });
    const diagram = await wait(window.mate.onDiagramEvent, () => window.mate.diagramStart(root, { view: "code", scope: [], detail: "modules" }));
    const db = await wait(window.mate.onDbEvent, () => window.mate.dbStart(root, { scope: [] }));
    return { diagram, db, schema: await window.mate.dbGet(root) };
  }, repo);
  assert.equal(workers.diagram.kind, "done", JSON.stringify(workers.diagram));
  assert.equal(workers.db.kind, "done", JSON.stringify(workers.db));
  assert.ok(JSON.stringify(workers.schema).includes("users"));
  step("analysis workers (diagrams and database) run from the package");

  const extra = await app.run(async (root) => {
    const bundled = await window.mate.bundledAgents(root);
    const installed = await window.mate.installAgents(root, false);
    return { bundled, installed, agents: await window.mate.agents(root, null), health: await window.mate.health(root, null) };
  }, repo);
  assert.ok(existsSync(join(repo, ".claude", "agents", "mate-help.md")), JSON.stringify(extra.installed));
  step("bundled resources: agent templates copied out of the package");
  assert.equal(extra.health.ok, true);
  for (const i of extra.health.issues.filter((i) => ["Tools", "Herramientas"].includes(i.scope))) console.log(`     ${i.level.padEnd(5)} ${i.message}`);
  step("tool detection ran; missing tools do not stop the app");

  await app.quit();
  await sleep(500);
  let alive = true;
  try {
    process.kill(term.left.pid, 0);
  } catch {
    alive = false;
  }
  assert.equal(alive, false, `the shell ${term.left.pid} outlived the app`);
  step("quit closes the terminal processes");

  app = await launch();
  const again = await app.run(async (root) => ({ lang: window.mate.initialLang, last: await window.mate.lastRepo(), notes: (await window.mate.notesList(root, "")).length }), repo);
  assert.deepEqual(again, { lang: "en", last: repo, notes: 1 });
  step("preferences, last repository and notes survive a restart");
  await app.quit();
  console.log("\nsmoke test passed");
} catch (e) {
  console.error(e);
  if (app) console.error(app.log().slice(-3000));
  process.exitCode = 1;
} finally {
  app?.child.kill("SIGKILL");
  rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 });
}
