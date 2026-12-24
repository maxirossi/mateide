import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import type { BranchesResult } from "../shared";
import { t } from "../i18n/index.ts";

// Where repo files are read from: the working tree (ref = null) or a branch's committed state via git objects.
// Viewing a branch never runs checkout and never touches the working tree.

export interface Source {
  readFile(rel: string): string | null;
  /** Entry names of a directory (empty when it does not exist). */
  listDir(rel: string): string[];
  isDir(rel: string): boolean;
  exists(rel: string): boolean;
  /** Every file under the given files/directories, recursively (relative paths). */
  walk(prefixes: string[]): string[];
  readJson(rel: string): Record<string, any> | null;
}

const REF = /^refs\/(heads|remotes)\/[A-Za-z0-9._\/-]+$/;
const GIT = { encoding: "utf8" as const, maxBuffer: 32 * 1024 * 1024, timeout: 10_000, stdio: ["ignore", "pipe", "ignore"] as ["ignore", "pipe", "ignore"] };

/** True only for a full branch refname, so it can never be mistaken for a git option or path. */
export const isValidRef = (ref: string) => REF.test(ref) && !ref.includes("..");

/** Short branch name as recorded in transcripts (`refs/remotes/origin/x/y` → `x/y`). */
export function branchName(ref: string): string {
  if (ref.startsWith("refs/heads/")) return ref.slice("refs/heads/".length);
  return ref.replace(/^refs\/remotes\/[^/]+\//, "");
}

function withJson(s: Omit<Source, "readJson">): Source {
  return {
    ...s,
    readJson(rel) {
      const raw = s.readFile(rel);
      if (raw === null) return null;
      try {
        return JSON.parse(raw);
      } catch {
        return null;
      }
    },
  };
}

function fsSource(root: string): Source {
  return withJson({
    readFile: (rel) => {
      try {
        return readFileSync(join(root, rel), "utf8");
      } catch {
        return null;
      }
    },
    listDir: (rel) => {
      try {
        return readdirSync(join(root, rel));
      } catch {
        return [];
      }
    },
    isDir: (rel) => {
      try {
        return statSync(join(root, rel)).isDirectory();
      } catch {
        return false;
      }
    },
    exists: (rel) => existsSync(join(root, rel)),
    walk: (prefixes) => {
      const out: string[] = [];
      const visit = (rel: string, depth: number) => {
        let st;
        try {
          st = statSync(join(root, rel));
        } catch {
          return;
        }
        if (st.isFile()) out.push(rel);
        else if (st.isDirectory() && depth < 12) for (const n of readdirSync(join(root, rel))) visit(`${rel}/${n}`, depth + 1);
      };
      prefixes.forEach((p) => visit(p, 0));
      return out;
    },
  });
}

function gitSource(root: string, ref: string): Source {
  const git = (args: string[]): string | null => {
    try {
      return execFileSync("git", args, { ...GIT, cwd: root });
    } catch {
      return null;
    }
  };
  const obj = (rel: string) => `${ref}:${rel.replace(/\/+$/, "")}`;
  return withJson({
    readFile: (rel) => git(["cat-file", "blob", obj(rel)]),
    listDir: (rel) => (git(["ls-tree", "--name-only", obj(rel)]) ?? "").split("\n").filter(Boolean),
    isDir: (rel) => git(["cat-file", "-t", obj(rel)])?.trim() === "tree",
    exists: (rel) => git(["cat-file", "-e", obj(rel)]) !== null,
    // One git call for the whole listing; paths that do not exist in the branch are simply absent.
    walk: (prefixes) => (git(["ls-tree", "-r", "-z", "--name-only", ref, "--", ...prefixes]) ?? "").split("\0").filter(Boolean),
  });
}

export function sourceFor(root: string, ref: string | null): Source {
  return ref && isValidRef(ref) ? gitSource(root, ref) : fsSource(root);
}

export function listBranches(root: string): BranchesResult {
  try {
    const current = execFileSync("git", ["branch", "--show-current"], { ...GIT, cwd: root }).trim();
    const out = execFileSync("git", ["for-each-ref", "--sort=-committerdate", "--format=%(refname)", "refs/heads", "refs/remotes"], { ...GIT, cwd: root });
    const refs = out.split("\n").filter((r) => r && isValidRef(r) && !r.endsWith("/HEAD"));
    const locals = new Set(refs.filter((r) => r.startsWith("refs/heads/")).map(branchName));
    const branches = refs
      .filter((r) => r.startsWith("refs/heads/") || !locals.has(branchName(r)))
      .map((ref) => ({ ref, name: ref.replace(/^refs\/(heads|remotes)\//, ""), remote: ref.startsWith("refs/remotes/") }));
    return { ok: true, current, branches };
  } catch {
    return { ok: false, error: t("No se pudo leer los branches (¿es un repo git?).") };
  }
}
