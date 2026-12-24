import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import dagre from "@dagrejs/dagre";
import { Background, BackgroundVariant, Controls, Handle, MarkerType, MiniMap, Position, ReactFlow, ReactFlowProvider, useReactFlow, type Edge, type Node, type NodeProps } from "@xyflow/react";
import "@xyflow/react/dist/style.css";
import type { DbChain, DbColumn, DbDiscrepancy, DbEvent, DbGetResult, DbPresentation, DbRef, DbSnapshot, DbTable } from "../shared";
import { QUERY_LABEL, NEEDS_TABLE, runQuery, type Answer, type QueryOp } from "../main/database/queries";
import { cardinality, colName, incoming, isFk, isPk, isUniqueAlone, outgoing, qname, refText, inCompositeUnique } from "../main/database/schemaLogic";
import { pushToast } from "./Toasts";
import { useStatusInfo } from "./Status";
import { useTheme } from "./theme";
import { AppSelect } from "./AppSelect";

// "Base de datos": the structure of the repo's data model, rebuilt statically from migrations / DDL / ORM schema files.
// It is never the verified structure of a live database and says nothing about which migrations ran.

type Tab = "diagram" | "structure" | "query";
const STATUS_ES = { interpreted: "Interpretada", partial: "Parcial", unsupported: "No soportada" } as const;
const FILE_ES = { interpreted: "Interpretada", partial: "Parcial", "data-only": "Solo datos", "down-only": "Retroceso (ignorado)", unsupported: "No soportada" } as const;
const SRC_ES = { migrations: "Migraciones", "schema-file": "Archivo de esquema", orm: "Definido por modelos (ORM)" } as const;
const MAX_ROWS = 7;
const ROW_H = 20, HEAD_H = 30;

interface TData extends Record<string, unknown> { table: DbTable; expanded: boolean; selected: boolean; partial: boolean }
function TableNode({ data }: NodeProps<Node<TData>>) {
  const t = data.table;
  const key = (c: DbColumn) => (isPk(t, c) ? 3 : isFk(t, c) ? 2 : isUniqueAlone(t, c) ? 1 : 0);
  const sorted = [...t.columns].sort((a, b) => key(b) - key(a));
  const rows = data.expanded ? t.columns : sorted.filter((c) => key(c) > 0).slice(0, MAX_ROWS);
  const shown = new Set(rows.map((c) => c.id));
  const hidden = t.columns.length - rows.length;
  return (
    <div className={`db-node${data.selected ? " sel" : ""}${t.uncertain.length || data.partial ? " unc" : ""}`}>
      <div className="db-head" title={t.uncertain.join("\n") || undefined}>{qname(t)}{(t.uncertain.length > 0 || data.partial) && <span className="db-warn" aria-label="Con incertidumbre"> ⚠</span>}</div>
      {rows.map((c) => (
        <div key={c.id} className="db-row">
          <Handle id={`t:${c.id}`} type="target" position={Position.Left} className="db-handle" />
          <span className="db-tags">{isPk(t, c) ? "PK" : ""}{isFk(t, c) ? "FK" : ""}{isUniqueAlone(t, c) && !isPk(t, c) ? "UQ" : ""}</span>
          <span className="db-col">{c.name}</span>
          <span className="db-type">{c.type ?? "?"}{c.nullable === "yes" ? "?" : c.nullable === "unknown" ? " ¿?" : ""}</span>
          <Handle id={`s:${c.id}`} type="source" position={Position.Right} className="db-handle" />
        </div>
      ))}
      {t.columns.filter((c) => !shown.has(c.id)).map((c) => (
        <span key={c.id}>
          <Handle id={`t:${c.id}`} type="target" position={Position.Left} className="db-handle" style={{ top: HEAD_H / 2 }} />
          <Handle id={`s:${c.id}`} type="source" position={Position.Right} className="db-handle" style={{ top: HEAD_H / 2 }} />
        </span>
      ))}
      {(hidden > 0 || data.expanded) && t.columns.length > MAX_ROWS && <div className="db-more">{data.expanded ? "▾ ocultar columnas" : `▸ +${hidden} columnas`}</div>}
    </div>
  );
}
const nodeTypes = { tbl: TableNode };

function FitOnInit() {
  const { fitView } = useReactFlow();
  useEffect(() => {
    const timers = [120, 450].map((ms) => window.setTimeout(() => void fitView({ padding: 0.12, minZoom: 0.03 }), ms));
    return () => timers.forEach((t) => window.clearTimeout(t));
  }, []); // eslint-disable-line react-hooks/exhaustive-deps
  return null;
}

