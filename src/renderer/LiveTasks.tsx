import { memo, useCallback, useContext, useEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import type { Attention, ExecState, ObservedAgent, ObservedAgentDetail, ObservedField, ObservedSession } from "../shared";
import { pushToast } from "./Toasts";
import { ContinueContext, type ContinueApi } from "./Continue";
import { ConfirmDialog, Field } from "./Dialog";
import { TerminalControl } from "./TerminalControl";
import { AppSelect } from "./AppSelect";
import { AppSearchInput } from "./AppField";
import { Icon, ICON_SIZE, SquareTerminal, X } from "./icons";
import { useNow } from "./clock";
import { wsText } from "./missionModel";
import { attentionLabel, CONFIDENCE_LABEL, forAgent, isPending, previewOf, sessionsNeedingAttention, STATUS_LABEL, waitText } from "./attentionView";
import { useDismissed, type Dismissed } from "./liveState";
import type { ObservedState } from "./useObserved";
import type { NavTarget } from "../notify/types";
import { t } from "../i18n/index.ts";
import { useLang } from "../i18n/useLang.ts";

// "Live Tasks": what the Claude sessions of this repo (and its worktrees) are doing, as a compact tree: session → agents →
// subagents. Everything comes from the observation service. Execution state, observed activity and the availability of the
// source are shown apart; anything inferred is tagged and anything unknown says so. There are no progress percentages.

export const STATE_LABEL: Record<ExecState, string> = { get running() { return t("Ejecutando"); }, get completed() { return t("Terminó"); }, get failed() { return t("Con error"); }, get cancelled() { return t("Cancelado"); }, get inactive() { return t("Sin actividad"); }, get disconnected() { return t("Sin señal"); }, get unknown() { return t("Desconocido"); } };
const STATE_ORDER: ExecState[] = ["running", "inactive", "failed", "cancelled", "disconnected", "unknown", "completed"];
const RANK: Record<ExecState, number> = { running: 0, inactive: 1, failed: 2, cancelled: 3, disconnected: 4, unknown: 5, completed: 6 };
export const TONE: Record<ExecState, string> = { running: "run", inactive: "warn", failed: "err", cancelled: "err", disconnected: "warn", unknown: "off", completed: "off" };

export const clock = (ms: number): string => {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s} s`;
  if (s < 3600) return `${Math.floor(s / 60)} m ${String(s % 60).padStart(2, "0")} s`;
  return `${Math.floor(s / 3600)} h ${String(Math.floor((s % 3600) / 60)).padStart(2, "0")} m`;
};
export const agoText = (ms: number, now: number): string => {
  const s = Math.max(0, Math.round((now - ms) / 1000));
  return s < 5 ? t("ahora") : s < 60 ? t("hace {n} s", { n: s }) : s < 3600 ? t("hace {n} min", { n: Math.round(s / 60) }) : t("hace {n} h", { n: Math.round(s / 3600) });
};
const short = (t: string, n = 90) => (t.length > n ? `${t.slice(0, n - 1)}…` : t);
const base = (p: string) => p.split(/[\\/]/).filter(Boolean).slice(-1)[0] ?? p;

function Elapsed({ since, until }: { since: number | null; until?: number | null }) {
  const now = useNow();
  return <>{since ? clock((until ?? now) - since) : "—"}</>;
}
function Ago({ at }: { at: number | null }) {
  const now = useNow();
  return <>{at ? agoText(at, now) : "—"}</>;
}

function roleOf(type: string): string {
  if (/-back(end)?$/.test(type)) return "Backend";
  if (/-front(end)?$/.test(type)) return "Frontend";
  if (/architect|arch$/.test(type)) return t("Arquitectura");
  if (/orchestrator/.test(type)) return t("Orquestador");
  if (/review|gate|qa|audit|security/.test(type)) return t("Revisión");
  if (/analyst|help|explore|research/.test(type)) return t("Análisis");
  return t("Agente");
}

/** "claude-sonnet-5-5" → "sonnet 5.5". */
const modelLabel = (m: string) => m.replace(/^claude-/, "").replace(/-(\d+)-(\d+)(?=$|-)/, " $1.$2").replace(/-/g, " ");

/** One line for an agent in a notice. */
export const agentLabel = (a: ObservedAgent): string => short(a.description || (a.agentType.value ?? t("agente")), 80);

/** Agents running in parallel across every session: what the menu badge counts (subagents; the main thread is the session). */
export const runningCount = (sessions: ObservedSession[]): number => sessions.reduce((n, s) => n + s.agents.filter((a) => a.kind === "subagent" && a.state === "running").length, 0);

// ---- small pieces ----
function Tag({ f }: { f: ObservedField<unknown> }) {
  if (f.provenance === "inferred") return <span className="obs-tag" title={t("Inferido: {source}. Puede ser incorrecto.", { source: f.source ?? t("regla local") })}>{t("inferido")}</span>;
  return null;
}
function Val({ f, mono, empty = t("desconocido") }: { f: ObservedField<string | number | boolean>; mono?: boolean; empty?: string }) {
  if (f.value === null || f.value === "") return <span className="muted">{empty}</span>;
  const v = String(f.value);
  return (
    <>
      <span className={mono ? "mono" : undefined} title={f.source ? t("Fuente: {source}", { source: f.source }) : undefined}>{v}</span>
      <Tag f={f} />
    </>
  );
}

function wsLabel(s: ObservedSession): string {
  const id = s.worktreeId.value;
  if (!id) return "worktree desconocido";
  return id === "main" ? "principal" : base(s.worktreePath.value ?? id);
}

// ---- the tree ----
interface Row { key: string; s: ObservedSession; a: ObservedAgent; depth: number; hasKids: boolean; orphan: boolean }

function treeRows(s: ObservedSession, open: boolean, keep: Set<string> | null): Row[] {
  const main = s.agents[0];
  const subs = s.agents.slice(1);
  const ids = new Set(s.agents.map((a) => a.id));
  const rows: Row[] = [{ key: `${s.key}:${main.id}`, s, a: main, depth: 0, hasKids: subs.length > 0, orphan: false }];
  if (!open) return rows;
  const seen = new Set<string>();
  const walk = (parent: string, depth: number, orphans: boolean) => {
    for (const a of subs) {
      const p = a.parentId.value;
      const belongs = p === parent || (orphans && (!p || !ids.has(p)) && parent === main.id);
      if (!belongs || seen.has(a.id)) continue;
      if (keep && !keep.has(a.id)) continue;
      seen.add(a.id);
      rows.push({ key: `${s.key}:${a.id}`, s, a, depth, hasKids: a.childIds.length > 0, orphan: orphans && !(p && ids.has(p)) });
      walk(a.id, depth + 1, false);
    }
  };
  walk(main.id, 1, true);
  return rows;
}

/** "Waiting for a person" badge. Only an observed request says "Esperando"; free text says "Posible" and looks different. */
function AttentionBadge({ list, mini }: { list: Attention[]; mini?: boolean }) {
  const now = useNow();
  const a = list[0];
  if (!a) return null;
  const inferred = a.confidence !== "confirmed";
  const more = list.length > 1 ? ` (+${list.length - 1})` : "";
  const label = mini ? (inferred ? t("Posible") : t("Decisión")) : attentionLabel(a);
  return (
    <span className={`obs-att ${inferred ? "obs-att-inferred" : "obs-att-confirmed"}${mini ? " obs-att-mini" : ""}`} title={`${attentionLabel(a)} · ${CONFIDENCE_LABEL[a.confidence]}. ${a.source}`}>
      {label}{more} <span className="obs-att-wait">· {waitText(now - a.eventAt)}</span>
    </span>
  );
}

const AgentRow = memo(function AgentRow({ row, selected, expanded, onToggle, onSelect, inTerm, api, flat }: { row: Row; selected: boolean; expanded: boolean; onToggle: (key: string) => void; onSelect: (s: ObservedSession, a: ObservedAgent) => void; inTerm: boolean; api: ContinueApi | null; flat: boolean }) {
  useLang();
  const { s, a, depth } = row;
  const isMain = a.kind === "main";
  const name = isMain ? s.title : a.description || a.agentType.value || t("agente");
  const type = isMain ? t("Sesión") : a.agentType.value ?? t("agente");
  const action = a.activity && a.activity.kind !== "idle" ? a.activity.label : a.lastAction || a.activity?.label || "";
  const subs = s.agents.length - 1;
  const onKey = (e: KeyboardEvent) => {
    if (e.key === "Enter" || e.key === " ") { e.preventDefault(); onSelect(s, a); }
    else if (e.key === "ArrowRight" && isMain && !expanded) onToggle(s.key);
    else if (e.key === "ArrowLeft" && isMain && expanded) onToggle(s.key);
  };
  const differs = a.rollup !== a.state;
  // A collapsed session shows what its hidden agents are waiting for; an expanded one shows each request on the agent that asked.
  const wait = (isMain && !expanded ? s.attention.filter(isPending) : forAgent(s, a.id).filter(isPending)).sort((x, y) => x.eventAt - y.eventAt);
  return (
    <div className={`obs-row obs-${isMain ? "session" : "agent"}${selected ? " obs-selected" : ""}${wait.length > 0 ? " obs-needs" : ""}`} role="treeitem" aria-level={depth + 1} aria-expanded={isMain && subs > 0 ? expanded : undefined} aria-selected={selected} tabIndex={0} onClick={() => onSelect(s, a)} onKeyDown={onKey}>
      <span className="obs-indent" style={{ paddingLeft: flat ? 0 : depth * 16 }}>
        {isMain && subs > 0 && !flat ? <button className="obs-chev" aria-label={expanded ? t("Contraer") : t("Expandir")} onClick={(e) => { e.stopPropagation(); onToggle(s.key); }}>{expanded ? "▾" : "▸"}</button> : <span className="obs-chev-gap" />}
        <span className={`obs-dot obs-dot-${TONE[a.rollup]}`} aria-hidden />
        {wait.length > 0 && <AttentionBadge list={wait} mini />}
        <span className={`obs-state obs-state-${TONE[a.rollup]}`} title={`${a.stateReason}${differs ? ` · ${t("Propio: {state}; tiene {n} agente(s) en ejecución debajo.", { state: STATE_LABEL[a.state], n: a.activeDescendants })}` : ""}`}>{STATE_LABEL[a.rollup]}</span>
      </span>
      <span className="obs-name" title={name}>
        <span className="obs-type mono">{type}</span> {short(name, 70)}
        {row.orphan && <span className="obs-tag" title={t("No hay evidencia de qué agente lo lanzó: se muestra bajo la sesión sin afirmar un padre.")}>{t("padre sin confirmar")}</span>}
        {isMain && subs > 0 && <span className="muted small"> · {subs} sub</span>}
      </span>
      <span className="obs-ctx">
        {isMain ? (
          <>
            <span className="obs-ws" title={s.worktreePath.value ?? ""}>{wsText(wsLabel(s))}</span>
            {s.branch.value && <span className="mono obs-branch" title={t("Rama que registra el transcript ({provenance})", { provenance: s.branch.provenance })}>{s.branch.value}</span>}
          </>
        ) : (
          a.model.value && <span className="muted small">{modelLabel(a.model.value)}</span>
        )}
      </span>
      <span className="obs-num"><Elapsed since={a.startedAt.value} until={a.state === "running" || a.rollup === "running" ? null : a.lastActivityMs} /></span>
      <span className="obs-num muted"><Ago at={a.lastActivityMs} /></span>
      {wait.length > 0 ? (
        <span className="obs-action" title={previewOf(wait[0], 400)}><AttentionBadge list={wait} /> <span className="obs-att-preview">{previewOf(wait[0])}</span></span>
      ) : (
        <span className={`obs-action${a.state === "running" ? "" : " muted"}`} title={action}>{action ? short(action, 90) : <span className="muted">—</span>}{a.activity?.inFlight && a.state === "running" ? " …" : ""}</span>
      )}
      <span className="obs-term">
        {isMain && <TerminalControl s={s} api={api} variant="icon" />}
      </span>
    </div>
  );
});

function ProcessRow({ p }: { p: ObservedAgentDetail["processes"][number] }) {
  const [open, setOpen] = useState(false);
  const now = useNow();
  const elapsed = (p.endedAt ?? now) - p.startedAt;
  const state = p.status === "running" ? (p.background ? t("en segundo plano") : t("en curso")) : p.status === "error" ? t("con error") : t("terminó");
  return (
    <div className={`live-proc live-proc-${p.status}`}>
      <button className="live-proc-head" onClick={() => setOpen((o) => !o)} aria-expanded={open}>
        <span className="live-proc-icon mono" aria-hidden>{">_"}</span>
        <span className="live-proc-text">
          <span className="live-proc-label">{p.label}</span>
          <span className="muted small">{t("Proceso del agente · {state}", { state })}</span>
        </span>
        <span className="muted small">{clock(elapsed)}</span>
        <span className="live-chev" aria-hidden>{open ? "▾" : "▸"}</span>
      </button>
      {open && (
        <div className="live-proc-body">
          <pre className="file-raw">{`$ ${p.command}`}</pre>
          <pre className="file-raw live-out">{p.output || (p.status === "running" ? t("(todavía sin salida)") : t("(sin salida)"))}</pre>
        </div>
      )}
    </div>
  );
}

const PROC_LABEL = { alive: "Vivo", ended: "Terminó", unknown: "Sin registro" } as const;

function AttentionCard({ x }: { x: Attention }) {
  const now = useNow();
  return (
    <div className="obs-att-card">
      <div className="obs-att-line">
        <span className={`obs-att ${x.confidence === "confirmed" ? "obs-att-confirmed" : "obs-att-inferred"}`}>{attentionLabel(x)}</span>
        <span className="muted small">{CONFIDENCE_LABEL[x.confidence]}</span>
        <span className="small">{t("· espera hace {time}", { time: waitText(now - x.eventAt) })}</span>
      </div>
      {x.processEnded && <p className="obs-att-warn small">{t("El proceso de Claude de esta sesión terminó: esto no se puede responder donde se preguntó. Retomá la sesión.")}</p>}
      {x.questions.map((q, i) => (
        <div key={i} className="obs-q">
          {(q.header || q.multiSelect) && <div className="muted small">{[q.header, q.multiSelect ? t("selección múltiple") : ""].filter(Boolean).join(" · ")}</div>}
          <div className="obs-q-text">{q.text}</div>
          {q.options.length > 0 && <ol className="obs-opts">{q.options.map((o, j) => <li key={j}><strong>{o.label}</strong>{o.description && <span className="muted small"> — {o.description}</span>}</li>)}</ol>}
        </div>
      ))}
      {x.kind === "possible-question" && (
        <>
          <pre className="obs-quote">{x.excerpt}</pre>
          {x.alternatives.length > 0 && (
            <>
              <div className="muted small">{t("Alternativas detectadas en el texto (inferidas):")}</div>
              <ul className="obs-opts">{x.alternatives.map((alt, i) => <li key={i}>{alt}</li>)}</ul>
            </>
          )}
        </>
      )}
      <div className="muted small">{x.source}</div>
    </div>
  );
}

/** What this agent (or, on the session row, its subagents) is waiting on a person for. Read-only: it never answers anything. */
function AttentionSection({ s, a, api, onSelect }: { s: ObservedSession; a: ObservedAgent; api: ContinueApi | null; onSelect: (s: ObservedSession, a: ObservedAgent) => void }) {
  const mine = forAgent(s, a.id);
  const pend = mine.filter(isPending).sort((x, y) => x.eventAt - y.eventAt);
  const closed = mine.filter((x) => !isPending(x));
  const elsewhere = a.kind === "main" ? s.attention.filter((x) => isPending(x) && x.agentId !== a.id) : [];
  if (mine.length === 0 && elsewhere.length === 0) return null;
  return (
    <section className="obs-sec obs-att-sec" aria-label={t("Intervención")}>
      <h3>{pend.length > 0 ? t("Intervención pendiente") : t("Intervención")}</h3>
      {pend.map((x) => <AttentionCard key={x.id} x={x} />)}
      {elsewhere.map((x) => {
        const who = s.agents.find((g) => g.id === x.agentId);
        return <p key={x.id} className="small">{t("Un subagente espera:")} {who ? <button className="live-link" onClick={() => onSelect(s, who)}>{short(who.description || who.agentType.value || who.id, 40)}</button> : x.agentId} <span className="muted">({attentionLabel(x).toLowerCase()})</span></p>;
      })}
      {closed.map((x) => <p key={x.id} className="muted small" title={x.source}>{t("Última intervención: {status}", { status: STATUS_LABEL[x.status].toLowerCase() })}{x.confidence === "inferred" ? ` ${t("(inferido)")}` : ""}. {x.source}</p>)}
      {pend.length + elsewhere.length > 0 && (
        <div className="obs-att-actions">
          <TerminalControl s={s} api={api} variant="button" resumeLabel={t("Retomar en terminal")} takeOver />
          <span className="muted small">{t("Abrir la terminal no responde la pregunta: la respuesta se da allí.")}</span>
        </div>
      )}
    </section>
  );
}

function Panel({ root, s, a, onClose, onSelect, onStop, onHide, inTerm, api, onFlow }: { root: string; s: ObservedSession; a: ObservedAgent; onClose: () => void; onSelect: (s: ObservedSession, a: ObservedAgent) => void; onStop: () => void; onHide: () => void; inTerm: boolean; api: ContinueApi | null; onFlow: () => void }) {
  const [detail, setDetail] = useState<ObservedAgentDetail | null>(null);
  useEffect(() => {
    let alive = true;
    const t = setTimeout(() => void window.mate.observeDetail(root, s.key, a.id).then((r) => alive && setDetail(r.ok ? r.detail : null)), 150);
    return () => { alive = false; clearTimeout(t); };
  }, [root, s.key, a.id, a.lastActivityMs, a.state]);
  const kids = s.agents.filter((x) => x.parentId.value === a.id);
  const parent = a.parentId.value ? s.agents.find((x) => x.id === a.parentId.value) : null;
  const isMain = a.kind === "main";
  const canStop = s.agents.some((x) => x.state === "running");
  return (
    <aside className="obs-panel" aria-label={t("Detalle")}>
      <header className="obs-panel-head">
        <div>
          <div className="live-kicker">{isMain ? t("Sesión") : t("Agente · {role}", { role: roleOf(a.agentType.value ?? "") })}</div>
          <h2 className="obs-panel-title">{isMain ? s.title : short(a.description || a.agentType.value || t("agente"), 80)}</h2>
          <div className="mono small muted">{isMain ? s.id : `${a.agentType.value ?? t("agente")} · ${a.id}`}</div>
        </div>
        <button className="icon-btn" aria-label={t("Cerrar el detalle")} onClick={onClose}><Icon icon={X} size={ICON_SIZE.action} /></button>
      </header>
      <AttentionSection s={s} a={a} api={api} onSelect={onSelect} />
      <section className="obs-sec">
        <h3>{t("Ejecución")}</h3>
        <dl className="obs-dl">
          <dt>{t("Estado")}</dt>
          <dd><span className={`obs-state obs-state-${TONE[a.rollup]}`}>{STATE_LABEL[a.rollup]}</span>{a.rollup !== a.state && <span className="muted small">{` · ${t("propio: {state}, con {n} en ejecución debajo", { state: STATE_LABEL[a.state].toLowerCase(), n: a.activeDescendants })}`}</span>}<div className="muted small">{a.stateReason}</div></dd>
          <dt>{t("Actividad")}</dt>
          <dd>{a.activity ? <>{a.activity.label}{a.activity.inFlight ? <span className="muted small">{` · ${t("en curso (sin resultado todavía)")}`}</span> : null}</> : <span className="muted">{t("sin actividad observada")}</span>}</dd>
          <dt>{t("Proceso")}</dt>
          <dd>{t(PROC_LABEL[s.process.presence])}{s.process.reportedStatus && s.process.presence === "alive" ? <span className="muted small">{` · ${t("Claude informa: {status}", { status: s.process.reportedStatus })}`}</span> : null}<div className="muted small">{s.process.source}</div></dd>
          <dt>{t("Terminal")}</dt>
          <dd>{inTerm ? t("Hay una terminal de MateIDE con esta sesión") : <span className="muted">{t("MateIDE no tiene una terminal abierta con esta sesión")}</span>}</dd>
          <dt>{t("Fuente")}</dt>
          <dd>{a.source.availability === "available" ? t("transcript legible") : a.source.availability === "missing" ? t("transcript ausente") : t("transcript ilegible")}{a.source.history === "partial" && <span className="muted small">{` · ${t("historial parcial: contadores e inicio son cotas")}`}</span>}</dd>
        </dl>
      </section>
      <section className="obs-sec">
        <h3>{t("Contexto")}</h3>
        <dl className="obs-dl">
          <dt>Workspace</dt><dd><Val f={s.worktreeId} />{s.worktreePath.value && <div className="mono small muted">{s.worktreePath.value}</div>}</dd>
          <dt>Branch</dt><dd><Val f={s.branch} mono /></dd>
          <dt>{t("Modelo")}</dt><dd><Val f={a.model} /></dd>
          {isMain && !!a.contextTokens && <><dt>Contexto</dt><dd>~{Math.round(a.contextTokens / 1000)}k tokens{a.contextTokens >= 200_000 && <span className="muted">{` · ${t("largo: conviene seguir en una sesión nueva")}`}</span>}</dd></>}
          {!isMain && <><dt>{t("Lanzado por")}</dt><dd>{parent ? <button className="live-link" onClick={() => onSelect(s, parent)}>{parent.kind === "main" ? t("hilo principal de la sesión") : parent.description || parent.agentType.value || parent.id}</button> : <span className="muted">{t("no confirmado")}</span>} <span className="muted small">({a.parentId.provenance === "observed" ? a.parentId.source : t("sin evidencia")})</span></dd></>}
          {a.orchestrator.value && <><dt>{t("Rol")}</dt><dd>{t("orquestador")} <Tag f={a.orchestrator} /></dd></>}
        </dl>
      </section>
      <section className="obs-sec">
        <h3>{t("Tiempos")}</h3>
        <dl className="obs-dl">
          <dt>{t("Inicio")}</dt><dd>{a.startedAt.value ? new Date(a.startedAt.value).toLocaleString() : <span className="muted">{t("desconocido")}</span>}{a.source.history === "partial" && <span className="muted small">{` · ${t("primer evento visible")}`}</span>}</dd>
          <dt>{t("Duración")}</dt><dd><Elapsed since={a.startedAt.value} until={a.rollup === "running" ? null : a.lastActivityMs} /></dd>
          <dt>{t("Última actividad")}</dt><dd><Ago at={a.lastActivityMs} /></dd>
          <dt>{t("Fin")}</dt><dd>{a.endedAt.value ? new Date(a.endedAt.value).toLocaleString() : <span className="muted">{t("sin evidencia de finalización")}</span>}</dd>
        </dl>
      </section>
      <section className="obs-sec">
        <h3>{t("Última señal")}</h3>
        <dl className="obs-dl">
          <dt>{t("Acción")}</dt><dd>{a.lastAction || <span className="muted">—</span>}</dd>
          <dt>{t("Herramienta")}</dt><dd>{a.lastTool ?? <span className="muted">—</span>} <span className="muted small">{t("· {calls} llamadas · {tokens} tokens", { calls: a.toolCalls, tokens: (a.inputTokens + a.outputTokens).toLocaleString() })}</span></dd>
          <dt>{t("Último error")}</dt><dd>{a.lastError.value ? <span className="error">{a.lastError.value}</span> : <span className="muted">{t("ninguno observado")}</span>}</dd>
        </dl>
      </section>
      {kids.length > 0 && (
        <section className="obs-sec">
          <h3>{t("Subagentes ({n})", { n: kids.length })}</h3>
          <ul className="plain obs-kids">{kids.map((k) => <li key={k.id}><button className="live-link" onClick={() => onSelect(s, k)}>{short(k.description || k.agentType.value || k.id, 50)}</button> <span className={`obs-state obs-state-${TONE[k.rollup]}`}>{STATE_LABEL[k.rollup]}</span></li>)}</ul>
        </section>
      )}
      <div className="obs-actions">
        <TerminalControl s={s} api={api} variant="button" focusLabel={t("Abrir terminal")} resumeLabel={t("↻ Retomar")} takeOver />
        <button onClick={onFlow}>{t("Ver flujo")}</button>
        {isMain && api && (
          <button
            title={t("Abre una terminal nueva con un resumen de esta sesión pegado en el prompt. No se envía solo: lo revisás y das Enter.")}
            onClick={() => void api.handoff(s.id, s.cwd.value ?? s.worktreePath.value ?? null, a.contextTokens).then((r) => !r.ok && pushToast({ title: t("No se pudo armar la continuación"), body: r.message ?? "", tone: "warn" }))}
          >{t("Seguir en sesión nueva")}</button>
        )}
        {canStop && <button className="live-stop" onClick={onStop} title={t("Interrumpe la sesión de Claude que lanzó estos agentes")}>{t("Detener")}</button>}
        <button onClick={onHide} title={t("Quitar de esta pantalla (no borra nada ni detiene nada)")}>{t("Quitar")}</button>
      </div>
      {detail && (
        <>
          {detail.brief && <Field label={t("Instrucciones (comienzo)")}><pre className="file-raw obs-brief">{detail.brief.slice(0, 1500)}</pre></Field>}
          <Field label={t("Pasos recientes")}>{detail.recent.length === 0 ? <span className="muted">—</span> : <ul className="plain">{[...detail.recent].reverse().map((r, i) => <li key={i}><span className="muted mono small">{r.time ? new Date(r.time).toLocaleTimeString() : ""}</span> {r.label}</li>)}</ul>}</Field>
          <Field label={t("Procesos ({n})", { n: detail.processes.length })}>{detail.processes.length === 0 ? <span className="muted">{t("ninguno")}</span> : [...detail.processes].reverse().map((p) => <ProcessRow key={p.id} p={p} />)}</Field>
        </>
      )}
    </aside>
  );
}

// ---- the page ----
type Group = "tree" | "flat";
import { comparator, DEFAULT_SORT, nextSort, type SortKey, type SortSpec } from "./liveSort";

let lastNav = 0;
export function LiveTasksView({ root, observed, nav }: { root: string; /** A request to show a session/agent (from a notification). Applied once per `n`. */ nav?: { n: number; target: NavTarget | null }; observed: ObservedState }) {
  useLang();
  const api = useContext(ContinueContext);
  const hide = useDismissed(root);
  const [q, setQ] = useState("");
  const [stateF, setStateF] = useState<ExecState | "all">("all");
  const [wsF, setWsF] = useState("all");
  const [typeF, setTypeF] = useState("all");
  const [attF, setAttF] = useState(false);
  const [group, setGroup] = useState<Group>("tree");
  const [sort, setSort] = useState<SortSpec | null>(null);
  const [toggled, setToggled] = useState<Map<string, boolean>>(new Map());
  const [sel, setSel] = useState<{ key: string; agent: string } | null>(null);
  const [stopFor, setStopFor] = useState<ObservedSession | null>(null);
  const [busy, setBusy] = useState(false);
  const [stopMsg, setStopMsg] = useState<{ ok: boolean; text: string } | null>(null);
  useEffect(() => {
    if (!nav || nav.n <= lastNav) return; // module-level: a view that mounts BECAUSE of the request applies it; one that mounts later does not replay it
    lastNav = nav.n;
    const t = nav.target;
    if (!t || t.section !== "live") return;
    setQ(""); setStateF("all"); setWsF("all"); setTypeF("all"); setAttF(false);
    const s = observed.sessions.find((x) => x.key === t.session);
    if (s) { setSel({ key: s.key, agent: t.agent ?? s.id }); setToggled((m) => new Map(m).set(s.key, true)); }
  }, [nav?.n]); // eslint-disable-line react-hooks/exhaustive-deps

  const visible = useMemo(() => observed.sessions.filter((s) => !hide.has(`s:${s.id}`)), [observed.sessions, hide]);
  const subs = useMemo(() => visible.flatMap((s) => s.agents.filter((a) => a.kind === "subagent")), [visible]);
  const counts = useMemo(() => {
    const c = new Map<ExecState, number>();
    for (const a of subs) c.set(a.state, (c.get(a.state) ?? 0) + 1);
    return c;
  }, [subs]);
  const activeSessions = visible.filter((s) => s.state === "running").length;
  const needing = useMemo(() => sessionsNeedingAttention(visible), [visible]);

  const wsOptions = useMemo(() => [...new Map(visible.map((s) => [s.worktreeId.value ?? "?", wsLabel(s)])).entries()], [visible]);
  const typeOptions = useMemo(() => [...new Set(subs.map((a) => a.agentType.value ?? "agente"))].sort(), [subs]);

  const filtering = q.trim() !== "" || stateF !== "all" || wsF !== "all" || typeF !== "all" || attF;
  const needle = q.trim().toLowerCase();
  const matches = useCallback(
    (s: ObservedSession, a: ObservedAgent): boolean => {
      if (stateF !== "all" && a.state !== stateF) return false;
      if (attF && !forAgent(s, a.id).some(isPending)) return false;
      if (wsF !== "all" && (s.worktreeId.value ?? "?") !== wsF) return false;
      if (typeF !== "all" && (a.kind === "main" || (a.agentType.value ?? "agente") !== typeF)) return false;
      if (!needle) return true;
      const hay = [s.title, s.id, s.branch.value, wsLabel(s), a.description, a.agentType.value, a.lastAction].join(" ").toLowerCase();
      return hay.includes(needle);
    },
    [stateF, attF, wsF, typeF, needle],
  );

  const rows = useMemo<Row[]>(() => {
    // Most recently active first, unless a column was chosen. Sessions waiting for a person show their badge; they no longer jump the queue.
    const spec = sort ?? DEFAULT_SORT;
    const mainOf = (s: ObservedSession) => s.agents.find((x) => x.kind === "main") ?? s.agents[0];
    const lastOf = (s: ObservedSession) => Math.max(s.lastActivityMs ?? 0, ...s.agents.map((x) => x.lastActivityMs ?? 0));
    const now = Date.now();
    const val = (s: ObservedSession, a: ObservedAgent | undefined, k: SortKey, whole: boolean): string | number | null => {
      if (!a) return null;
      const main = a.kind === "main";
      switch (k) {
        case "state": return RANK[a.rollup];
        case "agent": return (main ? s.title : a.description || a.agentType.value || "agente").toLowerCase();
        case "ws": return main ? `${wsLabel(s)} ${s.branch.value ?? ""}`.trim().toLowerCase() : null;
        case "dur": { const st = a.startedAt.value; return st ? (a.state === "running" || a.rollup === "running" ? now : a.lastActivityMs ?? now) - st : null; }
        case "act": return whole && main ? lastOf(s) || null : a.lastActivityMs;
        case "action": return (a.activity && a.activity.kind !== "idle" ? a.activity.label : a.lastAction || a.activity?.label || "").toLowerCase();
      }
    };
    const byRecent = (x: number | null | undefined, y: number | null | undefined) => (y ?? 0) - (x ?? 0);
    const sorted = [...visible].sort(comparator<ObservedSession>(spec, (s, k) => val(s, mainOf(s), k, true), (a, b) => byRecent(lastOf(a), lastOf(b)) || a.key.localeCompare(b.key)));
    if (group === "flat") {
      const rowsFlat = sorted.flatMap((s) => s.agents.filter((a) => !hide.has(`a:${s.id}:${a.id}`) && matches(s, a)).map((a): Row => ({ key: `${s.key}:${a.id}`, s, a, depth: 0, hasKids: false, orphan: false })));
      return rowsFlat.sort(comparator<Row>(spec, (r, k) => val(r.s, r.a, k, false), (x, y) => byRecent(x.a.lastActivityMs, y.a.lastActivityMs) || x.key.localeCompare(y.key)));
    }
    return sorted.flatMap((s) => {
      const hits = new Set(s.agents.filter((a) => !hide.has(`a:${s.id}:${a.id}`) && matches(s, a)).map((a) => a.id));
      if (filtering && hits.size === 0) return [];
      // keep the matching agents and the chain of parents that leads to them
      let keep: Set<string> | null = null;
      if (filtering) {
        keep = new Set(hits);
        for (const id of hits) for (let p = s.agents.find((x) => x.id === id)?.parentId.value; p; p = s.agents.find((x) => x.id === p)?.parentId.value) keep.add(p);
      } else keep = new Set(s.agents.filter((a) => !hide.has(`a:${s.id}:${a.id}`)).map((a) => a.id));
      const open = filtering ? true : toggled.get(s.key) ?? s.state === "running";
      return treeRows(s, open, keep);
    });
  }, [visible, group, matches, filtering, toggled, hide, sort]);

  const selected = sel ? visible.find((s) => s.key === sel.key) : undefined;
  const selAgent = selected?.agents.find((a) => a.id === sel?.agent);
  const toggle = useCallback((key: string) => setToggled((m) => { const s = visible.find((x) => x.key === key); const next = new Map(m); next.set(key, !(m.get(key) ?? s?.state === "running")); return next; }), [visible]);
  const select = useCallback((s: ObservedSession, a: ObservedAgent) => setSel({ key: s.key, agent: a.id }), []);

  const stop = async () => {
    if (!stopFor) return;
    setBusy(true);
    const r = await window.mate.liveStop(root, stopFor.id, stopFor.cwd.value ?? "");
    setBusy(false);
    setStopFor(null);
    setStopMsg({ ok: r.ok, text: r.ok ? t("Sesión interrumpida: los agentes dejan de escribir en unos segundos.") : r.message });
  };

  if (observed.status === "loading") return <p className="muted pad-page">{t("Buscando tareas en curso…")}</p>;
  if (observed.status === "error") return <p className="error pad-page">{observed.error}</p>;

  return (
    <div className="obs-page">
      <div className="obs-main">
        <div className="gh-head">
          <div>
            <div className="live-kicker">{t("Actividad del repositorio y sus worktrees")}</div>
            <h1>Live Tasks</h1>
          </div>
          <span className="muted small"><span className="live-dot live-dot-running" /> {t("En vivo")}{observed.excluded > 0 ? ` · ${t("{n} transcript(s) de otra carpeta, no atribuidos", { n: observed.excluded })}` : ""}</span>
        </div>
        <div className="obs-counts" role="group" aria-label={t("Filtrar por estado")}>
          <span className="obs-count-static"><strong>{activeSessions}</strong> {t("de {n} sesiones activas", { n: visible.length })}</span>
          {(needing.length > 0 || attF) && (
            <button className={`obs-count obs-count-att${attF ? " on" : ""}`} aria-pressed={attF} onClick={() => setAttF(!attF)} title={t("Sesiones que esperan una respuesta o decisión de una persona. Las inferidas del texto se marcan como «posible».")}>
              <strong>{needing.length}</strong> {needing.length === 1 ? t("requiere intervención") : t("requieren intervención")}
            </button>
          )}
          {STATE_ORDER.filter((st) => (counts.get(st) ?? 0) > 0 || st === "running").map((st) => (
            <button key={st} className={`obs-count obs-count-${TONE[st]}${stateF === st ? " on" : ""}`} aria-pressed={stateF === st} onClick={() => setStateF(stateF === st ? "all" : st)} title={t("Mostrar solo: {state}", { state: STATE_LABEL[st].toLowerCase() })}>
              <strong>{counts.get(st) ?? 0}</strong> {STATE_LABEL[st].toLowerCase()}
            </button>
          ))}
        </div>
        <div className="obs-toolbar">
          <AppSearchInput value={q} onChange={setQ} onClear={() => setQ("")} placeholder={t("Buscar agente, rama…")} aria-label={t("Buscar")} />
          <AppSelect size="compact" value={wsF} onChange={setWsF} aria-label="Workspace"><option value="all">{t("Todos los workspaces")}</option>{wsOptions.map(([id, label]) => <option key={id} value={id}>{wsText(label)}</option>)}</AppSelect>
          <AppSelect size="compact" value={typeF} onChange={setTypeF} aria-label={t("Agente")}><option value="all">{t("Todos los agentes")}</option>{typeOptions.map((type) => <option key={type} value={type}>{type === "agente" ? t("agente") : type}</option>)}</AppSelect>
          <AppSelect size="compact" value={group} onChange={(v) => setGroup(v as Group)} aria-label={t("Vista")}><option value="tree">{t("Agrupar por sesión")}</option><option value="flat">{t("Lista plana")}</option></AppSelect>
          {filtering && <button className="live-link" onClick={() => { setQ(""); setStateF("all"); setWsF("all"); setTypeF("all"); setAttF(false); }}>{t("Limpiar filtros")}</button>}
        </div>
        {stopMsg && <p className={stopMsg.ok ? "notice" : "error"} role="status">{stopMsg.text}</p>}
        <div className="obs-head" role="row">
          {([["state", "Estado", ""], ["agent", "Agente", ""], ["ws", "Workspace · rama", ""], ["dur", "Duración", "obs-num"], ["act", "Actividad", "obs-num"], ["action", "Acción actual", ""]] as const).map(([k, label, cls]) => {
            const eff = sort ?? DEFAULT_SORT, on = eff.key === k;
            return (
              <button key={k} type="button" className={`obs-sort ${cls}${on ? " on" : ""}`} role="columnheader" aria-sort={on ? (eff.dir === "asc" ? "ascending" : "descending") : "none"} onClick={() => setSort((c) => nextSort(c, k))} title={on ? (eff.dir === "asc" ? t("Ordenado por {column} (ascendente). Clic para invertir.", { column: t(label).toLowerCase() }) : t("Ordenado por {column} (descendente). Clic para invertir.", { column: t(label).toLowerCase() })) : t("Ordenar por {column}", { column: t(label).toLowerCase() })}>
                {t(label)}<span className="obs-arrow" aria-hidden>{on ? (eff.dir === "asc" ? "▲" : "▼") : ""}</span>
              </button>
            );
          })}
          <span />
        </div>
        <div className="obs-tree" role="tree" aria-label={t("Sesiones y agentes")}>
          {rows.length === 0 && <p className="notice">{visible.length === 0 ? t("No hay sesiones con actividad en los últimos 20 minutos.") : t("Ningún agente coincide con los filtros.")}</p>}
          {rows.map((r) => (
            <div key={r.key} className="obs-group">
              <AgentRow row={r} selected={sel?.key === r.s.key && sel.agent === r.a.id} expanded={filtering || (toggled.get(r.s.key) ?? r.s.state === "running")} onToggle={toggle} onSelect={select} inTerm={!!api?.inTerminal.includes(r.s.id)} api={api} flat={group === "flat"} />
            </div>
          ))}
        </div>
        {hide.count > 0 && <p className="muted small"><button className="linklike" onClick={hide.clear}>{t("Mostrar las {n} filas quitadas", { n: hide.count })}</button></p>}
      </div>
      {selected && selAgent && (
        <Panel root={root} s={selected} a={selAgent} onClose={() => setSel(null)} onSelect={select} onStop={() => setStopFor(selected)} onHide={() => { hide.add(selAgent.kind === "main" ? `s:${selected.id}` : `a:${selected.id}:${selAgent.id}`); setSel(null); }} inTerm={!!api?.inTerminal.includes(selected.id)} api={api} onFlow={() => api?.openFlow(selected.id)} />
      )}
      {sel && !selAgent && <aside className="obs-panel"><p className="muted">{t("Este agente ya no está en observación (salió de la ventana de 20 minutos).")}</p><button onClick={() => setSel(null)}>{t("Cerrar")}</button></aside>}
      {stopFor && (
        <ConfirmDialog title={t("Detener la sesión")} tone="danger" confirmLabel={t("Detener")} busy={busy} onConfirm={() => void stop()} onCancel={() => setStopFor(null)}>
          <p>{t("Claude no permite parar un agente suelto: se interrumpe la sesión «{title}» completa, con sus {n} agente(s) en ejecución y lo que estén haciendo ahora.", { title: short(stopFor.title, 60), n: stopFor.agents.filter((a) => a.kind === "subagent" && a.state === "running").length })}</p>
          <p className="muted small">{t("Se envía Ctrl+C al proceso de Claude (y, si sigue vivo a los 5 s, se lo termina). Lo ya escrito en disco queda; los comandos a medias se cortan. Podés retomarla después con «Retomar».")}</p>
        </ConfirmDialog>
      )}
    </div>
  );
}

export type { Dismissed };
