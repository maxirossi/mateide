// Focused tests for Diagramas (extraction, evidence rules, safety, persistence, export). Run: node scripts/test-diagrams.mjs
// Bundles the TypeScript sources with esbuild (electron is stubbed) and uses temp repos only; never the real app data.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync, appendFileSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { build } from "esbuild";

const tmp = mkdtempSync(join(tmpdir(), "mateide-diag-"));
// bundles live under node_modules so the bundled code can resolve its npm packages
const cache = join(process.cwd(), "node_modules", ".cache", "mateide-diag-test");
mkdirSync(cache, { recursive: true });
const stub = join(tmp, "electron-stub.mjs");
writeFileSync(stub, `export const app = { getPath: () => ${JSON.stringify(join(tmp, "userData"))} }; export const dialog = {}; export const BrowserWindow = { getFocusedWindow: () => null, getAllWindows: () => [] };`);
const bundle = async (entry, name) => {
  const outfile = join(cache, name);
  await build({ entryPoints: [entry], bundle: true, platform: "node", format: "esm", outfile, packages: "external", alias: { electron: stub }, logLevel: "silent" });
  return outfile;
};
const lib = join(cache, "lib.ts");
writeFileSync(lib, `export * from ${JSON.stringify(join(process.cwd(), "src/main/diagrams/analyze.ts"))}; export * from ${JSON.stringify(join(process.cwd(), "src/main/diagrams/store.ts"))}; export * from ${JSON.stringify(join(process.cwd(), "src/main/diagrams/exporter.ts"))}; export * from ${JSON.stringify(join(process.cwd(), "src/main/diagrams/manager.ts"))}; export * from ${JSON.stringify(join(process.cwd(), "src/main/diagrams/validate.ts"))};`);
const L = await import(pathToFileURL(await bundle(lib, "lib.mjs")).href);
const workerPath = await bundle(join(process.cwd(), "src/main/diagrams/worker.ts"), "worker.mjs").then(async (p) => {
  // worker_threads needs a CommonJS/ESM file path; esm bundle works with .mjs
  return p;
});

let n = 0;
const t = async (name, fn) => {
  await fn();
  n++;
  console.log(`ok  ${name}`);
};
const git = (cwd, ...a) => execFileSync("git", a, { cwd, stdio: "ignore" });
const mk = (files, { init = true } = {}) => {
  const root = realpathSync(mkdtempSync(join(tmp, "repo-")));
  for (const [p, c] of Object.entries(files)) {
    mkdirSync(dirname(join(root, p)), { recursive: true });
    writeFileSync(join(root, p), c);
  }
  if (init) {
    git(root, "init", "-q");
    git(root, "-c", "user.email=a@b.c", "-c", "user.name=t", "add", "-A");
    git(root, "-c", "user.email=a@b.c", "-c", "user.name=t", "commit", "-qm", "init");
  }
  return root;
};
const run = (root, req) => L.analyze(root, { scope: [], detail: "modules", ...req }, () => {});
const edge = (s, from, to, rel) => s.edges.find((e) => e.source === from && e.target === to && (!rel || e.relation === rel));
const noop = () => {};

const API = {
  "package.json": JSON.stringify({ name: "api", main: "src/app.ts", dependencies: { express: "4", redis: "4", pg: "8" } }, null, 2),
  "src/app.ts": `import express from "express";\nimport { userRoutes } from "./routes/users";\nconst app = express();\napp.use("/users", userRoutes);\n`,
  "src/routes/users.ts": `import { Router } from "express";\nimport { UserController } from "../controllers/user.controller";\nexport const userRoutes = Router();\nconst c = new UserController();\nuserRoutes.get("/:id", c.get);\n`,
  "src/controllers/user.controller.ts": `import { UserService } from "../services/user.service";\nimport type { User } from "../types";\nexport class UserController {\n  constructor(private svc: UserService) {}\n  get(id: string): User | null {\n    return this.svc.find(id);\n  }\n}\n`,
  "src/services/user.service.ts": `import { UserRepository } from "../repositories";\nexport class UserService {\n  constructor(private repo: UserRepository) {}\n  find(id: string) {\n    return this.repo.byId(id);\n  }\n}\n`,
  "src/repositories/index.ts": `export * from "./user.repository";\n`,
  "src/repositories/user.repository.ts": `import { Pool } from "pg";\nexport class UserRepository {\n  byId(id: string) { return new Pool().query("select 1"); }\n}\n`,
  "src/types.ts": `export interface User { id: string }\n`,
  "src/other.ts": `import { nope } from "./missing";\nimport "@app/ghost";\nexport const x = nope;\n`,
  "tsconfig.json": JSON.stringify({ compilerOptions: { baseUrl: ".", paths: { "@app/*": ["src/*"] } } }),
};

