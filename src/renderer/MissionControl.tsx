import { createContext, memo, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import { AuditActions } from "./AuditActions";
import type { Attention, ObservedAgent, ObservedAgentDetail, ObservedSession } from "../shared";
import { ContinueContext, type ContinueApi } from "./Continue";
import { TerminalControl } from "./TerminalControl";
import type { NavTarget } from "../notify/types";
import { AppSelect } from "./AppSelect";
import { Dialog } from "./Dialog";
import { AppSearchInput } from "./AppField";
import { Icon, ICON_SIZE, SquareTerminal, X } from "./icons";
import { useNow } from "./clock";
import { agoText, clock, STATE_LABEL, TONE } from "./LiveTasks";
import { attentionLabel, CONFIDENCE_LABEL, isPending, STATUS_LABEL, waitText } from "./attentionView";
import {
  attentionItems, copyAlternatives, copyQuestion, countersOf, hasDate, holdOpen, inScope, itemOf, mainAgent, partition, subagents, tableRows, terminalAction, wsId, wsLabel, wsText,
  type AttentionSort, type Counters, type FeedEvent, type Focus, type HeldItem, type Scope, type SortKey,
} from "./missionModel";
import type { MissionFeed } from "./useMissionFeed";
import { decisionId } from "../decisions/identity";
import { PRIORITY_LABEL, type PersonalRecord } from "../decisions/types";
import { useDecisionState } from "./decisionStore";
import type { ObservedState } from "./useObserved";
import { t } from "../i18n/index.ts";
import { useLang } from "../i18n/useLang.ts";

// Mission Control: the daily supervision screen. A summary of what runs, what waits for a person and what just happened, with a way
// back to the exact terminal. It reads the observation state the app already holds (one subscription, the shared clock) and adds no
// reading, polling or watcher of its own. It never answers a question, never sends keys and never resumes a session by itself:
// selecting or opening anything only changes what is shown. Original question and agent texts are rendered as plain text.

const short = (t: string, n = 90) => (t.length > n ? `${t.slice(0, n - 1)}…` : t);
const base = (p: string) => p.split(/[\\/]/).filter(Boolean).slice(-1)[0] ?? p;
const clockTime = (ms: number) => new Date(ms).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });

// ---------------- what the screen remembers while the app is open (filters, selection, what is expanded) ----------------

type Sel = { k: "att"; id: string } | { k: "ses"; key: string; agent: string | null };
interface Ui { scope: Scope; focus: Focus | null; q: string; showAll: boolean; sort: SortKey; dir: 1 | -1; aSort: AttentionSort; sel: Sel | null; expanded: string[] }
const DEFAULT_UI: Ui = { scope: "all", focus: null, q: "", showAll: false, sort: "state", dir: 1, aSort: "confirmed-first", sel: null, expanded: [] };
const keep = new Map<string, Ui>();
const visits = new Map<string, number>();

// ---------------- small live leaves: only these re-render every second ----------------

function Wait({ a }: { a: Attention }) {
  const now = useNow();
  if (!hasDate(a)) return <span className="muted" title={t("La fuente no trae la fecha original de este pedido.")}>{t("fecha desconocida")}</span>;
  return <span title={t("Desde {date} (fecha del transcript: no se reinicia al abrir la app)", { date: new Date(a.eventAt).toLocaleString() })}>{waitText(now - a.eventAt)}</span>;
}
function Dur({ since }: { since: number | null }) {
  const now = useNow();
  return <>{since ? clock(now - since) : "—"}</>;
}
function Ago({ at }: { at: number | null }) {
  const now = useNow();
  return <>{at ? agoText(at, now) : "—"}</>;
}
function ServiceState({ observed, updatedAt }: { observed: ObservedState; updatedAt: number }) {
  const now = useNow();
  const silent = now - observed.beat.current;
  const stale = observed.status === "ready" && silent > 75_000; // the service sends a heartbeat every 30 s
  const [tone, text] = observed.status === "error" ? ["err", t("Servicio de observación con error")] : observed.status === "loading" ? ["warn", t("Conectando con el servicio…")] : stale ? ["warn", t("Sin señal del servicio hace {time}", { time: waitText(silent) })] : ["run", t("Servicio de observación activo")];
  return (
    <span className="mc-service" title={observed.error ?? t("Última señal del servicio: hace {n} s. Una sesión sin cambios no genera señal de datos.", { n: Math.round(silent / 1000) })}>
      <span className={`mc-dot mc-dot-${tone}`} aria-hidden /> {text}
      {observed.status === "ready" && <span className="muted">{` · ${t("cambios {ago}", { ago: agoText(updatedAt, now) })}`}</span>}
    </span>
  );
}

// ---------------- terminal ----------------

function TerminalButton({ s, api, compact }: { s: ObservedSession; api: ContinueApi | null; compact?: boolean }) {
  return <TerminalControl s={s} api={api} variant={compact ? "mc-compact" : "mc"} />;
}

function CopyButton({ text, label }: { text: string; label: string }) {
  const [done, setDone] = useState(false);
  useEffect(() => { if (!done) return; const t = setTimeout(() => setDone(false), 1500); return () => clearTimeout(t); }, [done]);
  return <button className="mc-btn" disabled={!text} onClick={(e) => { e.stopPropagation(); void navigator.clipboard.writeText(text).then(() => setDone(true)); }}>{done ? t("Copiado ✓") : label}</button>;
}

