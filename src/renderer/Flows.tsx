import { useContext, useEffect, useMemo, useState } from "react";
import { AuditActions } from "./AuditActions";
import { ContinueContext } from "./Continue";
import { HistoricalTerminalControl } from "./TerminalControl";
import { AgentGraph } from "./AgentGraph";
import type { DelegationReason, SessionSummary, SessionTrace, TraceEvent } from "../shared";
import { Payload } from "./JsonView";
import { useStatusInfo } from "./Status";
import { ReasonHelp } from "./ReasonHelp";
import { REASON_HINT, REASON_LABEL, agentTokens, fmtDuration, fmtTokens, outliers } from "./delegation";
import { t } from "../i18n/index.ts";

/** Keeps only the delegations to agents (optionally of one reason) and the turns that contain them. */
function agentsOnly(events: TraceEvent[], reason: DelegationReason | "all" = "all"): TraceEvent[] {
  const isAg = (e: TraceEvent) => e.kind === "agent" && (reason === "all" || e.agent?.reason === reason);
  const turns = new Set(events.filter(isAg).map((e) => e.turn));
  return events.filter((e) => (e.kind === "prompt" && turns.has(e.turn)) || isAg(e));
}

const POLL_MS = 5000;
const LIVE_WINDOW_MS = 2 * 60 * 1000;

const fmtTime = (iso: string) => (iso ? new Date(iso).toLocaleTimeString() : "—");
const fmtDate = (iso: string) => (iso ? new Date(iso).toLocaleString() : "—");
const isLive = (s: SessionSummary) => Date.now() - s.mtimeMs < LIVE_WINDOW_MS;

function EventRow({ ev, costly }: { ev: TraceEvent; costly: boolean }) {
  const [open, setOpen] = useState(false);
  if (ev.kind === "prompt" || ev.kind === "text") {
    return (
      <div className={`ev ev-${ev.kind}`}>
        <span className="ev-time mono muted">{fmtTime(ev.time)}</span>
        <span className="ev-who">{ev.kind === "prompt" ? t("Usuario") : "Claude"}</span>
        <div className="ev-body">{ev.summary}</div>
      </div>
    );
  }
  return (
    <div className={`ev ev-${ev.kind} ${ev.isError ? "ev-error" : ""}`}>
      <span className="ev-time mono muted">{fmtTime(ev.time)}</span>
      <button className="ev-head" onClick={() => setOpen(!open)}>
        <span className={`tool-badge ${ev.kind === "agent" ? "tool-agent" : ""}`}>{ev.kind === "agent" ? `⎇ ${ev.name}` : ev.name}</span>
        <span className="ev-summary mono">{ev.summary}</span>
        {ev.agent && (
          <span className={`tool-badge`} title={REASON_HINT[ev.agent.reason]}>
            {REASON_LABEL[ev.agent.reason]}
          </span>
        )}
        {ev.agent && (
          <span className={`muted nowrap ${costly ? "g-warn" : ""}`}>
            {ev.agent.toolCalls} tools · {fmtTokens(agentTokens(ev))} tok{costly ? " ▲" : ""}{ev.agent.finished ? "" : ` · ${t("en curso")}`}
          </span>
        )}
        <span className="muted nowrap">{fmtDuration(ev.durationMs)}</span>
        {ev.isError && <span className="err-flag">error</span>}
      </button>
      {open && <Payload text={ev.result ?? t("(sin resultado)")} className="ev-result mono" />}
    </div>
  );
}

