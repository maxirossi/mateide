import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { readFileSync, statSync, realpathSync } from "node:fs";
import { basename } from "node:path";
import type { DiagramEvent, DiagramLimits, DiagramRequest, DiagramSnapshot, DiagramStage, Evidence } from "../../shared";
import { DEFAULT_DIAGRAM_LIMITS } from "../../shared";
import { ARCH_ANALYZER_VERSION, buildArchGraph, type ArchFile, type CodeSpecs } from "./archGraph";
import { buildCodeGraph, loadTsPaths, type AnalyzedFile } from "./codeGraph";
import { insideRoot, takeInventory } from "./inventory";
import { extractFacts, JS_ANALYZER_VERSION, type FileFacts } from "./jsExtractor";
import { SCHEMA_VERSION, validateSnapshot } from "./validate";
import { t as tr } from "../../i18n/index.ts";

// The whole static pipeline (inventory → extraction → normalisation/validation). It runs in a worker thread; `report` sends progress.
// Nothing here executes or imports code from the analysed repo, and nothing is written inside it.

export type Reporter = (stage: DiagramStage, message: string, counts: Record<string, number>) => void;

const hashOf = (b: Buffer | string) => createHash("sha1").update(b).digest("hex");

export function gitInfo(root: string): { branch: string | null; head: string | null; dirty: boolean } {
  const run = (args: string[]) => {
    try {
      return execFileSync("git", args, { cwd: root, encoding: "utf8", timeout: 10_000, stdio: ["ignore", "pipe", "ignore"] }).trim();
    } catch {
      return null;
    }
  };
  const branch = run(["symbolic-ref", "--short", "-q", "HEAD"]) || null;
  const head = run(["rev-parse", "--verify", "-q", "HEAD"]) || null;
  const dirty = (run(["status", "--porcelain"]) ?? "") !== "";
  return { branch, head, dirty };
}

export const repoIdOf = (root: string) => hashOf(realpathSync(root)).slice(0, 16);

