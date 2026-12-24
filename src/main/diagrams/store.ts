import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { app } from "electron";
import type { DiagramMeta, DiagramPresentation, DiagramSnapshot, DiagramStale } from "../../shared";
import { DEFAULT_DIAGRAM_LIMITS } from "../../shared";
import { gitInfo } from "./analyze";
import { ARCH_ANALYZER_VERSION } from "./archGraph";
import { takeInventory } from "./inventory";
import { JS_ANALYZER_VERSION } from "./jsExtractor";
import { SCHEMA_VERSION, validateSnapshot } from "./validate";
import { t } from "../../i18n/index.ts";

// Local persistence: <userData>/diagrams/<repoKey>/<id>.json (facts) and <id>.view.json (presentation). Never inside the analysed
// repo. Writes are atomic (temp file + rename), so a crash or a failed regeneration never leaves a half-written or lost diagram.

export const diagramsDir = (base = join(app.getPath("userData"), "diagrams")) => base;
export const repoKey = (root: string) => {
  let r = root;
  try {
    r = realpathSync(root);
  } catch {
    /* use as given */
  }
  return createHash("sha1").update(r).digest("hex").slice(0, 16);
};
const dirFor = (root: string, base?: string) => {
  const d = join(diagramsDir(base), repoKey(root));
  mkdirSync(d, { recursive: true });
  return d;
};
const safeId = (id: string) => /^[A-Za-z0-9-]{8,64}$/.test(id);

export function atomicWrite(file: string, data: string) {
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, data);
  renameSync(tmp, file);
}

export const defaultPresentation = (): DiagramPresentation => ({ collapsed: [], positions: {}, viewport: null, filters: { assertions: ["static", "declared", "inferred"], bases: ["code", "config", "docs"], kinds: [] } });

export function saveSnapshot(root: string, snap: DiagramSnapshot, base?: string): DiagramSnapshot {
  const problems = validateSnapshot(snap);
  if (problems.length) throw new Error(t("Snapshot inválido: {v}", { v: problems[0] }));
  if (!snap.id) snap = { ...snap, id: randomUUID() };
  if (!safeId(snap.id)) throw new Error(t("Id de diagrama inválido."));
  atomicWrite(join(dirFor(root, base), `${snap.id}.json`), JSON.stringify(snap));
  return snap;
}

export function loadSnapshot(root: string, id: string, base?: string): DiagramSnapshot | null {
  if (!safeId(id)) return null;
  try {
    const s = JSON.parse(readFileSync(join(dirFor(root, base), `${id}.json`), "utf8")) as DiagramSnapshot;
    if (s.schemaVersion !== SCHEMA_VERSION || s.id !== id) return null;
    return s;
  } catch {
    return null;
  }
}

export function listSnapshots(root: string, base?: string): DiagramMeta[] {
  const d = dirFor(root, base);
  const out: DiagramMeta[] = [];
  for (const f of readdirSync(d)) {
    if (!f.endsWith(".json") || f.endsWith(".view.json")) continue;
    const s = loadSnapshot(root, f.slice(0, -5), base);
    if (s) out.push({ id: s.id, title: s.title, view: s.view, scope: s.scope, branch: s.branch, createdAt: s.createdAt, nodes: s.nodes.length, edges: s.edges.length, partial: s.coverage.partial });
  }
  return out.sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1));
}

export function renameSnapshot(root: string, id: string, title: string, base?: string): boolean {
  const s = loadSnapshot(root, id, base);
  if (!s) return false;
  s.title = title.trim().slice(0, 120) || s.title;
  atomicWrite(join(dirFor(root, base), `${id}.json`), JSON.stringify(s));
  return true;
}

export function deleteSnapshot(root: string, id: string, base?: string) {
  if (safeId(id)) for (const f of [`${id}.json`, `${id}.view.json`]) rmSync(join(dirFor(root, base), f), { force: true });
}

export function savePresentation(root: string, id: string, p: DiagramPresentation, base?: string): boolean {
  if (!safeId(id) || !existsSync(join(dirFor(root, base), `${id}.json`))) return false;
  const clean: DiagramPresentation = {
    collapsed: (Array.isArray(p.collapsed) ? p.collapsed : []).filter((x) => typeof x === "string").slice(0, 5000),
    positions: Object.fromEntries(Object.entries(p.positions ?? {}).filter(([, v]) => v && Number.isFinite(v.x) && Number.isFinite(v.y)).slice(0, 5000)),
    viewport: p.viewport && [p.viewport.x, p.viewport.y, p.viewport.zoom].every(Number.isFinite) ? p.viewport : null,
    filters: { assertions: (p.filters?.assertions ?? []).filter((a) => ["static", "declared", "inferred"].includes(a)), bases: (p.filters?.bases ?? []).filter((a) => ["code", "config", "docs"].includes(a)), kinds: (p.filters?.kinds ?? []).filter((k) => typeof k === "string").slice(0, 200) },
  };
  atomicWrite(join(dirFor(root, base), `${id}.view.json`), JSON.stringify(clean));
  return true;
}

export function loadPresentation(root: string, id: string, base?: string): DiagramPresentation {
  try {
    return { ...defaultPresentation(), ...(JSON.parse(readFileSync(join(dirFor(root, base), `${id}.view.json`), "utf8")) as DiagramPresentation) };
  } catch {
    return defaultPresentation();
  }
}

/** Compares a snapshot to the working tree: files changed (uncommitted too), added, removed, branch/HEAD moves, analyzer or exclusion changes. */
export function staleness(root: string, s: DiagramSnapshot): DiagramStale {
  const reasons: string[] = [];
  const modified: string[] = [];
  const removed: string[] = [];
  const added: string[] = [];
  let inv;
  try {
    inv = takeInventory(root, s.scope, DEFAULT_DIAGRAM_LIMITS);
  } catch {
    return { stale: true, reasons: [t("No se pudo leer el repositorio para comprobar cambios.")], added, removed, modified };
  }
  const now = new Map(inv.files.map((f) => [f.rel, f]));
  const docNames = new Set(["README.md", "ARCHITECTURE.md", "docs/architecture.md"]);
  for (const m of s.manifest) {
    if (docNames.has(m.relativePath)) {
      try {
        const st = statSync(join(root, m.relativePath));
        if (st.size !== m.size && Math.abs(st.mtimeMs - m.mtimeMs) > 1) modified.push(m.relativePath);
      } catch {
        removed.push(m.relativePath);
      }
      continue;
    }
    const cur = now.get(m.relativePath);
    if (!cur) removed.push(m.relativePath);
    else if (cur.size !== m.size || cur.mtimeMs !== m.mtimeMs) {
      try {
        if (createHash("sha1").update(readFileSync(cur.abs)).digest("hex") !== m.hash) modified.push(m.relativePath);
      } catch {
        modified.push(m.relativePath);
      }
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
  if (s.analyzerVersions["js-ts"] !== JS_ANALYZER_VERSION || (s.view === "architecture" && s.analyzerVersions.arch !== ARCH_ANALYZER_VERSION)) reasons.push(t("cambió la versión del analizador"));
  return { stale: reasons.length > 0, reasons, added: added.slice(0, 50), removed: removed.slice(0, 50), modified: modified.slice(0, 50) };
}
