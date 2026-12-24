import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { app } from "electron";
import type { DbPresentation, DbSnapshot, DiagramStale } from "../../shared";
import { DEFAULT_DIAGRAM_LIMITS } from "../../shared";
import { gitInfo } from "../diagrams/analyze";
import { takeInventory } from "../diagrams/inventory";
import { atomicWrite, repoKey } from "../diagrams/store";
import { DB_SCHEMA_VERSION, validateDb } from "./analyzeDb";
import { acceptDbFile, DB_ANALYZER_VERSION } from "./formats";
import { t } from "../../i18n/index.ts";

// <userData>/database/<repo key>/schema.json (+ view.json). Per repo/worktree (the key comes from the real path), never inside the repo.
const dirFor = (root: string, base?: string) => {
  const d = join(base ?? join(app.getPath("userData"), "database"), repoKey(root));
  mkdirSync(d, { recursive: true });
  return d;
};

export function saveDb(root: string, s: DbSnapshot, base?: string) {
  const p = validateDb(s);
  if (p.length) throw new Error(t("Esquema inválido: {v}", { v: p[0] }));
  atomicWrite(join(dirFor(root, base), "schema.json"), JSON.stringify(s));
}
export function loadDb(root: string, base?: string): DbSnapshot | null {
  try {
    const s = JSON.parse(readFileSync(join(dirFor(root, base), "schema.json"), "utf8")) as DbSnapshot;
    return s.schemaVersion === DB_SCHEMA_VERSION ? s : null;
  } catch {
    return null;
  }
}
export const defaultDbPresentation = (): DbPresentation => ({ positions: {}, expanded: [], viewport: null, chainId: null, showSuggested: false });
export function savePresentationDb(root: string, p: DbPresentation, base?: string): boolean {
  if (!existsSync(join(dirFor(root, base), "schema.json"))) return false;
  const clean: DbPresentation = {
    positions: Object.fromEntries(Object.entries(p.positions ?? {}).filter(([, v]) => v && Number.isFinite(v.x) && Number.isFinite(v.y)).slice(0, 5000)),
    expanded: (Array.isArray(p.expanded) ? p.expanded : []).filter((x) => typeof x === "string").slice(0, 5000),
    viewport: p.viewport && [p.viewport.x, p.viewport.y, p.viewport.zoom].every(Number.isFinite) ? p.viewport : null,
    chainId: typeof p.chainId === "string" ? p.chainId : null, showSuggested: p.showSuggested === true,
  };
  atomicWrite(join(dirFor(root, base), "view.json"), JSON.stringify(clean));
  return true;
}
export function loadPresentationDb(root: string, base?: string): DbPresentation {
  try { return { ...defaultDbPresentation(), ...(JSON.parse(readFileSync(join(dirFor(root, base), "view.json"), "utf8")) as DbPresentation) }; } catch { return defaultDbPresentation(); }
}

/** Stale when source files changed (uncommitted too), appeared or vanished, the branch/HEAD moved, or the analyzer version changed. */
export function stalenessDb(root: string, s: DbSnapshot): DiagramStale {
  const reasons: string[] = []; const modified: string[] = []; const removed: string[] = []; const added: string[] = [];
  let inv;
  try { inv = takeInventory(root, s.scope, DEFAULT_DIAGRAM_LIMITS, () => false, acceptDbFile); } catch { return { stale: true, reasons: [t("No se pudo leer el repositorio para comprobar cambios.")], added, removed, modified }; }
  const now = new Map(inv.files.map((f) => [f.rel, f]));
  for (const m of s.manifest) {
    const cur = now.get(m.relativePath);
    if (!cur) removed.push(m.relativePath);
    else if (cur.size !== m.size || cur.mtimeMs !== m.mtimeMs) {
      try { if (createHash("sha1").update(readFileSync(cur.abs)).digest("hex") !== m.hash) modified.push(m.relativePath); } catch { modified.push(m.relativePath); }
    }
  }
  const had = new Set(s.manifest.map((m) => m.relativePath));
  for (const rel of now.keys()) if (!had.has(rel)) added.push(rel);
  if (modified.length) reasons.push(t("{n} archivo(s) modificado(s)", { n: modified.length }));
  if (added.length) reasons.push(t("{n} archivo(s) nuevo(s)", { n: added.length }));
  if (removed.length) reasons.push(t("{n} archivo(s) eliminado(s) o renombrado(s)", { n: removed.length }));
  const g = gitInfo(root);
  if (g.branch !== s.branch) reasons.push(t("cambió la rama ({v} → {v2})", { v: s.branch ?? t("sin rama"), v2: g.branch ?? t("sin rama") }));
  else if (g.head !== s.headCommit) reasons.push(t("hay commits nuevos"));
  if (s.analyzerVersions["db-sql"] !== DB_ANALYZER_VERSION) reasons.push(t("cambió la versión del analizador"));
  return { stale: reasons.length > 0, reasons, added: added.slice(0, 50), removed: removed.slice(0, 50), modified: modified.slice(0, 50) };
}
void statSync;