await t("controller → service → repository with file and lines (symbols detail)", async () => {
  const root = mk(API);
  const s = run(root, { view: "code", detail: "symbols" });
  const id = (f, n, k) => `sym:${f}#${n}:${k}`;
  const ctl = "src/controllers/user.controller.ts", svc = "src/services/user.service.ts", repo = "src/repositories/user.repository.ts";
  const inj = edge(s, id(ctl, "UserController", "class"), id(svc, "UserService", "class"), "injects");
  assert.ok(inj, "controller injects service");
  assert.equal(inj.assertion, "static");
  const call = edge(s, id(ctl, "UserController", "class"), id(svc, "UserService", "class"), "calls");
  assert.ok(call, "controller calls service through this.svc.find()");
  const ev = s.evidence.find((e) => e.id === call.evidenceIds[0]);
  assert.equal(ev.relativePath, ctl);
  assert.equal(ev.startLine, 6, "the call is on line 6");
  assert.ok(edge(s, id(svc, "UserService", "class"), id(repo, "UserRepository", "class"), "injects"), "service → repository resolved through the barrel");
  // the controller/service roles come from name suffix only → inferred, with a reason
  const n = s.nodes.find((x) => x.label === "UserService");
  assert.equal(n.assertion, "inferred");
  assert.ok(n.inferenceReason);
});

await t("type-only import is not a call; unresolved imports are reported, not drawn", async () => {
  const root = mk(API);
  const s = run(root, { view: "code" });
  const e = edge(s, "file:src/controllers/user.controller.ts", "file:src/types.ts");
  assert.equal(e.relation, "imports-type");
  assert.ok(!s.edges.some((x) => x.relation === "calls" && x.target === "file:src/types.ts"));
  assert.ok(s.coverage.warnings.some((w) => /no se pudieron resolver/.test(w) && /missing/.test(w) && /@app\/ghost/.test(w)));
  assert.ok(!s.edges.some((x) => x.source === "file:src/other.ts"));
});

await t("alias (tsconfig paths) and barrel resolve to the real file", async () => {
  const root = mk({ ...API, "src/useAlias.ts": `import { UserRepository } from "@app/repositories";\nexport const r = new UserRepository();\n` });
  const s = run(root, { view: "code", detail: "symbols" });
  const e = s.edges.find((x) => x.source === "sym:src/useAlias.ts#r:variable" || x.source === "file:src/useAlias.ts");
  assert.ok(s.edges.some((x) => x.target === "sym:src/repositories/user.repository.ts#UserRepository:class" && x.evidenceIds.some((id) => s.evidence.find((v) => v.id === id).relativePath === "src/useAlias.ts")), "barrel followed to user.repository.ts");
  assert.ok(s.edges.some((x) => x.source === "file:src/useAlias.ts" && x.target === "file:src/repositories/index.ts" && x.relation === "imports"), "alias resolved");
  void e;
});

await t("DI by interface or token is not guessed", async () => {
  const root = mk({ "a.ts": `export interface Repo { x(): void }\nexport class S { constructor(private r: Repo) {} }\n`, "b.ts": `import { Inject } from "x";\nexport class T { constructor(@Inject("TOKEN") private r: unknown) {} }\n` });
  const s = run(root, { view: "code", detail: "symbols" });
  assert.equal(s.edges.filter((e) => e.relation === "injects").length, 0);
  assert.ok(s.coverage.warnings.some((w) => /interfaz/.test(w)));
  assert.ok(s.coverage.warnings.some((w) => /token/.test(w)));
});

await t("installed package without use: declared, no connection", async () => {
  const root = mk(API);
  const s = run(root, { view: "architecture" });
  const redis = s.nodes.find((x) => x.label === "redis");
  assert.equal(redis.kind, "declared-dependency");
  assert.equal(redis.assertion, "declared");
  assert.ok(!s.edges.some((e) => e.target === redis.id), "no edge to an unused dependency");
  const pg = s.nodes.find((x) => x.label === "pg" && x.kind === "database");
  assert.ok(pg, "pg is imported in code → identified");
  assert.equal(pg.assertion, "static");
  assert.ok(s.edges.some((e) => e.target === pg.id && e.relation === "uses"));
  assert.ok(!/propósito|caché/.test(pg.summary ?? "") || /no dice/.test(pg.summary));
});

