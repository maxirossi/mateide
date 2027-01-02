// The coordination graph of one run, or of an exported trace: who asked, what happened to each message, what can be
// shown and what is still unverified. Read only. Certainty and provenance are always told apart.
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Background, Controls, Handle, MarkerType, Position, ReactFlow, ReactFlowProvider, useNodesState, useReactFlow, type Edge as FlowEdge, type Node as FlowNode, type NodeProps } from "@xyflow/react";
import "@xyflow/react/dist/style.css";
import {
  CERTAINTIES, COLLAPSE_OVER, NODE_H, NODE_W, NO_FILTER, PROVENANCES, RELATIONS, filterEdges, findingsOf, groupsOf, groupsToOpen, isFiltered, layout, search, shortId, visibleGraph,
  type Filter, type LoadedTrace, type Point, type VisibleNode,
} from "../execution/traceView.ts";
import type { Certainty, Edge, Node, Provenance, Relation, Trace } from "../execution/trace.ts";
import { useTheme } from "./theme";
import { locale, t } from "../i18n/index.ts";

const POLL_MS = 2000;

// ---- words

const KIND: Record<Node["kind"], [string, () => string]> = {
  run: ["◎", () => t("Corrida")], actor: ["☺", () => t("Actor")], delegation: ["▣", () => t("Delegación")], call: ["➜", () => t("Llamada")],
  activation: ["●", () => t("Activación")], policy: ["⛔", () => t("Decisión de política")], finding: ["⚑", () => t("Hallazgo")],
};
const RELATION: Record<Relation, () => string> = {
  contains: () => t("contiene"), requested: () => t("pidió"), launches: () => t("lanzó"), addressed_to: () => t("dirigido a"), activates: () => t("activó"),
  decided: () => t("decidió sobre"), reported: () => t("informó"), correction_requested: () => t("corrección pedida en"), verification_of: () => t("verificación de"), depends_on: () => t("relacionado"),
};
const CERTAINTY: Record<Certainty, () => string> = { VERIFIED: () => t("Verificada"), INFERRED: () => t("Inferida"), UNKNOWN: () => t("Desconocida") };
const PROVENANCE: Record<Provenance, () => string> = { observed: () => t("Observada"), declared: () => t("Declarada"), reconstructed: () => t("Reconstruida") };
const SOURCE: Record<Trace["source"], () => string> = { native_state: () => t("estado nativo"), session_history: () => t("historial de sesión"), evidence_extract: () => t("extracto de evidencia"), synthetic: () => t("sintético") };
const FIXTURE: Record<NonNullable<LoadedTrace["fixture"]>["kind"], () => string> = {
  historical: () => t("Ejemplo reconstruido"), counterfactual: () => t("Simulación hipotética: no ocurrió así"), synthetic: () => t("Ejemplo sintético"), demo: () => t("Datos de demostración"),
};
const VALUES: Record<string, () => string> = {
  LAUNCHED: () => t("Lanzado"), RESUMED: () => t("Reactivó al agente"), QUEUED: () => t("Encolado, sin activación propia"), REJECTED: () => t("Rechazada por el proveedor"), DENIED: () => t("Denegada"),
  UNKNOWN: () => t("Sin resultado confirmado"), PENDING: () => t("Sin respuesta"), initial: () => t("Activación inicial"), reactivation: () => t("Reactivación"), open: () => t("abierta"), ended: () => t("terminada"), none: () => t("sin actividad propia"),
  denied: () => t("Denegación de política"), allowed: () => t("Permitida pese a la pausa"), pause_requested: () => t("pausa solicitada"), paused: () => t("en pausa"), usage_limit: () => t("límite del plan"),
  control_message: () => t("mensaje de control"), external_recipient: () => t("destinatario externo"), unidentified_recipient: () => t("destinatario sin identificar"), call_ran_anyway: () => t("Se ejecutó pese a la denegación"),
  coordinator: () => t("Coordinador"), hook: () => t("Hook"), subagent: () => t("Subagente"), person: () => t("Persona"), broadcast: () => t("todos"), other: () => t("otro"), ambiguous: () => t("ambiguo"),
  verification_pending: () => t("Verificación pendiente"), declared_passed: () => t("Aprobación declarada, sin evidencia independiente"), declared_failed: () => t("Falla declarada"), conflicting: () => t("Veredictos contradictorios"),
  declared: () => t("declarado"), technically_finished: () => t("fin técnico"), decision: () => t("decisión"), instruction: () => t("instrucción"), running: () => t("en curso"), done: () => t("terminada"), interrupted: () => t("interrumpida"), cancelled: () => t("cancelada"),
  finished: () => t("cerrada"), paused_usage_limit: () => t("límite del plan"),
};
const WHY_PENDING: Record<string, () => string> = {
  call_unknown: () => t("no hay ninguna llamada con esa etiqueta"), label_not_unique: () => t("la etiqueta la usan varias llamadas"), check_did_not_run: () => t("la verificación no llegó a ejecutarse"),
  check_not_finished: () => t("la verificación todavía no terminó"), check_is_the_correction: () => t("la verificación es la propia corrección"),
};
const word = (v: string | null | undefined) => (v ? (VALUES[v]?.() ?? v) : "");
const when = (at: string | null | undefined) => (at && !Number.isNaN(Date.parse(at)) ? new Date(at).toLocaleString(locale()) : null);
const counted = (n: number, one: string, many: string) => (n === 1 ? one : many);
const evidence = (v: string | null | undefined) => v ?? t("Sin evidencia");

