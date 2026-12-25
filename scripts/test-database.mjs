// Focused tests for Base de datos (static schema reconstruction). Run: node scripts/test-database.mjs
// Temp repos only; electron is stubbed; nothing is executed from the fixtures and no database is contacted.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { build } from "esbuild";

const tmp = mkdtempSync(join(tmpdir(), "mateide-db-"));
const cache = join(process.cwd(), "node_modules", ".cache", "mateide-db-test");
mkdirSync(cache, { recursive: true });
const stub = join(cache, "electron-stub.mjs");
writeFileSync(stub, `export const app = { getPath: () => ${JSON.stringify(join(tmp, "userData"))} }; export const dialog = {}; export const BrowserWindow = { getFocusedWindow: () => null, getAllWindows: () => [] };`);
const bundle = async (entry, name) => { const outfile = join(cache, name); await build({ entryPoints: [entry], bundle: true, platform: "node", format: "esm", outfile, packages: "external", alias: { electron: stub }, logLevel: "silent" }); return outfile; };
const D = (f) => join(process.cwd(), "src/main/database", f);
writeFileSync(join(cache, "lib.ts"), ["analyzeDb", "storeDb", "queries", "schemaLogic", "exportDb", "managerDb"].map((f) => `export * from ${JSON.stringify(D(f + ".ts"))};`).join("\n"));
const L = await import(pathToFileURL(await bundle(join(cache, "lib.ts"), "lib.mjs")).href);
const workerPath = await bundle(D("dbWorker.ts"), "dbworker.mjs");

let n = 0;
const t = async (name, fn) => { await fn(); n++; console.log(`ok  ${name}`); };
const git = (cwd, ...a) => execFileSync("git", a, { cwd, stdio: "ignore" });
const mk = (files, { init = true } = {}) => {
  const root = realpathSync(mkdtempSync(join(tmp, "repo-")));
  for (const [p, c] of Object.entries(files)) { mkdirSync(dirname(join(root, p)), { recursive: true }); writeFileSync(join(root, p), c); }
  if (init) { git(root, "init", "-q"); git(root, "-c", "user.email=a@b.c", "-c", "user.name=t", "add", "-A"); git(root, "-c", "user.email=a@b.c", "-c", "user.name=t", "commit", "-qm", "init"); }
  return root;
};
const run = (root, req = {}) => L.analyzeDb(root, { scope: [], ...req }, () => {});
const M = "db/migration";
const chainOf = (s, i = 0) => s.chains.filter((c) => c.source !== "orm")[i];
const tbl = (c, name) => c.tables.find((x) => x.name === name);
const col = (tb, name) => tb.columns.find((x) => x.name === name);
const pkg = JSON.stringify({ name: "x", dependencies: { pg: "8" } });

await t("create users/orders, add nullable notes, rename and drop: final schema right, history kept", async () => {
  const root = mk({
    "package.json": pkg,
    [`${M}/V1__init.sql`]: `CREATE TABLE users (id BIGSERIAL PRIMARY KEY, email VARCHAR(100) NOT NULL UNIQUE, legacy TEXT);\nCREATE TABLE orders (id BIGSERIAL PRIMARY KEY, user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE, total NUMERIC(10,2) NOT NULL DEFAULT 0);\nCREATE INDEX idx_orders_user ON orders(user_id);\n`,
    [`${M}/V2__notes.sql`]: `ALTER TABLE orders ADD COLUMN notes TEXT NULL;\nALTER TABLE users DROP COLUMN legacy;\n`,
    [`${M}/V3__rename.sql`]: `ALTER TABLE orders RENAME COLUMN total TO amount;\nALTER TABLE users RENAME TO customers;\nCREATE TABLE tmp_stuff (id INT);\n`,
    [`${M}/V4__drop.sql`]: `DROP TABLE tmp_stuff;\n`,
  });
  const c = chainOf(run(root));
  assert.equal(c.status, "interpreted");
  assert.equal(c.dialect.value, "postgresql");
  assert.deepEqual(c.tables.map((x) => x.name).sort(), ["customers", "orders"]);
  assert.ok(!tbl(c, "tmp_stuff"), "dropped table excluded");
  assert.equal(c.dropped.length, 1);
  const o = tbl(c, "orders");
  assert.equal(col(o, "notes").nullable, "yes");
  assert.ok(col(o, "amount") && !col(o, "total"), "column renamed");
  assert.ok(!col(tbl(c, "customers"), "legacy"));
  const fk = o.constraints.find((k) => k.kind === "fk");
  assert.equal(fk.ref.table, "customers", "the FK follows the table rename (identity kept)");
  assert.equal(fk.onDelete, "CASCADE");
  const amount = col(o, "amount");
  assert.ok(o.history.some((h) => h.objectId === amount.id && h.op === "rename"), "column history keeps the rename");
  assert.ok(o.history.some((h) => h.op === "create" && h.description.includes("notes")));
  assert.ok(tbl(c, "customers").history.some((h) => h.description.includes("legacy") && h.op === "drop"), "history of the dropped column stays");
  assert.equal(col(o, "notes").createdBy.step, "V2");
  assert.equal(col(o, "notes").createdBy.startLine, 1);
});

