// What the graph screen does with a mateide.trace v1, without Electron or React: checking a file, filtering relations,
// grouping by delegation and placing the nodes. Safe for the renderer: it imports types only from the projection.
import dagre from "@dagrejs/dagre";
import type { Certainty, Edge, Node, NodeKind, Provenance, Relation, Trace } from "./trace.ts";

// ---- reading a file

export const LIMITS = { bytes: 5_000_000, nodes: 5_000, edges: 20_000, pending: 1_000 };
const SOURCES = ["native_state", "session_history", "evidence_extract", "synthetic"];
const KINDS: NodeKind[] = ["run", "actor", "delegation", "call", "activation", "policy", "finding"];
export const RELATIONS: Relation[] = ["contains", "requested", "launches", "addressed_to", "activates", "decided", "reported", "correction_requested", "verification_of", "depends_on"];
export const CERTAINTIES: Certainty[] = ["VERIFIED", "INFERRED", "UNKNOWN"];
export const PROVENANCES: Provenance[] = ["observed", "declared", "reconstructed"];
/** What a demonstration file may say about itself. The schema has no other way to tell a simulation from a run. */
export const FIXTURES = ["historical", "counterfactual", "synthetic", "demo"] as const;
export type Fixture = (typeof FIXTURES)[number];
export type LoadedTrace = Trace & { fixture?: { kind: Fixture } };

export type TraceError = "too_large" | "not_json" | "schema" | "shape" | "duplicate_id" | "loose_edge" | "sensitive";

// Codes, ids and times only: prose and markup have no place in these fields.
const ID = /^[\w:.-]{1,80}$/;
const CODE = /^[\w .:+-]{0,80}$/;
const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const match = (v: unknown, re: RegExp): v is string => typeof v === "string" && re.test(v);
const orNull = (v: unknown, re: RegExp) => v === null || match(v, re);
const SENSITIVE = [/\/(home|Users)\//, /[\w.]+@[\w-]+\.\w+/, /toolu_\w{8}/, /\b(sk-|ghp_|AKIA)[\w-]{8}/];

/** A copy holding only the fields of the contract, or why the file is refused. `detail` names the offending entry. */
export function readTrace(value: unknown): { ok: true; trace: LoadedTrace } | { ok: false; error: TraceError; detail?: string } {
  const no = (error: TraceError, detail?: string) => ({ ok: false as const, error, detail });
  if (!isObject(value) || value.schema !== "mateide.trace" || value.version !== 1) return no("schema");
  const { source, run, nodes, edges, pending, fixture } = value;
  if (!SOURCES.includes(source as string) || !match(run, CODE) || !Array.isArray(nodes) || !Array.isArray(edges) || !Array.isArray(pending)) return no("shape", "header");
  if (nodes.length > LIMITS.nodes || edges.length > LIMITS.edges || pending.length > LIMITS.pending) return no("too_large");
  const ids = new Set<string>();
  const outNodes: Node[] = [];
  for (const [i, n] of nodes.entries()) {
    if (!isObject(n) || !match(n.id, ID) || !KINDS.includes(n.kind as NodeKind) || !match(n.code, CODE) || !orNull(n.session, ID) || !orNull(n.at, CODE) || !PROVENANCES.includes(n.provenance as Provenance) || !isObject(n.data))
      return no("shape", `nodes[${i}]`);
    if (ids.has(n.id)) return no("duplicate_id", n.id);
    ids.add(n.id);
    const data = Object.entries(n.data);
    if (data.length > 20 || !data.every(([k, v]) => /^\w{1,30}$/.test(k) && orNull(v, CODE))) return no("shape", `nodes[${i}].data`);
    outNodes.push({ id: n.id, kind: n.kind as NodeKind, code: n.code, session: n.session as string | null, at: n.at as string | null, provenance: n.provenance as Provenance, data: Object.fromEntries(data) as Node["data"] });
  }
  const outEdges: Edge[] = [];
  for (const [i, e] of edges.entries()) {
    if (!isObject(e) || !RELATIONS.includes(e.type as Relation) || !match(e.from, ID) || !match(e.to, ID) || !CERTAINTIES.includes(e.certainty as Certainty) || !PROVENANCES.includes(e.provenance as Provenance)
      || !Array.isArray(e.refs) || e.refs.length > 20 || !e.refs.every((r) => match(r, ID))) return no("shape", `edges[${i}]`);
    if (!ids.has(e.from) || !ids.has(e.to)) return no("loose_edge", `edges[${i}]`);
    outEdges.push({ type: e.type as Relation, from: e.from, to: e.to, certainty: e.certainty as Certainty, provenance: e.provenance as Provenance, refs: [...(e.refs as string[])] });
  }
  const outPending: Trace["pending"] = [];
  for (const [i, p] of pending.entries()) {
    if (!isObject(p) || !match(p.finding, CODE) || !match(p.type, CODE) || !match(p.call, CODE) || !match(p.why, CODE)) return no("shape", `pending[${i}]`);
    outPending.push({ finding: p.finding, type: p.type, call: p.call, why: p.why });
  }
  const trace: LoadedTrace = { schema: "mateide.trace", version: 1, source: source as Trace["source"], run, nodes: outNodes, edges: outEdges, pending: outPending };
  if (isObject(fixture) && FIXTURES.includes(fixture.kind as Fixture)) trace.fixture = { kind: fixture.kind as Fixture };
  if (SENSITIVE.some((re) => re.test(JSON.stringify(trace)))) return no("sensitive");
  return { ok: true, trace };
}

/** The same check for the text of a file. */
export function parseTrace(text: string): ReturnType<typeof readTrace> {
  if (text.length > LIMITS.bytes) return { ok: false, error: "too_large" };
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return { ok: false, error: "not_json" };
  }
  return readTrace(value);
}

