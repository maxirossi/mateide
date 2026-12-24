import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { Note, NoteInput, NotePatch } from "../shared";

// Local SQLite store for notes. Lives in Electron's userData; never leaves the machine.

let db: DatabaseSync | null = null;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS notes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  repo TEXT NOT NULL,
  text TEXT NOT NULL,
  created_at TEXT NOT NULL,
  source TEXT NOT NULL,
  origin TEXT NOT NULL DEFAULT '',
  section TEXT NOT NULL DEFAULT '',
  branch TEXT NOT NULL DEFAULT '',
  pr TEXT NOT NULL DEFAULT '',
  title TEXT NOT NULL DEFAULT '',
  position INTEGER NOT NULL DEFAULT 0,
  is_private INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_notes_repo ON notes (repo, created_at);
`;

export function openDb(path: string): void {
  mkdirSync(dirname(path), { recursive: true });
  db = new DatabaseSync(path);
  db.exec("PRAGMA journal_mode = WAL;");
  db.exec(SCHEMA);
  migrate(db);
}

/** Older databases lack `title` and `position`. Add them with safe defaults; existing notes keep their text and
 *  get a manual order that matches what they looked like before (newest first). Idempotent. */
function migrate(d: DatabaseSync): void {
  const cols = new Set((d.prepare("PRAGMA table_info(notes)").all() as { name: string }[]).map((c) => c.name));
  if (!cols.has("title")) d.exec("ALTER TABLE notes ADD COLUMN title TEXT NOT NULL DEFAULT ''");
  // Notes written before privacy existed stay normal (0).
  if (!cols.has("is_private")) d.exec("ALTER TABLE notes ADD COLUMN is_private INTEGER NOT NULL DEFAULT 0");
  if (!cols.has("position")) {
    d.exec("ALTER TABLE notes ADD COLUMN position INTEGER NOT NULL DEFAULT 0");
    d.exec("UPDATE notes SET position = -id");
  }
}

function conn(): DatabaseSync {
  if (!db) throw new Error("Database not opened");
  return db;
}

type NoteRow = { id: number; repo: string; text: string; created_at: string; source: string; origin: string; section: string; branch: string; pr: string; title: string; position: number; is_private: number };
/** A private note leaves this process without its text; `noteText` is the single way to read it. */
const toNote = (r: NoteRow): Note => ({ id: r.id, repo: r.repo, text: r.is_private ? "" : r.text, isPrivate: r.is_private === 1, createdAt: r.created_at, source: r.source === "terminal" || r.source === "manual" ? r.source : "pantalla", origin: r.origin, section: r.section, branch: r.branch, pr: r.pr, title: r.title ?? "", position: r.position ?? 0 });
const clip = (v: unknown, n: number) => String(v ?? "").slice(0, n);

export function addNote(repo: string, n: NoteInput): Note {
  const created = new Date().toISOString();
  // A new note goes to the top of the manual order.
  const top = (conn().prepare("SELECT COALESCE(MIN(position), 0) AS p FROM notes WHERE repo = ?").get(repo) as { p: number }).p;
  const source = n.source === "terminal" || n.source === "manual" ? n.source : "pantalla";
  const res = conn()
    .prepare("INSERT INTO notes (repo, text, created_at, source, origin, section, branch, pr, title, position) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
    .run(repo, clip(n.text, 20000), created, source, clip(n.origin, 200), clip(n.section, 60), clip(n.branch, 200), clip(n.pr, 300), clip(n.title, 200).trim(), top - 1);
  return toNote(conn().prepare("SELECT * FROM notes WHERE id = ?").get(Number(res.lastInsertRowid)) as NoteRow);
}

/** Newest first. Every word of `query` must appear in the text or in any piece of context (origin, branch, PR, date…). */
export function listNotes(repo: string, query: string): Note[] {
  const terms = query.toLowerCase().split(/\s+/).filter(Boolean).slice(0, 8);
  const hay = "lower(title || ' ' || (CASE WHEN is_private = 1 THEN '' ELSE text END) || ' ' || origin || ' ' || section || ' ' || branch || ' ' || pr || ' ' || source || ' ' || created_at)";
  const where = terms.map(() => `${hay} LIKE ? ESCAPE '\\'`).join(" AND ");
  const args = terms.map((t) => `%${t.replace(/[\\%_]/g, (c) => `\\${c}`)}%`);
  const rows = conn().prepare(`SELECT * FROM notes WHERE repo = ?${where ? ` AND ${where}` : ""} ORDER BY created_at DESC, id DESC LIMIT 500`).all(repo, ...args) as NoteRow[];
  return rows.map(toNote);
}

/** Edits the title and text only. Branch, PR, origin and date describe the moment of capture and never change. */
export function updateNote(repo: string, id: number, patch: { title: string; text: string }): Note | null {
  const text = clip(patch.text, 20000);
  if (!text.trim()) return null;
  conn().prepare("UPDATE notes SET title = ?, text = ? WHERE repo = ? AND id = ?").run(clip(patch.title, 200).trim(), text, repo, id);
  const row = conn().prepare("SELECT * FROM notes WHERE repo = ? AND id = ?").get(repo, id) as NoteRow | undefined;
  return row ? toNote(row) : null;
}

/** The text of one note; the only path by which a private note's text leaves the store. */
export function noteText(repo: string, id: number): string | null {
  const r = conn().prepare("SELECT text FROM notes WHERE repo = ? AND id = ?").get(repo, id) as { text: string } | undefined;
  return r ? r.text : null;
}

export function setNotePrivate(repo: string, id: number, isPrivate: boolean): Note | null {
  conn().prepare("UPDATE notes SET is_private = ? WHERE repo = ? AND id = ?").run(isPrivate ? 1 : 0, repo, id);
  const row = conn().prepare("SELECT * FROM notes WHERE repo = ? AND id = ?").get(repo, id) as NoteRow | undefined;
  return row ? toNote(row) : null;
}

/** Stores a new manual order: `ids` first, in that order, then any note of the repo not listed (e.g. past the list limit),
 *  keeping its previous relative order. All or nothing. */
export function reorderNotes(repo: string, ids: number[]): boolean {
  const d = conn();
  try {
    d.exec("BEGIN");
    const all = (d.prepare("SELECT id FROM notes WHERE repo = ? ORDER BY position, id").all(repo) as { id: number }[]).map((r) => r.id);
    const known = new Set(all);
    const first = [...new Set(ids)].filter((i) => known.has(i));
    const listed = new Set(first);
    const order = [...first, ...all.filter((i) => !listed.has(i))];
    const upd = d.prepare("UPDATE notes SET position = ? WHERE repo = ? AND id = ?");
    order.forEach((id, i) => upd.run(i, repo, id));
    d.exec("COMMIT");
    return true;
  } catch {
    try { d.exec("ROLLBACK"); } catch { /* already rolled back */ }
    return false;
  }
}

export function deleteNote(repo: string, id: number): void {
  conn().prepare("DELETE FROM notes WHERE repo = ? AND id = ?").run(repo, id);
}

export function closeDb(): void {
  db?.close();
  db = null;
}
