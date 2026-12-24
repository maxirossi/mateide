import type { DiagramSnapshot } from "../../shared";
import { t } from "../../i18n/index.ts";

export const SCHEMA_VERSION = 1;

/** Structural checks every snapshot must pass before it is saved or exported. Returns the problems found (empty = valid). */
export function validateSnapshot(s: DiagramSnapshot, scopeAllows: (rel: string) => boolean = () => true): string[] {
  const errs: string[] = [];
  const nodeIds = new Set<string>();
  for (const n of s.nodes) {
    if (nodeIds.has(n.id)) errs.push(t("id de nodo duplicado: {id}", { id: n.id }));
    nodeIds.add(n.id);
  }
  const evMap = new Map<string, DiagramSnapshot["evidence"][number]>();
  for (const e of s.evidence) {
    if (evMap.has(e.id)) errs.push(t("id de evidencia duplicado: {id}", { id: e.id }));
    evMap.set(e.id, e);
  }
  const lines = new Map(s.manifest.map((m) => [m.relativePath, m.lines]));
  for (const e of s.evidence) {
    if (!lines.has(e.relativePath)) errs.push(t("evidencia {id} apunta a un archivo fuera del manifiesto: {relativePath}", { id: e.id, relativePath: e.relativePath }));
    else if (e.startLine < 1 || e.endLine < e.startLine || e.endLine > (lines.get(e.relativePath) ?? 0) + 1) errs.push(t("evidencia {id}: líneas fuera del archivo ({relativePath}:{startLine}-{endLine})", { id: e.id, relativePath: e.relativePath, startLine: e.startLine, endLine: e.endLine }));
    if (!scopeAllows(e.relativePath)) errs.push(t("evidencia {id} fuera del alcance autorizado: {relativePath}", { id: e.id, relativePath: e.relativePath }));
  }
  const edgeIds = new Set<string>();
  const checkRefs = (kind: string, id: string, ev: string[], assertion: string, reason?: string) => {
    for (const r of ev) if (!evMap.has(r)) errs.push(t("{kind} {id}: referencia a evidencia inexistente {r}", { kind, id, r }));
    if (assertion === "inferred" && !(reason && reason.trim())) errs.push(t("{kind} {id}: una inferencia necesita su razón", { kind, id }));
  };
  for (const n of s.nodes) {
    if (n.parentId && !nodeIds.has(n.parentId)) errs.push(t("nodo {id}: padre inexistente {parentId}", { id: n.id, parentId: n.parentId }));
    checkRefs(t("nodo"), n.id, n.evidenceIds, n.assertion, n.inferenceReason);
  }
  for (const e of s.edges) {
    if (edgeIds.has(e.id)) errs.push(t("id de arista duplicado: {id}", { id: e.id }));
    edgeIds.add(e.id);
    if (!nodeIds.has(e.source) || !nodeIds.has(e.target)) errs.push(t("arista {id}: extremo inexistente", { id: e.id }));
    if (e.evidenceIds.length === 0) errs.push(t("arista {id}: sin evidencia propia", { id: e.id }));
    checkRefs(t("arista"), e.id, e.evidenceIds, e.assertion, e.inferenceReason);
  }
  return errs;
}