const defaultPres = (): DbPresentation => ({ positions: {}, expanded: [], viewport: null, chainId: null, showSuggested: false });

export function DatabaseView({ root, onOpenFile }: { root: string; onOpenFile: (path: string, mark?: { start: number; end: number }) => void }) {
  const [res, setRes] = useState<DbGetResult | null>(null);
  const [pres, setPres] = useState<DbPresentation>(defaultPres());
  const [tab, setTab] = useState<Tab>("diagram");
  const [chainId, setChainId] = useState<string | null>(null);
  const [tableId, setTableId] = useState<string | null>(null);
  const [fkSel, setFkSel] = useState<string | null>(null);
  const [busy, setBusy] = useState<{ stage: string; message: string; counts: Record<string, number> } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [showSrc, setShowSrc] = useState(false);
  const [search, setSearch] = useState("");
  const [pending, setPending] = useState<DbRef | null>(null);
  const jobRef = useRef<string | null>(null);
  const alive = useRef(true);
  const firstKey = useRef<string | null>(null);
  const theme = useTheme().theme;

  const load = useCallback(async () => {
    const r = await window.mate.dbGet(root);
    if (!alive.current) return;
    setRes(r);
    if (r.ok) {
      setPres(r.presentation);
      firstKey.current = null;
      setChainId((cur) => (cur && r.snapshot.chains.some((c) => c.id === cur) ? cur : r.presentation.chainId && r.snapshot.chains.some((c) => c.id === r.presentation.chainId) ? r.presentation.chainId : (r.snapshot.chains.find((c) => c.tables.length && c.source !== "orm") ?? r.snapshot.chains.find((c) => c.tables.length) ?? r.snapshot.chains[0])?.id ?? null));
    }
  }, [root]);

  useEffect(() => {
    alive.current = true;
    void load();
    const off = window.mate.onDbEvent((e: DbEvent) => {
      if (e.repoRoot !== root) return;
      if (jobRef.current && e.jobId !== jobRef.current) return;
      if (e.kind === "progress") { jobRef.current ??= e.jobId; setBusy({ stage: e.stage, message: e.message, counts: e.counts }); return; }
      jobRef.current = null; setBusy(null);
      if (e.kind === "done") { setError(null); void load(); }
      else if (e.kind === "error") setError(e.message);
      else pushToast({ title: "Análisis cancelado", body: "No se guardó nada.", tone: "info" });
    });
    return () => { alive.current = false; off(); if (jobRef.current) void window.mate.dbCancel(jobRef.current); };
  }, [root]); // eslint-disable-line react-hooks/exhaustive-deps

  const analyze = async () => {
    setError(null); jobRef.current = null;
    setBusy({ stage: "inventory", message: "Preparando…", counts: {} });
    const r = await window.mate.dbStart(root, { scope: [] });
    if ("error" in r) { setBusy(null); setError(r.error); } else jobRef.current ??= r.jobId;
  };
  const cancel = () => { if (jobRef.current) void window.mate.dbCancel(jobRef.current); };

  const saveTimer = useRef<number | undefined>(undefined);
  const updatePres = (p: DbPresentation) => {
    setPres(p);
    window.clearTimeout(saveTimer.current);
    saveTimer.current = window.setTimeout(() => void window.mate.dbSavePresentation(root, p), 400);
  };

  const snap: DbSnapshot | null = res?.ok ? res.snapshot : null;
  const chain: DbChain | null = snap?.chains.find((c) => c.id === chainId) ?? null;
  const table = chain?.tables.find((t) => t.id === tableId) ?? null;
  useStatusInfo(chain ? [`${chain.tables.length} tablas`, STATUS_ES[chain.status]] : []);

  const open = async (ref: DbRef, force = false) => {
    const r = await window.mate.dbOpenRef(root, ref);
    if (!r.ok) { setError(r.error); return; }
    if (r.changed && !force) { setPending(ref); return; }
    setPending(null);
    onOpenFile(r.path, r.changed ? undefined : { start: r.startLine, end: r.endLine });
  };
  const exportAs = async (f: "json" | "mermaid") => { const r = await window.mate.dbExport(root, f, chainId); if (r.ok) pushToast({ title: "Esquema exportado", body: r.path, tone: "ok" }); else if (!r.canceled) setError(r.error); };
  const copyMermaid = async () => { const r = await window.mate.dbMermaid(root, chainId); if (r.ok) { await navigator.clipboard.writeText(r.text); pushToast({ title: "Mermaid ER copiado", tone: "ok" }); } else setError(r.error); };

  const goTable = (id: string, nextTab?: Tab) => { setTableId(id); setFkSel(null); if (nextTab) setTab(nextTab); };

  // ---------- layout of the ER diagram ----------
  const search1 = search.trim().toLowerCase();
  const { nodes, edges, flowKey } = useMemo(() => {
    if (!chain) return { nodes: [] as Node[], edges: [] as Edge[], flowKey: "" };
    const tables = chain.tables.filter((t) => !search1 || qname(t).toLowerCase().includes(search1));
    const ids = new Set(tables.map((t) => t.id));
    const exp = new Set(pres.expanded);
    const rowsOf = (t: DbTable) => (exp.has(t.id) ? t.columns.length : Math.min(MAX_ROWS, t.columns.filter((c) => isPk(t, c) || isFk(t, c) || isUniqueAlone(t, c)).length));
    const g = new dagre.graphlib.Graph({ multigraph: true });
    g.setGraph({ rankdir: "LR", nodesep: 30, ranksep: 90, marginx: 20, marginy: 20 });
    g.setDefaultEdgeLabel(() => ({}));
    const size = (t: DbTable) => ({ width: Math.max(190, 60 + Math.max(...t.columns.map((c) => c.name.length + (c.type?.length ?? 1)), qname(t).length) * 6.5), height: HEAD_H + Math.max(1, rowsOf(t)) * ROW_H + (t.columns.length > MAX_ROWS ? ROW_H : 0) + 6 });
    for (const t of tables) g.setNode(t.id, size(t));
    const es: Edge[] = [];
    for (const t of tables) for (const { fk, target } of outgoing(chain, t)) {
      if (!target || !ids.has(target.id) || fk.columns.length === 0 || fk.ref!.columns.length === 0) continue;
      const card = cardinality(t, fk);
      const pairs = fk.columns.map((id, i) => `${colName(t, id)}→${fk.ref!.columnNames[i] ?? "?"}`).join(", ");
      g.setEdge(t.id, target.id, {}, fk.id);
      const sel = fkSel === fk.id;
      es.push({
        id: fk.id, source: t.id, target: target.id, sourceHandle: `s:${fk.columns[0]}`, targetHandle: `t:${fk.ref!.columns[0]}`,
        label: `${fk.columns.length > 1 ? `(${pairs})` : ""}${card.child ? ` ${card.child === "o|" ? "1:1" : "N:1"}` : ""}`.trim() || undefined, markerEnd: { type: MarkerType.ArrowClosed, width: 14, height: 14 },
        style: { strokeWidth: sel ? 2.8 : 1.4 }, labelStyle: { fontSize: 10 }, className: `dg-edge${sel ? " sel" : ""}`, interactionWidth: 16,
        data: { fk: fk.id },
      } as Edge);
    }
    dagre.layout(g);
    const ns: Node[] = tables.map((t) => {
      const l = g.node(t.id); const s = size(t); const sp = pres.positions[t.id];
      return { id: t.id, type: "tbl", position: sp ?? { x: l.x - s.width / 2, y: l.y - s.height / 2 }, data: { table: t, expanded: exp.has(t.id), selected: tableId === t.id, partial: chain.status === "partial" && !t.knownCreation } satisfies TData, style: { width: s.width }, draggable: true };
    });
    return { nodes: ns, edges: es, flowKey: `${chain.id}:${tables.length}:${pres.expanded.length}:${search1}` };
  }, [chain, pres.expanded, pres.positions, search1, tableId, fkSel]);
  if (flowKey && firstKey.current === null) firstKey.current = flowKey;

  // ---------- states ----------
  const progress = busy && (
    <div className="notice dg-progress" role="status" aria-live="polite">
      <strong>{busy.stage === "inventory" ? "Explorando" : busy.stage === "classify" ? "Clasificando" : "Interpretando"}…</strong> {busy.message}
      {Object.keys(busy.counts).length > 0 && <span className="muted"> · {Object.entries(busy.counts).map(([k, v]) => `${k}: ${v}`).join(" · ")}</span>}
      <div className="muted small">Análisis estático: no se conecta a ninguna base ni se ejecutan migraciones.</div>
    </div>
  );
  const errBox = error && <div className="notice dg-error" role="alert">{error} <button className="tool-badge" onClick={() => setError(null)}>Cerrar</button></div>;
  const header = (
    <div className="dg-head">
      <div>
        <h1 className="dg-title">Base de datos</h1>
        <div className="small"><span className="db-origin" title="Se reconstruyó leyendo archivos del repositorio (migraciones, DDL, modelos). No es la estructura comprobada de una base local, staging o producción, y no se sabe qué migraciones están aplicadas.">Esquema reconstruido desde el repositorio</span>
          {snap && <span className="muted"> · {snap.branch ?? "sin rama"}{snap.headCommit ? ` @ ${snap.headCommit.slice(0, 7)}` : ""}{snap.dirty ? " (con cambios sin commit)" : ""} · {new Date(snap.createdAt).toLocaleString()}</span>}
          {res?.ok && (res.stale.stale ? <span className="g-warn"> · desactualizado</span> : <span className="g-ok"> · al día</span>)}</div>
      </div>
    </div>
  );
  const analyzeBtn = busy ? <button onClick={cancel}>Cancelar</button> : <button className="primary" onClick={() => void analyze()}>{snap ? "Actualizar" : "Analizar"}</button>;

  if (res === null) return <div className="detail"><p className="muted">Cargando…</p></div>;
  if (!snap) {
    return (
      <div className="detail dg-page">
        {header}
        <div className="dg-toolbar">{analyzeBtn}</div>
        {errBox}{progress}
        {!busy && (
          <div className="dg-empty">
            <h2>Entendé la estructura de datos de este repositorio</h2>
            <p className="muted">Se leen migraciones SQL (Flyway, golang-migrate, goose/dbmate, Prisma, SQL numerado), archivos de esquema y <code>schema.prisma</code>, y se reconstruye el esquema que describen: tablas, columnas, claves, índices y relaciones, con el archivo y las líneas de cada dato. No hace falta una base ni credenciales, y no se ejecuta nada.</p>
            <p className="muted small">Otros formatos (Knex, TypeORM, Sequelize, Django, Alembic, Laravel, Rails, Liquibase) se detectan pero no se interpretan todavía.</p>
          </div>
        )}
      </div>
    );
  }
  const stale = res.ok ? res.stale : null;
  const noChains = snap.chains.length === 0;
  const withTables = snap.chains.filter((c) => c.tables.length > 0);

  return (
    <div className="dg-page">
      {header}
      <div className="dg-toolbar">
        <div className="tabs" role="tablist" aria-label="Vista">
          {([["diagram", "Diagrama"], ["structure", "Estructura"], ["query", "Consultar"]] as [Tab, string][]).map(([id, l]) => <button key={id} role="tab" aria-selected={tab === id} className={tab === id ? "active" : ""} onClick={() => setTab(id)}>{l}</button>)}
        </div>
        {withTables.length > 1 ? (
          <AppSelect size="compact" value={chainId ?? ""} onChange={(v) => { setChainId(v); setTableId(null); updatePres({ ...pres, chainId: v }); }} aria-label="Origen">
            {withTables.map((c) => <option key={c.id} value={c.id}>{c.label} · {c.dialect.value} · {SRC_ES[c.source]}</option>)}
          </AppSelect>
        ) : chain ? <span className="muted small">{chain.label} · motor: {chain.dialect.value === "unknown" ? "desconocido" : chain.dialect.value} · {SRC_ES[chain.source]}</span> : null}
        {chain && <span className={`dg-chip ${chain.status === "partial" ? "dg-chip-inferred" : ""}`}>{STATUS_ES[chain.status]}</span>}
        {analyzeBtn}
        <span className="grow" />
        <button className="tool-badge" onClick={() => setShowSrc((v) => !v)}>Fuentes y cobertura{snap.discrepancies.length ? ` (${snap.discrepancies.length} discrepancias)` : ""}</button>
        <button className="tool-badge" onClick={() => void exportAs("json")}>Exportar JSON</button>
        <button className="tool-badge" onClick={() => void exportAs("mermaid")} disabled={!chain?.tables.length}>Exportar Mermaid ER</button>
        <button className="tool-badge" onClick={() => void copyMermaid()} disabled={!chain?.tables.length}>Copiar Mermaid</button>
      </div>
      {errBox}{progress}
      {stale?.stale && !busy && <div className="notice dg-stale">Desactualizado: {stale.reasons.join(", ")}. <button className="tool-badge" onClick={() => void analyze()}>Actualizar ahora</button></div>}
      {chain?.status === "partial" && <div className="notice dg-partial">Reconstrucción parcial de «{chain.label}»: {chain.baseline === "unknown" ? "el historial empieza a mitad de camino (baseline desconocido). " : ""}{chain.blockers.length ? `${chain.blockers.length} cambio(s) no interpretados` : ""}{chain.conflicts.length ? ` · ${chain.conflicts.length} conflicto(s)` : ""}. Las tablas y relaciones que faltan pueden deberse a eso: «no se encontró» no significa «no existe».</div>}
      {showSrc && <SourcesPanel snap={snap} onOpen={(r) => void open(r)} />}
      {pending && <div className="notice">El archivo {pending.file} cambió desde el análisis: la línea {pending.startLine} puede ya no corresponder. <button className="tool-badge" onClick={() => void open(pending, true)}>Abrir de todos modos</button> <button className="tool-badge" onClick={() => { setPending(null); void analyze(); }}>Actualizar análisis</button></div>}
      {noChains ? (
        <div className="dg-empty">
          <h2>{snap.detected.some((d) => !d.supported) ? "Se detectaron migraciones, pero no hay soporte para ese formato" : "No se encontraron fuentes de esquema"}</h2>
          {snap.detected.filter((d) => !d.supported).map((d, i) => <p key={i} className="muted"><strong>{d.framework}</strong> en <code>{d.where}</code>: {d.note}</p>)}
          {snap.coverage.warnings.map((w, i) => <p key={i} className="muted small">{w}</p>)}
        </div>
      ) : !chain ? <p className="muted pad-page">Elegí un origen.</p> : (
        <div className="dg-main">
          {tab === "diagram" && (
            <>
              <div className="dg-canvas" aria-label="Diagrama entidad-relación">
                <div className="db-search"><input placeholder="Buscar tabla…" value={search} onChange={(e) => setSearch(e.target.value)} aria-label="Buscar tabla" /></div>
                {chain.tables.length === 0 ? <p className="muted pad-page">Este origen no tiene tablas interpretadas.</p> : (
                  <ReactFlowProvider>
                    <ReactFlow key={flowKey} nodes={nodes} edges={edges} nodeTypes={nodeTypes} className={theme} nodesConnectable={false} minZoom={0.03} maxZoom={2}
                      defaultViewport={flowKey === firstKey.current ? pres.viewport ?? undefined : undefined}
                      onNodeClick={(_e, n) => { goTable(n.id); if ((n.data as TData).table.columns.length > MAX_ROWS && (_e.target as HTMLElement).closest?.(".db-more")) updatePres({ ...pres, expanded: pres.expanded.includes(n.id) ? pres.expanded.filter((x) => x !== n.id) : [...pres.expanded, n.id] }); }}
                      onEdgeClick={(_e, e) => { setFkSel(e.id); setTableId(e.source); }} onPaneClick={() => { setTableId(null); setFkSel(null); }}
                      onNodeDragStop={(_e, n) => updatePres({ ...pres, positions: { ...pres.positions, [n.id]: n.position } })} onMoveEnd={(_e, v) => updatePres({ ...pres, viewport: v })} proOptions={{ hideAttribution: true }}>
                      <Background variant={BackgroundVariant.Dots} gap={18} />
                      {flowKey !== firstKey.current || !pres.viewport ? <FitOnInit /> : null}
                      <Controls showInteractive={false} fitViewOptions={{ padding: 0.12, minZoom: 0.03 }} />
                      <MiniMap pannable zoomable />
                    </ReactFlow>
                  </ReactFlowProvider>
                )}
                <div className="dg-legend small"><span>PK · FK · UQ (único por sí solo) · «?» admite NULL · «¿?» nulabilidad desconocida · flecha = FK declarada (hijo → padre) · N:1 / 1:1 solo si las restricciones lo determinan</span></div>
              </div>
              <aside className="dg-inspector" aria-label="Detalle">
                {table ? <TableDetail chain={chain} table={table} fkSel={fkSel} onOpen={(r) => void open(r)} onGo={(id) => goTable(id)} compact /> : <p className="muted">Seleccioná una tabla o una relación para ver sus columnas, claves, índices y fuentes. Doble paso para ver todas las columnas: clic en «+N columnas».</p>}
              </aside>
            </>
          )}
          {tab === "structure" && <Structure snap={snap} chain={chain} table={table} onGo={(id) => goTable(id)} onOpen={(r) => void open(r)} />}
          {tab === "query" && <QueryTab root={root} snap={snap} chain={chain} onOpen={(r) => void open(r)} />}
        </div>
      )}
    </div>
  );
}

