// M4.1: revisions, migrations, invocations, findings and contracts. Temporary folders and databases, no provider.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { agentSchema, parseDeclared, reviewSchema } from "../src/autonomous/contracts.ts";
import { FindingRegistry } from "../src/autonomous/findings.ts";
import { Ledger } from "../src/autonomous/ledger.ts";
import { classify, compare, snapshot } from "../src/autonomous/revision.ts";
import { MIGRATIONS, SCHEMA_VERSION, Store } from "../src/autonomous/store.ts";
import { isolated } from "./spike-sandbox-net.mjs";

const tmp = mkdtempSync(join(tmpdir(), "mate-m41-"));
let n = 0;
let count = 0;
const t = async (name, fn) => {
  await fn();
  console.log(`ok  ${name}`);
  count++;
};
const folder = (files = {}) => {
  const root = join(tmp, `w${++n}`);
  mkdirSync(root);
  for (const [path, content] of Object.entries(files)) put(root, path, content);
  return root;
};
const put = (root, path, content) => {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), content);
};
const PRODUCT = { "app/main.py": "print(1)\n", "tests/test_main.py": "import unittest\n", "package.json": "{}", "README.md": "# x\n" };

// ---- revisions
await t("the same content gives the same revision, wherever and whenever it was written", () => {
  const a = snapshot(folder(PRODUCT), "policy", new Date(0));
  const b = snapshot(folder(Object.fromEntries(Object.entries(PRODUCT).reverse())), "policy", new Date());
  assert.equal(a.revisionId, b.revisionId);
  assert.notEqual(a.createdAt, b.createdAt);
  assert.deepEqual(a.entries.map((e) => [e.path, e.category]), [["README.md", "source"], ["app/main.py", "source"], ["package.json", "configuration"], ["tests/test_main.py", "test"]]);
});

await t("each kind of change moves only its own hash", () => {
  const root = folder(PRODUCT);
  const base = snapshot(root, "policy");
  const moved = (path, content) => {
    put(root, path, content);
    const next = snapshot(root, "policy");
    put(root, path, PRODUCT[path]);
    return ["sourceHash", "testHash", "configurationHash", "validationPolicyHash"].filter((k) => next[k] !== base[k]);
  };
  assert.deepEqual(moved("app/main.py", "print(2)\n"), ["sourceHash"]);
  assert.deepEqual(moved("tests/test_main.py", "pass\n"), ["testHash"]);
  assert.deepEqual(moved("package.json", '{"a":1}'), ["configurationHash"]);
  assert.notEqual(snapshot(root, "stricter").revisionId, base.revisionId);
});

await t("created, modified, renamed and deleted files are told apart", () => {
  const root = folder(PRODUCT);
  const before = snapshot(root);
  put(root, "app/new.py", "");
  put(root, "README.md", "changed");
  unlinkSync(join(root, "package.json"));
  renameSync(join(root, "app/main.py"), join(root, "app/entry.py"));
  const diff = compare(before, snapshot(root));
  assert.deepEqual(diff, { added: ["app/entry.py", "app/new.py"], modified: ["README.md"], deleted: ["app/main.py", "package.json"], unchanged: ["tests/test_main.py"] });
});

await t("empty, binary and Unicode-named files are hashed as they are", () => {
  const root = folder({ "vacío.py": "", "données/ñ 文.bin": Buffer.from([0, 255, 0, 10]) });
  const a = snapshot(root);
  assert.deepEqual(a.entries.map((e) => e.path), ["données/ñ 文.bin", "vacío.py"]);
  put(root, "données/ñ 文.bin", Buffer.from([0, 254, 0, 10]));
  assert.deepEqual(compare(a, snapshot(root)).modified, ["données/ñ 文.bin"]);
});

await t("making a file executable is a change", () => {
  const root = folder({ "run.sh": "echo\n" });
  const a = snapshot(root);
  chmodSync(join(root, "run.sh"), 0o755);
  assert.deepEqual(compare(a, snapshot(root)).modified, ["run.sh"]);
});

