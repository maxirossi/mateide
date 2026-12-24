import { createHash } from "node:crypto";
import { readFileSync, realpathSync, statSync } from "node:fs";
import { posix } from "node:path";
import type { DbChain, DbChainFile, DbDetected, DbDiscrepancy, DbRef, DbRequest, DbSnapshot, DbTable } from "../../shared";
import { DEFAULT_DIAGRAM_LIMITS } from "../../shared";
import { gitInfo, normalizeScope, repoIdOf } from "../diagrams/analyze";
import { insideRoot, takeInventory } from "../diagrams/inventory";
import { acceptDbFile, classifySql, cmpOrder, DB_ANALYZER_VERSION, detectOther, dialectHits, SUPPORTED, sqlSyntaxHint, upSection, type Classified } from "./formats";
import { readPrisma } from "./prisma";
import { Reducer } from "./reduce";
import { parseStatement, splitStatements, tokenize } from "./sqlDdl";

// Pipeline: inventory → classify sources → order → extract operations → reduce state → validate. Static only: no connection,
// no execution of migrations or repo code, nothing written in the repo.

export const DB_SCHEMA_VERSION = 1;
const sha1 = (b: Buffer | string) => createHash("sha1").update(b).digest("hex");
export type DbReporter = (stage: string, message: string, counts: Record<string, number>) => void;
interface Loaded { rel: string; hash: string; text: string; lines: number; kind: string }