// ---- filtering

export interface Filter { verifiedOnly: boolean; types: Relation[]; certainties: Certainty[]; provenances: Provenance[] }
export const NO_FILTER: Filter = { verifiedOnly: false, types: [], certainties: [], provenances: [] };
export const isFiltered = (f: Filter) => f.verifiedOnly || !!(f.types.length || f.certainties.length || f.provenances.length);

/** An empty list means "all". `revealed` are nodes whose hidden relations were asked for. */
export function filterEdges(edges: Edge[], f: Filter, revealed: ReadonlySet<string> = new Set()): Edge[] {
  return edges.filter((e) => revealed.has(e.from) || revealed.has(e.to)
    || ((!f.verifiedOnly || e.certainty === "VERIFIED") && (!f.types.length || f.types.includes(e.type)) && (!f.certainties.length || f.certainties.includes(e.certainty)) && (!f.provenances.length || f.provenances.includes(e.provenance))));
}

// ---- grouping

/** Above this many nodes a graph opens collapsed. */
export const COLLAPSE_OVER = 40;
/** Above this many delegations they are first gathered by role. */
export const ROLE_OVER = 60;

export interface Group { id: string; level: "role" | "delegation"; code: string; parent: string | null; members: string[] }

const byTime = (a: Node, b: Node) => (a.at ?? "").localeCompare(b.at ?? "") || a.id.localeCompare(b.id);

/** One group per delegation with its calls, activations and decisions; by role above them when there are very many. */
export function groupsOf(t: Trace): Map<string, Group> {
  const node = new Map(t.nodes.map((n) => [n.id, n]));
  const owner = new Map<string, string>();
  for (const e of t.edges) if ((e.type === "launches" || e.type === "addressed_to") && node.get(e.to)?.kind === "delegation") owner.set(e.from, e.to);
  for (const e of t.edges) if (e.type === "contains" && node.get(e.from)?.kind === "delegation" && node.get(e.to)?.kind === "activation") owner.set(e.to, e.from);
  for (const e of t.edges) if (e.type === "decided" && owner.has(e.to)) owner.set(e.from, owner.get(e.to)!);
  const members = new Map<string, string[]>();
  for (const n of [...t.nodes].sort(byTime)) {
    const g = owner.get(n.id);
    if (g) members.set(g, [...(members.get(g) ?? []), n.id]);
  }
  const delegations = t.nodes.filter((n) => n.kind === "delegation" && members.has(n.id)).sort(byTime);
  const byRole = delegations.length > ROLE_OVER;
  const groups = new Map<string, Group>();
  for (const d of delegations) {
    const role = byRole ? `role:${d.code}` : null;
    if (role) {
      const r = groups.get(role) ?? { id: role, level: "role" as const, code: d.code, parent: null, members: [] };
      r.members.push(d.id);
      groups.set(role, r);
    }
    groups.set(d.id, { id: d.id, level: "delegation", code: d.code, parent: role, members: members.get(d.id)! });
  }
  return groups;
}