await t("compose depends_on is a start-order dependency, not HTTP", async () => {
  const root = mk({ "docker-compose.yml": `services:\n  web:\n    build: ./web\n    ports: ["3000:3000"]\n    depends_on:\n      - db\n  db:\n    image: postgres:16\n`, "web/package.json": JSON.stringify({ name: "web", scripts: { start: "x" } }), "README.md": "# App\nUsa MySQL.\n" });
  const s = run(root, { view: "architecture" });
  const e = s.edges.find((x) => x.relation === "starts-after");
  assert.ok(e);
  assert.equal(e.assertion, "declared");
  assert.match(e.label, /arranca después/);
  assert.ok(!s.edges.some((x) => /http|calls/i.test(x.relation)));
  assert.equal(s.nodes.find((x) => x.label === "db").kind, "database");
  assert.ok(s.coverage.warnings.some((w) => /Contradicción/.test(w) && /MySQL/.test(w)), "README says MySQL, compose says postgres");
  assert.ok(s.evidence.some((v) => v.basis === "docs") && s.evidence.some((v) => v.basis === "config"));
  assert.ok(s.edges.some((x) => x.relation === "builds"));
});

await t("AI summaries without evidence or with unknown ids are discarded; assertions untouched", async () => {
  const root = mk(API);
  const s = run(root, { view: "code" });
  const n = s.nodes.find((x) => x.id === "file:src/types.ts");
  const ok = { nodeId: n.id, summary: "Tipos del dominio.", evidenceIds: [n.evidenceIds[0]] };
  const r = L.applyAiSummaries(s, { summaries: [ok, { nodeId: n.id, summary: "x", evidenceIds: [] }, { nodeId: n.id, summary: "y", evidenceIds: ["ev_inventado"] }, { nodeId: "file:nope", summary: "z", evidenceIds: [n.evidenceIds[0]] }, { nodeId: n.id, summary: "w", evidenceIds: [s.evidence.find((e) => !n.evidenceIds.includes(e.id)).id] }] });
  assert.equal(r.applied, 1);
  assert.equal(r.rejected, 4);
  const m = r.snapshot.nodes.find((x) => x.id === n.id);
  assert.equal(m.summarySource, "ai");
  assert.equal(m.assertion, "static");
  assert.deepEqual(r.snapshot.edges, s.edges);
});

await t("excluded dirs, nested worktree/repo and symlink outside root are not read", async () => {
  const outside = mk({ "secret.ts": `export const leaked = 1;\n` }, { init: false });
  const root = mk({ "src/a.ts": `export const a = 1;\n`, "node_modules/p/i.ts": `export const nm = 1;\n`, "dist/o.js": `x`, ".worktrees/w/src/w.ts": `export const w = 1;\n`, ".claude/worktrees/q/q.ts": `export const q = 1;\n`, "nested/.git/HEAD": "ref", "nested/n.ts": `export const nn = 1;\n`, ".env": "KEY=1", "keys/server.pem": "-----", ".env.example": "KEY=" });
  symlinkSync(join(outside, "secret.ts"), join(root, "src/link.ts"));
  const s = run(root, { view: "code" });
  const files = s.manifest.map((m) => m.relativePath);
  assert.deepEqual(files, ["src/a.ts"]);
  assert.ok(s.coverage.warnings.some((w) => /enlace/.test(w)));
  assert.ok(s.coverage.warnings.some((w) => /credencial|\.env/.test(w)));
  assert.ok(!JSON.stringify(s).includes("leaked"));
  assert.throws(() => L.normalizeScope(["../x"]));
});

await t("limits give an explicit partial result, never a silent cut", async () => {
  const root = mk({ "a.ts": "export const a=1;\n", "b.ts": "export const b=1;\n", "c.ts": "export const c=1;\n" });
  const s = run(root, { view: "code", limits: { maxFiles: 2 } });
  assert.equal(s.coverage.partial, true);
  assert.equal(s.manifest.length, 2);
  assert.ok(s.coverage.warnings.some((w) => /Acotá el alcance/.test(w)));
});