await t("links are recorded, never followed, and pipes are never opened", () => {
  const outside = folder({ "secret.txt": "one" });
  const root = folder({ "a.py": "x" });
  symlinkSync(join(outside, "secret.txt"), join(root, "link.txt"));
  symlinkSync(outside, join(root, "dir"));
  symlinkSync("a.py", join(root, "local.py"));
  execFileSync("mkfifo", [join(root, "pipe")]);
  const a = snapshot(root);
  assert.deepEqual(a.entries.map((e) => [e.path, e.type, !!e.outside]), [["a.py", "file", false], ["dir", "link", true], ["link.txt", "link", true], ["local.py", "link", false], ["pipe", "special", false]]);
  put(outside, "secret.txt", "two");
  put(outside, "more.py", "y");
  assert.equal(snapshot(root).revisionId, a.revisionId);
  unlinkSync(join(root, "link.txt"));
  symlinkSync(join(outside, "more.py"), join(root, "link.txt"));
  assert.notEqual(snapshot(root).revisionId, a.revisionId);
});

await t("reports, logs, captures and MateIDE's own files change nothing", () => {
  const root = folder(PRODUCT);
  const a = snapshot(root);
  for (const f of ["artifacts/audits/x/report.md", "audits/a.json", "logs/run.log", "server.log", "screenshots/1.png", "evidence/plan.md", "data/app.db", "app/__pycache__/main.cpython-312.pyc", ".mateide/runs/1/result.json", ".git/HEAD"]) put(root, f, "noise");
  assert.equal(snapshot(root).revisionId, a.revisionId);
  assert.deepEqual(Object.values(compare(a, snapshot(root))).slice(0, 3), [[], [], []]);
});

await t("code cannot hide in an excluded folder, and dependencies and agent settings count", () => {
  for (const [path, category] of [["logs/evil.py", "source"], ["artifacts/x.js", "source"], ["data/test_x.py", "test"], ["hidden.pyc", "source"], ["node_modules/a/index.js", "configuration"], [".claude/settings.json", "configuration"], ["AGENTS.md", "configuration"], ["src/data/model.py", "source"]]) assert.equal(classify(path), category, path);
});

await t("a snapshot writes nothing", () => {
  const root = folder(PRODUCT);
  const list = () => execFileSync("find", [root, "-printf", "%P %T@ %m\n"]).toString();
  const before = list();
  snapshot(root);
  assert.equal(list(), before);
});

// ---- migrations
/** A database exactly as each earlier version left it, with a run in it. */
const oldDb = (version) => {
  const path = join(tmp, `v${version}-${++n}.sqlite`);
  const db = new DatabaseSync(path);
  db.exec("PRAGMA journal_mode = WAL;");
  for (const m of MIGRATIONS.slice(0, version)) db.exec(m);
  db.exec(`PRAGMA user_version = ${version}`);
  db.prepare("INSERT INTO ai_runs (id, workspace_id, workspace_path, prompt, model, params_json, status, created_at) VALUES ('old','w','/w','keep me','m','{}','completed','2026-01-01')").run();
  db.close();
  return path;
};

await t("databases of versions 1 to 7 migrate keeping their runs, with a backup", () => {
  for (const version of [1, 2, 3, 4, 5, 6, 7, 8]) {
    const path = oldDb(version);
    const store = new Store(path);
    assert.equal(store.getRun("old").prompt, "keep me");
    assert.equal(store.db.prepare("PRAGMA user_version").get().user_version, SCHEMA_VERSION);
    assert.equal(store.db.prepare("SELECT head_revision h FROM ai_runs").get().h, null);
    assert.deepEqual(store.db.prepare("PRAGMA foreign_key_check").all(), []);
    store.close();
    const backup = new DatabaseSync(`${path}.pre-migration`, { readOnly: true });
    assert.equal(backup.prepare("SELECT COUNT(*) c FROM ai_runs").get().c, 1);
    assert.equal(backup.prepare("PRAGMA user_version").get().user_version, version);
    backup.close();
  }
});

await t("opening a migrated database again changes nothing", () => {
  const path = oldDb(4);
  const schema = () => {
    const store = new Store(path);
    const out = JSON.stringify(store.db.prepare("SELECT sql FROM sqlite_master ORDER BY name").all());
    store.close();
    return out;
  };
  assert.equal(schema(), schema());
});

