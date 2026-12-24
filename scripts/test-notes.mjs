// Focused tests for Notas: DB migration / persistence / ordering and the pure UI logic.
// Run: node scripts/test-notes.mjs   (Node 24 strips TypeScript types; uses a temp SQLite file, never the real data)
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { addNote, closeDb, deleteNote, listNotes, openDb, reorderNotes, updateNote } from "../src/main/db.ts";
import { dropId, filterBySource, matchesQuery, moveId, noteExcerpt, noteTitle, normalizeCapture, sortNotes } from "../src/renderer/notesLogic.ts";

const dir = mkdtempSync(process.env.NOTES_TEST_DIR ? join(process.env.NOTES_TEST_DIR, "t-") : join(tmpdir(), "mateide-notes-"));
const file = join(dir, "t.sqlite");
let n = 0;
const t = (name, fn) => { fn(); n++; console.log(`ok  ${name}`); };
const manual = (repo) => sortNotes(listNotes(repo, ""), "manual").map((x) => x.id);

// --- legacy database (no title / position columns)
{
  const old = new DatabaseSync(file);
  old.exec(`CREATE TABLE notes (id INTEGER PRIMARY KEY AUTOINCREMENT, repo TEXT NOT NULL, text TEXT NOT NULL, created_at TEXT NOT NULL, source TEXT NOT NULL, origin TEXT NOT NULL DEFAULT '', section TEXT NOT NULL DEFAULT '', branch TEXT NOT NULL DEFAULT '', pr TEXT NOT NULL DEFAULT '');`);
  const ins = old.prepare("INSERT INTO notes (repo,text,created_at,source,origin,section,branch,pr) VALUES (?,?,?,?,?,?,?,?)");
  ins.run("/r", "primera\nlinea dos", "2026-01-01T10:00:00.000Z", "terminal", "bash", "", "main", "");
  ins.run("/r", "segunda", "2026-01-02T10:00:00.000Z", "pantalla", "Git", "git", "dev", "a/b#1");
  ins.run("/r", "tercera", "2026-01-03T10:00:00.000Z", "pantalla", "Notas", "notes", "dev", "");
  old.close();
}
openDb(file);
t("migration keeps text/context and fills defaults", () => {
  const l = listNotes("/r", "");
  assert.equal(l.length, 3);
  const first = l.find((x) => x.text.startsWith("primera"));
  assert.equal(first.text, "primera\nlinea dos");
  assert.equal(first.branch, "main");
  assert.equal(first.title, "");
  assert.equal(first.source, "terminal");
});
t("migrated manual order = newest first (as before)", () => assert.deepEqual(manual("/r"), [3, 2, 1]));
closeDb(); openDb(file);
t("migration is idempotent", () => assert.deepEqual(manual("/r"), [3, 2, 1]));

t("new note goes to the top; manual source and title stored", () => {
  const a = addNote("/r", { text: "nueva", source: "manual", origin: "Notas", section: "notes", branch: "dev", pr: "", title: "  Mi título " });
  assert.equal(a.source, "manual");
  assert.equal(a.title, "Mi título");
  assert.deepEqual(manual("/r"), [a.id, 3, 2, 1]);
  const b = addNote("/r", { text: "x", source: "weird", origin: "", section: "", branch: "", pr: "" });
  assert.equal(b.source, "pantalla");
  deleteNote("/r", b.id);
});
t("update changes title/text only; capture context and date stay", () => {
  const before = listNotes("/r", "").find((x) => x.id === 2);
  const u = updateNote("/r", 2, { title: "T", text: "editada" });
  assert.equal(u.title, "T"); assert.equal(u.text, "editada");
  assert.equal(u.branch, before.branch); assert.equal(u.pr, before.pr); assert.equal(u.createdAt, before.createdAt); assert.equal(u.position, before.position);
});
t("update rejects empty text and unknown/other-repo ids", () => {
  assert.equal(updateNote("/r", 2, { title: "", text: "   " }), null);
  assert.equal(listNotes("/r", "").find((x) => x.id === 2).text, "editada");
  assert.equal(updateNote("/otro", 2, { title: "", text: "hack" }), null);
  assert.equal(listNotes("/r", "").find((x) => x.id === 2).text, "editada");
});
t("search covers title and text", () => {
  assert.equal(listNotes("/r", "mi título").length, 1);
  assert.equal(listNotes("/r", "editada").length, 1);
});
t("reorder persists across reopen; chronological sort does not touch it", () => {
  const ids = manual("/r"); // [4,3,2,1]
  assert.equal(reorderNotes("/r", [1, 2, 3, 4]), true);
  closeDb(); openDb(file);
  assert.deepEqual(manual("/r"), [1, 2, 3, 4]);
  const chrono = sortNotes(listNotes("/r", ""), "new").map((x) => x.id);
  assert.deepEqual(chrono, [4, 3, 2, 1]);
  assert.deepEqual(manual("/r"), [1, 2, 3, 4]); // back to manual: restored
  assert.notDeepEqual(ids, manual("/r"));
});
t("reorder: unlisted notes keep relative order after listed; bad ids ignored; other repo isolated", () => {
  addNote("/otro", { text: "o", source: "manual", origin: "", section: "", branch: "", pr: "" });
  const other = manual("/otro");
  assert.equal(reorderNotes("/r", [3, 999, 3]), true);
  assert.deepEqual(manual("/r"), [3, 1, 2, 4]);
  assert.deepEqual(manual("/otro"), other);
});
t("delete removes only that note (and only in its repo)", () => {
  deleteNote("/otro", 1);
  assert.equal(listNotes("/r", "").length, 4);
  deleteNote("/r", 1);
  assert.deepEqual(manual("/r"), [3, 2, 4]);
});
closeDb();

