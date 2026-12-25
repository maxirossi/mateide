import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, readdirSync, realpathSync, statSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import type { DiagramLimits, DiagramScopeOption } from "../../shared";
import { t as tr } from "../../i18n/index.ts";

// Step 1 of the pipeline: which files may be read. It decides on paths and file metadata only (no content is parsed here).
// Rules: the repo's own ignore rules (git) plus a default exclusion list; nothing outside the chosen root (symlinks are
// resolved and refused when they leave it); nested repos and worktrees are never walked; secrets are never listed.

/** Directories that never carry the project's own code: dependencies, build output, caches, VCS metadata, nested worktrees. */
export const EXCLUDED_DIRS = new Set(["node_modules", "vendor", "dist", "build", "out", "coverage", ".git", ".worktrees", ".next", ".nuxt", ".turbo", ".cache", ".parcel-cache", "target", "__pycache__", ".venv", "venv", ".gradle", ".idea", ".vscode", "bower_components", ".svelte-kit", ".angular", ".terraform"]);
const EXCLUDED_PREFIXES = [".claude/worktrees"];

const SECRET_NAME = /(^|\/)(\.env(\..*)?|\.npmrc|\.netrc|id_(rsa|dsa|ecdsa|ed25519)(\.pub)?|[^/]*\.(pem|key|p12|pfx|jks|keystore|crt|cer)|[^/]*(secret|credential)s?[^/]*)$/i;
const CODE_EXT = new Set([".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".mts", ".cts"]);
/** Source languages MateIDE has no adapter for: counted as unsupported so the coverage says what was left out. */
const UNSUPPORTED_EXT = new Set([".py", ".go", ".java", ".kt", ".php", ".rb", ".rs", ".cs", ".swift", ".c", ".cc", ".cpp", ".h", ".hpp", ".scala", ".ex", ".exs", ".tf", ".vue", ".svelte"]);
const CONFIG_NAME = /(^|\/)(package\.json|Dockerfile(\.[\w.-]+)?|[\w.-]*\.dockerfile|(docker-)?compose(\.[\w-]+)?\.ya?ml|tsconfig(\.[\w-]+)?\.json)$/i;

export type FileKind = "code" | "config" | "sql" | "orm" | "alembic" | "other";
export interface FileEntry { rel: string; abs: string; size: number; mtimeMs: number; kind: FileKind }
export interface Inventory {
  files: FileEntry[];
  scanned: number;
  skipped: number;
  unsupported: number;
  warnings: string[];
  partial: boolean;
}

const norm = (p: string) => p.split(sep).join("/");
export const extOf = (p: string) => {
  const i = p.lastIndexOf(".");
  return i < 0 ? "" : p.slice(i).toLowerCase();
};

function gitList(root: string): string[] | null {
  try {
    const out = execFileSync("git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard"], { cwd: root, encoding: "utf8", maxBuffer: 256 * 1024 * 1024, timeout: 30_000, stdio: ["ignore", "pipe", "ignore"] });
    return out.split("\0").filter(Boolean);
  } catch {
    return null;
  }
}

function walkList(root: string, dir = "", depth = 0, out: string[] = []): string[] {
  if (depth > 12) return out;
  let names: string[];
  try {
    names = readdirSync(join(root, dir));
  } catch {
    return out;
  }
  for (const n of names) {
    const rel = dir ? `${dir}/${n}` : n;
    let st;
    try {
      st = lstatSync(join(root, rel));
    } catch {
      continue;
    }
    if (st.isSymbolicLink()) {
      out.push(rel); // judged later (a link to a file inside the root is allowed; to a folder, never walked)
      continue;
    }
    if (st.isDirectory()) {
      if (EXCLUDED_DIRS.has(n) || EXCLUDED_PREFIXES.some((p) => rel === p || rel.startsWith(`${p}/`))) continue;
      if (existsSync(join(root, rel, ".git"))) continue; // a nested repo or worktree
      walkList(root, rel, depth + 1, out);
    } else out.push(rel);
  }
  return out;
}

/** True when `abs`, once symlinks are resolved, is still inside `root` (the real, resolved root). */
export function insideRoot(realRoot: string, abs: string): boolean {
  try {
    const real = realpathSync(abs);
    return real === realRoot || real.startsWith(realRoot + sep);
  } catch {
    return false;
  }
}

const inScope = (rel: string, scope: string[]) => scope.length === 0 || scope.some((s) => s === "." || s === "" || rel === s || rel.startsWith(`${s}/`));

function excludedByPath(rel: string): boolean {
  const parts = rel.split("/");
  if (parts.slice(0, -1).some((p) => EXCLUDED_DIRS.has(p))) return true;
  return EXCLUDED_PREFIXES.some((p) => rel === p || rel.startsWith(`${p}/`));
}

/** Nested repos/worktrees (a folder with its own .git) tracked or untracked inside the root: their files are not this repo's. */
function nestedRepoDirs(root: string, rels: string[]): Set<string> {
  const dirs = new Set<string>();
  const seen = new Map<string, boolean>();
  for (const rel of rels) {
    let d = dirname(rel);
    while (d && d !== ".") {
      let hit = seen.get(d);
      if (hit === undefined) {
        hit = existsSync(join(root, d, ".git"));
        seen.set(d, hit);
      }
      if (hit) dirs.add(d);
      d = dirname(d);
    }
  }
  return dirs;
}

/** `accept` lets another module (Base de datos) decide which files it wants; everything else here (exclusions, secrets, symlinks, limits) is shared. */
export function takeInventory(root: string, scope: string[], limits: DiagramLimits, cancelled: () => boolean = () => false, accept?: (rel: string) => FileKind | null): Inventory {
  const realRoot = realpathSync(root);
  const listed = gitList(root) ?? walkList(root);
  const nested = nestedRepoDirs(root, listed);
  const inv: Inventory = { files: [], scanned: 0, skipped: 0, unsupported: 0, warnings: [], partial: false };
  let total = 0;
  let tooBig = 0;
  let overFiles = 0;
  let outside = 0;
  let secrets = 0;
  for (const rel of listed) {
    if (cancelled()) break;
    if (!inScope(rel, scope)) continue;
    inv.scanned += 1;
    if (excludedByPath(rel) || [...nested].some((d) => rel.startsWith(`${d}/`))) {
      inv.skipped += 1;
      continue;
    }
    // An Alembic migration named after what it stores (…_credentials.py) is schema code, not a credential file.
    if (SECRET_NAME.test(rel) && accept?.(norm(rel)) !== "alembic") {
      secrets += 1;
      inv.skipped += 1;
      continue;
    }
    const ext = extOf(rel);
    const isConfig = CONFIG_NAME.test(rel);
    const custom = accept ? accept(norm(rel)) : null;
    if (accept ? !custom : !CODE_EXT.has(ext) && !isConfig) {
      if (!accept && UNSUPPORTED_EXT.has(ext)) inv.unsupported += 1;
      else inv.skipped += 1;
      continue;
    }
    const abs = join(root, rel);
    let st;
    try {
      st = lstatSync(abs);
      if (st.isSymbolicLink()) {
        if (!insideRoot(realRoot, abs)) {
          outside += 1;
          inv.skipped += 1;
          continue;
        }
        st = statSync(abs);
      }
    } catch {
      inv.skipped += 1;
      continue;
    }
    if (!st.isFile()) {
      inv.skipped += 1;
      continue;
    }
    if (st.size > limits.maxFileBytes) {
      tooBig += 1;
      inv.skipped += 1;
      continue;
    }
    if (inv.files.length >= limits.maxFiles || total + st.size > limits.maxTotalBytes) {
      overFiles += 1;
      inv.skipped += 1;
      continue;
    }
    total += st.size;
    inv.files.push({ rel: norm(rel), abs, size: st.size, mtimeMs: st.mtimeMs, kind: custom ?? (isConfig ? "config" : "code") });
  }
  inv.files.sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0));
  if (secrets) inv.warnings.push(tr("{secrets} archivo(s) con nombre de credencial o variables de entorno (.env, claves, certificados) no se leyeron.", { secrets }));
  if (outside) inv.warnings.push(tr("{outside} enlace(s) simbólico(s) que salen de la raíz del repo no se siguieron.", { outside }));
  if (tooBig) inv.warnings.push(tr("{tooBig} archivo(s) superan {v} KB y se omitieron.", { tooBig, v: Math.round(limits.maxFileBytes / 1000) }));
  if (overFiles) {
    inv.partial = true;
    inv.warnings.push(tr("Se alcanzó el límite de archivos o bytes ({maxFiles} archivos / {v} MB): {overFiles} quedaron fuera. Acotá el alcance a una aplicación o carpeta.", { maxFiles: limits.maxFiles, v: Math.round(limits.maxTotalBytes / 1_000_000), overFiles }));
  }
  if (!accept && inv.unsupported) inv.warnings.push(tr("{unsupported} archivo(s) de lenguajes sin adaptador (Python, Go, Java, PHP, Terraform, Vue…) no se analizaron: solo hay soporte para JavaScript/TypeScript y manifiestos.", { unsupported: inv.unsupported }));
  return inv;
}

/** Scopes the user can pick: the whole repo, each app/package (a folder with package.json) and the top-level folders. */
export function scopeOptions(root: string): DiagramScopeOption[] {
  const listed = (gitList(root) ?? walkList(root)).filter((r) => !excludedByPath(r));
  const nested = nestedRepoDirs(root, listed);
  const out: DiagramScopeOption[] = [{ id: ".", label: tr("Todo el repositorio"), kind: "repo" }];
  const apps = new Set<string>();
  const tops = new Set<string>();
  for (const rel of listed) {
    if ([...nested].some((d) => rel.startsWith(`${d}/`))) continue;
    if (rel.endsWith("/package.json") && rel.split("/").length <= 4) apps.add(dirname(rel));
    const top = rel.split("/")[0];
    if (rel.includes("/") && !EXCLUDED_DIRS.has(top) && !top.startsWith(".")) tops.add(top);
  }
  for (const a of [...apps].sort()) out.push({ id: a, label: a, kind: "app" });
  for (const t of [...tops].sort()) if (!apps.has(t)) out.push({ id: t, label: `${t}/`, kind: "folder" });
  return out;
}

export const relTo = (root: string, abs: string) => norm(relative(root, abs));
export { resolve as pathResolve };