const titleOf = (n: Node) => (n.kind === "finding" ? n.code : n.kind === "actor" ? word(n.code) : n.kind === "call" ? (n.code === "Agent" ? "Agent" : n.code) : n.kind === "delegation" ? n.code : n.kind === "activation" || n.kind === "policy" ? word(n.code) : KIND[n.kind][1]());
const subtitleOf = (n: Node) => {
  const d = n.data;
  if (n.kind === "call") return word(d.admission);
  if (n.kind === "activation") return word(d.state);
  if (n.kind === "policy") return d.effect ? word(d.effect) : word(d.reason);
  if (n.kind === "finding") return word(d.status);
  return [d.ref, d.task, word(d.status)].filter(Boolean).join(" · ");
};

// ---- nodes

type NodeData = { v: VisibleNode; selected: boolean; match: boolean; onSelect: (id: string) => void; onToggle: (id: string) => void };
const SIDES = [["t", Position.Top], ["r", Position.Right], ["b", Position.Bottom], ["l", Position.Left]] as const;

function TraceNode({ data }: NodeProps<FlowNode<NodeData>>) {
  const { v, selected, match, onSelect, onToggle } = data;
  const n = v.node;
  const kind = n?.kind ?? "delegation";
  const title = n ? titleOf(n) : `${v.group!.code} × ${v.counts.delegations}`;
  const counts = v.group && !v.expanded
    ? [
        v.counts.delegations ? counted(v.counts.delegations, t("1 delegación"), t("{n} delegaciones", { n: v.counts.delegations })) : "",
        counted(v.counts.calls, t("1 llamada"), t("{n} llamadas", { n: v.counts.calls })),
        counted(v.counts.activations, t("1 activación"), t("{n} activaciones", { n: v.counts.activations })),
        v.counts.policies ? counted(v.counts.policies, t("1 decisión"), t("{n} decisiones", { n: v.counts.policies })) : "",
      ].filter(Boolean).join(" · ")
    : "";
  const sub = counts || (n ? subtitleOf(n) : "");
  const bad = n && (n.data.admission === "DENIED" || n.data.admission === "REJECTED" || (n.kind === "policy" && n.code === "denied"));
  const open = n?.kind === "finding";
  return (
    <div className={`tg-node tg-${kind}${selected ? " selected" : ""}${match ? " match" : ""}${bad ? " bad" : ""}${open ? " open" : ""}`} style={{ width: NODE_W, height: NODE_H }}>
      {SIDES.map(([id, side]) => (
        <span key={id}>
          <Handle type="target" id={`t${id}`} position={side} className="tg-handle" isConnectable={false} />
          <Handle type="source" id={`s${id}`} position={side} className="tg-handle" isConnectable={false} />
        </span>
      ))}
      <button className="tg-body" onClick={() => onSelect(v.id)} title={`${KIND[kind][1]()} · ${title} · ${sub}`} aria-pressed={selected}>
        <span className="tg-title"><span aria-hidden="true">{KIND[kind][0]}</span> {title}</span>
        <span className="tg-sub">{sub}</span>
      </button>
      {v.group && <button className="tg-toggle nodrag" onClick={() => onToggle(v.id)} aria-expanded={v.expanded} aria-label={v.expanded ? t("Contraer {name}", { name: v.group.code }) : t("Expandir {name}", { name: v.group.code })}>{v.expanded ? "−" : "+"}</button>}
    </div>
  );
}
const NODE_TYPES = { trace: TraceNode };

// ---- inspector

function Row({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <>
      <dt className="muted small">{label}</dt>
      <dd>{children}</dd>
    </>
  );
}