function SourcesPanel({ snap, onOpen }: { snap: DbSnapshot; onOpen: (r: DbRef) => void }) {
  const c = snap.coverage;
  return (
    <div className="card dg-cov">
      <div className="small"><strong>Cobertura:</strong> {c.sourceFiles} archivos de esquema/migración · {c.interpretedFiles} interpretados · {c.partialFiles} parciales · {c.dataOnlyFiles} solo datos · {c.unsupportedFiles} sin soporte. No se usa «aplicada» ni «pendiente»: sin una base no se sabe qué migraciones corrieron.</div>
      {snap.detected.length > 0 && <ul className="small">{snap.detected.map((d, i) => <li key={i}><strong>{d.framework}</strong> — {d.supported ? "interpretado" : "detectado, sin soporte"} · <code>{d.where}</code></li>)}</ul>}
      {snap.chains.map((ch) => (
        <details key={ch.id}><summary className="small"><strong>{ch.label}</strong> · {ch.framework} · {SRC_ES[ch.source]} · {STATUS_ES[ch.status]} · orden {ch.ordering} · baseline {ch.baseline === "known" ? "conocido" : "desconocido"}{ch.dialect.note ? ` · ${ch.dialect.note}` : ""}</summary>
          <ul className="small">
            {ch.blockers.map((b, i) => <li key={`b${i}`} className="g-warn">⚠ {b.message} — <button className="linklike mono" onClick={() => onOpen(b.ref)}>{refText(b.ref)}</button></li>)}
            {ch.conflicts.map((x, i) => <li key={`c${i}`} className="g-warn">⚠ {x}</li>)}
            {ch.warnings.map((x, i) => <li key={`w${i}`} className="muted">{x}</li>)}
            {ch.files.filter((f) => f.status !== "interpreted").slice(0, 30).map((f) => <li key={f.rel} className="muted">{FILE_ES[f.status]} · {f.step} · {f.note ?? ""}</li>)}
          </ul>
        </details>
      ))}
      {snap.discrepancies.length > 0 && (<><div className="small"><strong>Discrepancias entre el ORM y las migraciones interpretadas</strong></div><ul className="small">{snap.discrepancies.slice(0, 60).map((d: DbDiscrepancy, i) => <li key={i}>{d.message} {d.ormRef && <button className="linklike mono" onClick={() => onOpen(d.ormRef!)}>ORM {refText(d.ormRef)}</button>} {d.migrationRef && <button className="linklike mono" onClick={() => onOpen(d.migrationRef!)}>migración {refText(d.migrationRef)}</button>}</li>)}</ul></>)}
      <ul className="small">{c.warnings.map((w, i) => <li key={i} className="muted">{w}</li>)}</ul>
    </div>
  );
}

