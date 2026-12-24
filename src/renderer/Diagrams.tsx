import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Background, BackgroundVariant, Controls, Handle, MarkerType, MiniMap, Position, ReactFlow, ReactFlowProvider, useReactFlow, type Edge, type Node, type NodeProps } from "@xyflow/react";
import "@xyflow/react/dist/style.css";
import type { Assertion, DiagramEvent, DiagramGetResult, DiagramMeta, DiagramPresentation, DiagramScopeOption, DiagramSnapshot, DiagramStage, DiagramView, Evidence, EvidenceBasis, GraphEdge, GraphNode } from "../shared";
import { ASSERT_HELP, ASSERT_LABEL, BASIS_LABEL, buildVisible, defaultCollapsed, layout, type VEdge } from "./diagramLogic";
import { pushToast } from "./Toasts";
import { useStatusInfo } from "./Status";
import { useTheme } from "./theme";
import { AppSelect } from "./AppSelect";
import { t } from "../i18n/index.ts";
import { useLang } from "../i18n/useLang.ts";

// "Diagramas": maps of the open repo's code and architecture, built from its files. Every node and arrow carries the lines that
// sustain it; inferences are dashed and labelled. The static analysis runs in a worker of the main process and works without AI.

const STAGE: Record<DiagramStage, string> = { inventory: "Explorando", extract: "Analizando", normalize: "Organizando", layout: "Distribuyendo", ai: "Explicando con IA" };
const ALL_A: Assertion[] = ["static", "declared", "inferred"];
const ALL_B: EvidenceBasis[] = ["code", "config", "docs"];
const GLYPH: Record<Assertion, string> = { static: "●", declared: "◆", inferred: "◌" };
const emptyPres = (): DiagramPresentation => ({ collapsed: [], positions: {}, viewport: null, filters: { assertions: [...ALL_A], bases: [...ALL_B], kinds: [] } });

type Sel = { type: "node"; id: string } | { type: "edge"; id: string } | null;
type Pending = { evidence: Evidence; why: string } | null;

interface NodeData extends Record<string, unknown> { node: GraphNode; members: number; collapsed: boolean; selected: boolean }

function DNode({ data }: NodeProps<Node<NodeData>>) {
  useLang();
  const n = data.node;
  const cls = `dg-node dg-${n.assertion}${data.selected ? " sel" : ""}`;
  return (
    <div className={cls} title={n.summary ?? n.label}>
      <Handle type="target" position={Position.Left} className="dg-handle" />
      <div className="dg-kind"><span aria-hidden="true">{GLYPH[n.assertion]}</span> {n.kind}{n.assertion !== "static" && <span className="dg-tag"> · {t(ASSERT_LABEL[n.assertion])}</span>}</div>
      <div className="dg-label">{n.label}</div>
      {data.collapsed && data.members > 0 && <div className="dg-sub">{t("▸ {n} elementos agrupados", { n: data.members })}</div>}
      <Handle type="source" position={Position.Right} className="dg-handle" />
    </div>
  );
}
function DBox({ data }: NodeProps<Node<{ label: string }>>) {
  return <div className="dg-box"><span>{data.label}</span></div>;
}
const nodeTypes = { dnode: DNode, dbox: DBox };

/** Fits the view once the nodes have been measured (fitView at mount runs before that and zooms onto a single node). */
function FitOnInit({ skip }: { skip: boolean }) {
  const { fitView } = useReactFlow();
  useEffect(() => {
    if (skip) return;
    const timers = [120, 450].map((ms) => window.setTimeout(() => void fitView({ padding: 0.12, minZoom: 0.03 }), ms));
    return () => timers.forEach((t) => window.clearTimeout(t));
  }, []); // eslint-disable-line react-hooks/exhaustive-deps
  return null;
}

const ev = (s: DiagramSnapshot, id: string) => s.evidence.find((e) => e.id === id);

