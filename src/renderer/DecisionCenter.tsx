import { memo, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { buildDecisions, countersOf, DEFAULT_FILTERS, filterDecisions, filterOptions, sortDecisions, type Decision, type Filters, type Flag, type SortKey } from "../decisions/model";
import { agentText } from "../decisions/model";
import { wsText } from "./missionModel";
import { PRIORITIES, PRIORITY_LABEL, WORK_LABEL, type Priority } from "../decisions/types";
import type { NavTarget } from "../notify/types";
import { AppSearchInput } from "./AppField";
import { AppSelect } from "./AppSelect";
import { Dialog } from "./Dialog";
import { useDecisionState, mutate } from "./decisionStore";
import { DecisionDetail, ManualDialog, useActions } from "./DecisionDetail";
import { useNow } from "./clock";
import { ContinueContext } from "./Continue";
import { agoText } from "./LiveTasks";
import { STATUS_LABEL, waitText } from "./attentionView";
import type { ObservedState } from "./useObserved";
import { t } from "../i18n/index.ts";
import { useLang } from "../i18n/useLang.ts";

// Decision Center (FL-07): the working tray for decisions that need a person. Mission Control stays the overview of supervision and the
// orchestrator stays in charge of running agents; this is where a question is read in full, investigated, postponed, answered in draft
// and then answered in the original terminal. It reads the observation state and the personal records the App already holds, and it
// never answers a question, sends keys to a terminal or resumes a session by itself.

const base = (p: string) => p.split(/[\\/]/).filter(Boolean).slice(-1)[0] ?? p;
const PAGE = 100;

// ---------------- what the screen remembers while the app is open (filters, selection, scroll) ----------------
interface Ui { filters: Filters; sort: SortKey; dir: 1 | -1; sel: string | null; listTop: number; limit: number }
const DEFAULT_UI: Ui = { filters: DEFAULT_FILTERS, sort: "priority", dir: 1, sel: null, listTop: 0, limit: PAGE };
const keep = new Map<string, Ui>();

function Wait({ d }: { d: Decision }) {
  const now = useNow();
  if (d.eventAt === null) return <span className="muted" title={t("La fuente no trae la fecha original.")}>{t("sin fecha")}</span>;
  return <span title={t("Desde {date}", { date: new Date(d.eventAt).toLocaleString() })}>{waitText(now - d.eventAt)}</span>;
}

const OBS_LABEL = (d: Decision): string => (d.observed.status === "none" ? t("Manual") : d.observed.status === "unavailable" ? t("Sin datos") : STATUS_LABEL[d.observed.status]);

const Row = memo(function Row({ d, selected, onSelect, onPriority }: { d: Decision; selected: boolean; onSelect: (id: string) => void; onPriority: (d: Decision, p: Priority) => void }) {
  useLang();
  return (
    <li className={`dc-row-item${selected ? " sel" : ""}${d.closed ? " closed" : ""}${d.archived ? " archived" : ""}`} data-id={d.id} aria-current={selected ? "true" : undefined}>
      <div className="dc-row-main" role="button" tabIndex={0} onClick={() => onSelect(d.id)} onKeyDown={(e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); onSelect(d.id); } }}>
        <div className="dc-row-top">
          <span className={`dc-prio dc-prio-${d.priority}`} title={t("Prioridad {priority}", { priority: PRIORITY_LABEL[d.priority].toLowerCase() })}>{PRIORITY_LABEL[d.priority]}</span>
          <span className={`obs-att ${d.confidence === "inferred" ? "obs-att-inferred" : d.confidence === "confirmed" ? "obs-att-confirmed" : ""}`}>{d.confidence === "manual" ? t("Manual") : d.confidence === "inferred" ? t("Posible") : d.confidence === "confirmed" ? t("Confirmada") : "?"}</span>
          <span className="dc-chip" title={t("Tu estado de trabajo")}>{WORK_LABEL[d.work]}</span>
          <span className={`dc-chip dc-obs-${d.observed.status}`} title={t("Estado observado en la sesión de Claude")}>{OBS_LABEL(d)}</span>
        </div>
        <div className="dc-row-title">{d.title}</div>
        <div className="dc-row-meta muted small">
          {d.workspace !== "—" && <span>{wsText(d.workspace)}</span>}
          {d.agentLabel !== "—" && <span>{agentText(d.agentLabel)}</span>}
          {d.optionCount > 0 && <span>{t("{n} alt.", { n: d.optionCount })}</span>}
          <span>{d.open ? <>{t("espera")} <Wait d={d} /></> : d.closed ? t("cerrada") : "—"}</span>
          <span title={t("Última actualización")}>{t("act.")} <Ago ms={d.updatedAt || d.eventAt} /></span>
        </div>
      </div>
      <AppSelect size="compact" value={d.priority} onChange={(v) => onPriority(d, v as Priority)} aria-label={t("Prioridad de: {title}", { title: d.title.slice(0, 40) })}>{PRIORITIES.map((p) => <option key={p} value={p}>{PRIORITY_LABEL[p]}</option>)}</AppSelect>
    </li>
  );
});

