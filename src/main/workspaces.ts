import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { devNull } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import type { WorkspaceInfo, WorkspacesResult, WsCreatePreview, WsCreateRequest, WsCreateResult, WsDiagnosis, WsOpResult } from "../shared";
import { observer } from "./observe/instance";
import { isValidRef } from "./source";
import { terminalCounts } from "./terminal";
import { mutate, recordsOf, storeProblem, type WsRecord } from "./workspaceStore";
import { t } from "../i18n/index.ts";

// Read-only inventory of the git worktrees of the opened repo. It never creates, moves or removes anything and never
// runs a script of the repo. Git is called without a shell and with a timeout; a worktree that cannot be read is
// reported with its problem instead of being dropped.

const ENV = { ...process.env, LC_ALL: "C", GIT_OPTIONAL_LOCKS: "0" };
const MAX_CHANGE_LINES = 200;
const STATUS_CONCURRENCY = 6;
const ACTIVE_WINDOW_MS = 10 * 60_000;

function git(cwd: string, args: string[], timeout = 8000): Promise<string | null> {
  return new Promise((resolve) => {
    execFile("git", args, { cwd, encoding: "utf8", timeout, maxBuffer: 8 * 1024 * 1024, env: ENV }, (error, stdout) => resolve(error ? null : String(stdout)));
  });
}

const real = (p: string): string => {
  try {
    return realpathSync(p);
  } catch {
    return p;
  }
};

interface Raw { path: string; head: string; branch: string | null; detached: boolean; bare: boolean; locked: string | null; prunable: string | null }

/** Parses `git worktree list --porcelain -z`: NUL-terminated fields, an empty field ends a record (paths may hold any character). */
export function parseWorktrees(out: string): Raw[] {
  const list: Raw[] = [];
  let cur: Raw | null = null;
  for (const f of out.split("\0")) {
    if (f === "") {
      if (cur) list.push(cur);
      cur = null;
      continue;
    }
    const sp = f.indexOf(" ");
    const key = sp < 0 ? f : f.slice(0, sp);
    const val = sp < 0 ? "" : f.slice(sp + 1);
    if (key === "worktree") cur = { path: val, head: "", branch: null, detached: false, bare: false, locked: null, prunable: null };
    else if (!cur) continue;
    else if (key === "HEAD") cur.head = val.slice(0, 8);
    else if (key === "branch") cur.branch = val.replace(/^refs\/heads\//, "");
    else if (key === "detached") cur.detached = true;
    else if (key === "bare") cur.bare = true;
    else if (key === "locked") cur.locked = val || t("bloqueado");
    else if (key === "prunable") cur.prunable = val || t("podable");
  }
  if (cur) list.push(cur);
  return list;
}

/** Counts of tracked and untracked entries from `git status --porcelain=v1 -z`. */
export function countChanges(out: string): { tracked: number; untracked: number } {
  let tracked = 0;
  let untracked = 0;
  const parts = out.split("\0");
  for (let i = 0; i < parts.length; i++) {
    const e = parts[i];
    if (e.length < 3) continue;
    if (e.startsWith("??")) untracked++;
    else if (e.startsWith("!!")) continue;
    else {
      tracked++;
      if (e[0] === "R" || e[0] === "C") i++; // a rename carries its origin as the next field
    }
  }
  return { tracked, untracked };
}

interface Inventory { raws: (Raw & { id: string })[]; top: string; repoId: string; commonDir: string }

/** Admin name of each worktree: the folder under `<common>/worktrees` whose `gitdir` file points at the worktree's `.git`. */
function adminNames(commonDir: string): Map<string, string> {
  const out = new Map<string, string>();
  const dir = join(commonDir, "worktrees");
  let names: string[] = [];
  try {
    names = readdirSync(dir);
  } catch {
    return out;
  }
  for (const n of names) {
    try {
      const target = readFileSync(join(dir, n, "gitdir"), "utf8").trim();
      out.set(dirname(target), n); // `<worktree>/.git` → the worktree folder
    } catch {
      /* a half-written admin folder: skip it */
    }
  }
  return out;
}

async function inventory(root: string): Promise<Inventory | null> {
  const [list, top, common] = await Promise.all([git(root, ["worktree", "list", "--porcelain", "-z"]), git(root, ["rev-parse", "--show-toplevel"]), git(root, ["rev-parse", "--path-format=absolute", "--git-common-dir"])]);
  if (list === null || top === null || common === null) return null;
  const commonDir = real(common.trim());
  const admin = adminNames(commonDir);
  const raws = parseWorktrees(list).map((r, i) => ({
    ...r,
    // The first entry git lists is always the main worktree. For the others, fall back to a hash of the path only when git left no admin folder.
    id: i === 0 ? "main" : admin.get(r.path) ?? `p-${createHash("sha1").update(r.path).digest("hex").slice(0, 10)}`,
  }));
  return { raws, top: real(top.trim()), repoId: commonDir, commonDir };
}

// The observation service asks where the worktrees of a repo are; this module owns that knowledge (git inventory).
const scopeOf = (inv: Inventory) => ({ repoId: inv.repoId, worktrees: inv.raws.filter((r) => !r.bare && existsSync(r.path)).map((r) => ({ id: r.id, path: r.path, branch: r.branch })) });
const inGit = (dir: string): boolean => existsSync(join(dir, ".git")) || (dirname(dir) !== dir && inGit(dirname(dir)));

/** A folder outside git is watched as its only workspace. A repo git could not read gives null, so the last good list is kept. */
export async function observedScope(root: string) {
  const inv = await inventory(root);
  if (inv) return scopeOf(inv);
  if (!existsSync(root) || inGit(real(root))) return null;
  return { repoId: real(root), worktrees: [{ id: "main", path: real(root), branch: null }] };
}
observer.setResolver(observedScope);

/** Whatever just read git's worktree list hands it to the observation service too: a worktree created outside the app shows up now, not in 30 s. */
const share = (root: string, inv: Inventory | null): void => {
  if (inv) observer.offerScope(root, scopeOf(inv));
};

/** Runs `fn` over `items` with at most `limit` in flight, keeping order (a repo can have hundreds of worktrees). */
async function pooled<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (next < items.length) {
        const i = next++;
        out[i] = await fn(items[i]);
      }
    }),
  );
  return out;
}