export function DiagramsView({ root, onOpenFile }: { root: string; onOpenFile: (path: string, mark?: { start: number; end: number }) => void }) {
  const [list, setList] = useState<DiagramMeta[] | null>(null);
  const [scopes, setScopes] = useState<DiagramScopeOption[]>([]);
  const [view, setView] = useState<DiagramView>("code");
  const [scope, setScope] = useState(".");
  const [detail, setDetail] = useState<"modules" | "symbols">("modules");
  const [cur, setCur] = useState<(DiagramGetResult & { ok: true }) | null>(null);
  const [pres, setPres] = useState<DiagramPresentation>(emptyPres());
  const [sel, setSel] = useState<Sel>(null);
  const [busy, setBusy] = useState<{ stage: DiagramStage; message: string; counts: Record<string, number>; ai: boolean } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [libOpen, setLibOpen] = useState(false);
  const [showWarn, setShowWarn] = useState(false);
  const [exportInferred, setExportInferred] = useState(true);
  const [pending, setPending] = useState<Pending>(null);
  const [renaming, setRenaming] = useState<{ id: string; title: string } | null>(null);
  const jobRef = useRef<string | null>(null);
  const firstKey = useRef<string | null>(null);
  const curId = useRef<string | null>(null);
  const alive = useRef(true);
  const theme = useTheme().theme;
  const lang = useLang();

  const loadDiagram = useCallback(async (id: string) => {
    const r = await window.mate.diagramGet(root, id);
    if (!alive.current) return;
    if (!r.ok) {
      setError(r.error);
      setCur(null);
      return;
    }
    curId.current = id;
    firstKey.current = null;
    setCur(r);
    const p = r.presentation;
    setPres(p.collapsed.length || Object.keys(p.positions).length || p.viewport ? p : { ...p, collapsed: defaultCollapsed(r.snapshot) });
    setSel(null);
    setError(null);
    setView(r.snapshot.view);
  }, [root]);

  const refreshList = useCallback(async (selectId?: string) => {
    const l = await window.mate.diagramList(root);
    if (!alive.current) return;
    setList(l);
    const id = selectId ?? curId.current ?? l[0]?.id;
    if (id && l.some((m) => m.id === id)) await loadDiagram(id);
    else if (!l.length) setCur(null);
  }, [root, loadDiagram]);

  useEffect(() => {
    alive.current = true;
    void window.mate.diagramScopes(root).then((s) => alive.current && setScopes(s));
    void refreshList();
    const off = window.mate.onDiagramEvent((e: DiagramEvent) => {
      if (e.repoRoot !== root) return; // a late answer of another repo never shows up here
      if (jobRef.current && e.jobId !== jobRef.current) return;
      if (e.kind === "progress") {
        jobRef.current ??= e.jobId;
        setBusy({ stage: e.stage, message: e.message, counts: e.counts, ai: e.stage === "ai" });
      } else {
        jobRef.current = null;
        setBusy(null);
        if (e.kind === "done") {
          setError(null);
          void refreshList(e.diagramId);
        } else if (e.kind === "error") setError(e.message);
        else if (e.kind === "cancelled") pushToast({ title: t("Análisis cancelado"), body: t("No se guardó nada."), tone: "info" });
      }
    });
    return () => {
      alive.current = false;
      off();
      if (jobRef.current) void window.mate.diagramCancel(jobRef.current);
    };
  }, [root]); // eslint-disable-line react-hooks/exhaustive-deps

  const generate = async (replaceId?: string) => {
    setError(null);
    setBusy({ stage: "inventory", message: t("Preparando…"), counts: {}, ai: false });
    jobRef.current = null;
    const r = await window.mate.diagramStart(root, { view, scope: scope === "." ? [] : [scope], detail, ...(replaceId ? { replaceId } : {}) });
    if ("error" in r) {
      setBusy(null);
      setError(r.error);
    } else jobRef.current ??= r.jobId;
  };
  const cancel = () => {
    if (jobRef.current) void window.mate.diagramCancel(jobRef.current);
  };
  const explain = async () => {
    if (!cur) return;
    setBusy({ stage: "ai", message: t("Pidiéndole explicaciones a tu CLI de Claude…"), counts: {}, ai: true });
    jobRef.current = null;
    const r = await window.mate.diagramExplain(root, cur.snapshot.id);
    if ("error" in r) {
      setBusy(null);
      setError(r.error);
    } else jobRef.current ??= r.jobId;
  };

  // persist presentation (filters, collapsed groups, positions, zoom) apart from the facts
  const saveTimer = useRef<number | undefined>(undefined);
  const updatePres = (p: DiagramPresentation) => {
    setPres(p);
    const id = curId.current;
    if (!id) return;
    window.clearTimeout(saveTimer.current);
    saveTimer.current = window.setTimeout(() => void window.mate.diagramSavePresentation(root, id, p), 400);
  };

  const snap = cur?.snapshot ?? null;
  const visible = useMemo(() => (snap ? buildVisible(snap, pres) : null), [snap, pres, lang]);
  const kindsAll = useMemo(() => (snap ? [...new Set(snap.nodes.map((n) => n.kind).filter((k) => k !== "folder"))].sort() : []), [snap]);
  useStatusInfo(snap && visible ? [t("{shown}/{total} nodos", { shown: visible.nodes.length, total: snap.nodes.length }), t("{n} relaciones", { n: visible.edges.length })] : []);

  const { rfNodes, rfEdges } = useMemo(() => {
    if (!snap || !visible) return { rfNodes: [] as Node[], rfEdges: [] as Edge[] };
    const parents = new Map(snap.nodes.map((n) => [n.id, n.parentId]));
    const collapsed = new Set(pres.collapsed);
    const laid = layout(visible, parents, pres.positions, collapsed);
    const pos = new Map(laid.map((l) => [l.id, l]));
    const vis = new Set(visible.nodes.map((n) => n.id));
    const nodes: Node[] = [];
    // group boxes: drawn around an expanded node and its visible members (visual only; positions come from the members)
    const kids = new Map<string, string[]>();
    for (const n of visible.nodes) if (n.parentId && vis.has(n.parentId) && !collapsed.has(n.parentId)) (kids.get(n.parentId) ?? kids.set(n.parentId, []).get(n.parentId)!).push(n.id);
    const isFolder = (id: string) => snap.nodes.find((n) => n.id === id)?.kind === "folder";
    const bbox = (id: string): { x1: number; y1: number; x2: number; y2: number } => {
      const l = pos.get(id)!;
      // a folder is only its box: its own (empty) node does not count
      let b = isFolder(id) && (kids.get(id)?.length ?? 0) > 0 ? { x1: Infinity, y1: Infinity, x2: -Infinity, y2: -Infinity } : { x1: l.x, y1: l.y, x2: l.x + l.w, y2: l.y + l.h };
      for (const c of kids.get(id) ?? []) {
        const cb = bbox(c);
        b = { x1: Math.min(b.x1, cb.x1), y1: Math.min(b.y1, cb.y1), x2: Math.max(b.x2, cb.x2), y2: Math.max(b.y2, cb.y2) };
      }
      return b;
    };
    for (const [id] of kids) {
      const b = bbox(id);
      const n = snap.nodes.find((x) => x.id === id)!;
      nodes.push({ id: `box:${id}`, type: "dbox", position: { x: b.x1 - 14, y: b.y1 - 26 }, data: { label: n.label }, style: { width: b.x2 - b.x1 + 28, height: b.y2 - b.y1 + 40 }, zIndex: -1, selectable: false, draggable: false, focusable: false });
    }
    for (const n of visible.nodes) {
      if (n.kind === "folder" && (kids.get(n.id)?.length ?? 0) > 0) continue; // an expanded folder is drawn as its box only
      const l = pos.get(n.id)!;
      nodes.push({ id: n.id, type: "dnode", position: { x: l.x, y: l.y }, data: { node: n, members: visible.childCount.get(n.id) ?? 0, collapsed: collapsed.has(n.id), selected: sel?.type === "node" && sel.id === n.id } satisfies NodeData, style: { width: l.w } });
    }
    const edges: Edge[] = visible.edges.map((e) => {
      const inferred = e.assertion === "inferred";
      const selE = sel?.type === "edge" && sel.id === e.id;
      return {
        id: e.id, source: e.source, target: e.target,
        label: `${e.label}${e.assertion && e.assertion !== "static" ? ` · ${t(ASSERT_LABEL[e.assertion])}` : ""}`,
        markerEnd: { type: MarkerType.ArrowClosed, width: 14, height: 14 },
        style: { strokeDasharray: inferred ? "6 4" : undefined, strokeWidth: selE ? 2.5 : 1.4, opacity: inferred ? 0.8 : 1 },
        labelStyle: { fontSize: 10 }, labelBgPadding: [4, 2], labelBgBorderRadius: 3, interactionWidth: 18,
        className: `dg-edge${selE ? " sel" : ""}`,
      } as Edge;
    });
    return { rfNodes: nodes, rfEdges: edges };
  }, [snap, visible, pres.positions, pres.collapsed, sel, lang]);

  // The canvas remounts (and fits) whenever the set of visible nodes changes; only the very first render keeps a restored zoom.
  const flowKey = `${snap?.id ?? ""}:${rfNodes.map((n) => n.id).join("|").length}:${rfNodes.length}:${pres.collapsed.length}:${pres.filters.assertions.length}${pres.filters.bases.length}${pres.filters.kinds.length}`;
  if (snap && firstKey.current === null) firstKey.current = flowKey;
  const toggle = (id: string) => updatePres({ ...pres, collapsed: pres.collapsed.includes(id) ? pres.collapsed.filter((x) => x !== id) : [...pres.collapsed, id] });
  const setAssert = (a: Assertion) => {
    const on = pres.filters.assertions.includes(a);
    updatePres({ ...pres, filters: { ...pres.filters, assertions: on ? pres.filters.assertions.filter((x) => x !== a) : [...pres.filters.assertions, a] } });
  };
  const setBasis = (b: EvidenceBasis) => {
    const on = pres.filters.bases.includes(b);
    updatePres({ ...pres, filters: { ...pres.filters, bases: on ? pres.filters.bases.filter((x) => x !== b) : [...pres.filters.bases, b] } });
  };
  const setKindHidden = (k: string) => updatePres({ ...pres, filters: { ...pres.filters, kinds: pres.filters.kinds.includes(k) ? pres.filters.kinds.filter((x) => x !== k) : [...pres.filters.kinds, k] } });

  // open a reference: the editor jumps to the lines only when the file is the one that was analysed
  const open = async (e: Evidence, force = false) => {
    if (!snap) return;
    const r = await window.mate.diagramOpenRef(root, snap.id, e.id);
    if (!r.ok) {
      setError(r.error);
      return;
    }
    if (r.changed && !force) {
      setPending({ evidence: e, why: t("{path} cambió desde el análisis: las líneas {start}-{end} pueden ya no corresponder a este elemento.", { path: r.path, start: r.startLine, end: r.endLine }) });
      return;
    }
    setPending(null);
    onOpenFile(r.path, r.changed ? undefined : { start: r.startLine, end: r.endLine });
  };

  const exportAs = async (format: "json" | "mermaid") => {
    if (!snap) return;
    const r = await window.mate.diagramExport(root, snap.id, format, exportInferred);
    if (r.ok) pushToast({ title: t("Diagrama exportado"), body: r.path, tone: "ok" });
    else if (!r.canceled) setError(r.error);
  };
  const copyMermaid = async () => {
    if (!snap) return;
    const r = await window.mate.diagramMermaid(root, snap.id, exportInferred);
    if (r.ok) {
      await navigator.clipboard.writeText(r.text);
      pushToast({ title: t("Mermaid copiado"), tone: "ok" });
    } else setError(r.error);
  };

  const scopeSel = (
    <AppSelect size="compact" searchable searchPlaceholder={t("Buscar alcance…")} value={scope} onChange={(v) => setScope(v)} aria-label={t("Alcance")} disabled={!!busy}>
      {scopes.map((s) => <option key={s.id} value={s.id}>{s.kind === "repo" ? s.label : `${s.kind === "app" ? t("App/paquete") : t("Carpeta")}: ${s.label}`}</option>)}
    </AppSelect>
  );
  const toolbar = (
    <div className="dg-toolbar">
      <div className="tabs" role="tablist" aria-label={t("Vista")}>
        <button role="tab" aria-selected={view === "code"} className={view === "code" ? "active" : ""} onClick={() => setView("code")} disabled={!!busy}>{t("Código")}</button>
        <button role="tab" aria-selected={view === "architecture"} className={view === "architecture" ? "active" : ""} onClick={() => setView("architecture")} disabled={!!busy}>{t("Arquitectura")}</button>
      </div>
      {scopeSel}
      {view === "code" && (
        <AppSelect size="compact" value={detail} onChange={(v) => setDetail(v as "modules" | "symbols")} aria-label={t("Nivel de detalle")} disabled={!!busy}>
          <option value="modules">{t("Detalle: módulos")}</option>
          <option value="symbols">{t("Detalle: símbolos")}</option>
        </AppSelect>
      )}
      {busy ? <button onClick={cancel}>{t("Cancelar")}</button> : <button className="primary" onClick={() => void generate(cur && cur.snapshot.view === view && JSON.stringify(cur.snapshot.scope) === JSON.stringify(scope === "." ? [] : [scope]) && cur.snapshot.detail === detail ? cur.snapshot.id : undefined)}>{cur && cur.snapshot.view === view ? t("Actualizar") : t("Generar")}</button>}
      <span className="grow" />
      <button onClick={() => setLibOpen((o) => !o)} aria-expanded={libOpen}>{t("Biblioteca")}{list ? ` (${list.length})` : ""} {libOpen ? "▾" : "▸"}</button>
    </div>
  );

  if (list === null) return <div className="detail"><p className="muted">{t("Cargando…")}</p></div>;

  const library = libOpen && (
    <div className="dg-lib card">
      {list.length === 0 && <p className="muted">{t("Todavía no hay diagramas guardados para este repositorio.")}</p>}
      {list.map((m) => (
        <div key={m.id} className={`dg-lib-row${snap?.id === m.id ? " active" : ""}`}>
          {renaming?.id === m.id ? (
            <input autoFocus value={renaming.title} aria-label={t("Título")} onChange={(e) => setRenaming({ id: m.id, title: e.target.value })} onKeyDown={(e) => { if (e.key === "Escape") setRenaming(null); if (e.key === "Enter") void window.mate.diagramRename(root, m.id, renaming.title).then(() => { setRenaming(null); void refreshList(m.id); }); }} />
          ) : (
            <button className="linklike" onClick={() => void loadDiagram(m.id)}>{m.title}</button>
          )}
          <span className="muted small">{m.view === "code" ? t("Código") : t("Arquitectura")} · {t("{n} nodos", { n: m.nodes })} · {new Date(m.createdAt).toLocaleString()}{m.partial ? ` · ${t("parcial")}` : ""}</span>
          <button className="tool-badge" onClick={() => setRenaming({ id: m.id, title: m.title })}>{t("Renombrar")}</button>
          <button className="tool-badge" onClick={() => void window.mate.diagramDelete(root, m.id).then((l) => { setList(l); if (snap?.id === m.id) { curId.current = null; setCur(null); void refreshList(l[0]?.id); } })}>{t("Borrar")}</button>
        </div>
      ))}
    </div>
  );

  const progress = busy && (
    <div className="notice dg-progress" role="status" aria-live="polite">
      <strong>{t(STAGE[busy.stage])}…</strong> {busy.message}
      {Object.keys(busy.counts).length > 0 && <span className="muted"> · {Object.entries(busy.counts).map(([k, v]) => `${k}: ${v}`).join(" · ")}</span>}
      {busy.ai && <div className="muted small">{t("Se usa tu CLI de Claude (proveedor externo, solo lectura): las líneas citadas pueden salir de tu máquina. El diagrama estático no cambia.")}</div>}
    </div>
  );
  const errBox = error && (
    <div className="notice dg-error" role="alert">
      {error} <button className="tool-badge" onClick={() => setError(null)}>{t("Cerrar")}</button>
    </div>
  );

  // ---- empty / no result ----
  if (!snap) {
    return (
      <div className="detail dg-page">
        <h1>{t("Diagramas")}</h1>
        {toolbar}
        {library}
        {errBox}
        {progress}
        {!busy && (
          <div className="dg-empty">
            <h2>{t("Entendé cómo se conecta este repositorio")}</h2>
            <p className="muted">{t("Elegí una vista y un alcance, y generá el mapa a partir de los archivos reales. Cada elemento y cada flecha llevan las líneas que los sostienen; lo inferido se muestra discontinuo y con etiqueta. El análisis no usa IA ni ejecuta código del repo.")}</p>
            <ul className="muted small">
              <li><strong>{t("Código")}</strong>: {t("módulos (o clases, funciones, componentes y rutas), imports, inyección y llamadas resolubles en JavaScript/TypeScript.")}</li>
              <li><strong>{t("Arquitectura")}</strong>: {t("apps y paquetes (package.json), Dockerfile, Compose, clientes importados y menciones en README/docs.")}</li>
            </ul>
          </div>
        )}
      </div>
    );
  }

  const stale = cur!.stale;
  const selNode = sel?.type === "node" ? snap.nodes.find((n) => n.id === sel.id) : undefined;
  const selEdge = sel?.type === "edge" ? visible?.edges.find((e) => e.id === sel.id) : undefined;

  return (
    <div className="dg-page">
      <div className="dg-head">
        <div>
          <h1 className="dg-title">{snap.title}</h1>
          <div className="muted small">
            {snap.branch ?? t("sin rama")}{snap.headCommit ? ` @ ${snap.headCommit.slice(0, 7)}` : ""}{snap.dirty ? ` ${t("(con cambios sin commit)")}` : ""} · {t("alcance: {scope}", { scope: snap.scope.length ? snap.scope.join(", ") : t("todo el repositorio") })} · {new Date(snap.createdAt).toLocaleString()} ·{" "}
            {stale.stale ? <span className="g-warn">{t("desactualizado")}</span> : <span className="g-ok">{t("al día")}</span>}{snap.coverage.partial ? <span className="g-warn"> · {t("parcial")}</span> : null}
          </div>
        </div>
      </div>
      {toolbar}
      {library}
      {errBox}
      {progress}
      {stale.stale && !busy && (
        <div className="notice dg-stale">
          {t("Desactualizado: {reasons}.", { reasons: stale.reasons.join(", ") })} {stale.modified.length + stale.added.length + stale.removed.length > 0 && <span className="muted small">({[...stale.modified, ...stale.added, ...stale.removed].slice(0, 3).join(", ")}…)</span>}{" "}
          <button className="tool-badge" onClick={() => void generate(snap.id)}>{t("Actualizar ahora")}</button>
        </div>
      )}
      {snap.coverage.partial && (
        <div className="notice dg-partial">
          {t("Resultado parcial.")} {snap.coverage.warnings.find((w) => /límite|cambiaron|limit|changed/.test(w))} {t("Acotá el alcance a una aplicación o carpeta.")}
        </div>
      )}
      <div className="dg-bar2">
        <span className="muted small">{t("Mostrar:")}</span>
        {ALL_A.map((a) => <button key={a} className={`tool-badge${pres.filters.assertions.includes(a) ? " tool-agent" : ""}`} aria-pressed={pres.filters.assertions.includes(a)} title={t(ASSERT_HELP[a])} onClick={() => setAssert(a)}>{GLYPH[a]} {t(ASSERT_LABEL[a])}</button>)}
        <span className="muted small">{t("Origen:")}</span>
        {ALL_B.map((b) => <button key={b} className={`tool-badge${pres.filters.bases.includes(b) ? " tool-agent" : ""}`} aria-pressed={pres.filters.bases.includes(b)} onClick={() => setBasis(b)}>{t(BASIS_LABEL[b])}</button>)}
        {kindsAll.length > 1 && (
          <details className="dg-kinds"><summary className="tool-badge">{t("Tipos")}</summary>
            <div className="card">{kindsAll.map((k) => <label key={k}><input type="checkbox" checked={!pres.filters.kinds.includes(k)} onChange={() => setKindHidden(k)} /> {k}</label>)}</div>
          </details>
        )}
        <span className="grow" />
        <label className="small"><input type="checkbox" checked={exportInferred} onChange={(e) => setExportInferred(e.target.checked)} /> {t("incluir inferencias al exportar")}</label>
        <button className="tool-badge" onClick={() => void exportAs("json")}>{t("Exportar JSON")}</button>
        <button className="tool-badge" onClick={() => void exportAs("mermaid")}>{t("Exportar Mermaid")}</button>
        <button className="tool-badge" onClick={() => void copyMermaid()}>{t("Copiar Mermaid")}</button>
        <button className="tool-badge" onClick={() => void explain()} disabled={!!busy} title={t("Usa tu CLI de Claude (proveedor externo) para explicar la responsabilidad de cada elemento citando evidencia")}>{t("Explicar con IA")}</button>
        <button className="tool-badge" onClick={() => setShowWarn((w) => !w)}>{t("Cobertura")}{snap.coverage.warnings.length ? ` (${snap.coverage.warnings.length})` : ""}</button>
      </div>
      {showWarn && (
        <div className="card dg-cov">
          <div className="small">{t("{analyzed} analizados · {scanned} vistos · {skipped} omitidos · {unsupported} sin adaptador", { analyzed: snap.coverage.analyzedFiles, scanned: snap.coverage.scannedFiles, skipped: snap.coverage.skippedFiles, unsupported: snap.coverage.unsupportedFiles })}</div>
          <ul className="small">{snap.coverage.warnings.map((w, i) => <li key={i}>{w}</li>)}</ul>
        </div>
      )}
      <div className="dg-main">
        <div className="dg-canvas" aria-label={t("Mapa")}>
          {visible && visible.nodes.length === 0 ? (
            <p className="muted pad-page">{t("Los filtros actuales ocultan todo. Activá «comprobado» o «declarado», o más orígenes.")}</p>
          ) : (
            <ReactFlowProvider>
              <ReactFlow
                key={flowKey}
                nodes={rfNodes}
                edges={rfEdges}
                nodeTypes={nodeTypes}
                className={theme}
                nodesConnectable={false}
                minZoom={0.03}
                maxZoom={2}
                defaultViewport={flowKey === firstKey.current ? pres.viewport ?? undefined : undefined}
                onNodeClick={(_e, n) => n.type === "dnode" && setSel({ type: "node", id: n.id })}
                onNodeDoubleClick={(_e, n) => n.type === "dnode" && (visible?.childCount.get(n.id) ?? 0) > 0 && toggle(n.id)}
                onEdgeClick={(_e, e) => setSel({ type: "edge", id: e.id })}
                onPaneClick={() => setSel(null)}
                onNodeDragStop={(_e, n) => n.type === "dnode" && updatePres({ ...pres, positions: { ...pres.positions, [n.id]: { x: n.position.x, y: n.position.y } } })}
                onMoveEnd={(_e, v) => updatePres({ ...pres, viewport: v })}
                proOptions={{ hideAttribution: true }}
              >
                <Background variant={BackgroundVariant.Dots} gap={18} />
                <FitOnInit skip={flowKey === firstKey.current && !!pres.viewport} />
                <Controls showInteractive={false} fitViewOptions={{ padding: 0.12, minZoom: 0.03 }} />
                <MiniMap pannable zoomable />
              </ReactFlow>
            </ReactFlowProvider>
          )}
          <div className="dg-legend small" aria-label={t("Leyenda")}>
            <span>{GLYPH.static} {t("comprobado (trazo continuo)")}</span> <span>{GLYPH.declared} {t("declarado")}</span> <span>{GLYPH.inferred} {t("inferido (trazo discontinuo)")}</span> <span className="muted">· {t("doble clic en un grupo: expandir/contraer")}</span>
          </div>
        </div>
        <aside className="dg-inspector" aria-label={t("Detalle")}>
          {pending && (
            <div className="notice">
              {pending.why}
              <div className="dg-actions">
                <button className="tool-badge" onClick={() => void open(pending.evidence, true)}>{t("Abrir de todos modos")}</button>
                <button className="tool-badge" onClick={() => { setPending(null); void generate(snap.id); }}>{t("Actualizar diagrama")}</button>
              </div>
            </div>
          )}
          {!selNode && !selEdge && <p className="muted">{t("Seleccioná un nodo o una flecha para ver qué es, de dónde sale y abrir sus fuentes.")}</p>}
          {selNode && <NodeInspector snap={snap} node={selNode} edges={snap.edges} collapsed={pres.collapsed.includes(selNode.id)} members={visible?.childCount.get(selNode.id) ?? 0} onToggle={() => toggle(selNode.id)} onOpen={open} onSelect={(id) => setSel({ type: "node", id })} />}
          {selEdge && <EdgeInspector snap={snap} edge={selEdge} onOpen={open} onSelect={(id) => setSel({ type: "node", id })} />}
        </aside>
      </div>
    </div>
  );
}

