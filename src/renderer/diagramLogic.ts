import dagre from "@dagrejs/dagre";
import type { Assertion, DiagramPresentation, DiagramSnapshot, EvidenceBasis, GraphEdge, GraphNode } from "../shared";
import { t } from "../i18n/index.ts";

// Pure view logic of Diagramas: what is visible (filters, collapsed groups), lifted/aggregated edges and the layout.
// It only derives from the snapshot; nothing here changes the detected facts.

export interface VEdge {
  id: string;
  source: string;
  target: string;
  label: string;
  relation: string;
  /** null = an aggregate of several relations of different meaning (its members keep their own evidence) */
  assertion: Assertion | null;
  members: GraphEdge[];
}
export interface VisibleGraph { nodes: GraphNode[]; edges: VEdge[]; hidden: number; childCount: Map<string, number>; rank: Map<string, number> }

export const ASSERT_LABEL: Record<Assertion, string> = { static: "comprobado", declared: "declarado", inferred: "inferido" };
export const ASSERT_HELP: Record<Assertion, string> = {
  static: "Comprobado estáticamente: una regla del extractor lo verificó en el código.",
  declared: "Declarado: lo dice un manifiesto, una configuración o un documento; no prueba que ocurra en ejecución.",
  inferred: "Inferido: es una pista, no una prueba. El motivo y la evidencia de base están en el detalle.",
};
export const BASIS_LABEL: Record<EvidenceBasis, string> = { code: "código", config: "configuración", docs: "documentación" };

const hasAny = <T,>(set: T[], v: T[]) => v.length === 0 || v.some((x) => set.includes(x));

/** Initial collapsed set: when the map is big, groups below the first level start collapsed so the first view is not a wall of nodes. */
export function defaultCollapsed(s: DiagramSnapshot, maxVisible = 60): string[] {
  const kids = new Map<string, GraphNode[]>();
  for (const n of s.nodes) if (n.parentId) (kids.get(n.parentId) ?? kids.set(n.parentId, []).get(n.parentId)!).push(n);
  const containers = s.nodes.filter((n) => kids.has(n.id));
  if (s.nodes.length <= maxVisible) return [];
  const depth = (n: GraphNode): number => (n.parentId ? 1 + depth(s.nodes.find((x) => x.id === n.parentId)!) : 0);
  for (let d = 3; d >= 0; d--) {
    const col = containers.filter((n) => depth(n) >= d).map((n) => n.id);
    const set = new Set(col);
    const visible = s.nodes.filter((n) => { let p = n.parentId; while (p) { if (set.has(p)) return false; p = s.nodes.find((x) => x.id === p)?.parentId; } return true; }).length;
    if (visible <= maxVisible || d === 0) return col;
  }
  return [];
}