export interface VisibleNode { id: string; node: Node | null; group: Group | null; expanded: boolean; counts: { calls: number; activations: number; policies: number; delegations: number } }
export interface VisibleEdge { id: string; from: string; to: string; type: Relation; certainty: Certainty; provenance: Provenance; count: number; source: Edge }
export interface Visible { nodes: VisibleNode[]; edges: VisibleEdge[]; inside: number }

/** What is drawn: a collapsed group stands for its members, and the relations between them are counted, not drawn. */
export function visibleGraph(t: Trace, groups: Map<string, Group>, expanded: ReadonlySet<string>, edges: Edge[]): Visible {
  const node = new Map(t.nodes.map((n) => [n.id, n]));
  const stands = new Map<string, string>();
  for (const g of groups.values()) {
    if (g.level !== "delegation") continue;
    if (g.parent && !expanded.has(g.parent)) for (const id of [g.id, ...g.members]) stands.set(id, g.parent);
    else if (!expanded.has(g.id)) for (const id of g.members) stands.set(id, g.id);
  }
  const kinds = (ids: string[], kind: NodeKind) => ids.filter((id) => node.get(id)?.kind === kind).length;
  const counts = (g: Group): VisibleNode["counts"] => {
    const all = g.level === "role" ? g.members.flatMap((d) => groups.get(d)!.members) : g.members;
    return { calls: kinds(all, "call"), activations: kinds(all, "activation"), policies: kinds(all, "policy"), delegations: g.level === "role" ? g.members.length : 0 };
  };
  const none = { calls: 0, activations: 0, policies: 0, delegations: 0 };
  const out: VisibleNode[] = [];
  for (const g of groups.values()) {
    if (g.level === "role") out.push({ id: g.id, node: null, group: g, expanded: expanded.has(g.id), counts: counts(g) });
  }
  for (const n of [...t.nodes].sort(byTime)) {
    if (stands.has(n.id)) continue;
    const g = groups.get(n.id) ?? null;
    out.push({ id: n.id, node: n, group: g, expanded: !!g && expanded.has(g.id), counts: g ? counts(g) : none });
  }
  const merged = new Map<string, VisibleEdge>();
  let inside = 0;
  for (const e of edges) {
    const from = stands.get(e.from) ?? e.from;
    const to = stands.get(e.to) ?? e.to;
    if (from === to && e.from !== e.to) {
      inside++;
      continue;
    }
    // Merged only when type, certainty and provenance agree: a weak relation never hides behind a strong one.
    const id = `${from} ${to} ${e.type} ${e.certainty} ${e.provenance}`;
    const m = merged.get(id);
    if (m) m.count++;
    else merged.set(id, { id, from, to, type: e.type, certainty: e.certainty, provenance: e.provenance, count: 1, source: e });
  }
  return { nodes: out, edges: [...merged.values()], inside };
}

// ---- placing

export const NODE_W = 190;
export const NODE_H = 64;
const LANE = NODE_W * 2 + 60;
const ROW = NODE_H + 34;
const LANES_PER_ROW = 10;
export type Point = { x: number; y: number };

/**
 * Where each visible node goes. With calls, one lane per delegation, members downwards in time order, so that something
 * new is added at the end of its lane and nothing else moves. Without calls (a dependency case) dagre lays it out.
 */