function Tag({ a }: { a: Assertion | null }) {
  if (!a) return <span className="dg-chip">{t("agrupada")}</span>;
  return <span className={`dg-chip dg-chip-${a}`} title={t(ASSERT_HELP[a])}>{GLYPH[a]} {t(ASSERT_LABEL[a])}</span>;
}

function EvList({ snap, ids, onOpen }: { snap: DiagramSnapshot; ids: string[]; onOpen: (e: Evidence) => void }) {
  return (
    <ul className="dg-ev">
      {ids.map((id) => {
        const e = ev(snap, id);
        if (!e) return null;
        return (
          <li key={id}>
            <button className="linklike mono" onClick={() => onOpen(e)} title={t("Abrir en el editor")}>{e.relativePath}:{e.startLine}{e.endLine > e.startLine ? `-${e.endLine}` : ""}</button>
            <div className="muted small">{t(BASIS_LABEL[e.basis])} · {t("regla {rule}", { rule: e.ruleId })} · {e.extractor}</div>
          </li>
        );
      })}
    </ul>
  );
}

function NodeInspector({ snap, node, edges, collapsed, members, onToggle, onOpen, onSelect }: { snap: DiagramSnapshot; node: GraphNode; edges: GraphEdge[]; collapsed: boolean; members: number; onToggle: () => void; onOpen: (e: Evidence) => void; onSelect: (id: string) => void }) {
  const name = (id: string) => snap.nodes.find((n) => n.id === id)?.label ?? id;
  const out = edges.filter((e) => e.source === node.id);
  const inn = edges.filter((e) => e.target === node.id);
  return (
    <div>
      <h3>{node.label}</h3>
      <div><span className="dg-chip">{node.kind}</span> <Tag a={node.assertion} /></div>
      {node.summary && <p>{node.summary}{node.summarySource === "ai" && <span className="dg-chip dg-chip-ai" title={t("Explicación escrita por el proveedor de IA a partir de las líneas citadas; no cambia lo comprobado.")}> {t("IA")}</span>}</p>}
      {node.inferenceReason && <p className="notice small"><strong>{t("Por qué es una inferencia:")}</strong> {node.inferenceReason}</p>}
      {members > 0 && <button className="tool-badge" onClick={onToggle}>{collapsed ? t("Expandir ({n})", { n: members }) : t("Contraer")}</button>}
      <h4>{t("Fuentes")}</h4>
      {node.evidenceIds.length ? <EvList snap={snap} ids={node.evidenceIds} onOpen={onOpen} /> : <p className="muted small">{t("Agrupación por carpeta: no tiene fuente propia.")}</p>}
      <h4>{t("Salientes ({n})", { n: out.length })}</h4>
      <ul className="dg-rel">{out.slice(0, 40).map((e) => <li key={e.id}><span className="muted">{e.label}</span> <button className="linklike" onClick={() => onSelect(e.target)}>{name(e.target)}</button> <Tag a={e.assertion} /></li>)}</ul>
      <h4>{t("Entrantes ({n})", { n: inn.length })}</h4>
      <ul className="dg-rel">{inn.slice(0, 40).map((e) => <li key={e.id}><button className="linklike" onClick={() => onSelect(e.source)}>{name(e.source)}</button> <span className="muted">{e.label}</span> <Tag a={e.assertion} /></li>)}</ul>
    </div>
  );
}