function NodeInspector({ trace, node, onSelect, onReveal, hidden }: { trace: LoadedTrace; node: Node; onSelect: (id: string) => void; onReveal: () => void; hidden: number }) {
  const byId = new Map(trace.nodes.map((n) => [n.id, n]));
  const linked = trace.edges.filter((e) => e.from === node.id || e.to === node.id);
  const requester = linked.find((e) => e.type === "requested" && e.to === node.id);
  const d = node.data;
  const policies = linked.filter((e) => e.type === "decided" && e.to === node.id).map((e) => byId.get(e.from)!);
  return (
    <>
      <h3><span aria-hidden="true">{KIND[node.kind][0]}</span> {KIND[node.kind][1]()} · {titleOf(node)}</h3>
      <dl className="tg-dl">
        <Row label={t("ID abreviado")}><span className="mono">{shortId(node.id)}</span>{d.ref ? ` · ${d.ref}` : ""}</Row>
        <Row label={t("Procedencia")}>{PROVENANCE[node.provenance]()}</Row>
        {requester && <Row label={t("Pidió")}>{titleOf(byId.get(requester.from)!)}</Row>}
        <Row label={node.kind === "call" ? t("Pedido") : t("Hora")}>{when(node.at) ?? t("Sin datos")}</Row>
        {node.kind === "call" && (
          <>
            <Row label={t("Admisión")}>{word(d.admission) || t("Sin datos")}{policies.length === 0 && d.admission === "DENIED" ? ` · ${t("motivo no registrado")}` : ""}</Row>
            <Row label={t("Motivo")}>{policies.length ? policies.map((p) => [word(p.code), word(p.data.reason), word(p.data.effect)].filter(Boolean).join(" · ")).join("; ") : t("Desconocido")}</Row>
            {d.recipient && <Row label={t("Destinatario")}>{word(d.recipient)}</Row>}
            <Row label={t("Estado de actividad")}>{word(d.activity) || t("Sin datos")}</Row>
          </>
        )}
        {node.kind === "activation" && (
          <>
            <Row label={t("Estado de actividad")}>{word(d.state)}</Row>
            <Row label={t("Motivo")}>{d.reason ? word(d.reason) : t("Desconocido")}</Row>
          </>
        )}
        {(node.kind === "call" || node.kind === "activation" || node.kind === "delegation") && <Row label={t("Fin técnico")}>{when(d.endedAt) ?? t("Sin evidencia")}{d.endSource ? ` · ${d.endSource}` : ""}</Row>}
        {node.kind === "call" && <Row label={t("Resultado técnico")}>{evidence(d.technicalOutcome)}</Row>}
        {node.kind === "delegation" && d.status && <Row label={t("Estado")}>{word(d.status)}</Row>}
        {node.kind === "policy" && <Row label={t("Motivo")}>{word(d.reason) || t("Desconocido")}{d.effect ? ` · ${word(d.effect)}` : ""}</Row>}
        {node.kind === "finding" && <Row label={t("Estado")}>{word(d.status)}</Row>}
        {(node.kind === "call" || node.kind === "finding" || node.kind === "activation") && (
          <>
            <Row label={t("Verificación funcional")}>{evidence(d.functionalVerification)}</Row>
            <Row label={t("Aceptación humana")}>{evidence(d.humanAcceptance)}</Row>
          </>
        )}
      </dl>
      <b className="small">{t("Referencias ({n})", { n: linked.length })}</b>
      <ul className="plain tg-refs">
        {linked.map((e, i) => {
          const other = byId.get(e.from === node.id ? e.to : e.from)!;
          return (
            <li key={i}>
              <button className="tg-link" onClick={() => onSelect(other.id)}>{e.from === node.id ? "→" : "←"} {RELATION[e.type]()} · {titleOf(other)}</button>
              <span className="muted small"> {CERTAINTY[e.certainty]()} · {PROVENANCE[e.provenance]()}</span>
            </li>
          );
        })}
        {!linked.length && <li className="muted small">{t("Sin relaciones: queda aislado.")}</li>}
      </ul>
      {hidden > 0 && <p><button onClick={onReveal}>{t("Mostrar conexiones ocultas ({n})", { n: hidden })}</button></p>}
    </>
  );
}

