// The exact state of a workspace as hashes, without Git and without writing anything. Validation results are tied to
// one of these: if the product changes, the id changes and the results no longer apply.
import { createHash } from "node:crypto";
import { closeSync, constants, lstatSync, openSync, readdirSync, readlinkSync, readSync, realpathSync } from "node:fs";
import { dirname, join, resolve, sep } from "node:path";

/** Bump when the classification below changes: revisions made under another policy are different revisions. */
export const REVISION_POLICY = 1;
export const MAX_FILES = 20_000;

export type Category = "source" | "test" | "configuration" | "artifact" | "log" | "evidence" | "internal";
export interface Entry { path: string; category: Category; type: "file" | "link" | "special"; hash: string; executable: boolean; outside?: boolean }
export interface Revision {
  revisionId: string; sourceHash: string; testHash: string; configurationHash: string; validationPolicyHash: string;
  createdAt: string; entries: Entry[];
}
export interface Comparison { added: string[]; modified: string[]; deleted: string[]; unchanged: string[] }

const CODE = /\.(py|pyc|js|mjs|cjs|jsx|ts|tsx|sh|rb|go|rs|java|kt|c|h|cpp|php|sql|html|css|wasm|so)$/i;
const TEST = /(^|\/)(tests?|__tests__)\/|(^|\/)(test_[^/]*\.py|[^/]*_test\.py|conftest\.py|[^/]*\.(test|spec)\.[cm]?[jt]sx?)$/;
const CONFIG = /(^|\/)(package(-lock)?\.json|yarn\.lock|pnpm-lock\.yaml|pyproject\.toml|poetry\.lock|setup\.(py|cfg)|requirements[^/]*\.txt|tsconfig[^/]*\.json|Makefile|Dockerfile|AGENTS\.md|CLAUDE\.md|\.env[^/]*|\.editorconfig|\.gitignore|\.npmrc)$|^[^/]+\.(toml|ini|ya?ml)$/;
/** Installed dependencies change what runs, so they count as configuration. */
const DEPENDENCIES = /(^|\/)(node_modules|\.venv|venv|vendor)\//;

export function classify(path: string): Category {
  if (/^(\.git|\.mateide)(\/|$)/.test(path)) return "internal";
  if (DEPENDENCIES.test(path) || /^\.claude\//.test(path)) return "configuration";
  // Python's own cache: it is only used when it matches the source next to it.
  if (/(^|\/)__pycache__\/[^/]+\.pyc$/.test(path)) return "artifact";
  // Code never leaves the hash because of the folder it is in: otherwise it could be hidden in "logs/".
  if (!CODE.test(path)) {
    if (/(^|\/)logs?\/|\.log$/i.test(path)) return "log";
    if (/^(evidence|screenshots|audits)\//.test(path)) return "evidence";
    if (/^(artifacts|coverage|dist|out|data)\/|(^|\/)\.pytest_cache\/|\.(sqlite|sqlite3|db)(-wal|-shm|-journal)?$|(^|\/)\.coverage$/.test(path)) return "artifact";
  }
  if (TEST.test(path)) return "test";
  return CONFIG.test(path) ? "configuration" : "source";
}

const sha = (data: string | Buffer) => createHash("sha256").update(data).digest("hex");

/** Reads without ever following a link, even one swapped in after the listing. */
function hashFile(full: string): string {
  const fd = openSync(full, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const hash = createHash("sha256");
    const buffer = Buffer.alloc(1 << 16);
    for (let n = readSync(fd, buffer); n > 0; n = readSync(fd, buffer)) hash.update(buffer.subarray(0, n));
    return hash.digest("hex");
  } finally {
    closeSync(fd);
  }
}

const byBytes = (a: string, b: string) => Buffer.compare(Buffer.from(a), Buffer.from(b));

/** Every file of the workspace except MateIDE's and Git's own folders. Fails instead of returning a partial answer. */
function scan(root: string): Entry[] {
  const entries: Entry[] = [];
  const inside = (p: string) => p === root || p.startsWith(root + sep);
  const walk = (dir: string) => {
    for (const name of readdirSync(dir ? join(root, dir) : root).sort(byBytes)) {
      const path = dir ? `${dir}/${name}` : name;
      const category = classify(path);
      if (category === "internal") continue;
      const full = join(root, path);
      const st = lstatSync(full);
      if (st.isDirectory()) {
        walk(path);
        continue;
      }
      if (entries.length >= MAX_FILES) throw new Error(`The workspace has more than ${MAX_FILES} files.`);
      const executable = (st.mode & 0o6111) !== 0;
      if (st.isSymbolicLink()) {
        // Policy: a link is what it says, never what it points to.
        const target = readlinkSync(full);
        let real = resolve(dirname(full), target);
        try {
          real = realpathSync(full);
        } catch {
          /* broken link: judged by its text */
        }
        entries.push({ path, category, type: "link", hash: sha(`link:${target}`), executable: false, ...(!inside(real) && { outside: true }) });
      } else if (st.isFile()) entries.push({ path, category, type: "file", hash: hashFile(full), executable });
      // Pipes and sockets are listed, never opened.
      else entries.push({ path, category, type: "special", hash: sha("special"), executable });
    }
  };
  walk("");
  return entries.sort((a, b) => byBytes(a.path, b.path));
}

const digest = (entries: Entry[], category: Category) =>
  sha(entries.filter((e) => e.category === category).map((e) => `${JSON.stringify([e.path, e.type, e.hash, e.executable])}\n`).join(""));

/** `policy` is whatever decides what "validated" means (gates, limits): changing it also changes the revision. */
export function snapshot(root: string, policy: unknown = null, now = new Date()): Revision {
  const entries = scan(realpathSync(root));
  const hashes = {
    sourceHash: digest(entries, "source"),
    testHash: digest(entries, "test"),
    configurationHash: digest(entries, "configuration"),
    validationPolicyHash: sha(JSON.stringify([REVISION_POLICY, policy])),
  };
  return { revisionId: sha(JSON.stringify(Object.values(hashes))), ...hashes, createdAt: now.toISOString(), entries };
}

/** The categories a revision is made of. The others are listed in it, but never invalidate anything. */
export const PRODUCT: readonly Category[] = ["source", "test", "configuration"];

export function compare(before: Pick<Revision, "entries">, after: Pick<Revision, "entries">): Comparison {
  const product = (entries: Entry[]) => entries.filter((e) => PRODUCT.includes(e.category));
  const old = new Map(product(before.entries).map((e) => [e.path, e]));
  const out: Comparison = { added: [], modified: [], deleted: [], unchanged: [] };
  for (const e of product(after.entries)) {
    const was = old.get(e.path);
    if (!was) out.added.push(e.path);
    else if (was.hash !== e.hash || was.type !== e.type || was.executable !== e.executable) out.modified.push(e.path);
    else out.unchanged.push(e.path);
    old.delete(e.path);
  }
  out.deleted = [...old.keys()];
  return out;
}
