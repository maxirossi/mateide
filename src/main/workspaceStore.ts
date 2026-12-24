import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { app } from "electron";
import { t } from "../i18n/index.ts";

// Local persistence of Workspaces (cards over git worktrees): which worktrees were adopted, their name and whether they are archived. Local to this machine and user; it never goes inside the repo, and
// it holds no code or evidence. A worktree is identified by its git admin name (`.git/worktrees/<name>`), not by its path
// or branch, so moving the folder or renaming the branch does not create a second card.

export interface WsRecord {
  /** Stable id inside one repo: "main" or the git admin name of the worktree. */
  id: string;
  name: string;
  /** Last path git reported; informational, the live path always comes from git. */
  path: string;
  branch: string | null;
  archived: boolean;
  adoptedAt: number;
}

interface FileShape { version: 1; repos: Record<string, WsRecord[]> }

const file = () => join(app.getPath("userData"), "workspaces.json");

/** `problem` is set when the file existed but could not be read: it was kept aside and the list starts empty. */
let problem: string | null = null;
export const storeProblem = () => problem;

function read(): FileShape {
  const path = file();
  if (!existsSync(path)) return { version: 1, repos: {} };
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8"));
    if (parsed?.version === 1 && parsed.repos && typeof parsed.repos === "object") return parsed as FileShape;
    throw new Error(t("formato desconocido"));
  } catch (e) {
    // Never overwrite what cannot be read: move it aside so nothing is silently lost.
    try {
      renameSync(path, `${path}.corrupt-${Date.now()}`);
    } catch {
      /* nothing else to do */
    }
    problem = t("workspaces.json no se pudo leer ({v}); se guardó una copia aparte y se empezó vacío.", { v: e instanceof Error ? e.message : String(e) });
    return { version: 1, repos: {} };
  }
}

function write(data: FileShape): void {
  const path = file();
  const tmp = `${path}.tmp`;
  writeFileSync(tmp, JSON.stringify(data, null, 1), { mode: 0o600 });
  renameSync(tmp, path); // atomic: a crash leaves the old file or the new one, never half of it
}

export const recordsOf = (repoId: string): WsRecord[] => read().repos[repoId] ?? [];

/** Read-modify-write in one synchronous step (the main process is single-threaded, so there is no interleaving). */
export function mutate<T>(repoId: string, fn: (records: WsRecord[]) => T): T {
  const data = read();
  const list = data.repos[repoId] ?? [];
  const out = fn(list);
  data.repos[repoId] = list;
  write(data);
  return out;
}
