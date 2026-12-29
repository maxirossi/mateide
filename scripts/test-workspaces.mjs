// Focused tests for Workspaces (inventory) and "Qué falta para cerrar". Run: node scripts/test-workspaces.mjs
// Temp repos only; electron is stubbed. Nothing in the fixtures is executed.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { build } from "esbuild";

const tmp = realpathSync(mkdtempSync(join(tmpdir(), "mateide-ws-")));
const cache = join(process.cwd(), "node_modules", ".cache", "mateide-ws-test");
mkdirSync(cache, { recursive: true });
mkdirSync(join(tmp, "userData"), { recursive: true });
const stub = join(cache, "electron-stub.mjs");
writeFileSync(stub, `export const app = { getPath: () => ${JSON.stringify(join(tmp, "userData"))}, getVersion: () => "0" }; export const dialog = {}; export const BrowserWindow = { getFocusedWindow: () => null, getAllWindows: () => [] };`);
const lib = join(cache, "lib.ts");
writeFileSync(lib, ["workspaces", "workspaceStore"].map((f) => `export * from ${JSON.stringify(join(process.cwd(), "src/main", f + ".ts"))};`).join("\n"));
const out = join(cache, "lib.mjs");
await build({ entryPoints: [lib], bundle: true, platform: "node", format: "esm", outfile: out, packages: "external", alias: { electron: stub }, logLevel: "silent" });
const L = await import(pathToFileURL(out).href);
// A second instance of the same code, to simulate closing and reopening Mate (the store keeps no in-memory cache).
const reopen = () => import(pathToFileURL(out).href + `?r=${Math.random()}`);

let n = 0;
const t = async (name, fn) => { await fn(); n++; console.log(`ok  ${name}`); };
const git = (cwd, ...a) => execFileSync("git", ["-c", "user.email=a@b.c", "-c", "user.name=t", ...a], { cwd, stdio: "ignore" });
const put = (root, files) => { for (const [p, c] of Object.entries(files)) { mkdirSync(dirname(join(root, p)), { recursive: true }); writeFileSync(join(root, p), c); } };
const repo = (files) => { const root = realpathSync(mkdtempSync(join(tmp, "repo-"))); put(root, files); git(root, "init", "-q", "-b", "main"); git(root, "add", "-A"); git(root, "commit", "-qm", "init"); return root; };

const sdd = (specId, cycle, tasks) => ({
  ".state/sdd/specs/index.json": JSON.stringify({ specs: [{ id: specId, title: specId, status: "in-progress" }] }),
  [`.state/sdd/specs/${specId}/stories.json`]: JSON.stringify({ stories: [{ id: "HU-1", title: "x", acceptance_criteria: [{ id: "AC-1", text: "ok" }] }] }),
  [`.state/sdd/specs/${specId}/cycles/${cycle}/cycle.json`]: JSON.stringify({ status: "in-progress", flow: "full" }),
  [`.state/sdd/specs/${specId}/cycles/${cycle}/tasks.json`]: JSON.stringify({ tasks }),
});

await t("parseWorktrees reads branch, detached, locked and prunable records", () => {
  const raw = ["worktree /a", "HEAD 1234567890abcdef", "branch refs/heads/main", "", "worktree /b b", "HEAD fedcba0987654321", "detached", "locked in use", "", "worktree /gone", "HEAD aaaaaaaaaaaa", "branch refs/heads/x", "prunable gitdir file points to non-existent location", "", ""].join("\0");
  const w = L.parseWorktrees(raw);
  assert.equal(w.length, 3);
  assert.equal(w[0].branch, "main");
  assert.equal(w[1].path, "/b b");
  assert.ok(w[1].detached && w[1].locked === "in use" && w[1].branch === null);
  assert.ok(w[2].prunable);
});

await t("countChanges separates tracked from untracked and skips the origin of a rename", () => {
  assert.deepEqual(L.countChanges(" M a.txt\0?? b.txt\0R  new.txt\0old.txt\0!! ignored\0"), { tracked: 2, untracked: 1 });
});

await t("two worktrees keep their own changes and the current one is marked", async () => {
  const root = repo({ "a.txt": "1" });
  const wt = join(tmp, "wt-b");
  git(root, "worktree", "add", "-q", "-b", "feature", wt);
  writeFileSync(join(wt, "a.txt"), "changed");
  writeFileSync(join(wt, "new.txt"), "n");
  const r = await L.listWorkspaces(root, undefined, null);
  assert.ok(r.ok && r.workspaces.length === 2);
  const main = r.workspaces.find((w) => w.branch === "main");
  const feat = r.workspaces.find((w) => w.branch === "feature");
  assert.ok(main.current && !feat.current);
  assert.deepEqual(main.changes, { tracked: 0, untracked: 0 });
  assert.deepEqual(feat.changes, { tracked: 1, untracked: 1 });
});