export function analyzeDb(root: string, req: DbRequest, report: DbReporter, cancelled: () => boolean = () => false): DbSnapshot {
  const limits = { ...DEFAULT_DIAGRAM_LIMITS, ...(req.limits ?? {}) };
  const scope = normalizeScope(req.scope);
  const realRoot = realpathSync(root);
  report("inventory", "Buscando migraciones y esquemas…", {});
  const inv = takeInventory(root, scope, limits, cancelled, acceptDbFile);
  if (cancelled()) throw new Error("cancelled");
  const warnings = [...inv.warnings];
  const loaded: Loaded[] = [];
  const manifest: DbSnapshot["manifest"] = [];
  for (const f of inv.files) {
    if (cancelled()) throw new Error("cancelled");
    if (!insideRoot(realRoot, f.abs)) continue;
    try {
      const buf = readFileSync(f.abs);
      if (buf.includes(0)) continue;
      const text = buf.toString("utf8");
      const lines = text.split("\n").length;
      loaded.push({ rel: f.rel, hash: sha1(buf), text, lines, kind: f.kind });
      manifest.push({ relativePath: f.rel, hash: sha1(buf), size: f.size, mtimeMs: f.mtimeMs, lines });
    } catch { /* unreadable: left out of the manifest */ }
  }
  const sqlFiles = loaded.filter((f) => f.kind === "sql");
  report("classify", `${sqlFiles.length} archivos SQL`, { sql: sqlFiles.length });

  // ---- detected formats without support ----
  const detected: DbDetected[] = [];
  const otherDirs = new Map<string, string>();
  for (const f of loaded.filter((x) => x.kind === "other")) { const o = detectOther(f.rel); if (o) otherDirs.set(`${o.framework}|${o.where}`, o.framework); }
  for (const key of otherDirs.keys()) { const [fw, where] = key.split("|"); detected.push({ framework: fw, supported: false, where: where || ".", note: "Detectado por la estructura de carpetas. Sus migraciones no se interpretan en esta versión: el esquema de esa fuente no se reconstruye." }); }

  // ---- group SQL by chain ----
  interface Item { f: Loaded; c: Classified }
  const groups = new Map<string, Item[]>();
  let unrecognized = 0;
  for (const f of sqlFiles) {
    const c = classifySql(f.rel, f.text);
    if (c.format === "unrecognized") { unrecognized += 1; continue; }
    (groups.get(c.chainKey) ?? groups.set(c.chainKey, []).get(c.chainKey)!).push({ f, c });
  }
  if (unrecognized) warnings.push(`${unrecognized} archivo(s) .sql con un formato que no corresponde a migraciones ni a un esquema reconocible (consultas, seeds, scripts) no se interpretaron.`);

  const configs = loaded.filter((f) => f.kind === "config");
  const chains: DbChain[] = [];
  let step = 0;
  const dataOnlySources: string[] = [];
  for (const [key, items] of [...groups.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1))) {
    if (cancelled()) throw new Error("cancelled");
    step += 1;
    const first = items[0].c;
    const dir = key.startsWith("schema:") ? posix.dirname(key.slice(7)) : key.slice(key.indexOf(":") + 1);
    const chainId = `chain_${sha1(key).slice(0, 10)}`;
    const files: DbChainFile[] = [];
    const conflicts: string[] = [];
    const cw: string[] = [];

    // dialect: configuration of the app that owns this chain first, SQL syntax as a weaker hint
    const dialectEv = new Map<string, DbRef[]>();
    for (const cf of configs) {
      const cdir = posix.dirname(cf.rel) === "." ? "" : posix.dirname(cf.rel);
      if (!(cdir === "" || dir === cdir || dir.startsWith(`${cdir}/`))) continue;
      for (const h of dialectHits(cf.rel, cf.text)) (dialectEv.get(h.dialect) ?? dialectEv.set(h.dialect, []).get(h.dialect)!).push({ file: cf.rel, startLine: h.line, endLine: h.line, fileHash: cf.hash, step: "configuración" });
    }
    const lock = configs.find((c) => posix.basename(c.rel) === "migration_lock.toml" && (dir === posix.dirname(c.rel) || dir.startsWith(posix.dirname(c.rel))));
    if (lock) { const m = /provider\s*=\s*"([^"]+)"/.exec(lock.text); if (m) { const d = m[1] === "postgres" ? "postgresql" : m[1]; (dialectEv.get(d) ?? dialectEv.set(d, []).get(d)!).push({ file: lock.rel, startLine: 1, endLine: 1, fileHash: lock.hash, step: "migration_lock.toml" }); } }
    const syntax = new Set<string>();
    for (const it of items) for (const d of sqlSyntaxHint(it.f.text)) syntax.add(d);
    let dialect = "unknown"; let dnote: string | undefined; let devidence: DbRef[] = [];
    const cfgD = [...dialectEv.keys()];
    if (cfgD.length === 1) { dialect = cfgD[0]; devidence = dialectEv.get(dialect)!.slice(0, 3); if (syntax.size && !syntax.has(dialect)) dnote = `La sintaxis de las migraciones sugiere ${[...syntax].join("/")}, pero la configuración indica ${dialect}.`; }
    else if (cfgD.length > 1) dnote = `Configuración con más de un motor (${cfgD.join(", ")}): no se elige uno.`;
    else if (syntax.size === 1) { dialect = [...syntax][0]; dnote = "Deducido solo por la sintaxis del SQL (no hay configuración que lo confirme)."; }
    else if (syntax.size > 1) dnote = `La sintaxis es compatible con varios motores (${[...syntax].join(", ")}).`;
    else dnote = "No hay evidencia del motor: se interpreta SQL estándar sin asumir uno.";

    const red = new Reducer(chainId, dialect, key.startsWith("schema:") ? "schema-file" : "migrations");
    // order
    const ups = items.filter((i) => i.c.role !== "down").sort((a, b) => {
      const rank = (r: string) => (r === "repeatable" ? 1 : 0);
      return rank(a.c.role) - rank(b.c.role) || cmpOrder(a.c.order, b.c.order) || (a.f.rel < b.f.rel ? -1 : 1);
    });
    for (const d of items.filter((i) => i.c.role === "down")) files.push({ rel: d.f.rel, hash: d.f.hash, step: d.c.label, status: "down-only", note: "Dirección de retroceso: no forma parte del esquema hacia adelante." });
    let ordering: DbChain["ordering"] = first.format === "prisma" ? "timestamp" : first.format === "schema-file" ? "single-file" : first.order[0] !== undefined && String(first.order[0]).length >= 12 ? "timestamp" : "numeric";
    // duplicates: the order between two files with the same version is not defined by the framework
    const seenV = new Map<string, Item>();
    let stopAt = -1;
    ups.forEach((it, idx) => {
      if (it.c.role === "repeatable" || first.format === "schema-file") return;
      const k = it.c.order.join(".");
      const prev = seenV.get(k);
      if (prev) { conflicts.push(`Versión duplicada ${it.c.label}: ${prev.f.rel} y ${it.f.rel}. El orden entre ellas no está definido, no se inventa uno.`); if (stopAt < 0) stopAt = Math.min(idx, ups.indexOf(prev)); }
      else seenV.set(k, it);
    });
    if (stopAt >= 0) ordering = "undefined";
    let blockedRef: DbRef | null = null;
    let interpreted = 0;
    ups.forEach((it, idx) => {
      if (cancelled()) throw new Error("cancelled");
      const f = it.f;
      const stepLabel = it.c.label;
      if (stopAt >= 0 && idx >= stopAt) {
        files.push({ rel: f.rel, hash: f.hash, step: stepLabel, status: "partial", note: "No interpretado: el orden desde la versión duplicada no está definido." });
        blockedRef ??= { file: f.rel, startLine: 1, endLine: 1, fileHash: f.hash, step: stepLabel };
        return;
      }
      const { text } = upSection(f.text);
      const before = { blockers: red.blockers.length, data: red.data, tbls: [...red.tables.values()].filter((t) => t.uncertain.length).length };
      const stmts = splitStatements(tokenize(text));
      let ddl = 0;
      for (const s of stmts) {
        const ref: DbRef = { file: f.rel, startLine: s.startLine, endLine: s.endLine, fileHash: f.hash, step: stepLabel };
        const ops = parseStatement(s);
        ddl += ops.filter((o) => !["data", "ignored", "object"].includes(o.op)).length;
        red.apply(ops, ref);
      }
      const newBlockers = red.blockers.length - before.blockers;
      const status: DbChainFile["status"] = newBlockers > 0 ? "partial" : ddl === 0 ? "data-only" : "interpreted";
      files.push({ rel: f.rel, hash: f.hash, step: stepLabel, status, ...(newBlockers > 0 ? { note: red.blockers.slice(before.blockers).map((b) => `${b.message} (línea ${b.ref.startLine})`).slice(0, 3).join("; ") } : ddl === 0 ? { note: "Sin cambios de estructura (datos u objetos no soportados)." } : {}) });
      if (status === "interpreted") interpreted++;
    });
    const tables = red.finalize();
    for (const t of tables) if (red.unknownReach === null && blockedRef) t.uncertain.push(`El orden de migraciones es ambiguo desde ${(blockedRef as DbRef).file}.`);
    const anyUncertain = tables.some((t) => t.uncertain.length > 0);
    const status: DbChain["status"] = interpreted === 0 && tables.length === 0 ? "unsupported" : (red.unknownReach || red.baselineUnknown || anyUncertain || red.conflicts.length || conflicts.length || stopAt >= 0 || red.blockers.length) ? "partial" : "interpreted";
    for (const w of red.warnings) cw.push(w);
    if (red.objects.length) cw.push(`${red.objects.length} objeto(s) que no son tablas (vistas, funciones, triggers, secuencias, tipos) se detectaron pero no se modelan.`);
    if (tables.length === 0 && red.dropped.length === 0 && files.every((f) => f.status === "data-only" || f.status === "down-only")) { dataOnlySources.push(key.startsWith("schema:") ? key.slice(7) : dir); continue; }
    const label = first.format === "schema-file" ? dir === "." ? first.label : `${dir}/${first.label}` : dir === "." ? "(raíz)" : dir;
    chains.push({
      id: chainId, label, source: key.startsWith("schema:") ? "schema-file" : "migrations", framework: first.framework,
      dialect: { value: dialect, evidence: devidence, ...(dnote ? { note: dnote } : {}) }, ordering, status, baseline: red.baselineUnknown ? "unknown" : "known",
      files: files.sort((a, b) => (a.rel < b.rel ? -1 : 1)), tables: tables.sort((a, b) => (a.name < b.name ? -1 : 1)), dropped: red.dropped, history: red.history, unsupportedObjects: red.objects,
      dataStatements: red.data, warnings: cw, conflicts: [...conflicts, ...red.conflicts], blockers: red.blockers,
    });
    report("extract", `${step}/${groups.size} orígenes`, { chains: step, files: sqlFiles.length });
  }

  if (dataOnlySources.length) warnings.push(`${dataOnlySources.length} origen(es) SQL sin cambios de estructura (solo datos/seeds): ${dataOnlySources.slice(0, 3).join(", ")}${dataOnlySources.length > 3 ? "…" : ""}.`);

  // ---- ORM sources (kept apart from the migrations) ----
  for (const f of loaded.filter((x) => x.kind === "orm")) {
    const id = `chain_${sha1(`orm:${f.rel}`).slice(0, 10)}`;
    const pr = readPrisma(f.rel, f.hash, f.text, id);
    const prov = pr.provider === "postgres" ? "postgresql" : pr.provider ?? "unknown";
    chains.push({
      id, label: f.rel, source: "orm", framework: "Prisma (schema.prisma)",
      dialect: { value: prov, evidence: pr.provider ? [{ file: f.rel, startLine: pr.providerLine, endLine: pr.providerLine, fileHash: f.hash, step: "datasource" }] : [], note: pr.provider ? undefined : "schema.prisma sin datasource.provider" },
      ordering: "declarative", status: pr.tables.length ? "interpreted" : "unsupported", baseline: "known", files: [{ rel: f.rel, hash: f.hash, step: "schema.prisma", status: pr.tables.length ? "interpreted" : "unsupported" }], tables: pr.tables, dropped: [], history: [], unsupportedObjects: [], dataStatements: 0,
      warnings: ["Esquema declarado por el ORM: puede diferir de lo que producen las migraciones. No se usa para completar el historial.", ...pr.warnings], conflicts: [], blockers: [],
    });
  }

  // ---- ORM vs migrations ----
  const discrepancies: DbDiscrepancy[] = [];
  const mig = chains.filter((c) => c.source === "migrations");
  for (const orm of chains.filter((c) => c.source === "orm" && c.tables.length)) {
    const nm = (s: string) => s.toLowerCase();
    const overlap = (c: DbChain) => c.tables.filter((t) => orm.tables.some((o) => nm(o.name) === nm(t.name))).length;
    const target = [...mig].sort((a, b) => overlap(b) - overlap(a))[0];
    if (!target || overlap(target) === 0) { if (mig.length) warnings.push(`El esquema ORM ${orm.label} no comparte tablas con ninguna cadena de migraciones: no se compara.`); continue; }
    const partialNote = target.status === "partial" ? " (la cadena de migraciones es parcial: puede deberse a lo no interpretado)" : "";
    for (const o of orm.tables) {
      const m = target.tables.find((t) => nm(t.name) === nm(o.name));
      if (!m) { discrepancies.push({ chainId: target.id, ormChainId: orm.id, kind: "table-only-in-orm", object: o.name, message: `La tabla ${o.name} está definida por el ORM pero no aparece en las migraciones interpretadas${partialNote}.`, ormRef: o.createdBy, migrationRef: null }); continue; }
      for (const c of o.columns) if (!m.columns.some((x) => nm(x.name) === nm(c.name))) discrepancies.push({ chainId: target.id, ormChainId: orm.id, kind: "column-only-in-orm", object: `${o.name}.${c.name}`, message: `La columna ${o.name}.${c.name} está en el ORM pero no en las migraciones interpretadas${partialNote}.`, ormRef: c.createdBy, migrationRef: m.createdBy });
      for (const c of m.columns) if (!o.columns.some((x) => nm(x.name) === nm(c.name))) discrepancies.push({ chainId: target.id, ormChainId: orm.id, kind: "column-only-in-migrations", object: `${o.name}.${c.name}`, message: `La columna ${o.name}.${c.name} está en las migraciones pero no en el modelo ORM.`, ormRef: o.createdBy, migrationRef: c.createdBy });
    }
    for (const t of target.tables) if (!orm.tables.some((o) => nm(o.name) === nm(t.name))) discrepancies.push({ chainId: target.id, ormChainId: orm.id, kind: "table-only-in-migrations", object: t.name, message: `La tabla ${t.name} está en las migraciones pero no en el modelo ORM.`, ormRef: null, migrationRef: t.createdBy });
  }

  // ---- detected / supported summary ----
  const supportedSeen = new Set<string>();
  for (const c of chains) if (!supportedSeen.has(c.framework)) { supportedSeen.add(c.framework); detected.push({ framework: c.framework, supported: true, where: c.label, note: SUPPORTED.find((s) => s.framework.startsWith(c.framework.split(" ")[0]))?.note ?? "Interpretado." }); }
  if (chains.length === 0 && detected.length === 0) warnings.push("No se encontraron migraciones, archivos de esquema SQL ni schema.prisma en el alcance elegido.");

  // changes while analysing
  const changed: string[] = [];
  for (const m of manifest) {
    try {
      const st = statSync(`${root}/${m.relativePath}`);
      if (st.size !== m.size || st.mtimeMs !== m.mtimeMs) if (sha1(readFileSync(`${root}/${m.relativePath}`)) !== m.hash) changed.push(m.relativePath);
    } catch { changed.push(m.relativePath); }
  }
  if (changed.length) warnings.push(`${changed.length} archivo(s) cambiaron mientras se analizaba (${changed.slice(0, 3).join(", ")}): el resultado puede ser inconsistente. Volvé a generarlo.`);

  const git = gitInfo(root);
  const versions = { schema: String(DB_SCHEMA_VERSION), "db-sql": DB_ANALYZER_VERSION };
  const allFiles = chains.flatMap((c) => c.files);
  const snap: DbSnapshot = {
    schemaVersion: DB_SCHEMA_VERSION, id: "current", origin: "Esquema reconstruido desde el repositorio", repoId: repoIdOf(root), worktreeId: sha1(realRoot).slice(0, 16), branch: git.branch, headCommit: git.head, dirty: git.dirty, scope, createdAt: new Date().toISOString(),
    fingerprint: sha1(JSON.stringify({ versions, scope, files: manifest.map((m) => [m.relativePath, m.hash]) })), manifest: manifest.sort((a, b) => (a.relativePath < b.relativePath ? -1 : 1)), analyzerVersions: versions, chains, discrepancies, detected,
    coverage: {
      scannedFiles: inv.scanned, sourceFiles: allFiles.length, interpretedFiles: allFiles.filter((f) => f.status === "interpreted").length, partialFiles: allFiles.filter((f) => f.status === "partial").length,
      unsupportedFiles: allFiles.filter((f) => f.status === "unsupported").length + loaded.filter((x) => x.kind === "other").length, dataOnlyFiles: allFiles.filter((f) => f.status === "data-only").length,
      partial: inv.partial || changed.length > 0 || chains.some((c) => c.status !== "interpreted"), warnings, changedDuringAnalysis: changed,
    },
  };
  const problems = validateDb(snap);
  if (problems.length) throw new Error(`El esquema reconstruido no pasó la validación: ${problems.slice(0, 3).join("; ")}`);
  return snap;
}