// ---------------- pieces ----------------

function ConfBadge({ a }: { a: Attention }) {
  const inferred = a.confidence !== "confirmed";
  return <span className={`obs-att ${inferred ? "obs-att-inferred" : "obs-att-confirmed"}`} title={`${CONFIDENCE_LABEL[a.confidence]}. ${a.source}`}>{attentionLabel(a)}</span>;
}

const agentName = (a: ObservedAgent | undefined, s: ObservedSession) => (!a || a.kind === "main" ? t("{title} (principal)", { title: s.title || t("sesión") }) : a.description || a.agentType.value || t("agente"));

// What the person does with a decision lives in the Decision Center (personal state, apart from what Claude is waiting for). Mission
// Control only reflects it next to each request and links to it; the request stays pending here whatever is organised there.
const DecisionLink = createContext<{ root: string; byId: Map<string, PersonalRecord>; open: (id: string) => void } | null>(null);

function PersonalChips({ a }: { a: Attention }) {
  const c = useContext(DecisionLink);
  const rec = c?.byId.get(decisionId(c.root, a));
  if (!c || !rec) return null;
  const snoozed = !!rec.snooze && !rec.snooze.fired && (rec.snooze.until === null || rec.snooze.until > Date.now());
  const chips = [
    rec.priority !== "normal" && t("Prioridad {priority}", { priority: PRIORITY_LABEL[rec.priority].toLowerCase() }),
    rec.investigating && t("Investigando"),
    snoozed && (rec.snooze!.until === null ? t("Pospuesta sin fecha") : t("Pospuesta hasta {time}", { time: clockTime(rec.snooze!.until) })),
    !!rec.draft?.text.trim() && t("Borrador disponible"),
    rec.archived && t("Archivada en tu lista"),
  ].filter(Boolean) as string[];
  return <>{chips.map((chip) => <span key={chip} className="dc-chip" title={t("Tu estado personal (Decision Center). Claude sigue esperando igual.")}>{chip}</span>)}</>;
}

function OpenDecision({ a }: { a: Attention }) {
  const c = useContext(DecisionLink);
  if (!c || (a.kind !== "structured-question" && a.kind !== "possible-question")) return null;
  return <button className="mc-btn" onClick={() => c.open(decisionId(c.root, a))} title={t("Abre esta misma pregunta en el Decision Center, sin duplicarla.")}>{t("Abrir en Decision Center")}</button>;
}

const AttentionRow = memo(function AttentionRow({ it, expanded, selected, api, onToggle, onSelect, onClose }: { it: HeldItem; expanded: boolean; selected: boolean; api: ContinueApi | null; onToggle: (id: string) => void; onSelect: (sel: Sel) => void; onClose: (id: string) => void }) {
  useLang();
  const { a, s } = it;
  const closed = !isPending(a);
  const first = a.questions[0]?.text || a.excerpt.split(/\n\s*\n/).map((p) => p.trim()).filter(Boolean).at(-1) || "";
  const more = a.questions.length > 1 ? ` ${t("(+{n} preguntas)", { n: a.questions.length - 1 })}` : "";
  return (
    <li className={`mc-att${closed ? " mc-att-closed" : ""}${selected ? " obs-selected" : ""}`}>
      <div className="mc-att-main" role="button" tabIndex={0} aria-expanded={expanded} onClick={() => onToggle(a.id)} onKeyDown={(e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); onToggle(a.id); } }}>
        <span className="mc-chev" aria-hidden>{expanded ? "▾" : "▸"}</span>
        <span className="mc-att-badge">{closed ? <span className="obs-att obs-att-closed">{it.gone ? t("Ya no se observa") : STATUS_LABEL[a.status]}</span> : <ConfBadge a={a} />}</span>
        <span className="mc-att-q" title={first}>{short(first.replace(/\s+/g, " "), 140)}{more}</span>
        <span className="mc-att-wait">{closed ? <span className="muted">{a.closedAt ? t("cerrada {time}", { time: clockTime(a.closedAt) }) : ""}</span> : <Wait a={a} />}</span>
        <span className="mc-att-actions" onClick={(e) => e.stopPropagation()}>
          <TerminalButton s={s} api={api} compact />
          <button className="mc-btn" onClick={() => onSelect({ k: "att", id: a.id })}>{t("Detalle")}</button>
          <OpenDecision a={a} />
          {closed && expanded && <button className="mc-btn" onClick={() => onClose(a.id)} title={t("Quitar de la lista")}>{t("Cerrar")}</button>}
        </span>
      </div>
      <div className="mc-att-meta">
        <span title={s.worktreePath.value ?? ""}>{wsText(wsLabel(s))}</span>
        {s.branch.value && <span className="mono">{s.branch.value}</span>}
        <span title={t("Agente que hizo el pedido")}>{short(agentName(it.agent, s), 50)}</span>
        {it.options > 0 && <span>{it.options === 1 ? t("1 alternativa") : t("{n} alternativas", { n: it.options })}</span>}
        <span className={a.confidence === "confirmed" ? "" : "muted"}>{CONFIDENCE_LABEL[a.confidence]}</span>
        <PersonalChips a={a} />
        {a.processEnded && <span className="mc-warn" title={t("El proceso de Claude de esta sesión terminó: no se puede responder donde se preguntó.")}>{t("proceso terminado")}</span>}
      </div>
      {expanded && <AttentionBody it={it} api={api} onSelect={onSelect} />}
    </li>
  );
});