function Ago({ ms }: { ms: number | null }) {
  const now = useNow();
  return <>{ms ? agoText(ms, now) : "—"}</>;
}

let lastNav = 0;
export function DecisionCenterView({ root, observed, nav, onNavigate }: { root: string; observed: ObservedState; nav?: { n: number; target: NavTarget | null }; onNavigate: (t: NavTarget) => void }) {
  const lang = useLang();
  const dstate = useDecisionState(root);
  const [ui, setUi] = useState<Ui>(() => keep.get(root) ?? DEFAULT_UI);
  const patch = useCallback((p: Partial<Ui>) => setUi((u) => ({ ...u, ...p })), []);
  const setFilters = useCallback((p: Partial<Filters>) => setUi((u) => ({ ...u, filters: { ...u.filters, ...p }, limit: PAGE })), []);
  useEffect(() => { keep.set(root, ui); }, [root, ui]);
  const [manual, setManual] = useState<{ edit?: Decision } | null>(null);
  const [data, setData] = useState(false);
  const listRef = useRef<HTMLUListElement>(null);
  const run = useActions(root);

  const ready = observed.status === "ready" && observed.root === root;
  const sessions = useMemo(() => (ready ? observed.sessions : []), [ready, observed.sessions]);
  // `now` is read when something changed, not on a timer: the leaves that show a time tick on their own, so the list never re-renders each second.
  const now = useMemo(() => Date.now(), [sessions, dstate.records]); // eslint-disable-line react-hooks/exhaustive-deps
  const all = useMemo(() => buildDecisions({ root, sessions, records: dstate.records, now }), [root, sessions, dstate.records, now, lang]);
  const counters = useMemo(() => countersOf(all, now), [all, now]);
  const opts = useMemo(() => filterOptions(all), [all]);
  const f = ui.filters;
  const shown = useMemo(() => sortDecisions(filterDecisions(all, f, now, ui.sel), ui.sort, ui.dir), [all, f, now, ui.sel, ui.sort, ui.dir]);
  const sel = ui.sel ? all.find((d) => d.id === ui.sel) ?? null : null;
  const selIndex = sel ? shown.findIndex((d) => d.id === sel.id) : -1;
  const limit = Math.max(ui.limit, selIndex + 1);
  const page = shown.slice(0, limit);

  // Scroll position of the list survives leaving and coming back.
  useLayoutEffect(() => { if (listRef.current) listRef.current.scrollTop = keep.get(root)?.listTop ?? 0; }, [root]);
  const onScroll = useCallback(() => { const e = keep.get(root); if (e && listRef.current) e.listTop = listRef.current.scrollTop; }, [root]);

  // A request to show one decision (from Mission Control or a reminder): applied once per request, even if this view mounts because of it.
  useEffect(() => {
    if (!nav || nav.n <= lastNav) return;
    lastNav = nav.n;
    const t = nav.target;
    if (!t || t.section !== "decisions") return;
    patch({ sel: t.decision, filters: { ...DEFAULT_FILTERS, state: "all" } });
    requestAnimationFrame(() => listRef.current?.querySelector(`[data-id="${CSS.escape(t.decision)}"]`)?.scrollIntoView({ block: "nearest" }));
  }, [nav?.n]); // eslint-disable-line react-hooks/exhaustive-deps

  const select = useCallback((id: string) => patch({ sel: id }), [patch]);
  const onPriority = useCallback((d: Decision, p: Priority) => { void run(d, { type: "priority", value: p }); }, [run]);
  const onKey = (e: React.KeyboardEvent) => {
    if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
    if ((e.target as HTMLElement).closest("select, input, textarea, [role=listbox], [role=combobox]")) return;
    e.preventDefault();
    const i = Math.max(0, Math.min(page.length - 1, selIndex + (e.key === "ArrowDown" ? 1 : -1)));
    if (page[i]) select(page[i].id);
  };
  const sessionOpts = useMemo(() => sessions.map((s) => ({ key: s.key, title: s.title || s.id, workspace: s.worktreeId.value === "main" ? "principal" : s.worktreePath.value?.split("/").pop() ?? "?" })), [sessions]);

  if (observed.status === "loading" || (observed.status === "ready" && observed.root !== root)) return <p className="muted pad-page">{t("Buscando sesiones en curso…")}</p>;
  if (observed.status === "error") return <p className="error pad-page">{observed.error} {t("Las decisiones manuales y tus borradores siguen disponibles abajo cuando el servicio responda.")}</p>;

  const flag = (fl: Flag) => setFilters({ flag: f.flag === fl ? null : fl });
  const IND: { id: Flag; label: string; n: number; sub: string; tone: string; hint: string }[] = [
    { id: "open", label: t("Pendientes"), n: counters.open, sub: t("esperan tu decisión"), tone: "att", hint: t("Preguntas pendientes en Claude y decisiones manuales abiertas, sin contar archivadas. Incluye las pospuestas y las que estás investigando.") },
    { id: "investigating", label: t("Investigando"), n: counters.investigating, sub: t("en curso"), tone: "run", hint: t("Las que marcaste como investigando. Claude sigue esperando.") },
    { id: "snoozed", label: t("Pospuestas"), n: counters.snoozed, sub: t("con recordatorio"), tone: "warn", hint: t("Con una postergación vigente. Es un recordatorio tuyo: no cambia lo que Claude espera.") },
    { id: "draft", label: t("Borradores"), n: counters.drafts, sub: t("preparados"), tone: "ok", hint: t("Con un borrador de respuesta guardado. Solo se envía a Claude si vos lo pedís.") },
    { id: "recent", label: t("Resueltas (24 h)"), n: counters.recent, sub: t("cerradas"), tone: "ok", hint: t("Respondidas, canceladas o reemplazadas en la sesión (o manuales cerradas) en las últimas 24 horas.") },
  ];
  const hasFilters = JSON.stringify({ ...f, state: "active" }) !== JSON.stringify({ ...DEFAULT_FILTERS });

  return (
    <div className="dc">
      <header className="mc-head">
        <h1>Decision Center</h1>
        <span className="mc-project" title={root}>{base(root)}</span>
        <span className="mc-grow" />
        <button className="mc-btn" onClick={() => setManual({})} title={t("Registrar una decisión que no viene de una pregunta detectada")}>{t("+ Nueva decisión")}</button>
        <button className="mc-btn" onClick={() => setData(true)} title={t("Qué se guarda y cómo borrarlo")}>{t("Mis datos")}</button>
      </header>
      {(dstate.problem || dstate.readOnly) && <p className="dc-banner dc-banner-gone" role="alert">{dstate.problem}</p>}

      <div className="mc-inds" role="group" aria-label={t("Indicadores (no son excluyentes: una decisión puede estar pendiente, investigándose y tener un borrador)")}>
        {IND.map((i) => (
          <button key={i.id} className={`mc-ind mc-ind-${i.tone}${f.flag === i.id ? " on" : ""}${i.n === 0 ? " zero" : ""}`} aria-pressed={f.flag === i.id} title={`${i.hint} ${t("Clic para filtrar.")}`} onClick={() => flag(i.id)}>
            <strong>{i.n}</strong><span className="mc-ind-l">{i.label}<span className="muted"> · {i.sub}</span></span>
          </button>
        ))}
      </div>

      <div className="dc-bar">
        <AppSearchInput value={f.q} onChange={(v) => setFilters({ q: v })} onClear={() => setFilters({ q: "" })} placeholder={t("Buscar pregunta, agente, rama…")} aria-label={t("Buscar")} />
        <AppSelect size="compact" value={f.state} onChange={(v) => setFilters({ state: v as Filters["state"], flag: null })} aria-label={t("Estado")}><option value="active">{t("Activas")}</option><option value="closed">{t("Resueltas")}</option><option value="archived">{t("Archivadas")}</option><option value="all">{t("Todas")}</option></AppSelect>
        <AppSelect size="compact" value={f.priority ?? ""} onChange={(v) => setFilters({ priority: (v || null) as Priority | null })} aria-label={t("Prioridad")}><option value="">{t("Toda prioridad")}</option>{PRIORITIES.map((p) => <option key={p} value={p}>{PRIORITY_LABEL[p]}</option>)}</AppSelect>
        <AppSelect size="compact" value={f.agent ?? ""} onChange={(v) => setFilters({ agent: v || null })} aria-label={t("Agente")}><option value="">{t("Todo agente")}</option>{opts.agent.map((h) => <option key={h} value={h}>{agentText(h)}</option>)}</AppSelect>
        <AppSelect size="compact" value={f.workspace ?? ""} onChange={(v) => setFilters({ workspace: v || null })} aria-label="Workspace"><option value="">{t("Todo workspace")}</option>{opts.workspace.map((h) => <option key={h} value={h}>{wsText(h)}</option>)}</AppSelect>
        <AppSelect size="compact" value={f.origin} onChange={(v) => setFilters({ origin: v as Filters["origin"] })} aria-label={t("Origen")}><option value="all">{t("Todo origen")}</option><option value="observed">{t("De sesiones")}</option><option value="manual">{t("Manuales")}</option></AppSelect>
        <AppSelect size="compact" value={f.confidence} onChange={(v) => setFilters({ confidence: v as Filters["confidence"] })} aria-label={t("Confianza")}><option value="all">{t("Confirmadas e inferidas")}</option><option value="confirmed">{t("Solo confirmadas")}</option><option value="inferred">{t("Solo inferidas")}</option></AppSelect>
        <AppSelect size="compact" value={`${ui.sort}:${ui.dir}`} onChange={(v) => { const [s, d] = v.split(":"); patch({ sort: s as SortKey, dir: d === "-1" ? -1 : 1 }); }} aria-label={t("Orden")}><option value="priority:1">{t("Prioridad, luego antigüedad")}</option><option value="wait:1">{t("Mayor espera primero")}</option><option value="wait:-1">{t("Más recientes primero")}</option></AppSelect>
        {hasFilters && <button className="mc-btn" onClick={() => patch({ filters: { ...DEFAULT_FILTERS, state: f.state }, limit: PAGE })}>{t("Limpiar filtros")}</button>}
        <span className="muted small dc-count">{t("{shown} de {total}", { shown: shown.length, total: all.length })}</span>
      </div>

      <div className={`dc-split${sel ? " has-sel" : ""}`} onKeyDown={onKey}>
        <aside className="dc-list" aria-label={t("Bandeja de decisiones")}>
          {shown.length === 0 ? (
            <p className="muted pad-page">{all.length === 0 ? t("No hay decisiones ahora. Cuando una sesión pregunte algo aparece acá; también podés registrar una a mano.") : t("Ninguna decisión coincide con los filtros.")}</p>
          ) : (
            <ul className="plain" ref={listRef} onScroll={onScroll}>
              {page.map((d) => <Row key={d.id} d={d} selected={d.id === ui.sel} onSelect={select} onPriority={onPriority} />)}
              {shown.length > page.length && <li className="dc-more"><button className="mc-btn" onClick={() => patch({ limit: limit + PAGE })}>{t("Mostrar más ({n})", { n: shown.length - page.length })}</button></li>}
            </ul>
          )}
        </aside>
        <section className="dc-detail" aria-label={t("Detalle de la decisión")}>
          {sel ? <DecisionDetail key={sel.id} d={sel} root={root} now={now} onNavigate={onNavigate} onEdit={(d) => setManual({ edit: d })} onBack={() => patch({ sel: null })} />
            : <p className="muted pad-page">{t("Elegí una decisión de la lista para leer la pregunta completa, sus alternativas y preparar una respuesta.")}</p>}
        </section>
      </div>

      {manual && <ManualDialog root={root} initial={manual.edit} sessions={sessionOpts} onClose={() => setManual(null)} />}
      {data && <MyData root={root} count={dstate.records.length} readOnly={dstate.readOnly} onClose={() => setData(false)} />}
    </div>
  );
}

