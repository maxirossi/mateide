import { createHash } from "node:crypto";
import { closeSync, copyFileSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, statSync, unlinkSync, writeSync } from "node:fs";
import { join } from "node:path";
import { applyOp } from "../decisions/ops";
import { MIGRATIONS, parseFile, type Migration } from "../decisions/schema";
import { SCHEMA_VERSION, type DecisionsChange, type Op, type OpResult, type RepoView, type StoreFile } from "../decisions/types";
import { t as tr } from "../i18n/index.ts";

// Persistence of the Decision Center's PERSONAL state (FL-07), in the main process, in Mate's own folder (userData/decisions), never in
// the observed repository and never in the notes database. One JSON file per project (isolation), `schemaVersion`d, written atomically
// (temp file + fsync + rename), with a rolling `.bak`, validated on read, and with a revision per file that lets windows resync.
//
// Windows: every window talks to this one object (the main process is single-threaded), so each operation is a synchronous
// read-modify-write: two windows cannot interleave. A second Mate PROCESS is covered by re-reading the file when its size or mtime
// changed (a narrow race remains between that check and the rename; documented).
//
// The class depends on the small `DecisionRepository` interface only through `apply`/`view`, so a different persistence (SQLite) can
// replace it later without touching the model, the operations or the UI.

export interface DecisionRepository {
  view(root: string): RepoView;
  apply(root: string, op: Op): { result: OpResult; change: DecisionsChange | null };
}

export interface Fs {
  read(path: string): string | null;
  /** Atomic replace: writes `text` so that the path holds either the old or the new content. Throws on failure. */
  writeAtomic(path: string, text: string): void;
  stat(path: string): { size: number; mtimeMs: number } | null;
  rename(from: string, to: string): void;
  copy(from: string, to: string): void;
  mkdir(dir: string): void;
  remove(path: string): void;
}

export const realFs: Fs = {
  read: (p) => { try { return readFileSync(p, "utf8"); } catch { return null; } },
  writeAtomic(path, text) {
    const tmp = `${path}.${process.pid}.tmp`;
    const fd = openSync(tmp, "w", 0o600);
    try { writeSync(fd, text); fsyncSync(fd); } finally { closeSync(fd); }
    try { renameSync(tmp, path); } catch (e) { try { unlinkSync(tmp); } catch { /* nothing to clean */ } throw e; }
  },
  stat: (p) => { try { const s = statSync(p); return { size: s.size, mtimeMs: s.mtimeMs }; } catch { return null; } },
  rename: (a, b) => renameSync(a, b),
  copy: (a, b) => copyFileSync(a, b),
  mkdir: (d) => { mkdirSync(d, { recursive: true, mode: 0o700 }); },
  remove: (p) => { try { unlinkSync(p); } catch { /* already gone */ } },
};

interface Entry { file: StoreFile; readOnly: boolean; problem: string | null; sig: string; bakAt: number }
const BAK_EVERY_MS = 30_000;
const MAX_CACHED = 24;

export const projectKey = (root: string): string => createHash("sha1").update(root).digest("hex").slice(0, 20);

export class DecisionStore implements DecisionRepository {
  private cache = new Map<string, Entry>();
  stats = { reads: 0, writes: 0, noops: 0, failures: 0 };

  constructor(private dir: string, private fsx: Fs = realFs, private now: () => number = Date.now, private migrations: Record<number, Migration> = MIGRATIONS, private version = SCHEMA_VERSION) {}

  private path(root: string): string { return join(this.dir, `${projectKey(root)}.json`); }
  private sigOf(path: string): string { const s = this.fsx.stat(path); return s ? `${s.size}:${s.mtimeMs}` : "absent"; }

  private empty(root: string): StoreFile { return { schemaVersion: this.version, repoRoot: root, rev: 0, updatedAt: 0, records: [] }; }