function AttentionBody({ it, api, onSelect }: { it: HeldItem; api: ContinueApi | null; onSelect: (sel: Sel) => void }) {
  const { a, s } = it;
  const closed = !isPending(a);
  return (
    <div className="mc-att-body">
      {closed && <p className={it.gone ? "mc-warn" : "muted"}>{it.gone ? t("Esta sesión ya no está en observación; se conserva lo último que se vio.") : t("{status}. Se conserva acá mientras la tenés abierta.", { status: `${STATUS_LABEL[a.status]}${a.closedAt ? ` · ${new Date(a.closedAt).toLocaleTimeString()}` : ""}` })}</p>}
      {a.questions.length > 0 ? a.questions.map((q, i) => (
        <div key={i} className="obs-q">
          <div className="obs-q-text">{q.header ? <span className="muted small">{q.header} · </span> : null}{q.text}</div>
          {q.options.length > 0 && (
            <ol className="obs-opts">{q.options.map((o, j) => <li key={j}><strong>{o.label}</strong>{o.description ? <span className="muted"> — {o.description}</span> : null}</li>)}</ol>
          )}
          {q.multiSelect && <span className="muted small">{t("Admite selección múltiple.")}</span>}
        </div>
      )) : (
        <>
          <pre className="obs-quote">{a.excerpt}</pre>
          {a.alternatives.length > 0 && <ol className="obs-opts">{a.alternatives.map((x, j) => <li key={j}>{x}</li>)}</ol>}
        </>
      )}
      <dl className="obs-dl mc-dl">
        <dt>{t("Procedencia")}</dt><dd>{a.source}</dd>
        <dt>{t("Confianza")}</dt><dd>{CONFIDENCE_LABEL[a.confidence]}{a.confidence !== "confirmed" && <span className="obs-tag">{t("inferido")}</span>}</dd>
        <dt>{t("Fecha")}</dt><dd>{hasDate(a) ? new Date(a.eventAt).toLocaleString() : <span className="muted">{t("desconocida")}</span>}</dd>
      </dl>
      <div className="mc-att-actions2">
        <TerminalButton s={s} api={api} />
        <button className="mc-btn" onClick={() => onSelect({ k: "ses", key: s.key, agent: null })}>{t("Ver sesión")}</button>
        {it.agent && it.agent.kind === "subagent" && <button className="mc-btn" onClick={() => onSelect({ k: "ses", key: s.key, agent: it.agent!.id })}>{t("Ver agente")}</button>}
        <CopyButton text={copyQuestion(a)} label={t("Copiar pregunta")} />
        <CopyButton text={copyAlternatives(a)} label={t("Copiar alternativas")} />
      </div>
    </div>
  );
}

// ---------------- table of work in progress ----------------

const COLS: { key: SortKey | null; label: string; cls: string }[] = [
  { key: "state", label: "Estado", cls: "c-state" }, { key: "agent", label: "Agente", cls: "c-agent" }, { key: "workspace", label: "Workspace", cls: "c-ws" },
  { key: null, label: "Actividad actual", cls: "c-act" }, { key: "duration", label: "Duración", cls: "c-dur" }, { key: "last", label: "Últ. actividad", cls: "c-last" }, { key: null, label: "Subag.", cls: "c-subs" }, { key: null, label: "", cls: "c-acts" },
];

const WorkRow = memo(function WorkRow({ s, selected, api, onSelect }: { s: ObservedSession; selected: boolean; api: ContinueApi | null; onSelect: (sel: Sel) => void }) {
  useLang();
  const main = mainAgent(s);
  const subs = subagents(s);
  const running = subs.filter((a) => a.state === "running").length;
  const failed = s.agents.filter((a) => a.state === "failed").length;
  const pend = s.attention.filter(isPending);
  const act = main?.activity && main.activity.kind !== "idle" ? main.activity.label : main?.lastAction || main?.activity?.label || "";
  return (
    <tr className={`mc-row${selected ? " obs-selected" : ""}`} onClick={() => onSelect({ k: "ses", key: s.key, agent: null })} tabIndex={0} aria-selected={selected} onKeyDown={(e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); onSelect({ k: "ses", key: s.key, agent: null }); } }}>
      <td className="c-state">
        <span className={`mc-dot mc-dot-${TONE[s.state]}`} aria-hidden /> <span className={`obs-state obs-state-${TONE[s.state]}`} title={s.stateReason}>{STATE_LABEL[s.state]}</span>
        {pend.length > 0 && <span className={`obs-att ${pend.some((a) => a.confidence === "confirmed") ? "obs-att-confirmed" : "obs-att-inferred"}`} title={t("Esperando a una persona: es independiente del estado de ejecución")}>{pend.length > 1 ? t("{n} pedidos", { n: pend.length }) : pend[0].confidence === "confirmed" ? t("Decisión") : t("Posible")}</span>}
        {failed > 0 && <span className="mc-errtag" title={failed === 1 ? t("1 agente con error en esta sesión") : t("{n} agentes con error en esta sesión", { n: failed })}>⚠ {failed}</span>}
      </td>
      <td className="c-agent" title={s.title}>{short(s.title || s.id.slice(0, 8), 60)}</td>
      <td className="c-ws" title={s.worktreePath.value ?? ""}>{wsText(wsLabel(s))}{s.branch.value && <span className="mono muted"> {short(s.branch.value, 28)}</span>}</td>
      <td className="c-act" title={act}>{act ? short(act, 70) : <span className="muted">—</span>}</td>
      <td className="c-dur"><Dur since={s.startedAt} /></td>
      <td className="c-last"><Ago at={s.lastActivityMs || null} /></td>
      <td className="c-subs" title={t("{running} de {total} subagentes ejecutando", { running, total: subs.length })}>{subs.length ? <><strong>{running}</strong>/{subs.length}</> : <span className="muted">—</span>}</td>
      <td className="c-acts" onClick={(e) => e.stopPropagation()}><TerminalButton s={s} api={api} compact /></td>
    </tr>
  );
});