function RefBtn({ r, onOpen }: { r: DbRef | null; onOpen: (r: DbRef) => void }) {
  return r ? <button className="linklike mono small" onClick={() => onOpen(r)} title={`Abrir ${refText(r)} en el editor`}>{r.step} · {r.file.split("/").pop()}:{r.startLine}</button> : <span className="muted small">sin fuente (baseline desconocido)</span>;
}

function TableDetail({ chain, table: t, fkSel, onOpen, onGo, compact }: { chain: DbChain; table: DbTable; fkSel?: string | null; onOpen: (r: DbRef) => void; onGo: (id: string) => void; compact?: boolean }) {
  const outs = outgoing(chain, t);
  const ins = incoming(chain, t);
  const complete = chain.status === "interpreted" && t.uncertain.length === 0 && t.knownCreation;
  const none = (what: string) => <p className="muted small">{complete ? `${what}: ninguno.` : `No se encontraron ${what} en las fuentes interpretadas.`}</p>;
  return (
    <div className="db-detail">
      <h3>{qname(t)}</h3>
      <div className="small muted">{chain.label} · {STATUS_ES[chain.status]} · {t.columns.length} columnas · creada en <RefBtn r={t.createdBy} onOpen={onOpen} /></div>
      {t.uncertain.length > 0 && <div className="notice small"><strong>Limitaciones de esta tabla:</strong><ul>{t.uncertain.map((u, i) => <li key={i}>{u}</li>)}</ul></div>}
      <h4>Columnas</h4>
      <table className="db-cols"><tbody>
        {t.columns.map((c) => (
          <tr key={c.id}>
            <td className="mono">{c.name}</td><td className="mono">{c.type ?? "?"}</td>
            <td>{c.nullable === "no" ? "NOT NULL" : c.nullable === "yes" ? "NULL" : "¿?"}</td>
            <td className="mono muted">{c.default.kind === "expr" ? c.default.expr : c.default.kind === "unknown" ? "¿?" : ""}</td>
            <td className="small">{[isPk(t, c) && "PK", isFk(t, c) && "FK", isUniqueAlone(t, c) && "UQ", !isUniqueAlone(t, c) && inCompositeUnique(t, c) && "en clave compuesta"].filter(Boolean).join(" · ")}</td>
            <td><RefBtn r={c.modifiedBy ?? c.createdBy} onOpen={onOpen} /></td>
          </tr>
        ))}
      </tbody></table>
      <h4>PK / UNIQUE / CHECK</h4>
      {t.constraints.filter((k) => k.kind !== "fk").length ? <ul className="dg-rel">{t.constraints.filter((k) => k.kind !== "fk").map((k) => <li key={k.id}>{k.kind.toUpperCase()}{k.name ? ` ${k.name}` : ""}: {k.kind === "check" ? k.expr : `(${k.columns.map((id) => colName(t, id)).join(", ")})`}{k.columns.length > 1 && k.kind !== "check" ? " — compuesta" : ""} <RefBtn r={k.createdBy} onOpen={onOpen} /></li>)}</ul> : none("PK, UNIQUE ni CHECK")}
      <h4>FK salientes ({outs.length})</h4>
      {outs.length ? <ul className="dg-rel">{outs.map(({ fk, target }) => { const card = cardinality(t, fk); return (
        <li key={fk.id} className={fkSel === fk.id ? "db-sel" : ""}>{fk.name ?? "(sin nombre)"}: ({fk.columns.map((id) => colName(t, id)).join(", ")}) → {target ? <button className="linklike" onClick={() => onGo(target.id)}>{qname(target)}</button> : <span title="No está en las fuentes interpretadas">{fk.ref?.table} ⚠</span>}({fk.ref?.columnNames.join(", ")}){fk.onDelete ? ` ON DELETE ${fk.onDelete}` : ""}{fk.onUpdate ? ` ON UPDATE ${fk.onUpdate}` : ""} {card.text && <span className="muted small">· {card.text}</span>} {fk.uncertain.map((u, i) => <span key={i} className="g-warn small"> ⚠ {u}</span>)} <RefBtn r={fk.createdBy} onOpen={onOpen} /></li>); })}</ul> : none("claves foráneas salientes")}
      <h4>FK entrantes ({ins.length})</h4>
      {ins.length ? <ul className="dg-rel">{ins.map(({ table: o, fk }) => <li key={fk.id}><button className="linklike" onClick={() => onGo(o.id)}>{qname(o)}</button>({fk.columns.map((id) => colName(o, id)).join(", ")}) → ({fk.ref?.columnNames.join(", ")}) <RefBtn r={fk.createdBy} onOpen={onOpen} /></li>)}</ul> : none("claves foráneas entrantes")}
      <h4>Índices ({t.indexes.length})</h4>
      {t.indexes.length ? <ul className="dg-rel">{t.indexes.map((i) => <li key={i.id}>{i.unique ? "ÚNICO " : ""}{i.name ?? "(sin nombre)"}: ({i.parts.map((p) => (p.columnId ? colName(t, p.columnId) : p.expr)).join(", ")}){i.where ? ` WHERE ${i.where} — parcial` : ""}{i.method ? ` USING ${i.method}` : ""} <RefBtn r={i.createdBy} onOpen={onOpen} /></li>)}</ul> : none("índices declarados")}
      {!compact && <><h4>Historial ({t.history.length})</h4><ul className="dg-rel">{t.history.map((h, i) => <li key={i}><span className="muted">{h.ref.step}</span> · {h.op} · {h.description}{h.uncertain ? " (incierto)" : ""} <RefBtn r={h.ref} onOpen={onOpen} /></li>)}</ul></>}
    </div>
  );
}

