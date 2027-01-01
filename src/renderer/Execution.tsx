// "Ejecución": one /mate-start run as it happens. A snapshot first, then only the events that are new; every number
// comes from the main process, and what is not recorded says "Sin datos". Nothing here decides or simulates a state.
import { useCallback, useEffect, useRef, useState } from "react";
import { mergeEvents, type ExecEvent } from "../execution/model.ts";
import type { ControlResult, RunStatus, RunSummary, Snapshot, Unavailable } from "../execution/store.ts";
import { locale, t } from "../i18n/index.ts";
import { TraceGraph } from "./TraceGraph";

const POLL_MS = 2000;

/** Runs of the open project that are working, for the badge in the menu. */
export function useActiveRuns(root: string | null): number {
  const [count, setCount] = useState(0);
  useEffect(() => {
    setCount(0);
    if (!root) return;
    let on = true;
    const load = () => window.mate.executionList(root).then((l) => on && setCount(l.filter((r) => r.status === "running" || r.status === "pause_requested").length)).catch(() => {});
    void load();
    const timer = setInterval(load, 5000);
    return () => {
      on = false;
      clearInterval(timer);
    };
  }, [root]);
  return count;
}

const STATUS: Record<RunStatus, () => string> = {
  running: () => t("Ejecutando"), pause_requested: () => t("Pausa solicitada"), paused: () => t("En pausa"), paused_usage_limit: () => t("Pausada por límite del plan"),
  interrupted: () => t("Interrumpida"), cancelled: () => t("Cancelada"), finished: () => t("Cerrada"),
};

const WHY: Record<Unavailable, () => string> = {
  old_hook: () => t("El hook instalado en este proyecto es anterior y no admite pausa ni planes por corrida."),
  ambiguous: () => t("Histórico ambiguo: esta corrida no tiene plan propio."),
  not_running: () => t("La corrida no está en ejecución."),
  not_paused: () => t("Para editar el plan, pausá la ejecución."),
  no_plan: () => t("Esta corrida no tiene plan."),
};

const BLOCKER: Record<Snapshot["pauseBlockers"][number], () => string> = {
  agent_running: () => t("hay un agente trabajando"), call_pending: () => t("hay una llamada sin respuesta"), agent_reactivated: () => t("un mensaje puso a trabajar a un agente"),
  message_unresolved: () => t("hay un mensaje encolado o sin confirmar"), turn_open: () => t("Claude todavía no cerró el turno"),
};

const COVERAGE: Record<Snapshot["coverage"]["state"], () => string> = {
  observed: () => t("observado en esta corrida"), configured: () => t("configurado, todavía sin observar"), unknown: () => t("desconocida"),
};

const EVENT: Record<string, () => string> = {
  "message.requested": () => t("Envió un mensaje"), "message.resumed": () => t("El mensaje puso a trabajar a un agente"), "message.queued": () => t("El mensaje quedó encolado"),
  "message.rejected": () => t("El mensaje no se entregó"), "message.unknown": () => t("Mensaje sin resultado confirmado"), "message.denied": () => t("Mensaje rechazado por la pausa"),
  "activation.observed": () => t("Un agente empezó a trabajar"), "receiver.stopped": () => t("Un agente se detuvo"),
  "run.started": () => t("Inició la corrida"), "run.resumed": () => t("Se reanudó la corrida"), "run.paused": () => t("Pausa confirmada"), "run.interrupted": () => t("Se interrumpió"),
  "run.usage_limit": () => t("Límite de uso del plan"), "run.finished": () => t("Se cerró la corrida"), "run.cancelled": () => t("Se canceló"), "run.waiting": () => t("Espera tu intervención"),
  "turn.started": () => t("Empezó un turno"), "turn.ended": () => t("Terminó un turno"), "delegation.started": () => t("Delegó"), "delegation.finished": () => t("Terminó su tarea"),
  "delegation.denied": () => t("Delegación rechazada por la pausa"), "pause.requested": () => t("Pediste una pausa"), "pause.cancelled": () => t("Cancelaste la pausa"),
  "plan.edited": () => t("Editaste el plan"), "tests.observed": () => t("Tests observados"),
};

