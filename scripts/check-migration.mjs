// Rehearses the schema migration on a copy of a database. The source is only read.
//   node scripts/check-migration.mjs <path to ai.sqlite> [--keep]
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { SCHEMA_VERSION, Store } from "../src/autonomous/store.ts";

const source = process.argv[2];
if (!source) throw new Error("Usage: node scripts/check-migration.mjs <path to ai.sqlite> [--keep]");
const dir = mkdtempSync(join(tmpdir(), "mate-migration-"));
const copy = join(dir, "ai.sqlite");
const counts = (db) => Object.fromEntries(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'ai_%' ORDER BY name").all()
  .map((t) => [t.name, db.prepare(`SELECT COUNT(*) AS n FROM ${t.name}`).get().n]));
const version = (db) => db.prepare("PRAGMA user_version").get().user_version;

// VACUUM INTO gives a consistent copy, including what is still in the write-ahead log.
const original = new DatabaseSync(source, { readOnly: true });
const before = { version: version(original), rows: counts(original) };
original.exec(`VACUUM INTO '${copy.replaceAll("'", "''")}'`);
original.close();

let ok = false;
try {
  const store = new Store(copy);
  const after = counts(store.db);
  const lost = Object.entries(before.rows).filter(([table, n]) => (after[table] ?? 0) < n);
  const integrity = store.db.prepare("PRAGMA integrity_check").get().integrity_check;
  const broken = store.db.prepare("PRAGMA foreign_key_check").all().length;
  ok = !lost.length && integrity === "ok" && !broken;
  console.log(`version ${before.version} -> ${version(store.db)} (expected ${SCHEMA_VERSION})`);
  console.log(`integrity: ${integrity}; broken references: ${broken}; tables that lost rows: ${lost.map((l) => l[0]).join(", ") || "none"}`);
  for (const [table, n] of Object.entries(before.rows)) console.log(`  ${table}: ${n} -> ${after[table]}`);
  store.close();
} finally {
  if (process.argv.includes("--keep")) console.log(`copy kept in ${dir}`);
  else rmSync(dir, { recursive: true, force: true });
}
console.log(ok ? "OK" : "FAILED");
process.exit(ok ? 0 : 1);
