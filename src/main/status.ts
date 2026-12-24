import { execFile } from "node:child_process";
import { app } from "electron";
import type { RepoStatus } from "../shared";
import { branchName, isValidRef } from "./source";

// Read-only facts about the repo for the status bar: branch, upstream distance, uncommitted changes, last commit.

function git(root: string, args: string[]): Promise<string | null> {
  return new Promise((resolve) => {
    execFile("git", args, { cwd: root, encoding: "utf8", timeout: 8000, maxBuffer: 4 * 1024 * 1024, env: { ...process.env, LC_ALL: "C" } }, (error, stdout) => {
      resolve(error ? null : String(stdout).trim());
    });
  });
}

/** `ref` is the branch being viewed (full refname) or null for the working tree. */
export async function repoStatus(root: string, ref: string | null): Promise<RepoStatus> {
  const viewing = ref && isValidRef(ref) ? ref : null;
  const current = (await git(root, ["branch", "--show-current"])) ?? "";
  const branch = viewing ? branchName(viewing) : current;
  const target = viewing ?? "HEAD";
  const upstreamOf = viewing ? (viewing.startsWith("refs/heads/") ? `${branch}@{u}` : null) : "@{u}";

  const [head, upstream, counts, porcelain, last, worktrees] = await Promise.all([
    git(root, ["rev-parse", "--short", target]),
    upstreamOf ? git(root, ["rev-parse", "--abbrev-ref", "--symbolic-full-name", upstreamOf]) : Promise.resolve(null),
    upstreamOf ? git(root, ["rev-list", "--left-right", "--count", `${target}...${upstreamOf}`]) : Promise.resolve(null),
    viewing ? Promise.resolve("") : git(root, ["status", "--porcelain", "--untracked-files=no"]),
    git(root, ["log", "-1", "--format=%h%x09%ct%x09%an%x09%s", target]),
    git(root, ["worktree", "list", "--porcelain"]),
  ]);

  const [ahead, behind] = (counts ?? "").split(/\s+/).map(Number);
  const [hash, when, author, ...subject] = (last ?? "").split("\t");
  return {
    branch,
    detached: !viewing && !current,
    head: head ?? "",
    upstream: upstream || null,
    ahead: Number.isFinite(ahead) ? ahead : 0,
    behind: Number.isFinite(behind) ? behind : 0,
    changed: (porcelain ?? "").split("\n").filter(Boolean).length,
    lastCommit: hash ? { hash, when: Number(when) * 1000, author, subject: subject.join("\t") } : null,
    worktrees: (worktrees ?? "").split("\n").filter((l) => l.startsWith("worktree ")).length,
    version: app.getVersion(),
  };
}