function Structure({ snap, chain, table, onGo, onOpen }: { snap: DbSnapshot; chain: DbChain; table: DbTable | null; onGo: (id: string) => void; onOpen: (r: DbRef) => void }) {
  const [q, setQ] = useState("");
  const schemas = useMemo(() => {
    const m = new Map<string, DbTable[]>();
    for (const t of chain.tables) if (!q || qname(t).toLowerCase().includes(q.toLowerCase())) (m.get(t.schema ?? "(esquema implícito)") ?? m.set(t.schema ?? "(esquema implícito)", []).get(t.schema ?? "(esquema implícito)")!).push(t);
    return [...m.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1));
  }, [chain, q]);
  void snap;
  return (
    <>
      <nav className="db-tree card" aria-label="Estructura">
        <div className="small muted">{chain.label} · {chain.dialect.value === "unknown" ? "motor desconocido" : chain.dialect.value}</div>
        <input placeholder="Buscar tabla…" value={q} onChange={(e) => setQ(e.target.value)} aria-label="Buscar tabla" />
        {schemas.map(([sch, ts]) => (
          <div key={sch}>{(schemas.length > 1 || sch !== "(esquema implícito)") && <div className="small muted db-sch">{sch}</div>}
            {ts.map((t) => <button key={t.id} className={`db-item${table?.id === t.id ? " active" : ""}`} onClick={() => onGo(t.id)}>{t.name}{t.uncertain.length ? " ⚠" : ""}</button>)}
          </div>
        ))}
        {chain.dropped.length > 0 && <details className="small"><summary className="muted">Eliminadas ({chain.dropped.length}) — solo historial</summary>{chain.dropped.map((d) => <div key={d.id} className="muted"><span className="mono">{d.name}</span> <RefBtn r={d.ref} onOpen={onOpen} /></div>)}</details>}
      </nav>
      <div className="db-struct-detail">{table ? <TableDetail chain={chain} table={table} onOpen={onOpen} onGo={onGo} /> : <p className="muted">Elegí una tabla del panel izquierdo.</p>}</div>
    </>
  );
}