export async function listWorkspaces(root: string, owner: number | undefined): Promise<WorkspacesResult> {
  const inv = await inventory(root);
  share(root, inv);
  if (!inv) return { ok: false, error: t("No se pudo leer los worktrees (¿es un repo git?).") };
  const terms = owner === undefined ? new Map<string, number>() : terminalCounts(owner);
  const records = recordsOf(inv.repoId);
  const now = Date.now();
  const observed = await observer.sessions(root); // one shared registry: Live Tasks and this view never scan the same files twice
  const workspaces = await pooled(
    inv.raws,
    STATUS_CONCURRENCY,
    async (r): Promise<WorkspaceInfo> => {
      const missing = !r.bare && !existsSync(r.path);
      const readable = !missing && !r.bare;
      const out = readable ? await git(r.path, ["status", "--porcelain=v1", "-z", "--untracked-files=normal"]) : null;
      let liveSessions = 0;
      let lastActivityMs: number | null = null;
      if (readable) {
        // Only sessions the observation service attributes to this worktree (by the folder each transcript says it ran in).
        const mine = observed.filter((s) => s.worktreeId.value === r.id);
        lastActivityMs = mine.reduce<number | null>((m, s) => (m === null || s.lastActivityMs > m ? s.lastActivityMs : m), null);
        liveSessions = mine.filter((s) => now - s.lastActivityMs < ACTIVE_WINDOW_MS).length;
      }
      const rec = records.find((x) => x.id === r.id);
      return {
        id: r.id,
        adopted: !!rec,
        name: rec?.name ?? null,
        archived: rec?.archived ?? false,
        orphan: false,
        path: r.path,
        branch: r.branch,
        detached: r.detached,
        bare: r.bare,
        head: r.head,
        current: real(r.path) === inv.top,
        missing,
        locked: r.locked,
        prunable: r.prunable,
        changes: out === null ? null : countChanges(out),
        liveSessions,
        terminals: terms.get(r.path) ?? 0,
        lastActivityMs,
      };
    },
  );
  // Cards whose worktree git no longer lists: shown with their problem so the person can archive them or repair the link.
  const listed = new Set(inv.raws.map((r) => r.id));
  for (const rec of records.filter((x) => !listed.has(x.id))) {
    workspaces.push({ id: rec.id, adopted: true, name: rec.name, archived: rec.archived, orphan: true, path: rec.path, branch: rec.branch, detached: false, bare: false, head: "", current: false, missing: true, locked: null, prunable: null, changes: null, liveSessions: 0, terminals: 0, lastActivityMs: null });
  }
  return { ok: true, queriedAt: now, repoRoot: inv.top, workspaces, storeProblem: storeProblem() };
}