export function normalizeScope(scope: string[]): string[] {
  const out = scope.map((s) => s.replace(/\\/g, "/").replace(/^\.\//, "").replace(/\/+$/, "")).filter((s) => s && s !== ".");
  if (out.some((s) => s.split("/").includes("..") || s.startsWith("/"))) throw new Error(tr("Alcance inválido: debe ser una carpeta dentro del repositorio."));
  return [...new Set(out)].sort();
}

export function analyze(root: string, req: DiagramRequest, report: Reporter, cancelled: () => boolean = () => false): DiagramSnapshot {
  const limits: DiagramLimits = { ...DEFAULT_DIAGRAM_LIMITS, ...(req.limits ?? {}) };
  const scope = normalizeScope(req.scope);
  const realRoot = realpathSync(root);
  report("inventory", tr("Explorando archivos…"), {});
  const inv = takeInventory(root, scope, limits, cancelled);
  report("inventory", tr("{n} archivos para analizar", { n: inv.files.length }), { scanned: inv.scanned, files: inv.files.length });
  if (cancelled()) throw new Error("cancelled");

  const warnings = [...inv.warnings];
  const manifest: DiagramSnapshot["manifest"] = [];
  const texts = new Map<string, { text: string; hash: string; lines: number; kind: "code" | "config" | "sql" | "orm" | "alembic" | "other" }>();
  let read = 0;
  let readErrors = 0;
  for (const f of inv.files) {
    if (cancelled()) throw new Error("cancelled");
    if (!insideRoot(realRoot, f.abs)) {
      readErrors += 1;
      continue;
    }
    try {
      const buf = readFileSync(f.abs);
      if (buf.includes(0)) continue; // binary
      const text = buf.toString("utf8");
      const lines = text.split("\n").length;
      texts.set(f.rel, { text, hash: hashOf(buf), lines, kind: f.kind });
      manifest.push({ relativePath: f.rel, hash: hashOf(buf), size: f.size, mtimeMs: f.mtimeMs, lines });
      read += 1;
    } catch {
      readErrors += 1;
    }
    if (read % 200 === 0) report("extract", tr("Leyendo archivos…"), { read });
  }
  if (readErrors) warnings.push(tr("{readErrors} archivo(s) no se pudieron leer.", { readErrors }));

  report("extract", tr("Analizando código…"), { read });
  const analyzed: AnalyzedFile[] = [];
  const configs: { rel: string; text: string }[] = [];
  let done = 0;
  for (const [rel, t] of texts) {
    if (cancelled()) throw new Error("cancelled");
    if (t.kind === "config") {
      if (basename(rel).startsWith("tsconfig")) configs.push({ rel, text: t.text });
      continue;
    }
    let facts: FileFacts;
    try {
      facts = extractFacts(rel, t.text);
    } catch (e) {
      warnings.push(tr("{rel}: no se pudo analizar ({v}).", { rel, v: e instanceof Error ? e.message : tr("error") }));
      continue;
    }
    analyzed.push({ rel, hash: t.hash, facts });
    done += 1;
    if (done % 100 === 0) report("extract", tr("Analizando código…"), { analyzed: done, of: inv.files.length });
  }

  report("normalize", tr("Organizando el grafo…"), { analyzed: done });
  let parts;
  const analyzerVersions: Record<string, string> = { schema: String(SCHEMA_VERSION) };
  if (req.view === "code") {
    parts = buildCodeGraph(analyzed, loadTsPaths(configs), req.detail, limits.maxNodes);
    analyzerVersions["js-ts"] = JS_ANALYZER_VERSION;
  } else {
    const archFiles: ArchFile[] = [];
    const docs: ArchFile[] = [];
    for (const [rel, t] of texts) {
      if (t.kind === "config" && !basename(rel).startsWith("tsconfig")) archFiles.push({ rel, hash: t.hash, text: t.text, lines: t.lines });
    }
    // README/docs: read from the git/working tree only if they exist inside the scope; they only add documented mentions
    for (const name of ["README.md", "docs/architecture.md", "ARCHITECTURE.md"]) {
      try {
        const abs = `${root}/${name}`;
        if (!insideRoot(realRoot, abs) || statSync(abs).size > limits.maxFileBytes) continue;
        if (scope.length && !scope.some((s) => name.startsWith(`${s}/`))) continue;
        const text = readFileSync(abs, "utf8");
        docs.push({ rel: name, hash: hashOf(text), text, lines: text.split("\n").length });
        manifest.push({ relativePath: name, hash: hashOf(text), size: text.length, mtimeMs: statSync(abs).mtimeMs, lines: text.split("\n").length });
      } catch {
        /* no such doc */
      }
    }
    const specs: CodeSpecs[] = analyzed.map((a) => ({ rel: a.rel, hash: a.hash, specs: a.facts.specs }));
    parts = buildArchGraph(archFiles, specs, docs);
    analyzerVersions["js-ts"] = JS_ANALYZER_VERSION;
    analyzerVersions.arch = ARCH_ANALYZER_VERSION;
    if (parts.nodes.length === 0) warnings.push(tr("No se encontraron manifiestos (package.json), Dockerfile ni Compose en el alcance elegido: no hay arquitectura que mostrar."));
    warnings.push(tr("La vista Arquitectura solo lee package.json, Dockerfile, Compose, imports de clientes conocidos y README/docs. No analiza Kubernetes, Terraform ni lenguajes sin adaptador."));
  }
  warnings.push(...parts.warnings);
  manifest.sort((a, c) => (a.relativePath < c.relativePath ? -1 : 1));

  // changes during the analysis: re-check the hashes of what we read; a mismatch makes the result explicitly partial
  const changed: string[] = [];
  for (const m of manifest) {
    try {
      const st = statSync(`${root}/${m.relativePath}`);
      if (st.size !== m.size || st.mtimeMs !== m.mtimeMs) {
        if (hashOf(readFileSync(`${root}/${m.relativePath}`)) !== m.hash) changed.push(m.relativePath);
      }
    } catch {
      changed.push(m.relativePath);
    }
  }
  if (changed.length) warnings.push(tr("{n} archivo(s) cambiaron mientras se analizaba ({v}{v2}): el resultado puede mezclar dos versiones. Volvé a generarlo.", { n: changed.length, v: changed.slice(0, 3).join(", "), v2: changed.length > 3 ? "…" : "" }));

  const git = gitInfo(root);
  const fingerprint = hashOf(JSON.stringify({ v: analyzerVersions, view: req.view, detail: req.detail, scope, files: manifest.map((m) => [m.relativePath, m.hash]), lim: limits }));
  const snap: DiagramSnapshot = {
    schemaVersion: SCHEMA_VERSION,
    id: "",
    title: "",
    view: req.view,
    repoId: repoIdOf(root),
    worktreeId: hashOf(realRoot).slice(0, 16),
    branch: git.branch,
    headCommit: git.head,
    dirty: git.dirty,
    scope,
    detail: req.detail,
    createdAt: new Date().toISOString(),
    analysisFingerprint: fingerprint,
    manifest,
    analyzerVersions,
    nodes: parts.nodes,
    edges: parts.edges,
    evidence: parts.evidence as Evidence[],
    coverage: {
      scannedFiles: inv.scanned,
      analyzedFiles: analyzed.length,
      skippedFiles: inv.skipped,
      unsupportedFiles: inv.unsupported,
      partial: inv.partial || changed.length > 0 || parts.warnings.some((w) => w.includes(tr("límite"))),
      warnings,
      changedDuringAnalysis: changed,
    },
  };
  const scopeAllows = (rel: string) => scope.length === 0 || scope.some((s) => rel === s || rel.startsWith(`${s}/`)) || rel === "README.md" || rel === "ARCHITECTURE.md" || rel.startsWith("docs/");
  const problems = validateSnapshot(snap, scopeAllows);
  if (problems.length) throw new Error(tr("El resultado no pasó la validación: {v}", { v: problems.slice(0, 3).join("; ") }));
  return snap;
}

export type { DiagramEvent };
