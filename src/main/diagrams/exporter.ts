import type { DiagramSnapshot, GraphEdge, GraphNode } from "../../shared";
import { t as tr } from "../../i18n/index.ts";

// Portable renderings of the validated graph. The structured snapshot is the source of truth; these are derived and deterministic
// (same snapshot + options → same bytes). Nothing here contains absolute paths or secret values: paths are repo-relative.

const ASSERT_ES: Record<string, string> = { static: "comprobado", declared: "declarado", inferred: "inferido" };

/** Drops inferences (and anything left dangling) when the reader does not want them. */
export function filterSnapshot(s: DiagramSnapshot, includeInferred: boolean): DiagramSnapshot {
  if (includeInferred) return s;
  const nodes = s.nodes.filter((n) => n.assertion !== "inferred");
  const ids = new Set(nodes.map((n) => n.id));
  const edges = s.edges.filter((e) => e.assertion !== "inferred" && ids.has(e.source) && ids.has(e.target));
  const used = new Set([...nodes.flatMap((n) => n.evidenceIds), ...edges.flatMap((e) => e.evidenceIds)]);
  return { ...s, nodes: nodes.map((n) => (n.parentId && !ids.has(n.parentId) ? { ...n, parentId: undefined } : n)), edges, evidence: s.evidence.filter((e) => used.has(e.id)) };
}

export function toJson(s: DiagramSnapshot, includeInferred: boolean): string {
  const f = filterSnapshot(s, includeInferred);
  const out = {
    format: "mateide-diagram",
    note: tr("Los elementos con assertion=inferred son pistas, no pruebas; assertion=declared viene de manifiestos/configuración/docs; assertion=static fue comprobado por un extractor (ver evidence.ruleId)."),
    exportedFrom: { branch: f.branch, headCommit: f.headCommit, dirty: f.dirty, createdAt: f.createdAt },
    schemaVersion: f.schemaVersion,
    title: f.title,
    view: f.view,
    detail: f.detail,
    scope: f.scope.length ? f.scope : ["."],
    includesInferred: includeInferred,
    analyzerVersions: f.analyzerVersions,
    coverage: f.coverage,
    nodes: f.nodes,
    edges: f.edges,
    evidence: f.evidence.map(({ id, relativePath, startLine, endLine, fileHash, basis, extractor, ruleId }) => ({ id, relativePath, startLine, endLine, fileHash, basis, extractor, ruleId })),
  };
  return `${JSON.stringify(out, null, 2)}\n`;
}

/** Text inside a quoted Mermaid label: no markup, no quotes, no control characters, bounded length. */
export function mermaidText(t: string): string {
  const clean = String(t)
    .replace(/[\u0000-\u001f\u007f]+/g, " ")
    .replace(/[<>"&`\\|{}\[\]();#%]/g, (c) => `&#${c.charCodeAt(0)};`)
    .replace(/\s+/g, " ")
    .trim();
  return (clean.length > 80 ? `${clean.slice(0, 79)}…` : clean) || " ";
}

export function toMermaid(s: DiagramSnapshot, includeInferred: boolean): string {
  const f = filterSnapshot(s, includeInferred);
  const idx = new Map(f.nodes.map((n, i) => [n.id, `n${i}`]));
  const lines: string[] = [];
  lines.push(tr("%% MateIDE · {v} · vista {view} · alcance {v2}", { v: mermaidText(f.title || f.view), view: f.view, v2: mermaidText(f.scope.length ? f.scope.join(", ") : ".") }));
  lines.push(tr("%% Generado {createdAt}{v}. Trazo discontinuo = inferido (pista, no prueba).", { createdAt: f.createdAt, v: f.branch ? tr(" · rama {v}", { v: mermaidText(f.branch) }) : "" }));
  lines.push("flowchart LR");
  const kids = new Map<string, GraphNode[]>();
  for (const n of f.nodes) if (n.parentId && idx.has(n.parentId)) (kids.get(n.parentId) ?? kids.set(n.parentId, []).get(n.parentId)!).push(n);
  const tag = (n: GraphNode) => (n.assertion === "static" ? "" : ` (${tr(ASSERT_ES[n.assertion])})`);
  const decl = (n: GraphNode, ind: string) => {
    const id = idx.get(n.id)!;
    if (kids.has(n.id)) {
      lines.push(`${ind}subgraph ${id}["${mermaidText(n.label)}"]`);
      for (const c of kids.get(n.id)!) decl(c, `${ind}  `);
      lines.push(`${ind}end`);
    } else lines.push(`${ind}${id}["${mermaidText(`${n.label}${tag(n)}`)}"]`);
  };
  for (const n of f.nodes) if (!n.parentId || !idx.has(n.parentId)) decl(n, "  ");
  const dashed: number[] = [];
  const declared: number[] = [];
  f.edges.forEach((e: GraphEdge, i) => {
    const a = idx.get(e.source);
    const b = idx.get(e.target);
    if (!a || !b) return;
    const lbl = `${e.label}${e.assertion === "static" ? "" : ` (${tr(ASSERT_ES[e.assertion])})`}`;
    lines.push(`  ${a} ${e.assertion === "inferred" ? "-.->" : "-->"}|"${mermaidText(lbl)}"| ${b}`);
    if (e.assertion === "inferred") dashed.push(i);
    else if (e.assertion === "declared") declared.push(i);
  });
  // linkStyle indexes count edges in emission order
  let k = 0;
  const order: number[] = [];
  f.edges.forEach((e, i) => {
    if (idx.has(e.source) && idx.has(e.target)) order[i] = k++;
  });
  if (dashed.length) lines.push(`  linkStyle ${dashed.map((i) => order[i]).join(",")} stroke-dasharray:6 4`);
  return `${lines.join("\n")}\n`;
}

/** Cheap syntax guard for the generated Mermaid (used by tests and before export): balanced subgraph/end, quoted labels, no raw markup. */
export function mermaidProblems(text: string): string[] {
  const errs: string[] = [];
  let depth = 0;
  for (const l of text.split("\n")) {
    if (l.startsWith("%%") || !l.trim()) continue;
    const t = l.trim();
    if (/^subgraph\b/.test(t)) depth++;
    else if (t === "end") depth--;
    if (/[<>]/.test(t.replace(/-->|-\.->/g, ""))) errs.push(tr("marcado sin escapar: {v}", { v: t.slice(0, 60) }));
    if (/\b(click|href|callback)\b/i.test(t.replace(/"[^"]*"/g, ""))) errs.push(tr("interacción no permitida: {v}", { v: t.slice(0, 60) }));
    if ((t.match(/"/g) ?? []).length % 2) errs.push(tr("comillas sin cerrar: {v}", { v: t.slice(0, 60) }));
  }
  if (depth !== 0) errs.push(tr("subgraph sin cerrar"));
  if (!/^flowchart /m.test(text)) errs.push(tr("falta la cabecera flowchart"));
  return errs;
}