/** A usable (existing, non-bare) worktree by its stable id, with the repo identity the local stores key on. */
export async function resolveWorkspace(root: string, id: unknown): Promise<{ id: string; path: string; branch: string | null; repoId: string } | null> {
  if (typeof id !== "string") return null;
  const inv = await inventory(root);
  const w = inv?.raws.find((r) => r.id === id);
  return inv && w && !w.bare && existsSync(w.path) ? { id: w.id, path: w.path, branch: w.branch, repoId: inv.repoId } : null;
}

/** The path must be one git lists for this repo: the renderer cannot point the app at an arbitrary folder. */
export async function knownWorkspace(root: string, path: unknown): Promise<string | null> {
  if (typeof path !== "string" || !path) return null;
  const inv = await inventory(root);
  return inv?.raws.find((r) => !r.bare && r.path === path && existsSync(r.path))?.path ?? null;
}

export async function workspaceChanges(root: string, path: unknown): Promise<{ ok: true; lines: string[]; truncated: boolean } | { ok: false; error: string }> {
  const dir = await knownWorkspace(root, path);
  if (!dir) return { ok: false, error: t("Ese worktree no está en el inventario del repo (¿se movió o se borró?).") };
  const out = await git(dir, ["status", "--porcelain=v1", "-z", "--untracked-files=normal"]);
  if (out === null) return { ok: false, error: t("No se pudo leer el estado del árbol.") };
  const lines = out.split("\0").filter((l) => l.length > 2);
  return { ok: true, lines: lines.slice(0, MAX_CHANGE_LINES), truncated: lines.length > MAX_CHANGE_LINES };
}

/** Every other checked-out worktree of the repo. `root` itself is left out. */
export async function otherWorktrees(root: string): Promise<{ id: string; path: string; branch: string | null }[]> {
  const inv = await inventory(root);
  if (!inv) return [];
  const here = real(root);
  return inv.raws.filter((r) => !r.bare && existsSync(r.path) && real(r.path) !== here).map((r) => ({ id: r.id, path: r.path, branch: r.branch }));
}

// ---- Operations -----------------------------------------------------------------------------------------------------
// Adopting and archiving only write Mate's own local file. Creating a worktree and repairing a moved one are the
// only operations that change git metadata; both are previewed with their exact command and neither runs repo scripts.

const SAFE_ID = /^[A-Za-z0-9._/-]+$/;
const fail = (error: string): { ok: false; error: string } => ({ ok: false, error });

interface Run { ok: boolean; out: string; err: string; timedOut: boolean; code: number | null }
function gitRun(cwd: string, args: string[], timeout = 60_000): Promise<Run> {
  return new Promise((resolveRun) => {
    execFile("git", args, { cwd, encoding: "utf8", timeout, maxBuffer: 8 * 1024 * 1024, env: ENV }, (error, stdout, stderr) => {
      const e = error as (NodeJS.ErrnoException & { killed?: boolean; code?: number | string }) | null;
      resolveRun({ ok: !e, out: String(stdout).trim(), err: String(stderr).trim(), timedOut: !!e?.killed, code: e ? (typeof e.code === "number" ? e.code : null) : 0 });
    });
  });
}
const firstLine = (s: string) => s.split("\n").find((l) => l.trim() && !/^(From|hint:)/.test(l.trim()))?.trim() ?? "";