await t("only the forward direction counts (goose markers and .down.sql)", async () => {
  const root = mk({
    "migrations/001_a.sql": `-- +goose Up\nCREATE TABLE a (id INT PRIMARY KEY);\n-- +goose Down\nDROP TABLE a;\n`,
    "migrations/002_b.sql": `-- +goose Up\nCREATE TABLE b (id INT PRIMARY KEY);\n-- +goose Down\nDROP TABLE b;\n`,
    "mg/1_x.up.sql": `CREATE TABLE x (id INT);\n`, "mg/1_x.down.sql": `DROP TABLE x;\n`,
  });
  const s = run(root);
  const goose = s.chains.find((c) => c.label === "migrations");
  assert.deepEqual(goose.tables.map((x) => x.name), ["a", "b"]);
  assert.equal(goose.dropped.length, 0);
  const gm = s.chains.find((c) => c.label === "mg");
  assert.deepEqual(gm.tables.map((x) => x.name), ["x"]);
  assert.ok(gm.files.some((f) => f.status === "down-only"));
});

await t("explicit FK vs a user_id column without constraint", async () => {
  const root = mk({ [`${M}/V1__a.sql`]: `CREATE TABLE users (id INT PRIMARY KEY);\nCREATE TABLE a (id INT PRIMARY KEY, user_id INT NOT NULL REFERENCES users(id));\nCREATE TABLE b (id INT PRIMARY KEY, user_id INT NOT NULL);\n` });
  const c = chainOf(run(root));
  assert.equal(tbl(c, "a").constraints.filter((k) => k.kind === "fk").length, 1);
  assert.equal(tbl(c, "b").constraints.filter((k) => k.kind === "fk").length, 0);
  const a = L.runQuery(run(root), c.id, { op: "fk-in", table: "users" });
  assert.equal(a.lines.length, 1);
  assert.ok(/a\(user_id\)/.test(a.lines[0].text));
});

await t("composite FK, two FKs to one table, self reference stay separate relations", async () => {
  const root = mk({ [`${M}/V1__a.sql`]: `CREATE TABLE tenant_user (tenant VARCHAR(5), uid INT, PRIMARY KEY (tenant, uid));\nCREATE TABLE node (id INT PRIMARY KEY, parent_id INT REFERENCES node(id), tenant VARCHAR(5), uid INT, owner_a INT, owner_b INT, CONSTRAINT fk_tu FOREIGN KEY (tenant, uid) REFERENCES tenant_user (tenant, uid));\nCREATE TABLE person (id INT PRIMARY KEY);\nALTER TABLE node ADD CONSTRAINT fk_a FOREIGN KEY (owner_a) REFERENCES person(id);\nALTER TABLE node ADD CONSTRAINT fk_b FOREIGN KEY (owner_b) REFERENCES person(id);\n` });
  const c = chainOf(run(root));
  const node = tbl(c, "node");
  const fks = node.constraints.filter((k) => k.kind === "fk");
  assert.equal(fks.length, 4);
  const comp = fks.find((k) => k.name === "fk_tu");
  assert.equal(comp.columns.length, 2, "composite FK is one relation with ordered pairs");
  assert.deepEqual(comp.ref.columnNames, ["tenant", "uid"]);
  assert.equal(fks.filter((k) => k.ref.table === "person").length, 2, "two FKs to the same table are not collapsed");
  assert.ok(fks.some((k) => k.ref.tableId === node.id), "self reference");
});