function EdgeInspector({ snap, edge, onOpen, onSelect }: { snap: DiagramSnapshot; edge: VEdge; onOpen: (e: Evidence) => void; onSelect: (id: string) => void }) {
  const name = (id: string) => snap.nodes.find((n) => n.id === id)?.label ?? id;
  const MEANING: Record<string, string> = {
    imports: t("El archivo importa a otro en tiempo de ejecución. Un import no prueba que se llame a nada de lo importado."),
    "imports-type": t("Importa solo tipos: se borra al compilar, no hay dependencia de ejecución."),
    reexports: t("Reexporta lo que declara otro archivo (barrel)."),
    injects: t("El constructor recibe una instancia de esa clase por su tipo. No se resuelven interfaces ni tokens."),
    calls: t("Hay una llamada a una función o método cuyo destino se resolvió estáticamente."),
    instantiates: t("Crea una instancia con new."),
    renders: t("Un componente usa a otro en su JSX."),
    "routes-to": t("Una ruta registrada apunta a este manejador."),
    registers: t("Registra una ruta cuyo manejador está en otro archivo."),
    uses: t("Importa un cliente conocido. Muestra que el código incluye el cliente; no dice con qué propósito ni qué datos mueve."),
    "depends-on": t("Declara la dependencia en package.json; no prueba que se use."),
    "starts-after": t("depends_on de Compose: orden de arranque. No es una llamada HTTP ni prueba comunicación."),
    builds: t("El servicio se construye desde ese contexto."),
    packages: t("Empaqueta esa aplicación en una imagen."),
    grouped: t("Varias relaciones entre los mismos grupos: cada una conserva su propia evidencia (abajo)."),
  };
  return (
    <div>
      <h3>{edge.label}</h3>
      <div><button className="linklike" onClick={() => onSelect(edge.source)}>{name(edge.source)}</button> → <button className="linklike" onClick={() => onSelect(edge.target)}>{name(edge.target)}</button></div>
      <p><Tag a={edge.assertion} /></p>
      <p className="small">{MEANING[edge.relation] ?? edge.relation}</p>
      {edge.members.map((m) => (
        <div key={m.id} className="dg-edge-member">
          {edge.members.length > 1 && <div><strong>{name(m.source)}</strong> → <strong>{name(m.target)}</strong> · {m.label} <Tag a={m.assertion} /></div>}
          {m.inferenceReason && <p className="notice small"><strong>{t("Por qué es una inferencia:")}</strong> {m.inferenceReason}</p>}
          <EvList snap={snap} ids={m.evidenceIds} onOpen={onOpen} />
        </div>
      ))}
    </div>
  );
}