export async function adoptWorkspace(root: string, path: unknown, name?: unknown): Promise<WsOpResult> {
  const inv = await inventory(root);
  if (!inv) return fail(t("No se pudo leer los worktrees."));
  const wt = inv.raws.find((r) => r.path === path);
  if (!wt) return fail(t("Ese worktree no está en el inventario del repo."));
  if (wt.bare) return fail(t("Un repositorio bare no tiene árbol de trabajo para adoptar."));
  if (!existsSync(wt.path)) return fail(t("La carpeta no existe; primero reconciliá su ubicación."));
  const label = typeof name === "string" && name.trim() ? name.trim().slice(0, 80) : wt.branch ?? basename(wt.path);
  return mutate(inv.repoId, (list): WsOpResult => {
    const existing = list.find((r) => r.id === wt.id);
    if (existing) {
      // One card per worktree: adopting again reuses it (and only renames it when a name was given).
      if (typeof name === "string" && name.trim()) existing.name = label;
      existing.path = wt.path;
      existing.branch = wt.branch;
      existing.archived = false;
      return { ok: true, message: t("Ese worktree ya tenía su workspace; se reutilizó.") };
    }
    list.push({ id: wt.id, name: label, path: wt.path, branch: wt.branch, archived: false, adoptedAt: Date.now() });
    return { ok: true, message: t("Workspace «{label}» adoptado. No se movió ningún archivo ni se cambió la rama.", { label }) };
  });
}

/** Hides the card from the active views. Code, history and processes are left exactly as they are. */
export async function archiveWorkspace(root: string, id: unknown, archived: boolean): Promise<WsOpResult> {
  if (typeof id !== "string") return fail(t("Datos inválidos."));
  const inv = await inventory(root);
  if (!inv) return fail(t("No se pudo leer los worktrees."));
  return mutate(inv.repoId, (list): WsOpResult => {
    const rec = list.find((r) => r.id === id);
    if (!rec) return fail(t("Ese workspace no está adoptado."));
    rec.archived = !!archived;
    return { ok: true, message: archived ? t("Ficha archivada: no se borró código ni se detuvo nada.") : t("Ficha restaurada.") };
  });
}

const createCommand = (req: WsCreateRequest) => `git -c core.hooksPath=${devNull} worktree add -b ${req.branch} ${req.dest} ${req.base}`;