  private load(root: string): Entry {
    const path = this.path(root);
    const sig = this.sigOf(path);
    const hit = this.cache.get(root);
    if (hit && hit.sig === sig) { this.cache.delete(root); this.cache.set(root, hit); return hit; }
    this.stats.reads++;
    let entry: Entry = { file: this.empty(root), readOnly: false, problem: null, sig, bakAt: hit?.bakAt ?? 0 };
    const text = sig === "absent" ? null : this.fsx.read(path);
    if (text !== null) {
      let parsed = parseFile(text, root, this.migrations, this.version);
      let note: string | null = null;
      if (parsed.kind === "invalid") {
        const reason = parsed.reason;
        // Never overwrite what cannot be read: set it aside, and try the rolling backup before starting empty.
        try { this.fsx.rename(path, `${path}.corrupt-${this.now()}`); } catch { /* keep going */ }
        const bak = this.fsx.read(`${path}.bak`);
        const fromBak = bak !== null ? parseFile(bak, root, this.migrations, this.version) : null;
        if (fromBak && fromBak.kind !== "invalid") { parsed = fromBak; note = tr("El archivo de decisiones estaba dañado ({reason}); se recuperó la copia anterior y el original quedó aparte.", { reason }); }
        else { entry.problem = tr("El archivo de decisiones no se pudo leer ({reason}); quedó aparte y se empezó vacío.", { reason }); parsed = { kind: "ok", file: this.empty(root), migrated: false }; }
      }
      if (parsed.kind === "future") { entry = { ...entry, file: parsed.file, readOnly: true, problem: tr("Estos datos los escribió una versión más nueva de Mate (esquema {version}). Se muestran, pero no se modifican.", { version: parsed.version }) }; }
      else if (parsed.kind === "ok") {
        entry.file = parsed.file;
        if (note) entry.problem = note;
        if (parsed.migrated) {
          try { this.fsx.copy(path, `${path}.pre-migration`); this.fsx.writeAtomic(path, JSON.stringify(parsed.file)); } catch { /* the in-memory migrated copy is still correct */ }
        }
      }
    }
    entry.sig = this.sigOf(path);
    this.cache.delete(root); this.cache.set(root, entry);
    if (this.cache.size > MAX_CACHED) this.cache.delete(this.cache.keys().next().value!);
    return entry;
  }

  view(root: string): RepoView {
    const e = this.load(root);
    return { root, rev: e.file.rev, records: e.file.records, readOnly: e.readOnly, problem: e.problem };
  }

  apply(root: string, op: Op): { result: OpResult; change: DecisionsChange | null } {
    const e = this.load(root);
    if (e.readOnly) return { result: { ok: false, code: "readonly", message: e.problem ?? tr("Datos de una versión más nueva.") }, change: null };
    const applied = applyOp(e.file, op, this.now());
    if (!applied.result.ok) { this.stats.failures++; return { result: applied.result, change: null }; }
    if (!applied.result.changed) { this.stats.noops++; return { result: applied.result, change: null }; } // nothing to write
    const path = this.path(root);
    try {
      this.fsx.mkdir(this.dir);
      const t = this.now();
      if (this.fsx.stat(path) && t - e.bakAt >= BAK_EVERY_MS) { this.fsx.copy(path, `${path}.bak`); e.bakAt = t; }
      this.fsx.writeAtomic(path, JSON.stringify(applied.file));
    } catch (err) {
      // The change was NOT stored and the in-memory state stays as it was: the caller keeps what the person typed and can retry.
      this.stats.failures++;
      this.cache.delete(root);
      return { result: { ok: false, code: "io", message: tr("No se pudo guardar ({v}).", { v: err instanceof Error ? err.message : tr("error de escritura") }) }, change: null };
    }
    this.stats.writes++;
    e.file = applied.file;
    e.sig = this.sigOf(path);
    const change: DecisionsChange = { root, rev: applied.file.rev, base: applied.file.rev - 1, upserts: applied.upserts, removed: applied.removed };
    return { result: applied.result, change };
  }

  /** Forgets the cache of one project (e.g. when its last window closes). The file stays. */
  release(root: string): void { this.cache.delete(root); }
  exists(root: string): boolean { return existsSync(this.path(root)); }
}
