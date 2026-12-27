// Project creation: templates, agents, validation and rollback. Run: node scripts/test-projects.mjs
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CATALOG, CORE_IDS, PRESETS, selectAgents } from "../src/project/catalog.ts";
import { createProject, previewProject } from "../src/project/initializer.ts";
import { ProjectRegistry } from "../src/project/registry.ts";
import { TEMPLATES } from "../src/project/templates.ts";

const base = mkdtempSync(join(tmpdir(), "mate-projects-"));
const home = join(base, "home");
mkdirSync(home);
let n = 0;
const test = (name, fn) => {
  fn();
  n++;
  console.log(`ok  ${name}`);
};
const req = (extra = {}) => ({ name: "demo", description: "A demo {{name}} $&", parent: base, template: "python-cli", git: true, branch: "main", agents: [], model: "llama3.2:latest", numCtx: 4096, profile: "standard", instructions: true, conventions: true, includeAgents: true, ...extra });
const create = (extra) => createProject(req(extra), [], home);

test("the catalog has the core and specialist agents, each with its own definition", () => {
  assert.equal(CATALOG.length, 16);
  assert.deepEqual(CORE_IDS, ["mate-orchestrator", "mate-planner", "mate-developer", "mate-qa", "mate-reviewer"]);
  const prompts = CATALOG.filter((a) => a.category === "specialist").map((a) => a.prompt);
  assert.equal(new Set(prompts).size, prompts.length);
  assert.deepEqual(selectAgents(["mate-python", "nope"]), [...CORE_IDS, "mate-python"]);
  for (const p of Object.values(PRESETS)) assert.equal(selectAgents(p.extra).length, 5 + p.extra.length);
});

test("creates a project with template, agents, instructions and a Git repository without commits", () => {
  const r = create();
  assert.ok(r.ok, r.error);
  for (const f of ["README.md", ".gitignore", ".editorconfig", "AGENTS.md", "src/main.py", "tests/__init__.py", ".mateide/project.json", ".mateide/workflow.json", ".mateide/agents/mate-reviewer.md"]) assert.ok(existsSync(join(r.destination, f)), f);
  assert.equal(readdirSync(join(r.destination, ".mateide/agents")).length, 5);
  assert.match(readFileSync(join(r.destination, "README.md"), "utf8"), /A demo \{\{name\}\} \$&/);
  assert.equal(execFileSync("git", ["symbolic-ref", "--short", "HEAD"], { cwd: r.destination }).toString().trim(), "main");
  assert.throws(() => execFileSync("git", ["rev-parse", "HEAD"], { cwd: r.destination, stdio: "pipe" }));
  assert.equal(execFileSync("git", ["remote"], { cwd: r.destination }).toString(), "");
  const everything = r.files.map((f) => readFileSync(join(r.destination, f), "utf8")).join("\n");
  assert.ok(!everything.includes(base), "no absolute paths in generated files");
});

test("every template is valid Python where it has Python, and its tests pass", () => {
  for (const t of TEMPLATES) {
    const r = create({ name: `t-${t.id}`, template: t.id, git: false });
    assert.ok(r.ok, r.error);
    if (r.files.includes("tests/test_main.py")) execFileSync("python3", ["-B", "-m", "unittest", "discover", "-s", "tests"], { cwd: r.destination, env: { PATH: process.env.PATH, PYTHONPATH: join(r.destination, "src") }, stdio: "pipe" });
  }
});

test("never overwrites and rejects bad names, parents, branches and nested repositories", () => {
  const no = (extra, re) => {
    const r = create(extra);
    assert.equal(r.ok, false, JSON.stringify(extra));
    assert.match(r.error, re);
  };
  no({}, /already exists/);
  for (const name of ["", "..", "a/b", "a\\b", ".hidden", "-x", "con", "x."]) no({ name }, /name/);
  no({ name: "x", parent: "relative" }, /full path/);
  no({ name: "x", parent: `${base}/demo/..` }, /'\.\.'/);
  no({ name: "x", parent: join(base, "missing") }, /does not exist/);
  no({ name: "x", branch: "-d" }, /branch/);
  no({ name: "x", parent: join(base, "demo") }, /inside a Git repository/);
  symlinkSync(home, join(base, "link"));
  no({ name: "x", parent: join(base, "link") }, /symbolic link/);
  symlinkSync(join(base, "nowhere"), join(base, "dangling"));
  no({ name: "dangling" }, /already exists/);
  assert.equal(previewProject(req({ name: "fine" }), [join(base)], home).ok, false, "MateIDE folders are off limits");
  no({ name: "x", parent: "/etc" }, /cannot be written|system/);
});

test("a failed creation removes only what it created", () => {
  const parent = join(base, "rb");
  mkdirSync(parent);
  writeFileSync(join(parent, "keep.txt"), "mine");
  const path = process.env.PATH;
  process.env.PATH = "";
  const r = createProject(req({ name: "broken", parent }), [], home);
  process.env.PATH = path;
  assert.equal(r.ok, false);
  assert.deepEqual(readdirSync(parent), ["keep.txt"]);
});

test("the registry keeps the trusted record outside the project", () => {
  const registry = new ProjectRegistry(join(base, "data", "projects.json"));
  const r = create({ name: "reg", git: false });
  registry.save(r.record);
  assert.equal(registry.get(r.destination).id, r.record.id);
  assert.equal(registry.get(join(base, "demo")), null);
  assert.equal(Object.keys(r.record.manifest).length, r.files.length);
});

rmSync(base, { recursive: true, force: true });
console.log(`${n} tests passed`);