function QueryTab({ root, snap, chain, onOpen }: { root: string; snap: DbSnapshot; chain: DbChain; onOpen: (r: DbRef) => void }) {
  const [op, setOp] = useState<QueryOp>("fk-in");
  const [tbl, setTbl] = useState(chain.tables[0]?.name ?? "");
  const [col, setCol] = useState("");
  const [answer, setAnswer] = useState<Answer | null>(null);
  const [text, setText] = useState("");
  const [asking, setAsking] = useState<string | null>(null);
  const [plan, setPlan] = useState<string | null>(null);
  const [aiErr, setAiErr] = useState<string | null>(null);
  const cols = chain.tables.find((t) => t.name === tbl)?.columns.map((c) => c.name) ?? [];
  const run = (o: QueryOp, t?: string, c?: string) => setAnswer(runQuery(snap, chain.id, { op: o, table: t, column: c || undefined }));
  const ask = async () => {
    const id = crypto.randomUUID();
    setAsking(id); setAiErr(null); setPlan(null);
    const r = await window.mate.dbAsk(root, id, text);
    setAsking(null);
    if (!r.ok) { setAiErr(r.error); return; }
    setPlan(r.plan);
    setAnswer(runQuery(snap, chain.id, { op: r.query as QueryOp, table: r.table, column: r.column }));
  };
  return (
    <div className="db-query">
      <div className="card">
        <h3>Consultas guiadas</h3>
        <p className="muted small">Se resuelven sobre el esquema reconstruido, sin IA y sin tocar ninguna base.</p>
        <div className="dg-toolbar">
          <AppSelect size="compact" value={op} onChange={(v) => setOp(v as QueryOp)} aria-label="Consulta">{(Object.keys(QUERY_LABEL) as QueryOp[]).map((o) => <option key={o} value={o}>{QUERY_LABEL[o]}</option>)}</AppSelect>
          {(NEEDS_TABLE.has(op)) && <AppSelect size="compact" searchable value={tbl} onChange={(v) => { setTbl(v); setCol(""); }} aria-label="Tabla">{chain.tables.map((t) => <option key={t.id} value={t.name}>{qname(t)}</option>)}</AppSelect>}
          {(op === "history" || op === "where-added") && <AppSelect size="compact" searchable value={col} onChange={(v) => setCol(v)} aria-label="Columna"><option value="">(la tabla)</option>{cols.map((c) => <option key={c}>{c}</option>)}</AppSelect>}
          <button className="primary" onClick={() => run(op, NEEDS_TABLE.has(op) ? tbl : undefined, col)}>Consultar</button>
        </div>
      </div>
      <div className="card">
        <h3>Pregunta libre</h3>
        <p className="muted small">Usa tu CLI <code>claude</code> (proveedor externo) solo para traducir la pregunta a una consulta guiada; recibe nombres de tablas y columnas, nunca datos ni credenciales. La respuesta sale del esquema reconstruido.</p>
        <div className="dg-toolbar"><input className="grow" placeholder="¿Qué tablas referencian a users?" value={text} onChange={(e) => setText(e.target.value)} onKeyDown={(e) => e.key === "Enter" && text.trim() && !asking && void ask()} aria-label="Pregunta" />
          {asking ? <button onClick={() => void window.mate.dbCancel(asking)}>Cancelar</button> : <button onClick={() => void ask()} disabled={!text.trim()}>Preguntar</button>}</div>
        {plan && <p className="small muted">Interpretada como: {plan}</p>}
        {aiErr && <p className="small error">{aiErr}</p>}
      </div>
      {answer && (
        <div className="card">
          <h3>{answer.title}</h3>
          <ul className="dg-rel">{answer.lines.map((l, i) => <li key={i}>{l.text} {l.tag && <span className="dg-chip">{l.tag}</span>} {l.ref && <button className="linklike mono small" onClick={() => onOpen(l.ref!)}>{l.ref.step} · {refText(l.ref)}</button>}</li>)}</ul>
          <ul className="small muted">{answer.limits.map((l, i) => <li key={i}>{l}</li>)}</ul>
        </div>
      )}
    </div>
  );
}