/** Structural validation: unique ids, resolvable references, evidence inside the analysed files. */
export function validateDb(s: DbSnapshot): string[] {
  const errs: string[] = [];
  const lines = new Map(s.manifest.map((m) => [m.relativePath, m]));
  const refOk = (r: DbRef | null, what: string) => {
    if (!r) return;
    const m = lines.get(r.file);
    if (!m) errs.push(`${what}: archivo fuera del manifiesto ${r.file}`);
    else if (r.startLine < 1 || r.endLine < r.startLine || r.endLine > m.lines + 1) errs.push(`${what}: líneas fuera del archivo ${r.file}:${r.startLine}-${r.endLine}`);
    else if (r.fileHash !== m.hash) errs.push(`${what}: hash distinto al del manifiesto (${r.file})`);
  };
  const ids = new Set<string>();
  const tableIds = new Set<string>();
  for (const c of s.chains) for (const t of c.tables) { if (tableIds.has(t.id)) errs.push(`id de tabla duplicado ${t.id}`); tableIds.add(t.id); }
  for (const c of s.chains) {
    for (const t of c.tables) {
      const colIds = new Set<string>();
      for (const col of t.columns) { if (ids.has(col.id)) errs.push(`id duplicado ${col.id}`); ids.add(col.id); colIds.add(col.id); refOk(col.createdBy, `columna ${t.name}.${col.name}`); }
      for (const k of t.constraints) {
        if (ids.has(k.id)) errs.push(`id duplicado ${k.id}`); ids.add(k.id);
        for (const x of k.columns) if (!colIds.has(x)) errs.push(`restricción ${k.id} apunta a una columna inexistente`);
        if (k.ref?.tableId && !tableIds.has(k.ref.tableId)) errs.push(`FK ${k.id} apunta a una tabla inexistente`);
        refOk(k.createdBy, `restricción de ${t.name}`);
      }
      for (const i of t.indexes) { if (ids.has(i.id)) errs.push(`id duplicado ${i.id}`); ids.add(i.id); for (const p of i.parts) if (p.columnId && !colIds.has(p.columnId)) errs.push(`índice ${i.id} apunta a una columna inexistente`); refOk(i.createdBy, `índice de ${t.name}`); }
      refOk(t.createdBy, `tabla ${t.name}`);
      for (const h of t.history) refOk(h.ref, `historial de ${t.name}`);
    }
  }
  return errs;
}
export type { DbTable };
