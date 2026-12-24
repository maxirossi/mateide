import type { DiagramSnapshot } from "../../shared";

export const SCHEMA_VERSION = 1;

/** Structural checks every snapshot must pass before it is saved or exported. Returns the problems found (empty = valid). */
export function validateSnapshot(s: DiagramSnapshot, scopeAllows: (rel: string) => boolean = () => true): string[] {
  const errs: string[] = [];
  const nodeIds = new Set<string>();
  for (const n of s.nodes) {
    if (nodeIds.has(n.id)) errs.push(`id de nodo duplicado: ${n.id}`);
    nodeIds.add(n.id);
  }
  const evMap = new Map<string, DiagramSnapshot["evidence"][number]>();
  for (const e of s.evidence) {
    if (evMap.has(e.id)) errs.push(`id de evidencia duplicado: ${e.id}`);
    evMap.set(e.id, e);
  }
  const lines = new Map(s.manifest.map((m) => [m.relativePath, m.lines]));
  for (const e of s.evidence) {
    if (!lines.has(e.relativePath)) errs.push(`evidencia ${e.id} apunta a un archivo fuera del manifiesto: ${e.relativePath}`);
    else if (e.startLine < 1 || e.endLine < e.startLine || e.endLine > (lines.get(e.relativePath) ?? 0) + 1) errs.push(`evidencia ${e.id}: líneas fuera del archivo (${e.relativePath}:${e.startLine}-${e.endLine})`);
    if (!scopeAllows(e.relativePath)) errs.push(`evidencia ${e.id} fuera del alcance autorizado: ${e.relativePath}`);
  }
  const edgeIds = new Set<string>();
  const checkRefs = (kind: string, id: string, ev: string[], assertion: string, reason?: string) => {
    for (const r of ev) if (!evMap.has(r)) errs.push(`${kind} ${id}: referencia a evidencia inexistente ${r}`);
    if (assertion === "inferred" && !(reason && reason.trim())) errs.push(`${kind} ${id}: una inferencia necesita su razón`);
  };
  for (const n of s.nodes) {
    if (n.parentId && !nodeIds.has(n.parentId)) errs.push(`nodo ${n.id}: padre inexistente ${n.parentId}`);
    checkRefs("nodo", n.id, n.evidenceIds, n.assertion, n.inferenceReason);
  }
  for (const e of s.edges) {
    if (edgeIds.has(e.id)) errs.push(`id de arista duplicado: ${e.id}`);
    edgeIds.add(e.id);
    if (!nodeIds.has(e.source) || !nodeIds.has(e.target)) errs.push(`arista ${e.id}: extremo inexistente`);
    if (e.evidenceIds.length === 0) errs.push(`arista ${e.id}: sin evidencia propia`);
    checkRefs("arista", e.id, e.evidenceIds, e.assertion, e.inferenceReason);
  }
  return errs;
}