function TraceView({ trace, root }: { trace: SessionTrace; root: string }) {
  const s = trace.summary;
  const [tab, setTab] = useState<"graph" | "timeline">("graph");
  const [reason, setReason] = useState<DelegationReason | "all">("all");
  const events = useMemo(() => agentsOnly(trace.events, reason), [trace, reason]);
  const costly = useMemo(() => outliers(trace.events.filter((e) => e.kind === "agent")), [trace]);
  const cost = useMemo(() => {
    const ags = trace.events.filter((e) => e.kind === "agent");
    const byReason = new Map<DelegationReason, { n: number; tok: number; ms: number }>();
    for (const e of ags) {
      const r = e.agent!.reason;
      const cur = byReason.get(r) ?? { n: 0, tok: 0, ms: 0 };
      byReason.set(r, { n: cur.n + 1, tok: cur.tok + agentTokens(e), ms: cur.ms + (e.durationMs ?? 0) });
    }
    return { tokens: ags.reduce((n, e) => n + agentTokens(e), 0), ms: ags.reduce((n, e) => n + (e.durationMs ?? 0), 0), byReason };
  }, [trace]);
  const turns = useMemo(() => {
    const m = new Map<number, TraceEvent[]>();
    for (const e of events) m.set(e.turn, [...(m.get(e.turn) ?? []), e]);
    return [...m.entries()];
  }, [events]);
  const byTool = useMemo(() => {
    const c = new Map<string, number>();
    for (const e of events) if (e.kind === "agent") c.set(e.name, (c.get(e.name) ?? 0) + 1);
    return [...c.entries()].sort((a, b) => b[1] - a[1]).slice(0, 8);
  }, [events]);
  const errors = events.filter((e) => e.isError).length;

  return (
    <div className="detail">
      <h1>{s.title}</h1>
      <p className="muted mono">
        {s.id} · {fmtDate(s.startedAt)} → {fmtTime(s.endedAt)}
        {isLive(s) && <span className="live"> ● {t("en vivo")}</span>}
      </p>
      <AuditActions root={root} id={s.id} />
      <div className="stats">
        <div><div className="label">{t("Turnos")}</div>{s.turns}</div>
        <div><div className="label">Tool calls</div>{s.toolCalls}</div>
        <div><div className="label">{t("Delegaciones")}</div>{s.delegations}</div>
        <div><div className="label">{t("Errores")}</div>{errors}</div>
        <div><div className="label">Tokens in / out</div>{fmtTokens(s.inputTokens)} / {fmtTokens(s.outputTokens)}</div>
        <div><div className="label">{t("Cache leída (total)")}</div>{fmtTokens(s.cacheReadTokens)}</div>
        <div><div className="label">{t("Tokens subagentes (con cache)")}</div>{fmtTokens(cost.tokens)}</div>
        <div><div className="label">{t("Tiempo acumulado de subagentes")}</div>{fmtDuration(cost.ms) || "—"}</div>
        <div><div className="label">{t("Modelos")}</div>{s.models.join(", ") || "—"}</div>
      </div>
      {byTool.length > 0 && (
        <div className="chips">
          {byTool.map(([n, c]) => (
            <span key={n} className="tool-badge">{n} ×{c}</span>
          ))}
        </div>
      )}
      <div className="chips">
        <button className={`tool-badge ${reason === "all" ? "tool-agent" : ""}`} onClick={() => setReason("all")}>{t("Todos los motivos")}</button>
        <ReasonHelp />
        {[...cost.byReason.entries()].map(([r, v]) => (
          <button key={r} className={`tool-badge ${reason === r ? "tool-agent" : ""}`} title={REASON_HINT[r]} onClick={() => setReason(r)}>
            {REASON_LABEL[r]} ×{v.n} · {fmtTokens(v.tok)} tok
          </button>
        ))}
      </div>
      <div className="tabs">
        <button className={tab === "graph" ? "active" : ""} onClick={() => setTab("graph")}>{t("Grafo")}</button>
        <button className={tab === "timeline" ? "active" : ""} onClick={() => setTab("timeline")}>Timeline</button>
      </div>
      {tab === "graph" && <AgentGraph events={events} costly={costly} />}
      {tab === "timeline" && turns.map(([turn, evs]) => (
        <section className="card" key={turn}>
          <div className="turn-head">{t("Turno {n}", { n: turn || "—" })}</div>
          {evs.map((e, i) => (
            <EventRow key={i} ev={e} costly={costly.has(e)} />
          ))}
        </section>
      ))}
    </div>
  );
}

function Skeleton({ list }: { list?: boolean }) {
  const rows = list ? 8 : 5;
  return (
    <div className={list ? "skel-list" : "detail"} aria-busy="true">
      {!list && <div className="skel skel-title" />}
      {!list && <div className="skel skel-line" style={{ width: "40%" }} />}
      {Array.from({ length: rows }).map((_, i) => (
        <div key={i} className={list ? "skel skel-item" : "skel skel-card"} />
      ))}
    </div>
  );
}