function EdgeInspector({ trace, edge, count, onSelect }: { trace: LoadedTrace; edge: Edge; count: number; onSelect: (id: string) => void }) {
  const byId = new Map(trace.nodes.map((n) => [n.id, n]));
  const from = byId.get(edge.from)!;
  const to = byId.get(edge.to)!;
  return (
    <>
      <h3>{t("Relación")} · {RELATION[edge.type]()}</h3>
      <dl className="tg-dl">
        <Row label={t("Origen")}><button className="tg-link" onClick={() => onSelect(from.id)}>{titleOf(from)} · {shortId(from.id)}</button></Row>
        <Row label={t("Destino")}><button className="tg-link" onClick={() => onSelect(to.id)}>{titleOf(to)} · {shortId(to.id)}</button></Row>
        <Row label={t("Certeza")}>{CERTAINTY[edge.certainty]()}</Row>
        <Row label={t("Procedencia")}>{PROVENANCE[edge.provenance]()}</Row>
        <Row label={t("Referencias")}><span className="mono small">{edge.refs.map(shortId).join(", ") || t("Sin datos")}</span></Row>
        {count > 1 && <Row label={t("Agrupa")}>{t("{n} relaciones iguales; se muestra una", { n: count })}</Row>}
      </dl>
      {edge.provenance === "declared" && <p className="small">{t("Declarada: consta que se declaró. No prueba que la corrección funcione.")}</p>}
      {edge.type === "depends_on" && <p className="small">{t("El sentido de estas relaciones no es uniforme en la evidencia: se conservan origen y destino tal como vienen, sin ordenar la ejecución.")}</p>}
    </>
  );
}

// ---- the graph

interface Loaded { trace: LoadedTrace; at: number; file: string | null }
export interface GraphProps { root: string; runKey: string; coverage?: string | null; onClose?: () => void; onImported?: (imported: boolean) => void }

const ERRORS: Record<string, () => string> = {
  too_large: () => t("El archivo o la corrida superan el tamaño admitido."), not_json: () => t("El archivo no es JSON."), schema: () => t("No es un mateide.trace versión 1."),
  shape: () => t("La estructura del archivo no cumple el contrato."), duplicate_id: () => t("El archivo repite identificadores."), loose_edge: () => t("El archivo tiene relaciones sin uno de sus extremos."),
  sensitive: () => t("El contenido parece incluir rutas, correos o secretos: no se abre."), no_data: () => t("Esta corrida no tiene datos de trazabilidad."),
  read_failed: () => t("No se pudo leer."), write_failed: () => t("No se pudo guardar."),
};
const errorText = (error: string, detail?: string) => `${ERRORS[error]?.() ?? error}${detail ? ` (${detail})` : ""}`;

export function TraceGraph(props: GraphProps) {
  return (
    <ReactFlowProvider>
      <Graph {...props} />
    </ReactFlowProvider>
  );
}