export async function previewCreate(root: string, req: WsCreateRequest): Promise<WsCreatePreview> {
  const problems: string[] = [];
  const notes: string[] = [t("No se ejecutan hooks ni scripts de instalación del repo; instalá las dependencias vos cuando lo necesites.")];
  const base = typeof req?.base === "string" ? req.base : "";
  const branch = typeof req?.branch === "string" ? req.branch.trim() : "";
  const dest = typeof req?.dest === "string" ? req.dest : "";
  const clean: WsCreateRequest = { base, branch, dest };
  const done = (): WsCreatePreview => ({ ok: problems.length === 0, command: createCommand(clean), problems, notes });
  const inv = await inventory(root);
  if (!inv) return { ok: false, command: createCommand(clean), problems: [t("No se pudo leer el repo.")], notes: [] };

  if (!isValidRef(base)) problems.push(t("Elegí una base de la lista de branches."));
  else if (!(await gitRun(root, ["rev-parse", "--verify", "--quiet", `${base}^{commit}`], 8000)).ok) problems.push(t("La base ya no existe."));

  if (!branch || branch.startsWith("-") || branch.includes("@{") || !(await gitRun(root, ["check-ref-format", `refs/heads/${branch}`], 8000)).ok) problems.push(t("El nombre de la rama no es válido para git."));
  else {
    if ((await gitRun(root, ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`], 8000)).ok) {
      const at = inv.raws.find((r) => r.branch === branch);
      problems.push(at ? t("La rama «{branch}» ya está en uso en {path}: adoptá ese worktree en vez de crear otro.", { branch, path: at.path }) : t("La rama «{branch}» ya existe: elegí otro nombre.", { branch }));
    }
  }

  if (!isAbsolute(dest)) problems.push(t("El destino tiene que ser una ruta absoluta."));
  else {
    const abs = resolve(dest);
    clean.dest = abs;
    const rel = relative(inv.top, abs);
    if (rel === "" || (!rel.startsWith("..") && !isAbsolute(rel))) problems.push(t("El destino no puede estar dentro del repo."));
    else if (inv.raws.some((r) => r.path === abs)) problems.push(t("Ese destino ya es un worktree del repo."));
    else if (existsSync(abs)) {
      try {
        if (!statSync(abs).isDirectory()) problems.push(t("El destino existe y no es una carpeta."));
        else if (readdirSync(abs).length > 0) problems.push(t("El destino existe y no está vacío; no lo toco."));
      } catch {
        problems.push(t("No se pudo leer el destino."));
      }
    } else {
      let up = dirname(abs);
      while (!existsSync(up) && dirname(up) !== up) up = dirname(up);
      try {
        if (!statSync(up).isDirectory()) problems.push(t("Una carpeta del camino al destino no es una carpeta."));
      } catch {
        problems.push(t("No se pudo comprobar el camino al destino."));
      }
    }
  }
  return done();
}

export async function createWorkspace(root: string, req: WsCreateRequest): Promise<WsCreateResult> {
  const branch = typeof req?.branch === "string" ? req.branch.trim() : "";
  const dest = typeof req?.dest === "string" && isAbsolute(req.dest) ? resolve(req.dest) : "";
  // Reconcile first: a previous attempt may have created it even if the app never saw the answer.
  const before = await inventory(root);
  const already = before?.raws.find((r) => r.path === dest && r.branch === branch);
  const finish = async (status: "created" | "adopted-existing", message: string): Promise<WsCreateResult> => {
    const inv = await inventory(root);
    const wt = inv?.raws.find((r) => r.path === dest && r.branch === branch);
    if (!inv || !wt) return { status: "uncertain", message: t("Git no confirma el worktree; actualizá el inventario antes de reintentar."), id: null, path: dest || null };
    mutate(inv.repoId, (list) => {
      let rec: WsRecord | undefined = list.find((r) => r.id === wt.id);
      if (!rec) list.push((rec = { id: wt.id, name: "", path: wt.path, branch: wt.branch, archived: false, adoptedAt: Date.now() }));
      rec.name = (typeof req.name === "string" && req.name.trim() ? req.name.trim().slice(0, 80) : rec.name) || branch;
    });
    return { status, message, id: wt.id, path: wt.path };
  };
  if (already) return finish("adopted-existing", t("Ese worktree ya existía: se reutilizó en vez de crear otro."));

  const preview = await previewCreate(root, { ...req, branch, dest });
  if (!preview.ok) return { status: "failed", message: preview.problems.join(" "), id: null, path: null };
  const r = await gitRun(root, ["-c", `core.hooksPath=${devNull}`, "worktree", "add", "-b", branch, dest, req.base]);
  if (r.ok) return finish("created", t("Worktree creado en {dest}.", { dest }));
  // The command reported failure; trust git's inventory over its exit status before saying anything.
  const after = await inventory(root);
  if (after?.raws.some((x) => x.path === dest && x.branch === branch)) return finish("adopted-existing", t("Git terminó de crearlo aunque avisó un error; se reutilizó."));
  if (r.timedOut) return { status: "uncertain", message: t("El comando tardó demasiado y no se sabe cómo terminó. Actualizá el inventario antes de reintentar."), id: null, path: dest };
  return { status: "failed", message: t("No se pudo crear el worktree: {v}. El borrador se conserva.", { v: firstLine(r.err) || t("error desconocido") }), id: null, path: null };
}

export async function repairWorkspace(root: string, id: unknown, newPath: unknown): Promise<WsOpResult> {
  if (typeof id !== "string" || id === "main" || typeof newPath !== "string" || !isAbsolute(newPath)) return fail(t("Datos inválidos."));
  const inv = await inventory(root);
  if (!inv) return fail(t("No se pudo leer los worktrees."));
  const listed = inv.raws.find((r) => r.id === id);
  const rec = recordsOf(inv.repoId).find((r) => r.id === id);
  if (!listed && !rec) return fail(t("Ese worktree no existe en el repo."));
  if (listed && existsSync(listed.path)) return fail(t("Ese worktree no está ausente: nada que reconciliar."));
  const target = resolve(newPath);
  // The folder must really be this worktree: its `.git` file has to point at git's admin folder for this id.
  let gitdir = "";
  try {
    gitdir = /^gitdir:\s*(.+)$/m.exec(readFileSync(join(target, ".git"), "utf8"))?.[1].trim() ?? "";
  } catch {
    return fail(t("Esa carpeta no es un worktree (no tiene archivo .git)."));
  }
  if (real(gitdir) !== real(join(inv.commonDir, "worktrees", id))) return fail(t("Esa carpeta pertenece a otro worktree u otro repo; no es la que se movió."));
  const r = await gitRun(root, ["worktree", "repair", target], 30_000);
  if (!r.ok) return fail(t("git no pudo reparar el vínculo: {v}.", { v: firstLine(r.err) || t("error desconocido") }));
  const after = await inventory(root);
  return after?.raws.find((x) => x.id === id)?.path === target ? { ok: true, message: t("Ubicación reconciliada: {target}.", { target }) } : fail(t("Git no confirma la nueva ubicación; actualizá el inventario."));
}

export async function diagnoseWorkspace(root: string, id: unknown, owner: number | undefined): Promise<{ ok: true; diagnosis: WsDiagnosis } | { ok: false; error: string }> {
  if (typeof id !== "string") return fail(t("Datos inválidos."));
  const inv = await inventory(root);
  const wt = inv?.raws.find((r) => r.id === id);
  if (!inv || !wt) return fail(t("Ese worktree no está en el inventario."));
  const notes: string[] = [];
  const base: WsDiagnosis = { changes: null, locked: wt.locked, unpushed: null, upstream: null, reachableFromDefault: null, defaultBranch: null, sessions: [], terminals: owner === undefined ? 0 : terminalCounts(owner).get(wt.path) ?? 0, notes };
  if (wt.bare || !existsSync(wt.path)) {
    notes.push(t("La carpeta no está disponible: no se pudo leer su estado."));
    return { ok: true, diagnosis: base };
  }
  const st = await git(wt.path, ["status", "--porcelain=v1", "-z", "--untracked-files=normal"]);
  base.changes = st === null ? null : countChanges(st);
  const up = await gitRun(wt.path, ["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}"], 8000);
  if (up.ok && up.out) {
    base.upstream = up.out;
    const n = await gitRun(wt.path, ["rev-list", "--count", "@{u}..HEAD"], 8000);
    base.unpushed = n.ok ? Number(n.out) : null;
  } else notes.push(t("La rama no tiene upstream: no se puede saber si su trabajo está publicado."));
  base.defaultBranch = (await gitRun(root, ["symbolic-ref", "--short", "refs/remotes/origin/HEAD"], 8000)).out.replace(/^origin\//, "") || null;
  if (base.defaultBranch) {
    for (const cand of [`refs/remotes/origin/${base.defaultBranch}`, `refs/heads/${base.defaultBranch}`]) {
      if (!(await gitRun(root, ["rev-parse", "--verify", "--quiet", cand], 8000)).ok) continue;
      const anc = await gitRun(wt.path, ["merge-base", "--is-ancestor", "HEAD", cand], 8000);
      base.reachableFromDefault = anc.code === 0 ? true : anc.code === 1 ? false : null;
      break;
    }
  }
  if (base.reachableFromDefault === false) notes.push(t("HEAD no está dentro de la rama principal. Si se integró con squash esto no se detecta: no prueba que haya trabajo sin integrar."));
  base.sessions = (await observer.sessions(root)).filter((s) => s.worktreeId.value === wt.id).map((s) => ({ id: s.id, title: s.title, lastActivityMs: s.lastActivityMs }));
  notes.push(t("Antigüedad o un PR cerrado no demuestran que el árbol sea descartable."));
  return { ok: true, diagnosis: base };
}