// ---------------- recent activity ----------------

const FeedList = memo(function FeedList({ feed, seenAt, onPick }: { feed: MissionFeed; seenAt: number; onPick: (e: FeedEvent) => void }) {
  useLang();
  return (
    <ul className="plain mc-feed">
      {feed.events.slice(0, 60).map((e) => (
        <li key={e.id + e.at} className={`mc-ev mc-ev-${e.tone}${e.at > seenAt ? " mc-ev-new" : ""}`}>
          <span className="mc-ev-time mono">{clockTime(e.at)}</span>
          <button className="live-link mc-ev-text" onClick={() => onPick(e)} title={e.subjects.join(" · ")}>{e.text}</button>
        </li>
      ))}
    </ul>
  );
});

// ---------------- side panel ----------------

function Panel({ root, sel, sessions, api, onClose, onSelect }: { root: string; sel: Sel; sessions: ObservedSession[]; api: ContinueApi | null; onClose: () => void; onSelect: (s: Sel) => void }) {
  const att = sel.k === "att" ? sessions.flatMap((s) => s.attention.map((a) => ({ a, s }))).find((x) => x.a.id === sel.id) : undefined;
  const sessionKey = sel.k === "ses" ? sel.key : att?.s.key;
  const s = sessions.find((x) => x.key === sessionKey);
  const agent = s && (sel.k === "ses" ? s.agents.find((a) => a.id === (sel.agent ?? s.id)) ?? mainAgent(s) : s.agents.find((a) => a.id === att?.a.agentId) ?? mainAgent(s));
  const [detail, setDetail] = useState<ObservedAgentDetail | null>(null);
  useEffect(() => {
    setDetail(null);
    if (!s || !agent) return;
    let alive = true;
    const t = setTimeout(() => void window.mate.observeDetail(root, s.key, agent.id).then((r) => alive && setDetail(r.ok ? r.detail : null)), 150);
    return () => { alive = false; clearTimeout(t); };
  }, [root, s?.key, agent?.id, agent?.lastActivityMs]); // eslint-disable-line react-hooks/exhaustive-deps
  if (!s || !agent) {
    return (
      <aside className="obs-panel mc-panel">
        <div className="obs-panel-head"><span className="muted">{t("Ya no se observa lo que tenías seleccionado.")}</span><button className="mc-x" onClick={onClose} aria-label={t("Cerrar detalle")}><Icon icon={X} size={ICON_SIZE.action} /></button></div>
      </aside>
    );
  }
  const item = att ? itemOf(att.a, att.s) : null;
  return (
    <aside className="obs-panel mc-panel" aria-label={t("Detalle")}>
      <div className="obs-panel-head">
        <div>
          <div className="muted small">{att ? t("Pedido de intervención") : agent.kind === "main" ? t("Sesión") : t("Agente")}</div>
          <h2 className="obs-panel-title">{att ? short(att.a.questions[0]?.text || att.a.excerpt.split("\n").filter(Boolean).at(-1) || t("Pedido"), 160) : short(agent.kind === "main" ? s.title : agent.description || agent.agentType.value || agent.id, 120)}</h2>
        </div>
        <button className="mc-x" onClick={onClose} aria-label={t("Cerrar detalle")}><Icon icon={X} size={ICON_SIZE.action} /></button>
      </div>
      {item && <div className="mc-panel-att"><AttentionBody it={item} api={api} onSelect={onSelect} /></div>}
      <section className="obs-sec">
        <h3>{t("Ejecución")}</h3>
        <dl className="obs-dl">
          <dt>{t("Estado")}</dt><dd><span className={`obs-state obs-state-${TONE[agent.rollup]}`}>{STATE_LABEL[agent.rollup]}</span> <span className="muted small">{agent.stateReason}</span></dd>
          <dt>{t("Sesión")}</dt><dd>{s.title} <span className="muted mono small">{s.id.slice(0, 8)}</span></dd>
          <dt>Workspace</dt><dd title={s.worktreePath.value ?? ""}>{wsText(wsLabel(s))}{s.worktreeId.provenance !== "observed" && <span className="obs-tag">{s.worktreeId.provenance === "inferred" ? t("inferido") : t("desconocido")}</span>}</dd>
          <dt>{t("Rama")}</dt><dd className="mono">{s.branch.value ?? <span className="muted">—</span>}</dd>
          <dt>{t("Proceso")}</dt><dd>{s.process.presence === "alive" ? (s.process.verified ? t("Vivo (verificado)") : t("Vivo")) : s.process.presence === "ended" ? t("Terminó (verificado)") : <span className="muted">{t("sin registro")}</span>}</dd>
          <dt>{t("Fuente")}</dt><dd>{s.source.availability === "available" ? t("disponible") : <span className="mc-warn">{s.source.availability === "missing" ? t("transcript no encontrado") : t("transcript ilegible")}</span>}{s.source.history === "partial" && <span className="muted">{` · ${t("transcript largo: lectura parcial")}`}</span>}</dd>
          <dt>{t("Acción")}</dt><dd>{agent.lastAction || <span className="muted">—</span>}</dd>
          {agent.lastError.value && <><dt>{t("Error")}</dt><dd className="error">{agent.lastError.value}</dd></>}
        </dl>
        <div className="mc-att-actions2"><TerminalButton s={s} api={api} /></div>
      </section>
      {!att && s.attention.length > 0 && (
        <section className="obs-sec">
          <h3>{t("Intervención ({n} pendientes)", { n: s.attention.filter(isPending).length })}</h3>
          <ul className="plain">{s.attention.map((a) => <li key={a.id}><button className="live-link" onClick={() => onSelect({ k: "att", id: a.id })}>{short(a.questions[0]?.text || a.excerpt.replace(/\s+/g, " "), 70)}</button> <span className="muted small">{isPending(a) ? attentionLabel(a) : STATUS_LABEL[a.status]}</span></li>)}</ul>
        </section>
      )}
      {s.agents.length > 1 && (
        <section className="obs-sec">
          <h3>{t("Agentes ({n})", { n: s.agents.length })}</h3>
          <ul className="plain obs-kids">{s.agents.map((a) => <li key={a.id}><button className={`live-link${a.id === agent.id ? " mc-cur" : ""}`} onClick={() => onSelect({ k: "ses", key: s.key, agent: a.id })}>{short(a.kind === "main" ? t("Sesión principal") : a.description || a.agentType.value || a.id, 46)}</button> <span className={`obs-state obs-state-${TONE[a.rollup]}`}>{STATE_LABEL[a.rollup]}</span></li>)}</ul>
        </section>
      )}
      {detail && detail.recent.length > 0 && (
        <section className="obs-sec">
          <h3>{t("Últimas acciones")}</h3>
          <ul className="plain">{[...detail.recent].reverse().slice(0, 8).map((r, i) => <li key={i}><span className="muted mono small">{r.time ? new Date(r.time).toLocaleTimeString() : ""}</span> {r.label}</li>)}</ul>
        </section>
      )}
    </aside>
  );
}

