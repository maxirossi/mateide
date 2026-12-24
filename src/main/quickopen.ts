import { execFile } from "node:child_process";
import { realpathSync, statSync } from "node:fs";
import { join, sep } from "node:path";
import { promisify } from "node:util";
import type { FileContentResult, RepoFilesResult } from "../shared";
import { sourceFor } from "./source";
import { t } from "../i18n/index.ts";

// "Buscar archivos" (Ctrl+P): every file of the repo, listed through git so .gitignore is respected, and read-only reads.
// Files that look like secrets are never listed nor read: the viewer must not become a way to display credentials.

const MAX_FILES = 60_000;
const MAX_BYTES = 400_000;
const MAX_STAT_BYTES = 5_000_000;

const SECRET = /(^|\/)(\.env(\..+)?|\.npmrc|\.netrc|\.pgpass|id_(rsa|dsa|ecdsa|ed25519)|credentials(\.json)?|.*\.(pem|key|p12|pfx|jks|keystore|kdbx))$/i;
const SAFE_ENV = /\.(example|sample|template|dist)$/i;
const isSecret = (rel: string) => SECRET.test(rel) && !SAFE_ENV.test(rel);
const isBinaryName = /\.(png|jpe?g|gif|webp|ico|pdf|zip|gz|tgz|jar|war|class|so|dll|exe|woff2?|ttf|otf|eot|mp[34]|mov|sqlite|db|lock)$/i;

const run = promisify(execFile);

/** Async so a big repo never freezes the app while it is indexed. */
async function git(root: string, args: string[]): Promise<string | null> {
  try {
    return (await run("git", args, { cwd: root, encoding: "utf8", maxBuffer: 64 * 1024 * 1024, timeout: 30_000 })).stdout;
  } catch {
    return null;
  }
}

export async function listRepoFiles(root: string, ref: string | null): Promise<RepoFilesResult> {
  const safeRef = ref && /^refs\/(heads|remotes)\/[A-Za-z0-9._\/-]+$/.test(ref) && !ref.includes("..") ? ref : null;
  const out = safeRef
    ? await git(root, ["ls-tree", "-r", "-z", "--name-only", safeRef])
    : await git(root, ["ls-files", "-z", "--cached", "--others", "--exclude-standard"]);
  if (out === null) return { ok: false, error: t("No se pudo listar los archivos (¿es un repo git?).") };
  const files = [...new Set(out.split("\0").filter(Boolean))].filter((f) => !isSecret(f) && !isBinaryName.test(f));
  return { ok: true, files: files.slice(0, MAX_FILES).sort(), truncated: files.length > MAX_FILES };
}

export function readRepoFile(root: string, ref: string | null, rel: string): FileContentResult {
  if (typeof rel !== "string" || !rel || rel.includes("\0") || rel.startsWith("/") || rel.split("/").includes("..")) return { ok: false, error: t("Ruta inválida.") };
  if (isSecret(rel)) return { ok: false, error: t("Por seguridad no se muestran archivos de credenciales.") };
  if (isBinaryName.test(rel)) return { ok: false, error: t("Es un archivo binario: no se puede mostrar como texto.") };
  if (!ref) {
    try {
      const full = realpathSync(join(root, rel)); // a symlink must not lead out of the repo
      const base = realpathSync(root);
      if (full !== base && !full.startsWith(base + sep)) return { ok: false, error: t("Ruta fuera del repo.") };
      const st = statSync(full);
      if (!st.isFile()) return { ok: false, error: t("No es un archivo.") };
      if (st.size > MAX_STAT_BYTES) return { ok: false, error: t("Archivo demasiado grande ({v} KB).", { v: Math.round(st.size / 1024) }) };
    } catch {
      return { ok: false, error: t("No se pudo leer el archivo (¿existe?).") };
    }
  }
  const raw = sourceFor(root, ref).readFile(rel);
  if (raw === null) return { ok: false, error: t("No se pudo leer el archivo (¿existe en este branch?).") };
  if (raw.slice(0, 8000).includes("\0")) return { ok: false, error: t("Es un archivo binario: no se puede mostrar como texto.") };
  return { ok: true, content: raw.length > MAX_BYTES ? raw.slice(0, MAX_BYTES) : raw, truncated: raw.length > MAX_BYTES, size: raw.length };
}