await t("a worktree moved by hand is reported missing and does not break the inventory", async () => {
  const root = repo({ "a.txt": "1" });
  const wt = join(tmp, "wt-moved");
  git(root, "worktree", "add", "-q", "-b", "moved", wt);
  renameSync(wt, wt + "-elsewhere");
  const r = await L.listWorkspaces(root, undefined, null);
  assert.ok(r.ok);
  const w = r.workspaces.find((x) => x.branch === "moved");
  assert.ok(w.missing && w.changes === null);
  assert.equal(await L.knownWorkspace(root, wt), null); // cannot be opened
  assert.equal(await L.knownWorkspace(root, tmp), null); // an arbitrary folder is refused
});

await t("a folder that is not a git repo gives an error, not an empty inventory", async () => {
  const r = await L.listWorkspaces(mkdtempSync(join(tmp, "plain-")), undefined, null);
  assert.equal(r.ok, false);
});

await t("Live Tasks watches a folder outside git as its only workspace", async () => {
  const plain = realpathSync(mkdtempSync(join(tmp, "plain-")));
  assert.deepEqual(await L.observedScope(plain), { repoId: plain, worktrees: [{ id: "main", path: plain, branch: null }] });
  assert.equal(await L.observedScope(join(plain, "gone")), null);
  const broken = repo({ "a.txt": "1" });
  writeFileSync(join(broken, ".git", "HEAD"), "broken");
  assert.equal(await L.observedScope(broken), null);
});







// ---- Delivery B: adopt, link, archive, create, reconcile ------------------------------------------------------------

const head = (cwd) => execFileSync("git", ["rev-parse", "HEAD"], { cwd, encoding: "utf8" }).trim();
const branchOf = (cwd) => execFileSync("git", ["branch", "--show-current"], { cwd, encoding: "utf8" }).trim();
const wsOf = async (root, branch) => (await L.listWorkspaces(root, undefined, null)).workspaces.find((w) => w.branch === branch);

await t("adopting changes no file and no branch, and a second adopt reuses the same card", async () => {
  const root = repo({ "a.txt": "1" });
  const wt = join(tmp, "wt-adopt");
  git(root, "worktree", "add", "-q", "-b", "feat-adopt", wt);
  writeFileSync(join(wt, "dirty.txt"), "x");
  const before = { head: head(wt), branch: branchOf(wt), m: statSync(join(wt, "a.txt")).mtimeMs, status: execFileSync("git", ["status", "--porcelain"], { cwd: wt, encoding: "utf8" }) };
  assert.ok((await L.adoptWorkspace(root, wt, "Mi trabajo")).ok);
  assert.ok((await L.adoptWorkspace(root, wt)).ok);
  assert.equal(head(wt), before.head);
  assert.equal(branchOf(wt), before.branch);
  assert.equal(statSync(join(wt, "a.txt")).mtimeMs, before.m);
  assert.equal(execFileSync("git", ["status", "--porcelain"], { cwd: wt, encoding: "utf8" }), before.status);
  const all = (await L.listWorkspaces(root, undefined, null)).workspaces.filter((w) => w.adopted);
  assert.equal(all.length, 1);
  assert.equal(all[0].name, "Mi trabajo");
  assert.equal((await L.adoptWorkspace(root, tmp)).ok, false); // a folder git does not list is refused
});


await t("archiving hides the card but keeps the folder, its changes", async () => {
  const root = repo({ "a.txt": "1" });
  const wt = join(tmp, "wt-arch");
  git(root, "worktree", "add", "-q", "-b", "feat-arch", wt);
  writeFileSync(join(wt, "work.txt"), "precious");
  await L.adoptWorkspace(root, wt);
  const id = (await wsOf(root, "feat-arch")).id;
  assert.ok((await L.archiveWorkspace(root, id, true)).ok);
  const w = await wsOf(root, "feat-arch");
  assert.ok(w.archived && !w.missing);
  assert.equal(readFileSync(join(wt, "work.txt"), "utf8"), "precious");
  await L.archiveWorkspace(root, id, false);
  assert.equal((await wsOf(root, "feat-arch")).archived, false);
});

await t("create: previews the command, refuses bad input, and does not run repo hooks or touch SDD files", async () => {
  const root = repo({ ...sdd("spec-a", "cycle-01", [{ id: "TASK-001", title: "t", status: "pending" }]) });
  const marker = join(tmp, "hook-ran");
  const hook = join(root, ".git", "hooks", "post-checkout");
  writeFileSync(hook, `#!/bin/sh\ntouch ${marker}\n`);
  chmodSync(hook, 0o755);
  const tasksFile = join(root, ".state/sdd/specs/spec-a/cycles/cycle-01/tasks.json");
  const tasksBefore = readFileSync(tasksFile, "utf8");
  const dest = join(tmp, "wt-created");
  const req = { base: "refs/heads/main", branch: "feature/new", dest, name: "Nuevo" };
  const pv = await L.previewCreate(root, req);
  assert.ok(pv.ok && pv.command.includes("worktree add -b feature/new"), pv.problems.join());
  for (const bad of [{ branch: "-x" }, { branch: "a..b" }, { branch: "x@{y}" }, { branch: "" }, { base: "main" }, { base: "refs/heads/nope" }, { dest: "relative/dir" }, { dest: join(root, "inside") }, { branch: "main" }]) {
    assert.equal((await L.previewCreate(root, { ...req, ...bad })).ok, false, JSON.stringify(bad));
  }
  mkdirSync(join(tmp, "occupied")); writeFileSync(join(tmp, "occupied", "f"), "1");
  assert.equal((await L.previewCreate(root, { ...req, dest: join(tmp, "occupied") })).ok, false);
  const r = await L.createWorkspace(root, req);
  assert.equal(r.status, "created", r.message);
  assert.ok(existsSync(join(dest, "a.txt")) || existsSync(join(dest, ".state")));
  assert.equal(existsSync(marker), false, "post-checkout hook must not run");
  const w = await wsOf(root, "feature/new");
  assert.ok(w.adopted && w.name === "Nuevo");
  assert.equal(readFileSync(tasksFile, "utf8"), tasksBefore);
  assert.equal(branchOf(root), "main"); // the opened tree was not touched
});