// ---------------- indicators ----------------

function Indicators({ c, focus, onFocus, onWorking }: { c: Counters; focus: Focus | null; onFocus: (f: Focus | null) => void; onWorking: () => void }) {
  const list: { id: Focus; label: string; n: number; sub: string; tone: string; hint: string }[] = [
    { id: "active", label: t("Sesiones activas"), n: c.activeSessions, sub: t("de {n}", { n: c.sessions }), tone: "run", hint: t("Sesiones que escribieron hace poco (estado Ejecutando).") },
    { id: "working", label: t("Agentes trabajando"), n: c.workingAgents, sub: c.sessionsWorking === 1 ? t("en 1 sesión") : t("en {n} sesiones", { n: c.sessionsWorking }), tone: "run", hint: t("Agentes (hilo principal o subagentes) en ejecución. Cuenta agentes, no sesiones.") },
    { id: "confirmed", label: t("Decisiones confirmadas"), n: c.confirmed, sub: c.sessionsConfirmed === 1 ? t("en 1 sesión") : t("en {n} sesiones", { n: c.sessionsConfirmed }), tone: "att", hint: t("Preguntas estructuradas (AskUserQuestion) sin respuesta. Una sesión con tres preguntas son tres pedidos y una sesión.") },
    { id: "possible", label: t("Posibles preguntas"), n: c.possible, sub: c.sessionsPossible === 1 ? t("en 1 sesión") : t("en {n} sesiones", { n: c.sessionsPossible }), tone: "att-inf", hint: t("Cierres de turno que parecen pedir una decisión. Se infieren del texto: pueden ser falsos.") },
    { id: "errors", label: t("Con errores"), n: c.errorAgents, sub: c.errorSessions === 1 ? t("1 sesión") : t("{n} sesiones", { n: c.errorSessions }), tone: "err", hint: t("Agentes cuyo transcript terminó con error.") },
    { id: "inactive", label: t("Sin actividad"), n: c.inactiveSessions, sub: t("sesiones"), tone: "warn", hint: t("Sesiones sin escribir hace un rato. No demuestra que estén bloqueadas ni terminadas.") },
    { id: "finished", label: t("Terminaron (1 h)"), n: c.finishedAgents, sub: t("subagentes"), tone: "ok", hint: t("Subagentes cuyo final se observó en el transcript durante la última hora.") },
  ];
  return (
    <div className="mc-inds" role="group" aria-label={t("Indicadores (no son excluyentes: una sesión puede estar activa y esperar una decisión)")}>
      {list.map((i) => (
        <button key={i.id} className={`mc-ind mc-ind-${i.tone}${focus === i.id ? " on" : ""}${i.n === 0 ? " zero" : ""}`} aria-pressed={focus === i.id} title={`${i.hint} ${i.id === "working" && i.n > 0 ? t("Clic para ver cuáles.") : t("Clic para filtrar.")}`} onClick={() => (i.id === "working" && i.n > 0 ? onWorking() : onFocus(focus === i.id ? null : i.id))}>
          <strong>{i.n}</strong>
          <span className="mc-ind-l">{i.label}<span className="muted"> · {i.sub}</span></span>
        </button>
      ))}
    </div>
  );
}