export function buildVisible(s: DiagramSnapshot, p: DiagramPresentation, maxNodes = 400): VisibleGraph {
  const evBasis = new Map(s.evidence.map((e) => [e.id, e.basis]));
  const byId = new Map(s.nodes.map((n) => [n.id, n]));
  const collapsed = new Set(p.collapsed);
  const basisOk = (ids: string[]) => hasAny(p.filters.bases, ids.map((i) => evBasis.get(i)!).filter(Boolean));
  const nodeOk = (n: GraphNode) => (n.kind === "folder" ? true : p.filters.assertions.includes(n.assertion) && basisOk(n.evidenceIds) && (p.filters.kinds.length === 0 || !p.filters.kinds.includes(n.kind)));
  const filteredOut = (n: GraphNode) => !nodeOk(n);
  // visible ancestor: nearest ancestor that is not inside a collapsed group (the group itself when collapsed)
  const lift = (id: string): string | null => {
    const chain: GraphNode[] = [];
    let cur = byId.get(id);
    while (cur) {
      chain.unshift(cur);
      cur = cur.parentId ? byId.get(cur.parentId) : undefined;
    }
    for (const n of chain) if (collapsed.has(n.id) && n.id !== id) return n.id;
    return id;
  };
  const childCount = new Map<string, number>();
  const countDesc = new Map<string, number>();
  for (const n of s.nodes) {
    let par = n.parentId;
    while (par) {
      countDesc.set(par, (countDesc.get(par) ?? 0) + 1);
      par = byId.get(par)?.parentId;
    }
    if (n.parentId) childCount.set(n.parentId, (childCount.get(n.parentId) ?? 0) + 1);
  }
  let nodes = s.nodes.filter((n) => !filteredOut(n) && lift(n.id) === n.id);
  const hidden = s.nodes.length - nodes.length;
  // folders whose members are all filtered out make noise: drop empty groups
  const shown = new Set(nodes.map((n) => n.id));
  nodes = nodes.filter((n) => n.kind !== "folder" || collapsed.has(n.id) || s.nodes.some((m) => m.parentId === n.id && shown.has(m.id)) || !s.nodes.some((m) => m.parentId === n.id));
  const vis = new Set(nodes.map((n) => n.id));
  const agg = new Map<string, GraphEdge[]>();
  for (const e of s.edges) {
    if (!p.filters.assertions.includes(e.assertion) || !basisOk(e.evidenceIds)) continue;
    const a = lift(e.source);
    const b = lift(e.target);
    if (!a || !b || a === b || !vis.has(a) || !vis.has(b)) continue;
    const k = `${a}\u0000${b}`;
    (agg.get(k) ?? agg.set(k, []).get(k)!).push(e);
  }
  const edges: VEdge[] = [];
  for (const [k, members] of agg) {
    const [a, b] = k.split("\u0000");
    const rels = new Set(members.map((m) => m.relation));
    const asserts = new Set(members.map((m) => m.assertion));
    const single = members.length === 1 || (rels.size === 1 && asserts.size === 1);
    edges.push({ id: `v_${edges.length}_${members[0].id}`, source: a, target: b, relation: single ? members[0].relation : "grouped", label: single ? `${members[0].label}${members.length > 1 ? ` (×${members.length})` : ""}` : t("{n} relaciones", { n: members.length }), assertion: single ? members[0].assertion : null, members });
  }
  void maxNodes;
  const rank = new Map<string, number>();
  for (const n of nodes) rank.set(n.id, countDesc.get(n.id) ?? 0);
  return { nodes, edges, hidden, childCount: countDesc, rank };
}

export interface Laid { id: string; x: number; y: number; w: number; h: number }
export const NODE_H = 46;
export const nodeWidth = (label: string) => Math.max(120, Math.min(260, 40 + label.length * 7));

/** Dagre layout of the visible graph. Expanded groups become dagre clusters (so members stay together); a group node that has its own
 *  edges (a module with symbols) stays a leaf inside its own cluster, because dagre cannot attach edges to clusters. Saved positions win. */
export function layout(g: VisibleGraph, parents: Map<string, string | undefined>, saved: Record<string, { x: number; y: number }>, collapsed: Set<string>): Laid[] {
  const d = new dagre.graphlib.Graph({ compound: true });
  d.setGraph({ rankdir: "LR", nodesep: 22, ranksep: 70, marginx: 20, marginy: 20 });
  d.setDefaultEdgeLabel(() => ({}));
  const vis = new Set(g.nodes.map((n) => n.id));
  const byId = new Map(g.nodes.map((n) => [n.id, n]));
  const hasKids = new Set<string>();
  for (const n of g.nodes) {
    const p = parents.get(n.id);
    if (p && vis.has(p) && !collapsed.has(p)) hasKids.add(p);
  }
  const sizes = new Map<string, { w: number; h: number }>();
  for (const n of g.nodes) {
    const hiddenFolder = n.kind === "folder" && hasKids.has(n.id);
    const w = hiddenFolder ? 1 : nodeWidth(n.label);
    const h = hiddenFolder ? 1 : NODE_H;
    sizes.set(n.id, { w, h });
    d.setNode(n.id, { width: w, height: h });
  }
  for (const id of hasKids) d.setNode(`box:${id}`, {});
  for (const id of hasKids) {
    d.setParent(id, `box:${id}`);
    const gp = parents.get(id);
    if (gp && hasKids.has(gp)) d.setParent(`box:${id}`, `box:${gp}`);
  }
  for (const n of g.nodes) {
    const p = parents.get(n.id);
    if (p && hasKids.has(p)) {
      d.setParent(n.id, `box:${p}`);
      if (n.id !== p) d.setEdge(p, n.id, { minlen: 1, weight: 1 });
    }
  }
  for (const e of g.edges) d.setEdge(e.source, e.target, { minlen: 1 });
  void byId;
  dagre.layout(d);
  return g.nodes.map((n) => {
    const l = d.node(n.id);
    const s = sizes.get(n.id)!;
    const sp = saved[n.id];
    return { id: n.id, x: sp ? sp.x : l.x - s.w / 2, y: sp ? sp.y : l.y - s.h / 2, w: s.w, h: s.h };
  });
}