export function layout(t: Trace, groups: Map<string, Group>, visible: Visible): Map<string, Point> {
  const at = new Map<string, Point>();
  if (!t.nodes.some((n) => n.kind === "call")) {
    const g = new dagre.graphlib.Graph({ multigraph: true });
    g.setGraph({ rankdir: "LR", nodesep: 44, ranksep: 180 });
    g.setDefaultEdgeLabel(() => ({}));
    for (const n of visible.nodes) g.setNode(n.id, { width: NODE_W, height: NODE_H });
    for (const e of visible.edges) g.setEdge(e.from, e.to, {}, e.id);
    dagre.layout(g);
    for (const n of visible.nodes) at.set(n.id, { x: g.node(n.id).x - NODE_W / 2, y: g.node(n.id).y - NODE_H / 2 });
    return at;
  }
  const shown = new Map(visible.nodes.map((n) => [n.id, n]));
  const grouped = new Set([...groups.values()].flatMap((g) => [g.id, ...g.members]));
  const loose = visible.nodes.filter((n) => !grouped.has(n.id));
  // The run and the coordinator first: an actor that appears later goes to their right.
  const rank = (n: VisibleNode) => (n.node!.kind === "run" ? 0 : n.id === "actor:coordinator" ? 1 : 2);
  const top = loose.filter((n) => n.node && (n.node.kind === "actor" || n.node.kind === "run")).sort((a, b) => rank(a) - rank(b));
  const findings = loose.filter((n) => n.node?.kind === "finding");
  const rest = loose.filter((n) => !top.includes(n) && !findings.includes(n));
  top.forEach((n, i) => at.set(n.id, { x: i * (NODE_W + 40), y: 0 }));
  findings.forEach((n, i) => at.set(n.id, { x: i * (NODE_W + 40), y: ROW * 1.4 }));
  // The row of findings is kept even when empty, so the first one does not push the graph down.
  let y0 = ROW * 2.8;

  // Lanes: delegations (or roles), then what belongs to none of them.
  const roots = [...groups.values()].filter((g) => !g.parent && shown.has(g.id));
  let lane = 0;
  let tallest = 0;
  let x = 0;
  const place = (height: number, width: number) => {
    if (lane === LANES_PER_ROW) {
      y0 += tallest + ROW;
      lane = 0;
      tallest = 0;
      x = 0;
    }
    const origin = { x, y: y0 };
    lane++;
    tallest = Math.max(tallest, height);
    x += width;
    return origin;
  };
  const fill = (g: Group, origin: Point): number => {
    let row = 1;
    const ids = g.members.filter((id) => shown.has(id));
    for (const id of ids) {
      const n = shown.get(id)!.node!;
      if (n.kind !== "call") continue;
      at.set(id, { x: origin.x, y: origin.y + row * ROW });
      // Its activation and its decision sit beside the call.
      const beside = t.edges.filter((e) => (e.type === "activates" && e.from === id) || (e.type === "decided" && e.to === id)).map((e) => (e.type === "activates" ? e.to : e.from)).filter((m) => shown.has(m));
      beside.forEach((m, i) => at.set(m, { x: origin.x + NODE_W + 20, y: origin.y + (row + i) * ROW }));
      row += Math.max(1, beside.length);
    }
    for (const id of ids) if (!at.has(id)) at.set(id, { x: origin.x, y: origin.y + row++ * ROW });
    return row * ROW;
  };
  for (const g of roots) {
    if (g.level === "delegation") {
      const open = shown.get(g.id)!.expanded;
      const height = open ? (g.members.length + 1) * ROW : ROW;
      const origin = place(height, open ? LANE : NODE_W + 40);
      at.set(g.id, origin);
      if (open) fill(g, origin);
      continue;
    }
    const open = shown.get(g.id)!.expanded;
    const children = open ? g.members.map((id) => groups.get(id)!) : [];
    const height = ROW + children.reduce((h, c) => h + (shown.get(c.id)!.expanded ? (c.members.length + 1) * ROW : ROW), 0);
    const origin = place(height, open && children.some((c) => shown.get(c.id)!.expanded) ? LANE : NODE_W + 40);
    at.set(g.id, origin);
    let y = origin.y + ROW;
    for (const c of children) {
      at.set(c.id, { x: origin.x, y });
      y += shown.get(c.id)!.expanded ? fill(c, { x: origin.x, y }) : ROW;
    }
  }
  // What belongs to no delegation sits to the left of the lanes, which it therefore never pushes.
  rest.forEach((n, i) => at.set(n.id, { x: -(NODE_W + 80), y: ROW * 2.8 + i * ROW }));
  for (const n of visible.nodes) if (!at.has(n.id)) at.set(n.id, { x: 0, y: y0 + tallest + ROW });
  return at;
}

// ---- what is still open

/** Every finding: none of them has independent verification, because nothing recorded provides it. */
export const findingsOf = (t: Trace) => t.nodes.filter((n) => n.kind === "finding").sort(byTime);

/** The groups that must be open for a node to be on screen. */
export function groupsToOpen(groups: Map<string, Group>, id: string): string[] {
  for (const g of groups.values()) {
    if (g.level !== "delegation") continue;
    if (g.members.includes(id)) return [...(g.parent ? [g.parent] : []), g.id];
    if (g.id === id && g.parent) return [g.parent];
  }
  return [];
}

export const shortId = (id: string) => id.split(":").at(-1)!.slice(0, 6);

/** Text search over role, kind, codes and short id: nothing else of a node is text. */
export function search(t: Trace, query: string): Node[] {
  const q = query.trim().toLowerCase();
  if (!q) return [];
  return t.nodes.filter((n) => [n.kind, n.code, shortId(n.id), n.data.ref, n.data.admission, n.data.task].some((v) => v?.toLowerCase().includes(q))).slice(0, 50);
}