// ---------------- the page ----------------

let lastNav = 0;
export function MissionControlView({ observed, root, feed, onGoLive, nav, onNavigate }: { onNavigate?: (t: NavTarget) => void; /** A request to show something (from a notification). Applied once per `n`. */ nav?: { n: number; target: NavTarget | null }; observed: ObservedState; root: string; feed: MissionFeed; onGoLive: () => void }) {
  useLang();
  const api = useContext(ContinueContext);
  const dstate = useDecisionState(root);
  const link = useMemo(() => ({ root, byId: new Map(dstate.records.map((r) => [r.id, r])), open: (id: string) => onNavigate?.({ section: "decisions", decision: id }) }), [root, dstate.records, onNavigate]);
  const [ui, setUi] = useState<Ui>(() => keep.get(root) ?? DEFAULT_UI);
  const patch = useCallback((p: Partial<Ui>) => setUi((u) => ({ ...u, ...p })), []);
  useEffect(() => { keep.set(root, ui); }, [root, ui]);
  useEffect(() => {
    if (!nav || nav.n <= lastNav) return; // module-level: a view that mounts BECAUSE of the request applies it; one that mounts later does not replay it
    lastNav = nav.n;
    const t = nav.target;
    if (!t || t.section !== "mission") return;
    patch({ scope: "all", focus: null, q: "", sel: "attention" in t ? { k: "att", id: t.attention } : { k: "ses", key: t.session, agent: null } });
  }, [nav?.n]); // eslint-disable-line react-hooks/exhaustive-deps
  const [showWorking, setShowWorking] = useState(false);
  const seenRef = useRef<number>(visits.get(root) ?? 0);
  const [seenAt, setSeenAt] = useState(seenRef.current);
  useEffect(() => () => { visits.set(root, Date.now()); }, [root]);

  const all = useMemo(() => (observed.root === root ? observed.sessions : []), [observed.root, observed.sessions, root]);
  const latestSession = useMemo(() => [...all].sort((a, b) => b.lastActivityMs - a.lastActivityMs)[0], [all]);
  const updatedAt = useMemo(() => Date.now(), [all]); // the array is rebuilt only when something changed: this is the last effective update
  const wsOptions = useMemo(() => {
    const m = new Map<string, { label: string; n: number }>();
    for (const s of all) { const e = m.get(wsId(s)); m.set(wsId(s), { label: wsLabel(s), n: (e?.n ?? 0) + 1 }); }
    return [...m.entries()].sort((a, b) => a[1].label.localeCompare(b[1].label));
  }, [all]);
  const scopeOk = ui.scope === "all" || wsOptions.some(([id]) => id === ui.scope);
  const scope = scopeOk ? ui.scope : "all";
  const scoped = useMemo(() => inScope(all, scope), [all, scope]);
  const now = useMemo(() => Date.now(), [scoped]);
  const counters = useMemo(() => countersOf(scoped, now), [scoped, now]);

  // attention: pending requests, plus the ones the person has open even when they just got resolved (they must not vanish while read)
  const lastItems = useRef(new Map<string, HeldItem>());
  const openIds = useMemo(() => new Set([...ui.expanded, ...(ui.sel?.k === "att" ? [ui.sel.id] : [])]), [ui.expanded, ui.sel]);
  const { items, held } = useMemo(() => {
    let pending: HeldItem[] = attentionItems(scoped, ui.aSort);
    if (ui.focus === "confirmed") pending = pending.filter((x) => x.a.confidence === "confirmed");
    if (ui.focus === "possible") pending = pending.filter((x) => x.a.confidence !== "confirmed");
    return holdOpen(pending, scoped, openIds, lastItems.current, ui.aSort);
  }, [scoped, ui.aSort, ui.focus, openIds]);
  const { confirmed, possible } = useMemo(() => partition(items), [items]);

  const rows = useMemo(() => tableRows(scoped, { q: ui.q, focus: ui.focus, showAll: ui.showAll, sort: ui.sort, dir: ui.dir }, now), [scoped, ui.q, ui.focus, ui.showAll, ui.sort, ui.dir, now]);

  const toggle = useCallback((id: string) => setUi((u) => ({ ...u, expanded: u.expanded.includes(id) ? u.expanded.filter((x) => x !== id) : [...u.expanded, id] })), []);
  const close = useCallback((id: string) => setUi((u) => ({ ...u, expanded: u.expanded.filter((x) => x !== id), sel: u.sel?.k === "att" && u.sel.id === id ? null : u.sel })), []);
  const select = useCallback((sel: Sel) => { setUi((u) => ({ ...u, sel })); }, []);
  const pickEvent = useCallback((e: FeedEvent) => {
    if (e.attentionId) return select({ k: "att", id: e.attentionId });
    if (e.sessionKey) select({ k: "ses", key: e.sessionKey, agent: null });
  }, [select]);

  const sortBy = (k: SortKey | null) => { if (k) patch(ui.sort === k ? { dir: ui.dir === 1 ? -1 : 1 } : { sort: k, dir: 1 }); };
  const newCount = feed.events.filter((e) => e.at > seenAt).length;
  const filtering = ui.focus !== null || ui.q.trim() !== "";

  if (observed.status === "loading" || (observed.status === "ready" && observed.root !== root)) return <p className="muted pad-page">{t("Buscando sesiones en curso…")}</p>;
  if (observed.status === "error") return <p className="error pad-page">{observed.error}</p>;

  const sel = ui.sel;
  return (
    <DecisionLink.Provider value={link}><div className="mc-scroll"><div className="mc-page">
      <header className="mc-head">
        <h1>Mission Control</h1>
        <span className="mc-project" title={root}>{base(root)}</span>
        <AppSelect size="compact" value={scope} onChange={(v) => patch({ scope: v })} aria-label="Workspace">
          <option value="all">{t("Todos los worktrees ({n})", { n: all.length })}</option>
          {wsOptions.map(([id, o]) => <option key={id} value={id}>{wsText(o.label)} ({o.n})</option>)}
        </AppSelect>
        {!scopeOk && <span className="mc-warn small">{t("El workspace elegido ya no tiene sesiones: se muestran todos.")}</span>}
        <span className="mc-grow" />
        <ServiceState observed={observed} updatedAt={updatedAt} />
        <button className="mc-btn" onClick={onGoLive} title={t("Árbol detallado de sesiones, agentes y subagentes")}>Live Tasks →</button>
      </header>

      {latestSession && <div className="auto-row"><span className="muted small">{t("Última sesión: {title}", { title: latestSession.title })}</span><AuditActions root={root} id={latestSession.id} /></div>}

      <Indicators c={counters} focus={ui.focus} onFocus={(f) => patch({ focus: f })} onWorking={() => setShowWorking(true)} />

      <div className={`mc-grid${sel ? " has-panel" : ""}`}>
        <div className="mc-main">
          {(items.length > 0 || ui.focus === "confirmed" || ui.focus === "possible") ? (
            <section className="mc-sec mc-attn" aria-label={t("Centro de atención")}>
              <div className="mc-sec-head">
                <h2>{t("Centro de atención")}</h2>
                <span className="muted">{counters.confirmed === 1 ? t("1 decisión") : t("{n} decisiones", { n: counters.confirmed })} · {counters.possible === 1 ? t("1 posible") : t("{n} posibles", { n: counters.possible })} · {counters.sessionsNeeding === 1 ? t("1 sesión") : t("{n} sesiones", { n: counters.sessionsNeeding })}</span>
                <span className="mc-grow" />
                <label className="mc-sortsel muted small">{t("Ordenar")} <AppSelect size="compact" value={ui.aSort} onChange={(v) => patch({ aSort: v as AttentionSort })} aria-label={t("Orden")}><option value="confirmed-first">{t("Confirmadas primero")}</option><option value="wait">{t("Mayor espera")}</option></AppSelect></label>
              </div>
              {items.length === 0 && <p className="muted mc-none">{t("Ningún pedido coincide con el filtro.")}</p>}
              <div className="mc-scrollbox">
              {confirmed.length > 0 && <h3 className="mc-sub">{t("Decisiones confirmadas")} <span className="muted">{t("· evidencia directa del transcript")}</span></h3>}
              <ul className="plain mc-list">{confirmed.map((it) => <AttentionRow key={it.a.id} it={it} expanded={ui.expanded.includes(it.a.id)} selected={sel?.k === "att" && sel.id === it.a.id} api={api} onToggle={toggle} onSelect={select} onClose={close} />)}</ul>
              {possible.length > 0 && <h3 className="mc-sub">{t("Posibles preguntas")} <span className="muted">{t("· inferidas del texto, pueden ser falsas")}</span></h3>}
              <ul className="plain mc-list">{possible.map((it) => <AttentionRow key={it.a.id} it={it} expanded={ui.expanded.includes(it.a.id)} selected={sel?.k === "att" && sel.id === it.a.id} api={api} onToggle={toggle} onSelect={select} onClose={close} />)}</ul>
              </div>
              {held > 0 && <p className="muted small mc-held">{t("Se conservan {n} pedidos recién cerrados que tenés abiertos.", { n: held })}</p>}
            </section>
          ) : (
            <div className="mc-quiet" role="status">{all.length === 0 ? t("Sin pedidos pendientes.") : t("Nada espera una decisión tuya ahora.")} <span className="muted">{t("Solo se detecta lo que el transcript muestra: un permiso pendiente no deja rastro y no se ve acá.")}</span></div>
          )}

          <section className="mc-sec" aria-label={t("Trabajo en ejecución")}>
            <div className="mc-sec-head">
              <h2>{t("Trabajo en ejecución")}</h2>
              <span className="muted">{!ui.focus && !ui.showAll ? (rows.length === 1 ? t("1 sesión en curso") : t("{n} sesiones en curso", { n: rows.length })) : rows.length === 1 ? t("1 sesión") : t("{n} sesiones", { n: rows.length })}</span>
              <span className="mc-grow" />
              <AppSearchInput value={ui.q} onChange={(v) => patch({ q: v })} onClear={() => patch({ q: "" })} placeholder={t("Buscar sesión, rama, agente…")} aria-label={t("Buscar")} />
              <label className="mc-check"><input type="checkbox" checked={ui.showAll} onChange={(e) => patch({ showAll: e.target.checked })} disabled={ui.focus !== null} /> {t("Todas")}</label>
              {filtering && <button className="mc-btn" onClick={() => patch({ focus: null, q: "" })}>{t("Quitar filtros")}</button>}
            </div>
            {rows.length === 0 ? (
              <p className="muted mc-none">{all.length === 0 ? t("No hay sesiones de Claude en observación en este alcance. Aparecen cuando una sesión escribe su transcript.") : filtering ? t("Ninguna sesión coincide con los filtros.") : t("No hay sesiones ejecutando ni esperando. Marcá “Todas” para ver las que terminaron o están sin actividad.")}</p>
            ) : (
              <div className="mc-tablewrap">
                <table className="mc-table">
                  <thead><tr>{COLS.map((c) => <th key={c.cls} className={c.cls} aria-sort={c.key && ui.sort === c.key ? (ui.dir === 1 ? "ascending" : "descending") : undefined}>{c.key ? <button onClick={() => sortBy(c.key)}>{t(c.label)}{ui.sort === c.key ? (ui.dir === 1 ? " ▲" : " ▼") : ""}</button> : c.label && t(c.label)}</th>)}</tr></thead>
                  <tbody>{rows.map((s) => <WorkRow key={s.key} s={s} selected={(sel?.k === "ses" && sel.key === s.key) || (sel?.k === "att" && items.some((x) => x.a.id === sel.id && x.s.key === s.key))} api={api} onSelect={select} />)}</tbody>
                </table>
              </div>
            )}
          </section>
        </div>

        <aside className="mc-rail">
          <section className="mc-sec mc-activity" aria-label={t("Actividad reciente")}>
            <div className="mc-sec-head">
              <h2>{t("Actividad reciente")}</h2>
              {newCount > 0 && <span className="mc-new" title={t("Eventos desde la última vez que viste esta pantalla")}>{newCount === 1 ? t("1 nuevos") : t("{n} nuevos", { n: newCount })}</span>}
              <span className="mc-grow" />
              {newCount > 0 && <button className="mc-btn" onClick={() => { const t = Date.now(); seenRef.current = t; setSeenAt(t); }}>{t("Marcar vistos")}</button>}
            </div>
            <p className="muted small mc-since">{t("Solo lo ocurrido desde las {time}, cuando se empezó a observar. No es un historial.", { time: clockTime(feed.since) })}</p>
            {feed.events.length === 0 ? <p className="muted mc-none">{t("Todavía no hubo cambios.")}</p> : <FeedList feed={feed} seenAt={seenAt} onPick={pickEvent} />}
          </section>
          {sel && <Panel root={root} sel={sel} sessions={all} api={api} onClose={() => patch({ sel: null })} onSelect={select} />}
        </aside>
      </div>
      {showWorking && (
        <Dialog title={t("Agentes trabajando")} onClose={() => setShowWorking(false)}>
          <ul className="mc-working-list">
            {scoped.flatMap((sx) => sx.agents.filter((a) => a.state === "running").map((a) => ({ sx, a }))).map(({ sx, a }) => (
              <li key={`${sx.key}|${a.id}`}>
                <button className="live-link" onClick={() => { select({ k: "ses", key: sx.key, agent: a.id }); setShowWorking(false); }}>
                  {a.kind === "main" ? short(sx.title, 90) : short(a.description || a.agentType.value || a.id, 90)}
                </button>
                <span className="small">{a.kind === "main" ? t("Hilo principal") : `${t("Subagente")}${a.agentType.value ? ` · ${a.agentType.value}` : ""}`}{a.kind === "main" ? "" : ` · ${t("de «{title}»", { title: short(sx.title, 50) })}`}</span>
                <span className="muted small">{wsText(wsLabel(sx))}{sx.branch.value ? ` · ${sx.branch.value}` : ""}{a.lastAction ? ` · ${short(a.lastAction, 90)}` : ""}</span>
              </li>
            ))}
          </ul>
        </Dialog>
      )}
    </div></div></DecisionLink.Provider>
  );
}