// --- pure logic
const mk = (o) => ({ id: 1, repo: "/r", text: "", createdAt: "2026-01-01T00:00:00.000Z", source: "pantalla", origin: "", section: "", branch: "", pr: "", title: "", position: 0, ...o });
t("derived title: first useful line, marks stripped, content untouched", () => {
  assert.equal(noteTitle(mk({ text: "\n\n## Hola mundo\nresto" })), "Hola mundo");
  assert.equal(noteTitle(mk({ text: "```\n$ npm run scan\n```" })), "npm run scan");
  assert.equal(noteTitle(mk({ text: "---\n   " })), "Nota sin título");
  assert.equal(noteTitle(mk({ title: " Mío ", text: "x" })), "Mío");
});
t("excerpt skips the derived title line only and keeps indentation", () => {
  assert.equal(noteExcerpt(mk({ text: "Titulo\n  indentado\nfin" })), "  indentado\nfin");
  assert.equal(noteExcerpt(mk({ title: "T", text: "Titulo\nfin" })), "Titulo\nfin");
});
t("move / drop keep a permutation", () => {
  assert.deepEqual(moveId([1, 2, 3], 2, "up"), [2, 1, 3]);
  assert.deepEqual(moveId([1, 2, 3], 1, "up"), [1, 2, 3]);
  assert.deepEqual(moveId([1, 2, 3], 3, "down"), [1, 2, 3]);
  assert.deepEqual(dropId([1, 2, 3, 4], 1, 3), [2, 3, 1, 4]);
  assert.deepEqual(dropId([1, 2, 3, 4], 4, 2), [1, 4, 2, 3]);
});
t("sort, filter and search", () => {
  const l = [mk({ id: 1, position: 2, createdAt: "2026-01-01T00:00:00.000Z" }), mk({ id: 2, position: 0, createdAt: "2026-01-03T00:00:00.000Z", source: "terminal", branch: "feat/x", pr: "a/b#9" }), mk({ id: 3, position: 1, createdAt: "2026-01-02T00:00:00.000Z", source: "manual" })];
  assert.deepEqual(sortNotes(l, "manual").map((x) => x.id), [2, 3, 1]);
  assert.deepEqual(sortNotes(l, "new").map((x) => x.id), [2, 3, 1]);
  assert.deepEqual(sortNotes(l, "old").map((x) => x.id), [1, 3, 2]);
  assert.deepEqual(filterBySource(l, "manual").map((x) => x.id), [3]);
  assert.equal(matchesQuery(l[1], "feat/x a/b#9"), true);
  assert.equal(matchesQuery(l[1], "nada"), false);
});
t("capture normalisation keeps indentation of the first line", () => {
  assert.equal(normalizeCapture("\n\n    indent\r\n  x  \n\n"), "    indent\n  x");
});
rmSync(dir, { recursive: true, force: true });
console.log(`\n${n} groups passed`);
