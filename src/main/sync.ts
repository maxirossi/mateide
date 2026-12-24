import { execFile } from "node:child_process";
import { existsSync, mkdirSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import type { CheckoutResult, SyncResult, WorktreeResult } from "../shared";
import { branchName, isValidRef } from "./source";
import { t } from "../i18n/index.ts";

// Brings a branch up to date before it is viewed. Fast-forward only: it never merges, rebases, resets or
// overwrites anything. When it cannot do that safely it changes nothing and returns the command for the user to run.

const NETWORK_TIMEOUT_MS = 60_000;
// Fail fast instead of waiting for a password/passphrase prompt that the app cannot answer.
// LC_ALL=C keeps git's messages in English so failures can be recognized.
const ENV = { ...process.env, LC_ALL: "C", GIT_TERMINAL_PROMPT: "0", GIT_ASKPASS: "true", GIT_SSH_COMMAND: "ssh -o BatchMode=yes" };

/** Runs git without blocking the main process and without a shell; never throws. */
function git(root: string, args: string[], timeout = 10_000): Promise<{ ok: boolean; out: string; err: string }> {
  return new Promise((resolve) => {
    execFile("git", args, { cwd: root, encoding: "utf8", timeout, env: ENV, maxBuffer: 8 * 1024 * 1024 }, (error, stdout, stderr) => {
      resolve({ ok: !error, out: String(stdout ?? "").trim(), err: String(stderr || error?.message || "").trim() });
    });
  });
}

/** The line of git's output that says why it failed (skips the "From <url>" header). */
function firstLine(s: string): string {
  const lines = s.split("\n").map((l) => l.trim()).filter((l) => l && !l.startsWith("From "));
  return lines.find((l) => /^(error|fatal)|\[rejected\]|\bnon-fast-forward\b/i.test(l)) ?? lines[0] ?? "";
}
const sha = async (root: string, ref: string) => (await git(root, ["rev-parse", "--verify", "--quiet", ref])).out;
const done = (status: SyncResult["status"], message: string, command: string | null = null, changed = false): SyncResult => ({ status, message, command, changed });

async function newCommits(root: string, before: string, after: string): Promise<number> {
  if (!before || !after || before === after) return 0;
  return Number((await git(root, ["rev-list", "--count", `${before}..${after}`])).out) || 0;
}

/** Path of the worktree that has `branch` checked out, or null. */
async function checkedOutAt(root: string, branch: string): Promise<string | null> {
  let path = "";
  for (const line of (await git(root, ["worktree", "list", "--porcelain"])).out.split("\n")) {
    if (line.startsWith("worktree ")) path = line.slice("worktree ".length);
    else if (line === `branch refs/heads/${branch}`) return path;
  }
  return null;
}

async function syncRemote(root: string, ref: string): Promise<SyncResult> {
  const m = /^refs\/remotes\/([^/]+)\/(.+)$/.exec(ref);
  if (!m) return done("skipped", t("Referencia remota no reconocida."));
  const [, remote, name] = m;
  const before = await sha(root, ref);
  const r = await git(root, ["fetch", remote, `refs/heads/${name}:${ref}`], NETWORK_TIMEOUT_MS);
  const cmd = `git fetch ${remote} ${name}`;
  if (!r.ok) return done("failed", t("No se pudo traer {remote}/{name}: {v}.", { remote, name, v: firstLine(r.err) || t("error de red o de permisos") }), cmd);
  const n = await newCommits(root, before, await sha(root, ref));
  return n > 0 ? done("updated", t("{remote}/{name} actualizado: {n} commit(s) nuevos.", { remote, name, n }), null, true) : done("up-to-date", t("{remote}/{name} ya estaba al día.", { remote, name }));
}

async function syncLocal(root: string, name: string, current: string): Promise<SyncResult> {
  const remote = (await git(root, ["config", `branch.${name}.remote`])).out;
  const merge = (await git(root, ["config", `branch.${name}.merge`])).out;
  if (!remote || !merge) return done("skipped", t("\"{name}\" no tiene upstream configurado, no hay de dónde hacer pull.", { name }), `git branch --set-upstream-to=origin/${name} ${name}`);
  const ref = `refs/heads/${name}`;
  const before = await sha(root, ref);

  if (name === current) {
    if ((await git(root, ["status", "--porcelain", "--untracked-files=no"])).out)
      return done("skipped", t("Tenés cambios sin commitear en la carpeta de trabajo, así que no hice pull."), "git pull --ff-only");
    const r = await git(root, ["pull", "--ff-only"], NETWORK_TIMEOUT_MS);
    if (!r.ok) return done("failed", t("El pull no se pudo hacer: {v}.", { v: firstLine(r.err) || t("error desconocido") }), "git pull --ff-only");
  } else {
    const where = await checkedOutAt(root, name);
    if (where) return done("skipped", t("\"{name}\" está abierto en otro worktree ({where}); no lo toco desde acá.", { name, where }), `git -C ${where} pull --ff-only`);
    // No "+" in the refspec: git refuses anything that is not a fast-forward.
    const r = await git(root, ["fetch", remote, `${merge}:${ref}`], NETWORK_TIMEOUT_MS);
    if (!r.ok) {
      const diverged = /non-fast-forward|rejected/i.test(r.err);
      return done("failed", diverged ? t("\"{name}\" divergió de {remote}: no se puede avanzar sin un merge o rebase.", { name, remote }) : t("No se pudo actualizar \"{name}\": {v}.", { name, v: firstLine(r.err) || t("error de red o de permisos") }), `git switch ${name} && git pull`);
    }
  }
  const n = await newCommits(root, before, await sha(root, ref));
  return n > 0 ? done("updated", t("\"{name}\" actualizado: {n} commit(s) nuevos.", { name, n }), null, true) : done("up-to-date", t("\"{name}\" ya estaba al día.", { name }));
}

/** `ref` is a full branch refname, or null for the working tree's current branch. */
export async function syncBranch(root: string, ref: string | null): Promise<SyncResult> {
  const current = (await git(root, ["branch", "--show-current"])).out;
  if (ref === null) return current ? syncLocal(root, current, current) : done("skipped", t("HEAD está desacoplado; no hay branch para actualizar."));
  if (!isValidRef(ref)) return done("skipped", t("Branch no válido."));
  return ref.startsWith("refs/remotes/") ? syncRemote(root, ref) : syncLocal(root, branchName(ref), current);
}

/**
 * Switches the working tree to a branch with `git switch`, the only operation here that rewrites files.
 * Refuses when tracked files have uncommitted changes or the branch is open in another worktree.
 */
export async function checkoutBranch(root: string, ref: string): Promise<CheckoutResult> {
  if (!isValidRef(ref)) return { ok: false, message: t("Branch no válido."), command: null };
  const name = branchName(ref);
  const current = (await git(root, ["branch", "--show-current"])).out;
  if (name === current) return { ok: true, message: t("Ya estás en \"{name}\".", { name }), command: null };

  const remote = /^refs\/remotes\/([^/]+)\//.exec(ref)?.[1];
  const manual = remote ? `git switch --track ${remote}/${name}` : `git switch ${name}`;
  if ((await git(root, ["status", "--porcelain", "--untracked-files=no"])).out) {
    return { ok: false, message: t("Tenés cambios sin commitear en \"{v}\"; no cambié de branch para no mezclarlos.", { v: current || "HEAD" }), command: `git stash push -m "wip" && ${manual}` };
  }
  if (!remote) {
    const where = await checkedOutAt(root, name);
    if (where) return { ok: false, message: t("\"{name}\" ya está abierto en otro worktree ({where}).", { name, where }), command: `cd ${where}` };
  }
  const r = await git(root, remote ? ["switch", "--track", `${remote}/${name}`] : ["switch", name], 30_000);
  if (!r.ok) return { ok: false, message: t("No se pudo cambiar a \"{name}\": {v}.", { name, v: firstLine(r.err) || t("error desconocido") }), command: manual };
  return { ok: true, message: t("Ahora estás en \"{name}\".", { name }), command: null };
}

/**
 * Optional: gives a branch its own working folder (git worktree) so it can be opened in another window next to the current
 * one without either checkout touching the other. Never changes the current folder. A branch already checked out
 * somewhere is simply reused (git refuses the same branch in two worktrees).
 */
export async function addWorktree(root: string, ref: string): Promise<WorktreeResult> {
  const fail = (message: string, command: string | null = null): WorktreeResult => ({ ok: false, message, path: null, created: false, command });
  if (!isValidRef(ref)) return fail(t("Branch no válido."));
  const name = branchName(ref);
  const remote = /^refs\/remotes\/([^/]+)\//.exec(ref)?.[1];
  const local = remote ? (await git(root, ["rev-parse", "--verify", "--quiet", `refs/heads/${name}`])).ok : true;
  const existing = await checkedOutAt(root, name);
  if (existing) return { ok: true, message: t("\"{name}\" ya tiene su carpeta: {existing}.", { name, existing }), path: existing, created: false, command: null };

  const top = (await git(root, ["rev-parse", "--show-toplevel"])).out || root;
  const dir = join(dirname(top), `${basename(top)}.worktrees`, name.replace(/[^A-Za-z0-9._-]+/g, "_"));
  const args = remote && !local ? ["worktree", "add", "--track", "-b", name, dir, `${remote}/${name}`] : ["worktree", "add", dir, name];
  const manual = `git ${args.join(" ")}`;
  if (existsSync(dir)) return fail(t("Ya existe {dir} y no es un worktree de \"{name}\"; no lo toqué.", { dir, name }), manual);
  mkdirSync(dirname(dir), { recursive: true });
  const r = await git(root, args, 60_000);
  if (!r.ok) return fail(t("No se pudo crear el worktree de \"{name}\": {v}.", { name, v: firstLine(r.err) || t("error desconocido") }), manual);
  return { ok: true, message: t("Worktree creado en {dir}.", { dir }), path: dir, created: true, command: null };
}