function Graph({ root, runKey, coverage, onClose, onImported }: GraphProps) {
  const theme = useTheme().theme;
  const flow = useReactFlow();
  const [live, setLive] = useState<Loaded | null>(null);
  const [file, setFile] = useState<Loaded | null>(null);
  const [error, setError] = useState("");
  const [stale, setStale] = useState(false);
  const [note, setNote] = useState("");
  const [expanded, setExpanded] = useState<Set<string> | null>(null);
  const [filter, setFilter] = useState<Filter>(NO_FILTER);
  const [revealed, setRevealed] = useState<Set<string>>(new Set());
  const [selected, setSelected] = useState<{ node: string } | { edge: string } | null>(null);
  const [query, setQuery] = useState("");
  const [asList, setAsList] = useState(false);
  const [panel, setPanel] = useState(false);
  const moved = useRef(new Map<string, Point>());
  const fitted = useRef(false);
  const signature = useRef("");
  const main = useRef<HTMLDivElement>(null);
  const canvas = useRef<HTMLDivElement>(null);
  const placed = useRef<Point[]>([]);
  const shown = file ?? live;
  const trace = shown?.trace ?? null;
  // While a file is on screen, nothing of the running run may be shown above it.
  useEffect(() => {
    onImported?.(!!file);
    return () => onImported?.(false);
  }, [file, onImported]);

  // One read at a time; an answer that arrives after leaving this run is dropped.
  useEffect(() => {
    if (!runKey || file) return;
    let on = true;
    let busy = false;
    const load = async () => {
      if (busy) return;
      busy = true;
      try {
        const r = await window.mate.executionTrace(root, runKey);
        if (!on) return;
        if (r.ok) {
          const next = JSON.stringify(r.trace);
          // Nothing new: keep the same object, so nothing is laid out again.
          setLive((prev) => (prev && signature.current === next ? { ...prev, at: Date.now() } : { trace: r.trace, at: Date.now(), file: null }));
          signature.current = next;
          setStale(false);
          setError("");
        } else {
          setStale(true);
          setError(errorText(r.error, r.detail));
        }
      } catch {
        if (on) {
          setStale(true);
          setError(ERRORS.read_failed());
        }
      } finally {
        busy = false;
      }
    };
    void load();
    const timer = setInterval(() => void load(), POLL_MS);
    return () => {
      on = false;
      clearInterval(timer);
    };
  }, [root, runKey, file]);

  const groups = useMemo(() => (trace ? groupsOf(trace) : new Map()), [trace]);
  const initial = useCallback((tr: LoadedTrace) => new Set<string>(tr.nodes.length > COLLAPSE_OVER ? [] : groupsOf(tr).keys()), []);
  useEffect(() => {
    if (trace && !expanded) setExpanded(initial(trace));
    // A delegation that appears while everything is open opens too; one the person closed stays closed.
  }, [trace, expanded, initial]);
  // Null until the first read: a run read before its first delegation has no group yet, and that one must open too.
  const known = useRef<Set<string> | null>(null);
  useEffect(() => {
    if (!trace) return;
    const seen = known.current;
    const fresh = [...groups.keys()].filter((id) => !seen?.has(id));
    if (seen && fresh.length && trace.nodes.length <= COLLAPSE_OVER) setExpanded((e) => new Set([...(e ?? []), ...fresh]));
    known.current = new Set([...(seen ?? []), ...fresh]);
  }, [trace, groups]);

  const edges = useMemo(() => (trace ? filterEdges(trace.edges, filter, revealed) : []), [trace, filter, revealed]);
  const visible = useMemo(() => (trace ? visibleGraph(trace, groups, expanded ?? new Set(), edges) : null), [trace, groups, expanded, edges]);
  // Placed from every relation, not only the filtered ones, so a filter never moves a node.
  const positions = useMemo(() => (trace ? layout(trace, groups, visibleGraph(trace, groups, expanded ?? new Set(), trace.edges)) : new Map<string, Point>()), [trace, groups, expanded]);
  const matches = useMemo(() => (trace ? search(trace, query) : []), [trace, query]);

  placed.current = visible?.nodes.map((v) => moved.current.get(v.id) ?? positions.get(v.id) ?? { x: 0, y: 0 }) ?? [];
  /** Frames every card, from our own positions: it does not depend on React Flow having measured them. */
  const fit = useCallback(() => {
    const box = canvas.current;
    const points = placed.current;
    if (!box || !points.length) return;
    const left = Math.min(...points.map((p) => p.x));
    const top = Math.min(...points.map((p) => p.y));
    const width = Math.max(...points.map((p) => p.x)) + NODE_W - left;
    const height = Math.max(...points.map((p) => p.y)) + NODE_H - top;
    const zoom = Math.max(0.08, Math.min(1, (box.clientWidth - 60) / width, (box.clientHeight - 60) / height));
    void flow.setViewport({ zoom, x: (box.clientWidth - width * zoom) / 2 - left * zoom, y: (box.clientHeight - height * zoom) / 2 - top * zoom });
  }, [flow]);

  const toggle = useCallback((id: string) => setExpanded((e) => {
    const next = new Set(e ?? []);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    return next;
  }), []);
  const selectNode = useCallback((id: string) => {
    setSelected({ node: id });
    setPanel(true);
  }, []);
  /** Opens what hides the node, selects it and brings it to the middle. */
  const locate = (id: string) => {
    const open = groupsToOpen(groups, id);
    const next = new Set([...(expanded ?? []), ...open]);
    setExpanded(next);
    selectNode(id);
    if (trace) {
      const at = moved.current.get(id) ?? layout(trace, groups, visibleGraph(trace, groups, next, trace.edges)).get(id);
      // In a narrow window the panel lies over the right of the graph: centre in what stays visible.
      const width = main.current?.clientWidth ?? 0;
      const covered = width && width <= 860 ? Math.min(320, width * 0.88) : 0;
      if (at) setTimeout(() => void flow.setCenter(at.x + NODE_W / 2 + covered / 2, at.y + NODE_H / 2, { zoom: covered ? 0.8 : 1 }), 60);
    }
  };

  const neighbours = useMemo(() => {
    if (!visible || !selected || !("node" in selected)) return null;
    return new Set([selected.node, ...visible.edges.filter((e) => e.from === selected.node || e.to === selected.node).flatMap((e) => [e.from, e.to])]);
  }, [visible, selected]);

  const [nodes, setNodes, onNodesChange] = useNodesState<FlowNode<NodeData>>([]);
  useEffect(() => {
    if (!visible) return setNodes([]);
    setNodes(visible.nodes.map((v) => ({
      id: v.id, type: "trace", position: moved.current.get(v.id) ?? positions.get(v.id) ?? { x: 0, y: 0 }, width: NODE_W, height: NODE_H,
      className: neighbours && !neighbours.has(v.id) ? "tg-dim" : "",
      data: { v, selected: !!selected && "node" in selected && selected.node === v.id, match: matches.some((m) => m.id === v.id), onSelect: selectNode, onToggle: toggle },
    })));
  }, [visible, positions, neighbours, selected, matches, selectNode, toggle, setNodes]);

  const flowEdges = useMemo<FlowEdge[]>(() => {
    if (!visible) return [];
    const at = (id: string) => moved.current.get(id) ?? positions.get(id) ?? { x: 0, y: 0 };
    return visible.edges.map((e) => {
      const a = at(e.from);
      const b = at(e.to);
      const sideways = Math.abs(b.x - a.x) > Math.abs(b.y - a.y);
      const around = a.x === b.x && Math.abs(b.y - a.y) > NODE_H * 2;
      const [s, d] = around ? ["l", "l"] : sideways ? (b.x > a.x ? ["r", "l"] : ["l", "r"]) : b.y > a.y ? ["b", "t"] : ["t", "b"];
      const near = !!selected && ("edge" in selected ? selected.edge === e.id : selected.node === e.from || selected.node === e.to);
      // Anything weaker than an observed, verified relation is always spelled out.
      const labelled = near || e.certainty !== "VERIFIED" || e.provenance === "declared" || (visible.edges.length <= 16 && e.count === 1);
      const label = [RELATION[e.type](), e.provenance === "declared" ? PROVENANCE.declared() : "", e.certainty === "VERIFIED" ? "" : `${CERTAINTY[e.certainty]()} ?`, e.count > 1 ? `×${e.count}` : ""].filter(Boolean).join(" · ");
      return {
        id: e.id, source: e.from, target: e.to, sourceHandle: `s${s}`, targetHandle: `t${d}`, label: labelled ? label : undefined, ariaLabel: label,
        markerEnd: { type: MarkerType.ArrowClosed }, className: `tg-edge tg-${e.certainty.toLowerCase()} tg-${e.provenance}${near ? " near" : ""}${selected && !near ? " tg-dim" : ""}`,
      };
    });
  }, [visible, positions, selected]);

  useEffect(() => {
    if (!expanded || fitted.current || !visible?.nodes.length) return;
    fitted.current = true;
    setTimeout(fit, 80);
  }, [expanded, visible, fit]);
  useEffect(() => {
    const close = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      setSelected(null);
      setPanel(false);
    };
    window.addEventListener("keydown", close);
    return () => window.removeEventListener("keydown", close);
  }, []);

  /** Another source: nothing of the previous view applies to it. */
  const reset = () => {
    moved.current.clear();
    known.current = null;
    fitted.current = false;
    setExpanded(null);
    setFilter(NO_FILTER);
    setRevealed(new Set());
    setSelected(null);
    setQuery("");
    setNote("");
    setPanel(false);
  };
  const open = async () => {
    const r = await window.mate.executionImportTrace().catch(() => ({ ok: false as const, error: "read_failed", detail: undefined }));
    if (!r) return;
    if (!r.ok) return setNote(errorText(r.error, r.detail));
    reset();
    setFile({ trace: r.trace, at: Date.now(), file: r.name });
  };
  const save = async (format: "json" | "mermaid", view: boolean) => {
    if (!trace) return;
    const r = await window.mate.executionExportTrace(trace, { format, view, filter }).catch(() => ({ ok: false, error: "write_failed" }));
    if (r) setNote(r.ok ? t("Exportado.") : errorText(r.error ?? "write_failed"));
  };
  const restore = () => {
    moved.current.clear();
    setFilter(NO_FILTER);
    setRevealed(new Set());
    setSelected(null);
    setQuery("");
    if (trace) setExpanded(initial(trace));
    setTimeout(fit, 120);
  };

  const importButton = <button onClick={() => void open()}>{t("Abrir un grafo exportado")}</button>;
  if (!trace)
    return (
      <div className="card pad">
        {error ? <p className="error" role="alert">{error}</p> : <p className="muted">{runKey ? t("Cargando…") : t("Sin corrida seleccionada.")}</p>}
        <div className="auto-row">{importButton}{onClose && <button onClick={onClose}>{t("Volver")}</button>}</div>
        {note && <p className="small error" role="alert">{note}</p>}
      </div>
    );

  const byId = new Map(trace.nodes.map((n) => [n.id, n]));
  const findings = findingsOf(trace);
  const node = selected && "node" in selected ? byId.get(selected.node) : undefined;
  const group = selected && "node" in selected && !node ? groups.get(selected.node) : undefined;
  const edge = selected && "edge" in selected ? visible!.edges.find((e) => e.id === selected.edge) : undefined;
  const hidden = node ? trace.edges.filter((e) => e.from === node.id || e.to === node.id).length - edges.filter((e) => e.from === node.id || e.to === node.id).length : 0;
  const noCalls = shown!.trace.source === "native_state" && !trace.nodes.some((n) => n.kind === "call");

  const pick = <T extends string>(key: "types" | "certainties" | "provenances", label: string, all: T[], name: (v: T) => string) => (
    <label className="small tg-filter">
      {label}
      <select value={filter[key][0] ?? ""} onChange={(e) => setFilter((f) => ({ ...f, [key]: e.target.value ? [e.target.value] : [] }))}>
        <option value="">{t("Todas")}</option>
        {all.map((v) => <option key={v} value={v}>{name(v)}</option>)}
      </select>
    </label>
  );

  return (
    <div className="tg">
      <div className="tg-bar" role="toolbar" aria-label={t("Herramientas del grafo")}>
        <input type="search" value={query} placeholder={t("Buscar rol, código o ID")} aria-label={t("Buscar en el grafo")} onChange={(e) => setQuery(e.target.value)} onKeyDown={(e) => e.key === "Enter" && matches[0] && locate(matches[0].id)} />
        {pick("types", t("Relación"), RELATIONS, (v) => RELATION[v]())}
        {pick("certainties", t("Certeza"), CERTAINTIES, (v) => CERTAINTY[v]())}
        {pick("provenances", t("Procedencia"), PROVENANCES, (v) => PROVENANCE[v]())}
        <label className="small tg-check"><input type="checkbox" checked={filter.verifiedOnly} onChange={(e) => setFilter((f) => ({ ...f, verifiedOnly: e.target.checked }))} /> {t("Solo relaciones verificadas")}</label>
        <button onClick={fit}>{t("Ajustar a pantalla")}</button>
        <button onClick={restore}>{t("Restaurar vista")}</button>
        <button aria-pressed={asList} onClick={() => setAsList((v) => !v)}>{asList ? t("Ver grafo") : t("Ver lista")}</button>
        <select value="" aria-label={t("Exportar")} onChange={(e) => {
          const [format, view] = e.target.value.split(":");
          void save(format as "json" | "mermaid", view === "view");
        }}>
          <option value="">{t("Exportar…")}</option>
          <option value="json:all">{t("JSON completo")}</option>
          <option value="mermaid:all">{t("Mermaid completo")}</option>
          <option value="json:view">{t("JSON de la vista filtrada")}</option>
          <option value="mermaid:view">{t("Mermaid de la vista filtrada")}</option>
        </select>
        {importButton}
        {file && <button onClick={() => { reset(); setFile(null); if (!runKey) onClose?.(); }}>{runKey ? t("Volver a la corrida") : t("Cerrar archivo")}</button>}
        <button className="tg-panel-button" aria-expanded={panel} onClick={() => setPanel((v) => !v)}>{t("Detalle y pendientes ({n})", { n: findings.length + trace.pending.length })}</button>
      </div>
      {query && (
        <ul className="plain tg-matches">
          {matches.slice(0, 8).map((m) => <li key={m.id}><button className="tg-link" onClick={() => locate(m.id)}>{KIND[m.kind][0]} {KIND[m.kind][1]()} · {titleOf(m)} · {shortId(m.id)}</button></li>)}
          <li className="muted small">{t("{n} coincidencias", { n: matches.length })}</li>
        </ul>
      )}
      {file && <p className="tg-origin small" role="status"><b>{t("Archivo importado")}</b> · {file.file} · {t("procedencia declarada: {source}", { source: SOURCE[trace.source]() })}{trace.fixture && <> · <b className="ex-warn">{FIXTURE[trace.fixture.kind]()}</b></>}</p>}
      {stale && !file && <p className="error small" role="alert">{t("Datos desactualizados: se muestra lo último leído.")} {error}</p>}
      {noCalls && <p className="muted small">{t("Esta corrida no registra llamadas (la hizo un hook anterior): solo se ven sus delegaciones.")}</p>}
      {note && <p className="small" role="status">{note}</p>}

      <div className="tg-main" ref={main}>
        <div className="tg-canvas" ref={canvas}>
          {!trace.nodes.length ? <p className="muted pad">{t("No hay nada registrado para dibujar.")}</p> : asList ? (
            <div className="tg-list">
              <b>{t("Nodos ({n})", { n: trace.nodes.length })}</b>
              <ul className="plain">
                {trace.nodes.slice().sort((a, b) => (a.at ?? "").localeCompare(b.at ?? "")).slice(0, 400).map((n) => (
                  <li key={n.id}><button className="tg-link" onClick={() => selectNode(n.id)}>{[KIND[n.kind][1](), titleOf(n), subtitleOf(n)].filter(Boolean).join(" · ")} · <span className="mono">{shortId(n.id)}</span></button></li>
                ))}
              </ul>
              {trace.nodes.length > 400 && <p className="muted small">{t("Se listan 400; usá la búsqueda para el resto.")}</p>}
              <b>{t("Relaciones ({n})", { n: edges.length })}</b>
              <ul className="plain">
                {edges.slice(0, 400).map((e, i) => (
                  <li key={i}><button className="tg-link" onClick={() => selectNode(e.from)}>{titleOf(byId.get(e.from)!)} → {RELATION[e.type]()} → {titleOf(byId.get(e.to)!)}</button> <span className="muted small">{CERTAINTY[e.certainty]()} · {PROVENANCE[e.provenance]()}</span></li>
                ))}
              </ul>
            </div>
          ) : (
            <ReactFlow
              nodes={nodes} edges={flowEdges} nodeTypes={NODE_TYPES} className={theme} onNodesChange={onNodesChange} minZoom={0.08}
              onNodeDragStop={(_, n) => void moved.current.set(n.id, n.position)} onEdgeClick={(_, e) => { setSelected({ edge: e.id }); setPanel(true); }}
              onPaneClick={() => setSelected(null)} nodesConnectable={false} nodesFocusable={false} deleteKeyCode={null} onlyRenderVisibleElements
              aria-label={t("Grafo de coordinación")}
            >
              <Background />
              <Controls showInteractive={false} showFitView={false} />
            </ReactFlow>
          )}
        </div>
        <aside className={`tg-side${panel ? " show" : ""}`} aria-label={t("Detalle y pendientes")}>
          <button className="tg-close" onClick={() => { setPanel(false); setSelected(null); }}>{t("Cerrar")}</button>
          {node && <NodeInspector trace={trace} node={node} hidden={hidden} onSelect={locate} onReveal={() => setRevealed((r) => new Set([...r, node.id]))} />}
          {group && <><h3>{group.code}</h3><p className="small">{t("{n} delegaciones agrupadas por rol. Expandí el grupo para verlas.", { n: group.members.length })}</p></>}
          {edge && <EdgeInspector trace={trace} edge={edge.source} count={edge.count} onSelect={locate} />}
          <b>{t("Hallazgos sin verificar ({n})", { n: findings.length })}</b>
          <ul className="plain">
            {findings.map((f) => <li key={f.id}><button className="tg-link" onClick={() => locate(f.id)}>⚑ {f.code}</button> <span className="small">{word(f.data.status)}</span></li>)}
            {!findings.length && <li className="muted small">{t("Ninguno declarado ni registrado.")}</li>}
          </ul>
          <b>{t("Referencias sin resolver ({n})", { n: trace.pending.length })}</b>
          <ul className="plain">
            {trace.pending.map((p, i) => <li key={i} className="small">{t("{finding}: {type} en {call}. Falta: {why}.", { finding: p.finding, type: p.type, call: p.call, why: WHY_PENDING[p.why]?.() ?? p.why })}</li>)}
            {!trace.pending.length && <li className="muted small">{t("Ninguna.")}</li>}
          </ul>
        </aside>
      </div>

      <div className="tg-foot muted small">
        <span>{file ? t("Fuente: archivo importado") : t("Fuente: corrida de este proyecto ({source})", { source: SOURCE[trace.source]() })}</span>
        <span>{t("Última lectura: {time}", { time: new Date(shown!.at).toLocaleTimeString(locale()) })}</span>
        <span>{t("Nodos visibles: {a} de {b} · relaciones: {c} de {d}", { a: visible!.nodes.length, b: trace.nodes.length, c: visible!.edges.length, d: trace.edges.length })}</span>
        {visible!.inside > 0 && <span>{counted(visible!.inside, t("1 relación dentro de grupos cerrados"), t("{n} relaciones dentro de grupos cerrados", { n: visible!.inside }))}</span>}
        {isFiltered(filter) && <span className="ex-warn">{counted(trace.edges.length - edges.length, t("Filtros activos: 1 relación oculta"), t("Filtros activos: {n} relaciones ocultas", { n: trace.edges.length - edges.length }))}</span>}
        {!file && coverage && <span>{coverage}</span>}
        <span>{t("Línea llena: verificada · a trazos: inferida · punteada: desconocida")}</span>
      </div>
    </div>
  );
}