await t("composite PK/UNIQUE and partial unique index: no individual uniqueness, no unjustified cardinality", async () => {
  const root = mk({ [`${M}/V1__a.sql`]: `CREATE TABLE p (id INT PRIMARY KEY);\nCREATE TABLE t (a INT NOT NULL, b INT NOT NULL, p_id INT REFERENCES p(id), q_id INT NOT NULL REFERENCES p(id), UNIQUE (a, b));\nCREATE UNIQUE INDEX uq_partial ON t (p_id) WHERE a > 0;\nCREATE UNIQUE INDEX uq_q ON t (q_id);\n` });
  const c = chainOf(run(root));
  const tt = tbl(c, "t");
  assert.equal(L.isUniqueAlone(tt, col(tt, "a")), false, "composite unique does not make a alone unique");
  assert.equal(L.inCompositeUnique(tt, col(tt, "a")), true);
  const fkP = tt.constraints.find((k) => k.kind === "fk" && k.columns[0] === col(tt, "p_id").id);
  const fkQ = tt.constraints.find((k) => k.kind === "fk" && k.columns[0] === col(tt, "q_id").id);
  assert.deepEqual([L.cardinality(tt, fkP).parent, L.cardinality(tt, fkP).child], ["|o", "o{"], "partial index does not give 1:1; nullable FK is optional");
  assert.deepEqual([L.cardinality(tt, fkQ).parent, L.cardinality(tt, fkQ).child], ["||", "o|"]);
  assert.equal(tt.indexes.find((i) => i.name === "uq_partial").where, "a > 0");
});

await t("no baseline, dynamic block and unsupported change: partial, and queries keep the uncertainty", async () => {
  const root = mk({
    [`${M}/V5__late.sql`]: `ALTER TABLE ghosts ADD COLUMN boo TEXT;\nCREATE TABLE known (id INT PRIMARY KEY);\n`,
    [`${M}/V6__dyn.sql`]: `DO $$ BEGIN EXECUTE 'ALTER TABLE ' || quote_ident('known') || ' ADD COLUMN z INT'; END $$;\n`,
    [`${M}/V7__odd.sql`]: `ALTER TABLE known SET SCHEMA other;\n`,
  });
  const s = run(root);
  const c = chainOf(s);
  assert.equal(c.status, "partial");
  assert.equal(c.baseline, "unknown");
  assert.equal(tbl(c, "ghosts").knownCreation, false);
  assert.ok(c.blockers.length >= 2);
  assert.ok(tbl(c, "known").uncertain.length > 0);
  const a = L.runQuery(s, c.id, { op: "indexes", table: "known" });
  assert.match(a.lines[0].text, /No se encontraron .* en las fuentes interpretadas/, "never 'none' on an incomplete chain");
  assert.ok(!/: ninguno\./.test(a.lines[0].text));
  assert.ok(a.limits.some((l) => /parcial/.test(l)));
});

await t("duplicate version: no single final schema is asserted", async () => {
  const root = mk({ [`${M}/V1__a.sql`]: `CREATE TABLE a (id INT);\n`, [`${M}/V2__b.sql`]: `CREATE TABLE b (id INT);\n`, [`${M}/V2__c.sql`]: `CREATE TABLE c (id INT);\n`, [`${M}/V3__d.sql`]: `CREATE TABLE d (id INT);\n` });
  const c = chainOf(run(root));
  assert.equal(c.ordering, "undefined");
  assert.equal(c.status, "partial");
  assert.ok(c.conflicts.some((x) => /duplicada/.test(x)));
  assert.deepEqual(c.tables.map((x) => x.name), ["a"], "stops before the ambiguous version instead of inventing an order");
  assert.ok(c.files.filter((f) => f.status === "partial").length >= 3);
});