await t("a migration that fails leaves the database as it was", () => {
  const path = oldDb(4);
  const db = new DatabaseSync(path);
  db.exec("CREATE TABLE ai_findings (x)"); // the new table cannot be created
  db.close();
  assert.throws(() => new Store(path), /already exists/);
  const after = new DatabaseSync(path);
  assert.equal(after.prepare("PRAGMA user_version").get().user_version, 4);
  assert.ok(!after.prepare("PRAGMA table_info(ai_runs)").all().some((c) => c.name === "head_revision"));
  assert.equal(after.prepare("SELECT COUNT(*) c FROM ai_runs").get().c, 1);
  after.close();
});

// ---- invocations
const setup = () => {
  const path = join(tmp, `db${++n}.sqlite`);
  const store = new Store(path);
  store.createRun({ id: "run", workspaceId: "w", workspacePath: "/w", prompt: "p", model: "m", paramsJson: "{}" });
  const ledger = new Ledger(store);
  const root = folder(PRODUCT);
  const rev = () => snapshot(root);
  const head = ledger.recordRevision("run", rev());
  const who = (agentId, role, more = {}) => ({ executionId: "run", agentId, role, provider: "fake", model: "m", inputRevision: ledger.head("run"), ...more });
  /** A simulated provider call; `edit` is what it writes to the workspace. */
  const call = (agentId, role, edit, more = {}) => ledger.invoke(who(agentId, role, more), async () => {
    if (edit) put(root, "app/main.py", edit);
    return { sessionId: more.sessionId ?? null, usage: { input: 1, output: 2, cacheRead: 3, cacheWrite: 4, turns: 1 }, declared: { summary: "done" } };
  }, rev);
  return { path, store, ledger, findings: new FindingRegistry(ledger), root, rev, head, who, call };
};

await t("an invocation is on disk before the provider is called, and keeps how it ended", async () => {
  const s = setup();
  let during;
  const { invocationId } = await s.ledger.invoke(s.who("mate-developer", "developer"), async () => {
    const other = new DatabaseSync(s.path, { readOnly: true });
    during = other.prepare("SELECT status FROM ai_invocations").get().status;
    other.close();
    put(s.root, "app/main.py", "print(2)\n");
    return { sessionId: "sess", usage: null };
  }, s.rev);
  assert.equal(during, "RUNNING");
  const inv = s.ledger.invocation(invocationId);
  assert.equal(inv.status, "COMPLETED");
  assert.notEqual(inv.outputRevision, inv.inputRevision);
  assert.equal(s.ledger.head("run"), inv.outputRevision);
  assert.equal(inv.sessionId, "sess");
  assert.ok(inv.endedAt);
});

await t("a failed call is recorded with its partial changes, and secrets are masked", async () => {
  const s = setup();
  await assert.rejects(s.ledger.invoke(s.who("mate-developer", "developer"), async () => {
    put(s.root, "half.py", "x");
    throw new Error("limit: token=abcdef123456");
  }, s.rev, () => "RATE_LIMITED"), /limit/);
  const [inv] = s.ledger.invocations("run");
  assert.equal(inv.status, "RATE_LIMITED");
  assert.notEqual(inv.outputRevision, inv.inputRevision);
  assert.ok(!inv.error.includes("abcdef123456"));
  assert.throws(() => s.ledger.end(inv.invocationId, { status: "COMPLETED" }), /Invalid invocation transition/);
});

await t("an interrupted invocation becomes UNKNOWN and is not repeated until reconciled", () => {
  const s = setup();
  const id = s.ledger.begin(s.who("mate-developer", "developer"));
  s.ledger.running(id);
  put(s.root, "app/main.py", "written, then the app closed");
  s.store.close();
  const store = new Store(s.path);
  store.recover();
  const ledger = new Ledger(store);
  assert.equal(ledger.invocation(id).status, "UNKNOWN");
  assert.throws(() => ledger.begin({ executionId: "run", agentId: "mate-debugger", role: "developer", provider: "fake", model: "m", inputRevision: s.head }), /reconcile it/);
  assert.deepEqual(ledger.reconcile(id, s.rev()), { changed: true });
  assert.ok(ledger.begin({ executionId: "run", agentId: "mate-developer", role: "developer", provider: "fake", model: "m", inputRevision: ledger.head("run"), attempt: 2 }));
});