await t("save, restart (reload), staleness on uncommitted change and new file; reference that changed", async () => {
  const root = mk(API);
  const base = join(tmp, "store1");
  const s = L.saveSnapshot(root, { ...run(root, { view: "code" }), id: "11111111-aaaa", title: "Mi mapa" }, base);
  assert.equal(L.loadSnapshot(root, s.id, base).title, "Mi mapa");
  assert.equal(L.listSnapshots(root, base).length, 1);
  assert.equal(L.staleness(root, s).stale, false);
  appendFileSync(join(root, "src/types.ts"), "export type Id = string;\n"); // uncommitted
  let st = L.staleness(root, s);
  assert.ok(st.stale && st.modified.includes("src/types.ts"));
  writeFileSync(join(root, "src/new.ts"), "export const z = 1;\n"); // new, untracked
  st = L.staleness(root, s);
  assert.ok(st.added.includes("src/new.ts"));
  const ev = s.evidence.find((e) => e.relativePath === "src/types.ts");
  const ref = L.openRef(root, s, ev.id);
  assert.equal(ref.ok, true);
  assert.equal(ref.changed, true, "the file changed since the analysis: the UI must warn");
  assert.equal(L.openRef(root, s, "ev_no").ok, false);
  assert.equal(L.loadSnapshot(root, "../../etc/passwd", base), null);
  assert.ok(L.savePresentation(root, s.id, { collapsed: ["folder:src"], positions: { a: { x: 1, y: 2 } }, viewport: { x: 0, y: 0, zoom: 1 }, filters: { assertions: ["static"], bases: ["code"], kinds: [] } }, base));
  assert.deepEqual(L.loadPresentation(root, s.id, base).collapsed, ["folder:src"]);
  assert.equal(L.loadSnapshot(root, s.id, base).nodes.length, s.nodes.length, "presentation never alters the facts");
});

await t("export: hostile labels give valid, inert Mermaid and JSON; inferences stay recognisable; no absolute paths", async () => {
  const root = mk({ 'src/a"b<img src=x onerror=alert(1)>.ts': `export const q = 1;\n`, "src/c.ts": `import { q } from "./a\\"b<img src=x onerror=alert(1)>";\nexport class XService {}\n` });
  const s = run(root, { view: "code", detail: "symbols" });
  const snap = { ...s, id: "x", title: 'T"]]\n click n0 href "javascript:alert(1)"' };
  const m = L.toMermaid(snap, true);
  assert.deepEqual(L.mermaidProblems(m), []);
  assert.ok(!/<img/.test(m) && !/[<>]/.test(m.replace(/-->|-\.->/g, "")));
  assert.ok(!/^\s*click\s/m.test(m));
  assert.match(m, /inferido/);
  assert.ok(!L.toMermaid(snap, false).includes("XService"), "inferences can be left out");
  const j = L.toJson(snap, true);
  JSON.parse(j);
  assert.ok(!j.includes(root), "no absolute paths");
  assert.equal(L.toMermaid(snap, true), m, "deterministic");
  assert.equal(L.validateSnapshot(snap).length, 0);
  const bad = { ...snap, edges: [...snap.edges, { id: "e1", source: "nope", target: snap.nodes[0].id, relation: "calls", label: "x", assertion: "inferred", evidenceIds: ["ev_x"] }] };
  assert.ok(L.validateSnapshot(bad).length >= 3, "dangling edge, missing evidence, inference without reason");
});

await t("cancel and repo switch: no crossed results, no jobs left", async () => {
  const big = {};
  for (let i = 0; i < 300; i++) big[`src/f${i}.ts`] = `import { a } from "./f${(i + 1) % 300}";\nexport const v${i} = a;\n`;
  const A = mk(big), B = mk(API);
  const events = [];
  const sender = { isDestroyed: () => false, send: (_c, ev) => events.push(ev) };
  const base = join(tmp, "store2");
  const ra = L.startAnalysis(sender, A, { view: "code", scope: [], detail: "modules" }, workerPath, base);
  assert.ok(ra.jobId);
  assert.ok(L.startAnalysis(sender, A, { view: "code", scope: [], detail: "modules" }, workerPath, base).error, "second job for the same repo is refused");
  const rb = L.startAnalysis(sender, B, { view: "code", scope: [], detail: "modules" }, workerPath, base);
  await new Promise((r) => setTimeout(r, 2500));
  assert.ok(!events.some((e) => e.jobId === ra.jobId && e.kind === "done"), "the repo-A job never completes after switching to B");
  assert.ok(events.some((e) => e.jobId === ra.jobId && e.kind === "cancelled"));
  const done = events.find((e) => e.jobId === rb.jobId && e.kind === "done");
  assert.ok(done && done.repoRoot === B);
  assert.equal(L.listSnapshots(A, base).length, 0);
  assert.equal(L.listSnapshots(B, base).length, 1);
  const rc = L.startAnalysis(sender, B, { view: "architecture", scope: [], detail: "modules" }, workerPath, base);
  L.cancelJob(rc.jobId);
  await new Promise((r) => setTimeout(r, 400));
  assert.ok(events.some((e) => e.jobId === rc.jobId && e.kind === "cancelled"));
  assert.ok(!events.some((e) => e.jobId === rc.jobId && e.kind === "done"));
  assert.equal(L.listSnapshots(B, base).length, 1, "cancelled run left no snapshot");
});

console.log(`\n${n} tests passed`);
rmSync(tmp, { recursive: true, force: true });
process.exit(0);