await t("ORM schema stays a separate source and shows discrepancies", async () => {
  const root = mk({
    "prisma/schema.prisma": `datasource db {\n  provider = "postgresql"\n  url = env("DATABASE_URL")\n}\nmodel User {\n  id Int @id @default(autoincrement())\n  email String @unique\n  nickname String?\n  posts Post[]\n}\nmodel Post {\n  id Int @id\n  userId Int\n  user User @relation(fields: [userId], references: [id], onDelete: Cascade)\n  @@map("posts")\n}\nmodel OnlyOrm {\n  id Int @id\n}\n`,
    "prisma/migrations/20240101000000_init/migration.sql": `CREATE TABLE "User" ("id" SERIAL PRIMARY KEY, "email" TEXT NOT NULL);\nCREATE TABLE "posts" ("id" INTEGER PRIMARY KEY, "userId" INTEGER NOT NULL, "extra" TEXT);\n`,
    "prisma/migrations/migration_lock.toml": `provider = "postgresql"\n`,
  });
  const s = run(root);
  const orm = s.chains.find((c) => c.source === "orm");
  const mig = s.chains.find((c) => c.source === "migrations");
  assert.ok(orm && mig && orm.id !== mig.id);
  assert.ok(!mig.tables.some((x) => x.name === "OnlyOrm"), "the ORM is not used to complete the history");
  const kinds = s.discrepancies.map((d) => `${d.kind}:${d.object}`);
  assert.ok(kinds.includes("table-only-in-orm:OnlyOrm"), kinds.join());
  assert.ok(kinds.includes("column-only-in-orm:User.nickname"));
  assert.ok(kinds.includes("column-only-in-migrations:posts.extra"));
  assert.equal(orm.tables.find((x) => x.name === "posts").constraints.filter((k) => k.kind === "fk").length, 1);
});

await t("different databases with homonymous tables are never mixed", async () => {
  const root = mk({ "svc-a/db/migration/V1__a.sql": `CREATE TABLE accounts (id INT PRIMARY KEY, a_only INT);\n`, "svc-b/db/migration/V1__a.sql": `CREATE TABLE accounts (id INT PRIMARY KEY, b_only INT);\nCREATE TABLE refs (id INT, account_id INT REFERENCES accounts(id));\n`, "svc-a/package.json": JSON.stringify({ dependencies: { pg: "1" } }), "svc-b/package.json": JSON.stringify({ dependencies: { mysql2: "1" } }) });
  const s = run(root);
  assert.equal(s.chains.length, 2);
  const [a, b] = s.chains;
  assert.deepEqual([a.dialect.value, b.dialect.value].sort(), ["mysql", "postgresql"]);
  assert.ok(!col(tbl(a, "accounts"), "b_only") && !col(tbl(b, "accounts"), "a_only"));
  assert.ok(a.tables.every((x) => x.constraints.every((k) => !k.ref || a.tables.some((y) => y.id === k.ref.tableId))), "no cross-chain relation");
  assert.notEqual(tbl(a, "accounts").id, tbl(b, "accounts").id);
});