const failure = (r: Extract<ControlResult, { ok: false }>) =>
  r.error === "conflict" ? t("El plan cambió mientras lo editabas. No se guardó: revisá la versión nueva y volvé a editar.")
    : r.error === "started" ? t("La tarea {id} ya se empezó: marcá «Reemplazar tareas empezadas» para redefinirla.", { id: r.id ?? "" })
      : r.error === "approved" ? t("La tarea {id} ya está aprobada y no se edita.", { id: r.id ?? "" })
        : r.error === "invalid" || r.error === "unknown" ? t("La tarea {id} no es válida: una sola línea, sin estar vacía.", { id: r.id ?? "" })
          : t("Esa acción ya no está disponible.");

const clock = (ms: number) => [ms / 3_600_000, (ms / 60_000) % 60, (ms / 1000) % 60].map((n) => String(Math.floor(n)).padStart(2, "0")).join(":");
const age = (ms: number) => (ms < 60_000 ? `${Math.max(0, Math.round(ms / 1000))} s` : ms < 3_600_000 ? `${Math.floor(ms / 60_000)} min` : `${Math.floor(ms / 3_600_000)} h`);
const time = (at: number) => new Date(at).toLocaleTimeString(locale());
const none = () => <span className="muted">{t("Sin datos")}</span>;

function Metric({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="ex-metric">
      <span className="muted small">{label}</span>
      <strong>{children}</strong>
    </div>
  );
}

const TABS = [["summary", () => t("Resumen")], ["plan", () => t("Plan de tareas")], ["events", () => t("Eventos")], ["graph", () => t("Grafo")]] as const;