function MyData({ root, count, readOnly, onClose }: { root: string; count: number; readOnly: boolean; onClose: () => void }) {
  const [confirm, setConfirm] = useState(false);
  const [msg, setMsg] = useState("");
  return (
    <Dialog title={t("Mis datos del Decision Center")} onClose={onClose}>
      <p className="small">{t("Lo que Mate guarda")} <strong>{t("en este equipo")}</strong> {t("(carpeta de datos de la aplicación, no en el repositorio ni en las notas) sobre tus decisiones de este proyecto:")}</p>
      <ul className="small">
        <li>{t("Tu prioridad, si estás investigando, la postergación, si archivaste y tu")} <strong>{t("borrador de respuesta")}</strong> {t("(en texto plano).")}</li>
        <li>{t("Para poder leer la pregunta si el transcript desaparece: el texto de la pregunta y sus alternativas tal como las formuló el agente, con tokens, claves y datos personales reconocibles reemplazados, más identificadores (sesión, agente, fecha).")}</li>
        <li>{t("Las decisiones manuales que creaste.")}</li>
      </ul>
      <p className="small">{t("No se guarda el transcript, lo que respondiste en la terminal, credenciales ni variables de entorno. Nada se envía fuera de este equipo.")}</p>
      <p className="small">{t("Hoy hay")} <strong>{count}</strong> {count === 1 ? t("decisión guardada de este proyecto. Podés quitar los datos de una decisión desde su detalle, o todos acá.") : t("decisiones guardadas de este proyecto. Podés quitar los datos de una decisión desde su detalle, o todos acá.")}</p>
      {msg && <p className="small" role="status">{msg}</p>}
      {!confirm ? <button className="mc-btn" disabled={count === 0 || readOnly} onClick={() => setConfirm(true)}>{t("Eliminar todos mis datos de este proyecto…")}</button>
        : <p className="mc-confirm"><span className="mc-warn">{t("Se borran las {n} decisiones guardadas, con sus borradores. No se puede deshacer. Las preguntas de Claude no se tocan.", { n: count })}</span>
          <button className="mc-btn" onClick={() => { void mutate(root, { type: "purge" }).then((r) => { setConfirm(false); setMsg(r.ok ? t("Listo: no queda nada guardado de este proyecto.") : r.message); }); }}>{t("Eliminar todo")}</button>
          <button className="mc-btn" onClick={() => setConfirm(false)}>{t("Cancelar")}</button></p>}
    </Dialog>
  );
}