await t("questions: incoming FKs, nullable columns, indexes with valid evidence", async () => {
  const root = mk({ [`${M}/V1__a.sql`]: `CREATE TABLE users (id INT PRIMARY KEY);\nCREATE TABLE orders (id INT PRIMARY KEY, user_id INT NOT NULL REFERENCES users(id), note TEXT, coupon VARCHAR(10) NULL);\nCREATE INDEX idx_orders_user ON orders (user_id);\n` });
  const s = run(root);
  const c = chainOf(s);
  const fin = L.runQuery(s, c.id, { op: "fk-in", table: "users" });
  const nul = L.runQuery(s, c.id, { op: "nullable", table: "orders" });
  const idx = L.runQuery(s, c.id, { op: "indexes", table: "orders" });
  assert.equal(fin.lines.length, 1);
  assert.deepEqual(nul.lines.map((l) => l.text.split(" ")[0]).sort(), ["coupon", "note"]);
  assert.equal(idx.lines.length, 1);
  for (const l of [...fin.lines, ...nul.lines, ...idx.lines]) {
    const m = s.manifest.find((x) => x.relativePath === l.ref.file);
    assert.ok(m && m.hash === l.ref.fileHash && l.ref.startLine >= 1 && l.ref.endLine <= m.lines + 1, "evidence points into an analysed file");
  }
  assert.ok(fin.limits.some((x) => /no incluye datos|No incluye datos/.test(x)));
  assert.equal(L.runQuery(s, c.id, { op: "describe", table: "nope" }).ok, false);
  assert.equal(L.runQuery(s, c.id, { op: "where-added", table: "orders", column: "coupon" }).lines[0].ref.step, "V1");
});

await t("analysis never executes files nor writes in the repo", async () => {
  const marker = join(tmp, "EXECUTED.txt");
  const root = mk({ [`${M}/V1__a.sql`]: `CREATE TABLE a (id INT);\n`, "migrations/20240101_x.js": `require("fs").writeFileSync(${JSON.stringify(marker)}, "ran");\nexports.up = (k) => k.schema.createTable("zzz");\n`, "package.json": JSON.stringify({ dependencies: { knex: "3" } }) });
  const before = readdirSync(root).sort().join();
  const s = run(root);
  assert.ok(!existsSync(marker), "migration JS was not run");
  assert.equal(readdirSync(root).sort().join(), before);
  assert.equal(execFileSync("git", ["status", "--porcelain"], { cwd: root, encoding: "utf8" }).trim(), "");
  assert.ok(s.detected.some((d) => /Knex/.test(d.framework) && d.supported === false), "detected is not supported");
  assert.ok(!s.chains.some((c) => c.tables.some((x) => x.name === "zzz")));
});