await t("if the workspace cannot be read afterwards the outcome is unknown, never completed", async () => {
  const s = setup();
  await assert.rejects(s.ledger.invoke(s.who("mate-developer", "developer"), async () => ({}), () => {
    throw new Error("unreadable");
  }), /unreadable/);
  assert.equal(s.ledger.invocations("run")[0].status, "UNKNOWN");
});

// ---- findings
await t("the same problem is one finding, and nothing non-blocking is lost", () => {
  const s = setup();
  const base = { executionId: "run", source: "review", severity: "low", message: "Line 4 is off", foundAtRevision: s.head, file: "app/main.py" };
  const a = s.findings.report(base);
  const b = s.findings.report({ ...base, source: "test", message: "line 9 is  off", severity: "high" });
  assert.equal(a.id, b.id);
  assert.equal(b.severity, "high");
  assert.equal(b.blocking, true);
  s.findings.report({ ...base, message: "another", severity: "info" });
  assert.equal(s.findings.list("run").length, 2);
  assert.equal(s.findings.history(a.id).length, 2);
});

await t("an agent can only claim a correction; verifying takes the bound test on the current revision", async () => {
  const s = setup();
  const green = { exitCode: 0, timedOut: false, testsRun: 3, passed: 3, failed: 0, errors: 0, skipped: 0, problems: [] };
  const red = { ...green, exitCode: 1, passed: 2, failed: 1 };
  const suite = (suiteId, outcome) => ({ suiteId, level: "UNIT", outcome, mandatory: true, detail: "", identity: `id-${suiteId}`, cases: {}, demonstrated: null });
  const run = (revision, suiteId, ok) => s.ledger.recordTest("run", revision, "unittest", [suiteId], ok ? green : red, suite(suiteId, ok ? "PASSED" : "FAILED"));
  const failed = run(s.head, "x", false);
  const f = s.findings.report({ executionId: "run", source: "test", severity: "medium", message: "bug", foundAtRevision: s.head, testResultId: failed });
  const stale = run(s.head, "x", true);
  s.findings.assign(f.id, "mate-debugger");
  assert.throws(() => s.findings.verify(f.id, { kind: "test", testResultId: stale }), /has not changed/);
  const { invocationId } = await s.call("mate-debugger", "debugger", "print('fixed')\n");
  assert.equal(s.findings.claimCorrected(f.id, invocationId).status, "CORRECTED");
  const head = s.ledger.head("run");
  assert.throws(() => s.findings.verify(f.id, { kind: "test", testResultId: stale }), /current revision/);
  assert.throws(() => s.findings.verify(f.id, { kind: "test", testResultId: "made-up" }), /current revision/);
  const skipped = s.ledger.recordTest("run", head, "unittest", ["x"], { ...green, passed: 0, skipped: 3 }, suite("x", "NOT_RUN"));
  assert.throws(() => s.findings.verify(f.id, { kind: "test", testResultId: skipped }), /did not pass/);
  assert.throws(() => s.findings.verify(f.id, { kind: "test", testResultId: run(head, "other", true) }), /another suite/);
  assert.equal(s.findings.verify(f.id, { kind: "test", testResultId: run(head, "x", true) }).status, "VERIFIED");
  const again = s.findings.report({ executionId: "run", source: "test", severity: "medium", message: "bug", foundAtRevision: head });
  assert.equal(again.status, "DETECTED");
  assert.equal(again.reappearances, 1);
  assert.equal(again.verificationEvidence, null);
  assert.deepEqual(s.findings.history(f.id).map((h) => h.to), ["DETECTED", "INVESTIGATING", "CORRECTED", "VERIFIED", "DETECTED"]);
});