const LAST_KEY = "mateide.flows.last";
const lastSession = (root: string): string => {
  try {
    return JSON.parse(localStorage.getItem(LAST_KEY) ?? "{}")[root] ?? "";
  } catch {
    return "";
  }
};
const rememberSession = (root: string, id: string) => {
  try {
    localStorage.setItem(LAST_KEY, JSON.stringify({ ...JSON.parse(localStorage.getItem(LAST_KEY) ?? "{}"), [root]: id }));
  } catch {
    /* private mode */
  }
};

export function FlowsView({ root, branch, initialSession = "", onResume, inTerminal = [], onGoTerminal }: { root: string; branch?: string | null; initialSession?: string; onResume?: (command: string, title: string) => void; /** Sessions that have a terminal tab right now. */ inTerminal?: string[]; onGoTerminal?: (sessionId: string) => void }) {
  const continueApi = useContext(ContinueContext);
  const [all, setAll] = useState<SessionSummary[]>([]);
  const [every, setEvery] = useState(false);
  const sessions = useMemo(() => all.filter((x) => every || x.delegations > 0 || isLive(x)), [all, every]);
  const [selected, setSelected] = useState<string>(initialSession || lastSession(root));
  useEffect(() => { if (selected) rememberSession(root, selected); }, [root, selected]);
  const [trace, setTrace] = useState<SessionTrace | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loaded, setLoaded] = useState(false);

  useEffect(() => {
    let alive = true;
    const load = () =>
      void window.mate.listSessions(root).then((r) => {
        if (!alive) return;
        if (r.ok) {
          // A session that is running now is listed even before it delegates to any agent.
          setAll(r.sessions);
          setLoaded(true);
          setError(null);
        } else {
          setError(r.error);
        }
      });
    load();
    const t = setInterval(load, POLL_MS * 2);
    return () => {
      alive = false;
      clearInterval(t);
    };
  }, [root, branch]);

  useEffect(() => {
    setSelected((cur) => (cur && sessions.some((x) => x.id === cur) ? cur : sessions[0]?.id ?? ""));
  }, [sessions]);
  useEffect(() => {
    if (!selected) return;
    let alive = true;
    const load = () =>
      void window.mate.sessionTrace(root, selected).then((r) => {
        if (alive && r.ok) setTrace(r.trace);
      });
    load();
    const t = setInterval(load, POLL_MS);
    return () => {
      alive = false;
      clearInterval(t);
    };
  }, [root, selected]);

  useStatusInfo(error ? [] : [t("{n} sesiones", { n: sessions.length }), trace?.summary.id === selected && t("{n} turnos", { n: trace.summary.turns }), trace?.summary.id === selected && t("{n} delegaciones", { n: trace.summary.delegations })]);
  if (error) return <p className="error pad-page">{error}</p>;
  return (
    <div className="sdd">
      {!loaded ? <Skeleton list /> : null}
      <ul className="specs" hidden={!loaded}>
        <li><label className="live-notify"><input type="checkbox" checked={every} onChange={(e) => setEvery(e.target.checked)} /> {t("Incluir sesiones sin agentes")}</label></li>
        {sessions.length === 0 && <li className="muted">{t("Sin sesiones en curso ni con delegaciones a agentes.")}</li>}
        {sessions.map((s) => (
          <li key={s.id}>
            <button className={s.id === selected ? "active" : ""} onClick={() => setSelected(s.id)}>
              <span>{isLive(s) && <span className="live">● </span>}{s.title}{inTerminal.includes(s.id) && <span className="muted"> · {t("en terminal")}</span>}</span>
              <span className="muted mono">{fmtDate(s.startedAt)}</span>
              <span className="muted">{isLive(s) && <span className="live">{t("en curso")} · </span>}{t("{n} turnos", { n: s.turns })} · {s.delegations === 0 ? (isLive(s) ? t("esperando delegaciones") : t("sin delegaciones")) : t("{n} delegaciones", { n: s.delegations })}</span>
            </button>
          </li>
        ))}
      </ul>
      <main>
        {trace && trace.summary.id === selected ? (
          <>
            <div className="dialog-actions"><HistoricalTerminalControl h={trace.summary} root={root} api={continueApi} focusLabel={t("Ir a la terminal")} resumeLabel={t("Retomar en terminal")} /></div>
            <TraceView root={root} trace={trace} />
          </>
        ) : selected || !loaded ? (
          <Skeleton />
        ) : (
          <p className="muted">{t("Elegí una sesión.")}</p>
        )}
      </main>
    </div>
  );
}