await t("export: valid Mermaid ER and JSON; unknown cardinality is not invented; hostile names are inert", async () => {
  const root = mk({ [`${M}/V1__a.sql`]: `CREATE TABLE "we ird""<b>x" (id INT PRIMARY KEY);\nCREATE TABLE child (id INT PRIMARY KEY, w INT NOT NULL REFERENCES "we ird""<b>x"(id), maybe INT REFERENCES child(id));\nCREATE TABLE dyn (id INT PRIMARY KEY, c INT REFERENCES gone_table(id));\n` });
  const s = run(root);
  const c = chainOf(s);
  const m = L.toMermaidEr(s, c);
  assert.deepEqual(L.mermaidErProblems(m), []);
  assert.ok(!/<b>/.test(m));
  assert.match(m, /\|\|--o\{/);
  assert.match(m, /FK sin destino interpretado/);
  assert.equal(L.toMermaidEr(s, c), m, "deterministic");
  const j = L.toJson(s, null);
  JSON.parse(j);
  assert.ok(!j.includes(root), "no absolute paths");
});

await t("save, reload, uncommitted change and new file make it stale; presentation is separate", async () => {
  const root = mk({ [`${M}/V1__a.sql`]: `CREATE TABLE a (id INT PRIMARY KEY);\n` });
  const base = join(tmp, "store");
  const s = run(root);
  L.saveDb(root, s, base);
  const back = L.loadDb(root, base);
  assert.equal(back.chains[0].tables.length, 1);
  assert.equal(L.stalenessDb(root, back).stale, false);
  appendFileSync(join(root, `${M}/V1__a.sql`), "CREATE TABLE z (id INT);\n");
  let st = L.stalenessDb(root, back);
  assert.ok(st.stale && st.modified.length === 1);
  writeFileSync(join(root, `${M}/V2__n.sql`), "ALTER TABLE a ADD COLUMN x INT;\n");
  st = L.stalenessDb(root, back);
  assert.ok(st.added.some((x) => x.endsWith("V2__n.sql")));
  assert.ok(L.savePresentationDb(root, { positions: { t1: { x: 1, y: 2 } }, expanded: [], viewport: null, chainId: back.chains[0].id, showSuggested: false }, base));
  assert.equal(L.loadDb(root, base).chains[0].tables.length, 1, "layout does not touch the facts");
  const open = L.openDbRef(root, back, back.chains[0].tables[0].createdBy);
  assert.equal(open.ok, true);
  assert.equal(open.changed, true, "the referenced file changed since the analysis");
});

await t("cancel and repo switch: no crossed results", async () => {
  const big = {};
  for (let i = 1; i <= 400; i++) big[`${M}/V${i}__t.sql`] = `CREATE TABLE t${i} (id INT PRIMARY KEY, v TEXT);\nCREATE INDEX i${i} ON t${i}(v);\n`;
  const A = mk(big), B = mk({ [`${M}/V1__a.sql`]: `CREATE TABLE only_b (id INT);\n` });
  const events = [];
  const sender = { isDestroyed: () => false, send: (_c, ev) => events.push(ev) };
  const base = join(tmp, "store2");
  const ra = L.startDbAnalysis(sender, A, { scope: [] }, workerPath, base);
  assert.ok(L.startDbAnalysis(sender, A, { scope: [] }, workerPath, base).error);
  const rb = L.startDbAnalysis(sender, B, { scope: [] }, workerPath, base);
  await new Promise((r) => setTimeout(r, 2500));
  assert.ok(!events.some((e) => e.jobId === ra.jobId && e.kind === "done"));
  assert.ok(events.some((e) => e.jobId === ra.jobId && e.kind === "cancelled"));
  assert.ok(events.some((e) => e.jobId === rb.jobId && e.kind === "done" && e.repoRoot === B));
  assert.equal(L.loadDb(A, base), null);
  assert.equal(L.loadDb(B, base).chains[0].tables[0].name, "only_b");
  const rc = L.startDbAnalysis(sender, B, { scope: [] }, workerPath, base);
  L.cancelDb(rc.jobId);
  await new Promise((r) => setTimeout(r, 300));
  assert.ok(events.some((e) => e.jobId === rc.jobId && e.kind === "cancelled"));
  assert.ok(!events.some((e) => e.jobId === rc.jobId && e.kind === "done"));
});

const alembic = (rev, down, body, head = "") => `"""m"""\nfrom typing import Sequence, Union\nfrom alembic import op\nimport sqlalchemy as sa\nfrom sqlalchemy.dialects import postgresql\n\nrevision: str = "${rev}"\ndown_revision: Union[str, None] = ${down}\n${head}\ndef upgrade() -> None:\n${body.split("\n").map((l) => "    " + l).join("\n")}\n\ndef downgrade() -> None:\n    op.drop_table("users")\n`;

await t("alembic: revision order, columns, keys, indexes, SQL, loops, guards and batch mode; downgrade is ignored", async () => {
  const root = mk({
    "api/requirements.txt": "alembic\npsycopg2-binary==2.9\n",
    "api/alembic/versions/zz_first.py": alembic("a1", "None", `op.create_table(
    "users",
    sa.Column("id", sa.Integer(), primary_key=True),
    sa.Column("email", sa.String(120), nullable=False, unique=True),
    sa.Column("legacy", sa.Text),
    sa.Column("created_at", sa.DateTime(timezone=True), server_default=sa.func.now()),
)
op.create_table("orders", sa.Column("id", sa.Integer, primary_key=True),
    sa.Column("user_id", sa.Integer, sa.ForeignKey("users.id", ondelete="CASCADE"), nullable=False, index=True),
    sa.Column("total", sa.Numeric(10, 2), server_default="0"))`),
    "api/alembic/versions/aa_second.py": alembic("b2", '"a1"', `op.add_column("orders", sa.Column("meta", postgresql.JSONB(), server_default=sa.text("'{}'::jsonb")))
op.alter_column("orders", "total", new_column_name="amount", nullable=False)
op.drop_column("users", "legacy")
op.execute("ALTER TABLE users ADD COLUMN nickname text")
op.execute(f"UPDATE users SET nickname = {_DEFAULT}")
for table in ("users", "orders"):
    op.add_column(table, sa.Column("note", sa.Text))
    op.create_unique_constraint(f"uq_{table}_note", table, ["note"])
cols = {c["name"] for c in sa.inspect(op.get_bind()).get_columns("orders")}
if "status" not in cols:
    op.add_column("orders", sa.Column("status", sa.String(8), nullable=False))
with op.batch_alter_table("users") as batch_op:
    batch_op.create_index("ix_users_nickname", ["nickname"])
_extra("orders")
bind = op.get_bind()
for row in bind.execute(sa.text("SELECT id FROM users")).fetchall():
    bind.execute(sa.text("UPDATE users SET email = email"))`, `_DEFAULT = "'x'"\n\ndef _extra(name):\n    op.add_column(name, sa.Column("extra", sa.Boolean, nullable=False))\n`),
  });
  const s = run(root);
  const c = chainOf(s);
  assert.equal(c.framework, "Alembic");
  assert.equal(c.ordering, "revision-graph");
  assert.equal(c.dialect.value, "postgresql");
  assert.deepEqual(c.blockers.map((b) => b.message), []);
  assert.deepEqual(c.conflicts, []);
  assert.equal(c.status, "interpreted");
  assert.ok(!s.detected.some((d) => !d.supported));
  const users = tbl(c, "users"), orders = tbl(c, "orders");
  assert.deepEqual(users.columns.map((x) => x.name), ["id", "email", "created_at", "nickname", "note"]);
  assert.deepEqual(orders.columns.map((x) => x.name), ["id", "user_id", "amount", "meta", "note", "status", "extra"]);
  assert.equal(col(users, "email").type, "VARCHAR(120)");
  assert.equal(col(users, "created_at").type, "TIMESTAMPTZ");
  assert.equal(col(users, "created_at").default.expr, "now()");
  assert.equal(col(orders, "meta").default.expr, "'{}'::jsonb");
  assert.equal(col(orders, "amount").nullable, "no");
  assert.equal(orders.constraints.find((k) => k.kind === "fk").ref.table, "users");
  assert.ok(orders.indexes.some((i) => i.name === "ix_orders_user_id"));
  assert.ok(users.indexes.some((i) => i.name === "ix_users_nickname"));
  assert.ok(users.constraints.some((k) => k.name === "uq_users_note"));
  assert.equal(col(orders, "meta").createdBy.file, "api/alembic/versions/aa_second.py");
  assert.ok(c.warnings.some((w) => /1 cambio/.test(w)));
});

await t("alembic: what cannot be read makes the chain partial and nothing is executed", async () => {
  const marker = join(tmp, "python-ran");
  const root = mk({
    "migrations/versions/1.py": alembic("1", "None", `open(${JSON.stringify(marker)}, "w")\nop.create_table("a", sa.Column("id", sa.Integer, primary_key=True))`),
    "migrations/versions/2.py": alembic("2", '"1"', `for name in build_names():\n    op.add_column("a", sa.Column(name, sa.Integer))`),
    "migrations/versions/5_client_credentials.py": alembic("5", '"4"', `rows = OrderedDict()\nop.add_column("b", sa.Column("client_secret", sa.Text))`, "from collections import OrderedDict\n"),
    "migrations/versions/4.py": alembic("4", '"3"', `op.create_table("b", sa.Column("id", sa.Integer))`),
  });
  const c = chainOf(run(root));
  assert.equal(c.status, "partial");
  assert.equal(c.baseline, "unknown");
  assert.equal(c.blockers.length, 1);
  assert.ok(col(tbl(c, "b"), "client_secret"), "a migration named after credentials is still read");
  assert.ok(tbl(c, "a").uncertain.length > 0);
  assert.ok(c.warnings.some((w) => w.includes("3")));
  assert.ok(!existsSync(marker));
});

console.log(`\n${n} tests passed`);
rmSync(tmp, { recursive: true, force: true });
process.exit(0);
