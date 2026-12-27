// The only folder the agents may touch. Every path coming from a model is resolved here.
import { createHash, randomUUID } from "node:crypto";
import { closeSync, constants, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, realpathSync, renameSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

export const MAX_FILE_BYTES = 200_000;

export const sha256 = (text: string): string => createHash("sha256").update(text).digest("hex");
export const workspaceId = (root: string): string => sha256(root);
const inside = (parent: string, child: string) => child === parent || child.startsWith(parent.endsWith(sep) ? parent : parent + sep);

/**
 * Canonical path of a destination folder, or an error. `forbidden` holds MateIDE's own source and data folders.
 * A new run needs it empty; a resumed run reuses the folder it already filled.
 */
export function validateWorkspace(path: string, forbidden: string[], requireEmpty: boolean, home = homedir()): { ok: true; root: string } | { ok: false; error: string } {
  if (typeof path !== "string" || !isAbsolute(path) || path.includes("\0")) return { ok: false, error: "The destination must be an absolute path." };
  let root: string;
  try {
    root = realpathSync(path);
    if (!statSync(root).isDirectory()) return { ok: false, error: "The destination is not a folder." };
  } catch {
    return { ok: false, error: "The destination folder does not exist." };
  }
  const canonical = (p: string) => {
    try {
      return realpathSync(p);
    } catch {
      return resolve(p);
    }
  };
  const realHome = canonical(home);
  if (root === sep || inside(root, realHome)) return { ok: false, error: "The home folder or a parent of it cannot be a workspace." };
  if (inside(realHome, root) && relative(realHome, root).split(sep).some((s) => s.startsWith("."))) return { ok: false, error: "Hidden configuration folders cannot be a workspace." };
  if (["/etc", "/usr", "/bin", "/lib", "/boot", "/proc", "/sys", "/dev", "/var"].some((p) => inside(p, root))) return { ok: false, error: "System folders cannot be a workspace." };
  if (forbidden.map(canonical).some((f) => inside(f, root) || inside(root, f))) return { ok: false, error: "The workspace cannot overlap MateIDE's own folders." };
  if (requireEmpty && readdirSync(root).length > 0) return { ok: false, error: "The destination folder must be empty." };
  return { ok: true, root };
}

/** Absolute path of `rel` inside `root`; rejects traversal, hidden entries, secrets and symlinks anywhere on the way. */
export function safePath(root: string, rel: unknown): string {
  if (typeof rel !== "string" || !rel || rel.length > 200 || rel.includes("\0") || rel.includes("\\") || isAbsolute(rel)) throw new Error("Invalid path.");
  const parts = rel.split("/").filter((p) => p !== "" && p !== ".");
  if (!parts.length || parts.some((p) => p === ".." || p.startsWith("."))) throw new Error("Path outside the workspace or hidden.");
  if (parts.some((p) => /(\.(pem|key|p12|pfx|jks|keystore|kdbx)$)|^(id_(rsa|dsa|ecdsa|ed25519)|credentials(\.json)?)$/i.test(p))) throw new Error("Credential files are not allowed.");
  let current = root;
  for (const part of parts) {
    current = join(current, part);
    try {
      if (lstatSync(current).isSymbolicLink()) throw new Error("Symbolic links are not allowed.");
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
    }
  }
  return current;
}

export function readFileIn(root: string, rel: unknown): string {
  const full = safePath(root, rel);
  const st = statSync(full);
  if (!st.isFile()) throw new Error("Not a file.");
  if (st.size > MAX_FILE_BYTES) throw new Error("File too large.");
  return readFileSync(full, "utf8");
}

/** Atomic write: temporary file created exclusively without following links, then renamed over the target. */
/** Files an agent may read but never write. */
export const isProtected = (rel: string): boolean => /(^|\/)(AGENTS|CLAUDE)\.md$/i.test(rel);

export function writeFileIn(root: string, rel: unknown, content: string): void {
  if (typeof rel === "string" && isProtected(rel)) throw new Error("Agent instructions are protected.");
  if (Buffer.byteLength(content) > MAX_FILE_BYTES) throw new Error("File too large.");
  const full = safePath(root, rel);
  mkdirSync(dirname(full), { recursive: true });
  safePath(root, rel); // the parents now exist: check them again
  const tmp = join(dirname(full), `.mate-${randomUUID()}.tmp`);
  const fd = openSync(tmp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o644);
  try {
    writeFileSync(fd, content);
  } finally {
    closeSync(fd);
  }
  renameSync(tmp, full);
}

/** Visible regular files, relative and sorted. */
export function listFiles(root: string, dir = "", out: string[] = []): string[] {
  for (const e of readdirSync(join(root, dir), { withFileTypes: true })) {
    if (e.name.startsWith(".") || e.name === "__pycache__" || out.length >= 200) continue;
    const rel = dir ? `${dir}/${e.name}` : e.name;
    if (e.isDirectory()) listFiles(root, rel, out);
    else if (e.isFile()) out.push(rel);
  }
  return out.sort();
}