export function ExecutionView({ root, onOpenClaude }: { root: string; onOpenClaude: (command: string) => void }) {
  const [runs, setRuns] = useState<RunSummary[] | null>(null);
  const [picked, setPicked] = useState("");
  const [snap, setSnap] = useState<Snapshot | null>(null);
  const [events, setEvents] = useState<ExecEvent[]>([]);
  const [tab, setTab] = useState<(typeof TABS)[number][0]>("summary");
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const [base, setBase] = useState<number | null>(null);
  const [replace, setReplace] = useState(false);
  const [note, setNote] = useState("");
  const [offline, setOffline] = useState(false);
  const [now, setNow] = useState(Date.now());
  const [billing, setBilling] = useState(false);
  const [onlyFile, setOnlyFile] = useState(false);
  const [imported, setImported] = useState(false);
  const since = useRef(0);
  const key = runs?.find((r) => r.key === picked)?.key ?? runs?.[0]?.key ?? "";

  useEffect(() => void window.mate.billingStatus(root).then((r) => setBilling(r.allowed)).catch(() => setBilling(false)), [root]);
  useEffect(() => {
    let on = true;
    const load = () => window.mate.executionList(root).then((l) => on && (setRuns(l), setOffline(false))).catch(() => on && setOffline(true));
    void load();
    const timer = setInterval(load, POLL_MS);
    return () => {
      on = false;
      clearInterval(timer);
    };
  }, [root]);

  // Each run has its own stream: changing run drops the previous one, including answers still on their way.
  const alive = useRef("");
  const poll = useCallback(async (run: string) => {
    try {
      const next = await window.mate.executionSnapshot(root, run, since.current);
      if (alive.current !== run || !next) return;
      since.current = next.lastSeq;
      setSnap(next);
      setEvents((shown) => mergeEvents(shown, next.events));
      setNow(Date.now());
      setOffline(false);
    } catch {
      if (alive.current === run) {
        setOffline(true);
        setNow(Date.now());
      }
    }
  }, [root]);
  useEffect(() => {
    alive.current = key;
    since.current = 0;
    setSnap(null);
    setEvents([]);
    setDrafts({});
    setBase(null);
    setNote("");
    if (!key) return;
    void poll(key);
    const timer = setInterval(() => void poll(key), POLL_MS);
    return () => {
      alive.current = "";
      clearInterval(timer);
    };
  }, [key, poll]);

  const act = async (action: Promise<ControlResult>, done = "") => {
    const r = await action.catch((): ControlResult => ({ ok: false, error: "unavailable" }));
    setNote(r.ok ? done : failure(r));
    await poll(key);
    return r.ok;
  };

  if (runs && !runs.length)
    return (
      <div className="detail">
        <h1>{t("Ejecución")}</h1>
        <p className="muted">{t("Todavía no hay corridas en este proyecto. Instalá el modo nativo y escribí /mate-start seguido del pedido en Claude Code.")}</p>
        <Install root={root} />
        {onlyFile ? <TraceGraph root={root} runKey="" onClose={() => setOnlyFile(false)} /> : <div className="auto-row"><button onClick={() => setOnlyFile(true)}>{t("Abrir un grafo exportado")}</button></div>}
      </div>
    );
  if (!snap) return <div className="detail"><h1>{t("Ejecución")}</h1><p className="muted">{offline ? t("Sin conexión con los datos de la corrida.") : t("Cargando…")}</p></div>;

  const { run, controls, plan, metrics: m, life, approval } = snap;
  const dirty = Object.keys(drafts).length > 0;
  const save = async () => {
    const edits = Object.entries(drafts).map(([id, text]) => ({ id, text }));
    if (await act(window.mate.executionSavePlan(root, key, base ?? plan!.version, edits, replace), t("Plan guardado."))) {
      setDrafts({});
      setBase(null);
      setReplace(false);
    }
  };
  const eventList = (list: ExecEvent[]) => (
    <ul className="plain ex-events">
      {list.map((e) => (
        <li key={e.id}>
          <span className="muted mono">{time(e.at)}</span>
          <div>
            <b>{e.agent ?? t("MateIDE")}</b> {e.task && <span className="badge">{e.task}</span>} {EVENT[e.type]?.() ?? e.type}{e.detail ? `: ${e.detail}` : ""}
            {e.evidence && <div className="muted small mono">{t("Evidencia: {evidence}", { evidence: e.evidence })}</div>}
          </div>
        </li>
      ))}
      {!list.length && <li>{none()}</li>}
    </ul>
  );

  return (
    <div className={`detail ex${tab === "graph" ? " ex-graph" : ""}`}>
      {!imported && <><div className="ex-head">
        <div>
          <h1>{root.split(/[\\/]/).at(-1)}</h1>
          <div className="muted small mono">{t("rama {branch} · {run} · {provider}", { branch: run.branch ?? t("Sin datos"), run: run.key, provider: run.provider })}</div>
        </div>
        <span className={`badge ex-status ex-${run.status}`} role="status">{STATUS[run.status]?.() ?? run.status}</span>
        {controls.cancelPause
          ? <button onClick={() => void act(window.mate.executionCancelPause(root, key))}>{t("Cancelar pausa")}</button>
          : controls.resume
            ? <button className="primary" disabled={!billing} title={billing ? undefined : t("Confirmá la suscripción en Salud antes de reanudar.")} onClick={() => onOpenClaude(`claude "/mate-resume ${run.key}"`)}>{t("Reanudar")}</button>
            : <button disabled={!!controls.pause} title={controls.pause ? WHY[controls.pause]() : undefined} onClick={() => void act(window.mate.executionPause(root, key))}>{t("Pausar")}</button>}
        {runs!.length > 1 && (
          <select aria-label={t("Corrida")} value={key} onChange={(e) => setPicked(e.target.value)}>
            {runs!.map((r) => <option key={r.key} value={r.key}>{`${new Date(r.startedAt).toLocaleString(locale())} · ${STATUS[r.status]?.() ?? r.status} · ${r.requirement.slice(0, 50) || r.key}`}</option>)}
          </select>
        )}
      </div>
      {run.requirement && <p className="muted small auto-wrap">{run.requirement}</p>}
      {offline && <p className="error small" role="alert">{t("Sin conexión con los datos de la corrida: se muestra lo último recibido.")}</p>}
      {run.ambiguous && <p className="small ex-warn">{t("Histórico ambiguo: el plan guardado puede ser de otra sesión de la misma carpeta.")}</p>}
      {controls.pause && controls.pause !== "not_running" && <p className="muted small">{t("Pausa no disponible: {why}", { why: WHY[controls.pause]() })}</p>}
      {controls.pause === "old_hook" && <Install root={root} />}
      {run.status === "pause_requested" && <p className="small">{t("Pausa sin confirmar: {why}. No se aceptan delegaciones ni mensajes nuevos a los agentes de esta corrida.", { why: snap.pauseBlockers.map((b) => BLOCKER[b]()).join("; ") || t("se confirma al próximo cierre de turno") })}</p>}
      <p className="muted small">{t("Cobertura del hook: {state}", { state: COVERAGE[snap.coverage.state]() })}{snap.coverage.setup === "disabled" ? ` · ${t("los hooks están deshabilitados en este proyecto")}` : ""}</p>
      {(run.status === "pause_requested" || run.status === "paused") && <p className="muted small">{t("La pausa alcanza a las delegaciones y a los mensajes para agentes de esta corrida; no a otros destinatarios.")}</p>}
      {snap.coverage.ambiguousRecipient && <p className="small ex-warn">{t("Hubo mensajes a destinos que no se pudieron identificar: la pausa no los cubre.")}</p>}
      {snap.coverage.errors > 0 && <p className="small ex-warn">{t("El hook registró {n} errores en esta corrida: puede faltar información.", { n: snap.coverage.errors })}</p>}
      {life.silent && <p className="small ex-warn">{t("Sin actividad hace {age}. No se sabe si terminó o falló.", { age: age(now - (life.lastSignalAt ?? now)) })}</p>}
      {run.reason && <p className="muted small auto-wrap">{run.reason}</p>}
      {note && <p className="small" role="alert">{note}</p>}</>}

      {tab !== "graph" && <div className="card pad">
        <div className="ex-metrics">
          <Metric label={t("Progreso del plan")}>{m.total ? `${m.done}/${m.total} · ${m.percent} %` : none()}</Metric>
          <Metric label={t("Tiempo activo")}>{m.activeMs === null ? none() : clock(m.activeMs)}</Metric>
          <Metric label={t("Agentes activos")}>{m.activeAgents ?? none()}</Metric>
          <Metric label={t("Correcciones verificadas")}>{m.corrections ?? none()}</Metric>
          <Metric label={t("Requisitos OK")}>{m.requirementsTotal === null ? none() : `${m.requirementsPassed ?? "—"}/${m.requirementsTotal}`}</Metric>
          <Metric label={t("Último evento")}>{life.lastEventAt ? t("hace {age}", { age: age(now - life.lastEventAt) }) : none()}</Metric>
        </div>
        {m.total
          ? <progress className="ex-bar" value={m.done} max={m.total} aria-label={t("Progreso del plan")} />
          : run.status === "running" ? <progress className="ex-bar" aria-label={t("Progreso desconocido")} /> : null}
        <div className="muted small">
          {t("Proceso de Claude Code: {state}", { state: life.process === "alive" ? t("vivo") : life.process === "gone" ? t("terminado") : t("no se puede comprobar") })}
          {" · "}
          {approval.approved ? t("Aprobación final: sí") : t("Aprobación final: pendiente ({why})", { why: approval.missing.join("; ") })}
        </div>
      </div>}

      {tab !== "graph" && <div className="card pad">
        <span className="muted small">{t("Tarea en curso")}</span>
        <div><b>{m.currentTask ?? t("Sin datos")}</b></div>
      </div>}

      <div className="ex-tabs" role="tablist">
        {TABS.map(([id, label]) => <button key={id} role="tab" aria-selected={tab === id} className={tab === id ? "active" : ""} onClick={() => setTab(id)}>{label()}{id === "plan" && dirty ? " •" : ""}</button>)}
      </div>

      {tab === "summary" && (
        <div className="ex-grid">
          <div className="card pad">
            <b>{t("Agentes")}</b>
            <ul className="plain">
              {snap.agents.slice().reverse().slice(0, 12).map((a) => (
                <li key={a.id} className="ex-row">
                  <div><b>{a.agent}</b><div className="muted small auto-wrap">{a.task}</div></div>
                  <span className="badge">{a.status === "running" ? t("Activo") : a.status === "done" ? t("Finalizado") : a.status === "unknown" ? t("Sin señal") : a.status === "cancelled" ? t("Cancelado") : t("Interrumpido")}</span>
                </li>
              ))}
              {!snap.agents.length && <li>{none()}</li>}
            </ul>
          </div>
          <div className="card pad"><b>{t("Eventos recientes")}</b>{eventList(events.slice(-12).reverse())}</div>
        </div>
      )}

      {tab === "plan" && (
        <div className="card pad">
          {!plan || !plan.tasks.length ? <p className="muted">{t("Todavía no hay un plan para esta corrida.")}</p> : (
            <>
              <b>{t("Plan · versión {n}", { n: plan.version })}</b>
              <p className="muted small">{controls.edit ? WHY[controls.edit]() : t("Editá las tareas pendientes. Los criterios de aceptación y lo aprobado no cambian.")}</p>
              <details>
                <summary>{t("{n} tareas aprobadas", { n: m.done })}</summary>
                <ul className="plain">{plan.tasks.filter((x) => x.done).map((x) => <li key={x.id} className="ex-row"><span><span className="mono muted">{x.id}</span> {x.text}</span></li>)}</ul>
              </details>
              <ul className="plain">
                {plan.tasks.filter((x) => !x.done).map((x) => (
                  <li key={x.id} className="ex-row">
                    <span className="mono muted">{x.id}</span>
                    {controls.edit
                      ? <span className="ex-task">{x.text}</span>
                      : <input className="ex-task" aria-label={t("Tarea {id}", { id: x.id })} value={drafts[x.id] ?? x.text} onChange={(e) => {
                        const value = e.target.value;
                        setBase((b) => b ?? plan.version);
                        setDrafts((d) => ({ ...d, [x.id]: value }));
                      }} />}
                    {x.started && <span className="badge">{t("Empezada")}</span>}
                  </li>
                ))}
              </ul>
              {!controls.edit && (
                <div className="auto-row">
                  <button className="primary" disabled={!dirty} onClick={() => void save()}>{t("Guardar plan")}</button>
                  <button disabled={!dirty} onClick={() => { setDrafts({}); setBase(null); }}>{t("Descartar cambios")}</button>
                  {plan.tasks.some((x) => !x.done && x.started) && <label className="small"><input type="checkbox" checked={replace} onChange={(e) => setReplace(e.target.checked)} /> {t("Reemplazar tareas empezadas")}</label>}
                </div>
              )}
              {!!plan.criteria.length && (
                <>
                  <b>{t("Criterios de aceptación")}</b>
                  <ul className="plain">{plan.criteria.map((c) => <li key={c.id} className="ex-row"><span><span className="mono muted">{c.id}</span> {c.text}</span><span className="badge">{c.passed ? t("Aprobado") : t("Pendiente")}</span></li>)}</ul>
                </>
              )}
              <details>
                <summary>{t("Historial de versiones")}</summary>
                <ul className="plain">
                  {plan.history.map((h) => (
                    <li key={h.version} className="ex-row">
                      <span>{t("Versión {n}", { n: h.version })} · {h.author === "user" ? t("vos") : t("orquestador")} · {time(h.at)}
                        {h.changes.map((c) => <div key={c.id} className="muted small auto-wrap">{c.id}{c.replacedBy ? ` → ${c.replacedBy}` : ""}: {c.from} → {c.to}</div>)}
                      </span>
                    </li>
                  ))}
                </ul>
              </details>
            </>
          )}
        </div>
      )}

      {tab === "events" && <div className="card pad">{eventList(events.slice().reverse())}</div>}
      {/* Keyed by project and run: nothing of one graph is carried to another. */}
      {tab === "graph" && <TraceGraph key={`${root}\0${key}`} root={root} runKey={key} onImported={setImported} coverage={[t("Cobertura del hook: {state}", { state: COVERAGE[snap.coverage.state]() }), snap.coverage.ambiguousRecipient ? t("alcance parcial") : ""].filter(Boolean).join(" · ")} />}
    </div>
  );
}

/** Installs or updates the skills and the hook; a file the person edited is left as it is. */
function Install({ root }: { root: string }) {
  const [note, setNote] = useState("");
  return (
    <div className="auto-row">
      <button onClick={() => void window.mate.nativeInstall(root).then((r) => setNote(r.ok ? t("Instalado: {n} archivos. Ya existían y no se tocaron: {k}.", { n: r.created.length, k: r.kept.length }) : r.error))}>{t("Instalar o actualizar el modo nativo")}</button>
      {note && <span className="small">{note}</span>}
    </div>
  );
}