await t("accepting or dismissing takes a person and a reason; wrong transitions throw", () => {
  const s = setup();
  const f = s.findings.report({ executionId: "run", source: "scan", severity: "low", message: "x", foundAtRevision: s.head });
  assert.throws(() => s.findings.dismiss(f.id, "ACCEPTED", { kind: "agent", reason: "trust me" }), /Only a person/);
  assert.throws(() => s.findings.dismiss(f.id, "FALSE_POSITIVE", { kind: "human", reason: " " }), /Only a person/);
  assert.throws(() => s.findings.verify(f.id, { kind: "human", reason: "seen" }));
  assert.equal(s.findings.get(f.id).status, "DETECTED");
  assert.equal(s.findings.dismiss(f.id, "ACCEPTED", { kind: "human", reason: "known" }).status, "ACCEPTED");
  assert.throws(() => s.findings.unresolved(f.id, "no"), /Invalid finding transition/);
  assert.equal(s.findings.report({ executionId: "run", source: "scan", severity: "low", message: "x", foundAtRevision: s.head }).status, "ACCEPTED");
});

// ---- independence and contracts
const approve = { verdicts: [{ criterion: "AC1", met: true, quote: "print", file: "app/main.py" }], findings: [] };

await t("nobody approves their own work", async () => {
  const s = setup();
  const author = await s.call("mate-developer", "developer", "print(2)\n", { sessionId: "s1" });
  assert.throws(() => s.ledger.recordReview(author.invocationId, approve), /reviewer invocation is required/);
  const self = await s.call("mate-developer", "reviewer", null);
  assert.throws(() => s.ledger.recordReview(self.invocationId, approve), /cannot approve it/);
  const sameSession = await s.call("mate-reviewer", "reviewer", null, { sessionId: "s1" });
  assert.throws(() => s.ledger.recordReview(sameSession.invocationId, approve), /cannot approve it/);
  const writer = await s.call("mate-reviewer-2", "reviewer", "print(3)\n");
  assert.throws(() => s.ledger.recordReview(writer.invocationId, approve), /changed while/);
  const clean = await s.call("mate-reviewer", "reviewer", null, { sessionId: "s2" });
  assert.equal(s.ledger.recordReview(clean.invocationId, approve).approved, true);
  assert.equal(s.ledger.recordReview(clean.invocationId, { verdicts: [], findings: [] }).approved, false);
  const qa = await s.call("mate-qa", "qa", null);
  assert.ok(s.ledger.recordQa(qa.invocationId, { cases: [] }));
});

await t("a reply cannot carry identity, hashes, states, times or test results", () => {
  const reply = { summary: "ok", filesChanged: [], claims: [], blockers: [] };
  assert.equal(parseDeclared(JSON.stringify(reply), agentSchema).ok, true);
  for (const key of ["executionId", "invocationId", "revision", "status", "startedAt", "testsPassed", "approved", "__proto__"]) {
    const bad = JSON.stringify(reply).replace("{", `{"${key}":"x",`);
    assert.equal(parseDeclared(bad, agentSchema).ok, false, key);
  }
  assert.equal(parseDeclared({ ...approve, verdicts: [{ ...approve.verdicts[0], status: "COMPLETED" }] }, reviewSchema).ok, false);
  assert.equal(parseDeclared({ verdicts: [], findings: [{ severity: "none", message: "x" }] }, reviewSchema).ok, false);
  assert.equal(parseDeclared("not json", agentSchema).ok, false);
});

await t("the database refuses results for a revision that was never recorded", () => {
  const s = setup();
  assert.throws(() => s.ledger.recordGate("run", "nothing", "G1", true, []), /FOREIGN KEY/);
  assert.ok(s.ledger.recordGate("run", s.head, "G1", true, ["e"]));
});

await t("network isolation is only accepted when it is proven", () => {
  const good = { ran: true, interfaces: ["lo"], loopback: true, hostService: false, external: false };
  assert.equal(isolated(good), true);
  for (const bad of [{ ran: false }, { interfaces: ["lo", "eth0"] }, { loopback: false }, { hostService: true }, { external: true }]) assert.equal(isolated({ ...good, ...bad }), false);
});

rmSync(tmp, { recursive: true, force: true });
assert.ok(!existsSync(tmp));
console.log(`\n${count} foundation tests passed`);