await t("a retry after an interrupted create reuses the worktree instead of duplicating it", async () => {
  const root = repo({ "a.txt": "1" });
  const dest = join(tmp, "wt-retry");
  git(root, "worktree", "add", "-q", "-b", "retry-branch", dest); // the first attempt did succeed, the app just never heard
  const req = { base: "refs/heads/main", branch: "retry-branch", dest };
  const r1 = await L.createWorkspace(root, req);
  assert.equal(r1.status, "adopted-existing");
  const r2 = await L.createWorkspace(root, req);
  assert.equal(r2.status, "adopted-existing");
  assert.equal(r1.id, r2.id);
  const list = (await L.listWorkspaces(root, undefined, null)).workspaces;
  assert.equal(list.filter((w) => w.path === dest).length, 1);
  assert.equal(list.filter((w) => w.adopted).length, 1);
});

await t("a failed create leaves no card and says why; the inventory is unchanged", async () => {
  const root = repo({ "a.txt": "1" });
  const before = (await L.listWorkspaces(root, undefined, null)).workspaces.length;
  const r = await L.createWorkspace(root, { base: "refs/heads/main", branch: "zzz", dest: join(root, "nested") });
  assert.equal(r.status, "failed");
  const after = (await L.listWorkspaces(root, undefined, null)).workspaces;
  assert.equal(after.length, before);
  assert.equal(after.filter((w) => w.adopted).length, 0);
});

await t("a moved folder is reported missing, reconciles with the right folder only, and keeps its card", async () => {
  const root = repo({ "a.txt": "1" });
  const wt = join(tmp, "wt-move");
  const other = join(tmp, "wt-other");
  git(root, "worktree", "add", "-q", "-b", "move-me", wt);
  git(root, "worktree", "add", "-q", "-b", "other-one", other);
  await L.adoptWorkspace(root, wt, "Moved");
  const id = (await wsOf(root, "move-me")).id;
  const moved = wt + "-new";
  renameSync(wt, moved);
  assert.ok((await wsOf(root, "move-me")).missing);
  assert.equal((await L.repairWorkspace(root, id, other)).ok, false); // another worktree's folder is refused
  assert.equal((await L.repairWorkspace(root, id, tmp)).ok, false); // not a worktree
  assert.equal((await L.repairWorkspace(root, "main", moved)).ok, false);
  const r = await L.repairWorkspace(root, id, moved);
  assert.ok(r.ok, r.error);
  const w = await wsOf(root, "move-me");
  assert.ok(!w.missing && w.path === moved && w.id === id && w.name === "Moved");
});

await t("a worktree pruned outside Mate stays as an orphan card", async () => {
  const root = repo({ "a.txt": "1" });
  const wt = join(tmp, "wt-gone");
  git(root, "worktree", "add", "-q", "-b", "gone-branch", wt);
  await L.adoptWorkspace(root, wt, "Gone");
  const id = (await wsOf(root, "gone-branch")).id;
  rmSync(wt, { recursive: true, force: true });
  git(root, "worktree", "prune");
  const o = (await L.listWorkspaces(root, undefined, null)).workspaces.find((w) => w.id === id);
  assert.ok(o && o.orphan && o.missing);
  assert.equal((await L.diagnoseWorkspace(root, id, undefined, null)).ok, false);
});

await t("diagnosis reports facts without claiming the tree is disposable", async () => {
  const root = repo({ "a.txt": "1" });
  const wt = join(tmp, "wt-diag");
  git(root, "worktree", "add", "-q", "-b", "diag-branch", wt);
  writeFileSync(join(wt, "u.txt"), "u");
  const id = (await wsOf(root, "diag-branch")).id;
  const d = await L.diagnoseWorkspace(root, id, undefined, null);
  assert.ok(d.ok);
  assert.deepEqual(d.diagnosis.changes, { tracked: 0, untracked: 1 });
  assert.equal(d.diagnosis.unpushed, null); // no upstream: unknown, not zero
  assert.ok(d.diagnosis.notes.some((n) => /descartable/.test(n)));
});

rmSync(tmp, { recursive: true, force: true });
console.log(`\n${n} tests passed`);
