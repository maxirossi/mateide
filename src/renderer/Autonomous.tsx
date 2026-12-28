// Autonomous Mode (experimental): configure a run, answer permission requests and watch the agents work.
// Every state shown here comes from the engine; the screen never guesses progress.
import { useCallback, useEffect, useRef, useState } from "react";
import { AGENTS } from "../autonomous/agents.ts";
import type { AiStatus, PermissionChoice, PermissionRecord, PermissionRequest, RunDetail, RunEvent, RunInfo } from "../autonomous/types.ts";
import { t } from "../i18n/index.ts";
import { useLang } from "../i18n/useLang.ts";
import { AppSelect } from "./AppSelect";
import { newProject } from "./NewProject";

const FINAL = ["completed", "failed", "blocked", "cancelled", "interrupted"];
const agentName = (id: string | null) => AGENTS.find((a) => a.id === id)?.displayName ?? "MateIDE";
const duration = (ms: number) => (ms < 60_000 ? `${(ms / 1000).toFixed(1)} s` : `${Math.floor(ms / 60_000)} min ${Math.round((ms % 60_000) / 1000)} s`);

/** One readable line per event. Data is a summary by construction: no file contents, no model reasoning. */
function describe(e: RunEvent): string {
  const d = e.data;
  const v = (k: string) => String(d[k] ?? "");
  switch (e.type) {
    case "run.created": return t("Ejecución creada");
    case "contract.created": return t("Requisitos fijados");
    case "run.started": return t("Ejecución iniciada");
    case "run.paused": return t("En pausa");
    case "run.resumed": return t("Reanudada");
    case "run.interrupted": return t("La ejecución se interrumpió");
    case "run.completed": return t("Ejecución completada: {tests} tests, {tokens} tokens", { tests: v("tests"), tokens: v("tokens") });
    case "run.failed":
    case "run.blocked":
    case "run.cancelled": return `${e.type} · ${v("reason")}`;
    case "agent.started": return t("Pensando con {model}", { model: v("model") });
    case "agent.completed": return d.valid ? t("Respuesta recibida") : t("Respuesta rechazada: {error}", { error: v("error") });
    case "task.created": return t("Tarea creada: {title}", { title: v("title") });
    case "task.assigned": return t("Empieza la tarea «{title}» (intento {n})", { title: v("title"), n: v("attempt") });
    case "task.retrying": return t("Corrige la tarea «{title}» (intento {n})", { title: v("title"), n: v("attempt") });
    case "task.completed": return t("Tarea completada: {title}", { title: v("title") });
    case "task.failed": return t("Tarea fallida: {title}", { title: v("title") });
    case "tool.requested": return `${v("tool")} ${v("target")}`;
    case "tool.completed": return d.output ? `${v("tool")}: ${v("output")}` : `${v("tool")} ${v("target")} ✓`;
    case "tool.failed": return d.output ? `${v("tool")}: ${v("output")}` : `${v("tool")} ${v("target")} ✗ ${v("error")}`;
    case "permission.requested": return t("Pide permiso: {capability}", { capability: v("capability") });
    case "permission.granted": return t("Permiso concedido: {capability}", { capability: v("capability") });
    case "permission.denied": return t("Permiso denegado: {capability}", { capability: v("capability") });
    case "agent.selected": return t("Siguiente: {agent}, estrategia «{strategy}» ({reason})", { agent: agentName(v("agent")), strategy: v("strategy"), reason: v("reason") });
    case "checkpoint.saved": return t("Punto de control: {detail}", { detail: v("detail") });
    case "checkpoint.restored": return t("Se restauró el punto de control: {detail}", { detail: v("detail") });
    case "failure.classified": return t("Tipo de fallo: {detail}", { detail: v("detail") });
    case "validator.verdict": return t("Opinión del validador: {detail}", { detail: v("detail") });
    case "expectation.rejected": return t("Expectativa rechazada: {detail}", { detail: v("detail") });
    case "test.regenerated": return t("Prueba reescrita: {detail}", { detail: v("detail") });
    case "qa.passed": return t("Validación aprobada: {detail}", { detail: v("detail") });
    case "qa.failed": return t("Validación fallida: {detail}", { detail: v("detail").split("\n")[0] });
    case "diagnosis.routed": return t("Causa probable: {file} ({detail})", { file: v("rootCauseFile"), detail: v("classification") });
    case "contract.shared": return t("Contrato compartido: {detail}", { detail: v("detail") });
    case "phase.passed": return t("Fase validada: {detail}", { detail: v("detail") });
    case "phase.failed": return t("Fase con problemas: {detail}", { detail: v("detail").split("\n")[0] });
    case "environment.checked": return t("Entorno: {detail}", { detail: v("detail") });
    case "thermal.warning": return t("CPU a {temperature} °C", { temperature: v("temperature") });
    case "thermal.throttled": return t("Carga reducida a {threads} hilos por temperatura", { threads: v("threads") });
    case "thermal.paused": return t("Pausado por temperatura: {temperature} °C", { temperature: v("temperature") });
    case "thermal.resumed": return t("Reanudado: {temperature} °C", { temperature: v("temperature") });
    case "thermal.critical": return t("Detenido por temperatura crítica: {temperature} °C", { temperature: v("temperature") });
    default: return e.type;
  }
}

const CHOICES: { id: PermissionChoice; label: () => string; primary?: boolean }[] = [
  { id: "deny_workspace", label: () => t("Denegar siempre en este workspace") },
  { id: "deny_once", label: () => t("Denegar esta vez") },
  { id: "allow_once", label: () => t("Permitir una vez") },
  { id: "allow_workspace", label: () => t("Permitir en este workspace") },
  { id: "allow_run", label: () => t("Permitir en esta ejecución"), primary: true },
];

/** No Escape or click outside: a permission is only answered by choosing. */
function PermissionDialog({ request, onDecide }: { request: PermissionRequest; onDecide: (c: PermissionChoice) => void }) {
  return (
    <div className="backdrop">
      <div className="dialog dialog-sm" role="alertdialog" aria-label={t("Pedido de permiso")}>
        <header><h2>{t("Pedido de permiso")}</h2></header>
        <div className="dialog-body confirm-body">
          <p><b>{agentName(request.agentId)}</b> {t("pide")} <code className="mono inline-code">{request.capability}</code></p>
          <p className="muted small">{t("Alcance")}</p>
          <p className="mono auto-wrap">{request.resourceScope}</p>
          <p className="muted small">{t("Acción")}</p>
          <p className="mono auto-wrap">{request.action}</p>
          <p className="muted small">{t("Motivo")}</p>
          <p className="auto-wrap">{request.reason}</p>
        </div>
        <div className="dialog-actions confirm-actions">
          {CHOICES.map((c) => <button key={c.id} className={c.primary ? "primary" : ""} onClick={() => onDecide(c.id)}>{c.label()}</button>)}
        </div>
      </div>
    </div>
  );
}

export function AutonomousView({ projectRoot }: { projectRoot: string | null }) {
  useLang();
  const [status, setStatus] = useState<AiStatus | null>(null);
  const [prompt, setPrompt] = useState("");
  const [workspace, setWorkspace] = useState("");
  const [model, setModel] = useState("");
  const [numCtx, setNumCtx] = useState("4096");
  const [runId, setRunId] = useState<string | null>(null);
  const [detail, setDetail] = useState<RunDetail | null>(null);
  const [runs, setRuns] = useState<RunInfo[]>([]);
  const [permissions, setPermissions] = useState<PermissionRecord[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const current = useRef<string | null>(null);
  current.current = runId;

  const refresh = useCallback(async (id: string | null) => {
    setRuns(await window.mate.aiRuns());
    if (id) setDetail(await window.mate.aiDetail(id));
  }, []);

  const check = useCallback(async () => {
    setStatus(null);
    const s = await window.mate.aiStatus();
    setStatus(s);
    if (s.ollama.ok) {
      const local = s.ollama.models.filter((m) => !m.remote);
      setModel((m) => m || (local.find((x) => x.name === "llama3:latest") ?? local[0])?.name || "");
    }
  }, []);

  useEffect(() => {
    void check();
    void window.mate.aiActive().then(async (active) => {
      const id = active ?? (await window.mate.aiRuns())[0]?.id ?? null;
      setRunId(id);
      await refresh(id);
    });
  }, [check, refresh]);

  // A project MateIDE created is the default destination, with its own model and context.
  useEffect(() => {
    if (!projectRoot) return;
    void window.mate.projectInfo(projectRoot).then((info) => {
      if (!info) return;
      setWorkspace(projectRoot);
      if (info.model) setModel(info.model);
      setNumCtx(String(info.numCtx));
    });
  }, [projectRoot]);

  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | null = null;
    const off = window.mate.onAiEvent((e) => {
      if (e.runId !== current.current || timer) return;
      timer = setTimeout(() => {
        timer = null;
        void refresh(current.current);
      }, 150);
    });
    return () => {
      off();
      if (timer) clearTimeout(timer);
    };
  }, [refresh]);

  const run = detail?.run ?? null;
  const active = !!run && !FINAL.includes(run.status);
  const models = status?.ollama.ok ? status.ollama.models.filter((m) => !m.remote) : [];
  const ready = !!status?.ollama.ok && status.sandbox.ok && !!model && !!workspace && !!prompt.trim() && !active;

  const start = async () => {
    setError(null);
    const res = await window.mate.aiStart({ prompt, workspace, model, numCtx: Number(numCtx) });
    if (!res.ok) return setError(res.error);
    setRunId(res.runId);
    setDetail(null);
    current.current = res.runId;
    await refresh(res.runId);
  };

  const select = (id: string) => {
    setRunId(id);
    setDetail(null);
    void refresh(id);
  };

  const resume = async () => {
    if (!run) return;
    const res = await window.mate.aiResume(run.id);
    setError(res.ok ? null : res.error);
  };

  const showPermissions = async () => setPermissions(permissions ? null : await window.mate.aiPermissions());

  const events = detail?.events ?? [];
  const agentState = (id: string): { state: string; task: string } => {
    const mine = [...events].reverse().filter((e) => e.agentId === id);
    const last = mine[0];
    const taskId = mine.find((e) => e.taskId)?.taskId;
    const state = !active ? "idle" : detail?.pending?.agentId === id ? "waiting_permission" : last && ["agent.started", "tool.requested", "task.assigned"].includes(last.type) ? "working" : "idle";
    return { state, task: detail?.tasks.find((x) => x.id === taskId)?.title ?? "—" };
  };

  return (
    <div className="health-page auto-page">
      <div className="usage-head">
        <h2>Autonomous Mode <span className="badge">{t("Experimental")}</span></h2>
        <div className="auto-row">
          <button onClick={newProject}>{t("Nuevo proyecto")}</button>
          <button onClick={() => void showPermissions()}>{t("Permisos")}</button>
          <button onClick={() => void check()}>{t("Volver a detectar")}</button>
        </div>
      </div>

      <div className="card pad">
        <div className="auto-row">
          <span className={status?.ollama.ok ? "auto-ok" : "auto-bad"}>●</span>
          <span>{!status ? t("Detectando…") : status.ollama.ok ? t("Ollama {v} disponible (solo local)", { v: status.ollama.version }) : status.ollama.error}</span>
        </div>
        {status && (
          <div className="auto-row">
            <span className={status.sandbox.ok ? "auto-ok" : "auto-bad"}>●</span>
            <span>{status.sandbox.ok ? t("Aislamiento disponible: {d}", { d: status.sandbox.detail }) : t("No se puede ejecutar código generado de forma segura: {e}", { e: status.sandbox.error })}</span>
          </div>
        )}
        <label className="auto-field">
          <span className="muted small">{t("Qué querés construir")}</span>
          <textarea value={prompt} maxLength={12000} rows={5} onChange={(e) => setPrompt(e.target.value)} placeholder={t("Describí el proyecto. Por ahora: Python con la librería estándar.")} />
        </label>
        <div className="auto-row">
          <button onClick={() => void window.mate.aiPickWorkspace().then((p) => p && setWorkspace(p))}>{t("Carpeta vacía o proyecto de MateIDE…")}</button>
          <span className="mono auto-wrap">{workspace}</span>
        </div>
        <div className="auto-row">
          <AppSelect value={model} onChange={setModel} aria-label={t("Modelo")}>
            {models.map((m) => <option key={m.name} value={m.name}>{m.name}{m.parameterSize ? ` · ${m.parameterSize}` : ""}</option>)}
          </AppSelect>
          <AppSelect size="compact" value={numCtx} onChange={setNumCtx} aria-label={t("Contexto")}>
            {["4096", "8192", "16384"].map((n) => <option key={n} value={n}>{t("Contexto {n}", { n })}</option>)}
          </AppSelect>
          <button className="auto-start" disabled={!ready} onClick={() => void start()}>{t("Iniciar")}</button>
        </div>
        {error && <p className="error">{error}</p>}
      </div>

      {permissions && (
        <div className="card pad">
          <b>{t("Permisos guardados")}</b>
          {permissions.length === 0 && <p className="muted small">{t("Todavía no hay decisiones.")}</p>}
          <table className="auto-table">
            <tbody>
              {permissions.map((p) => (
                <tr key={p.id}>
                  <td>{agentName(p.agentId)}</td><td className="mono">{p.capability}</td><td className="mono">{p.decision} · {p.persistenceScope}</td><td className="mono auto-wrap">{p.resourceScope}</td>
                  <td>{p.revokedAt || p.consumedAt ? <span className="muted">{t("sin efecto")}</span> : <button onClick={() => void window.mate.aiRevoke(p.id).then(async () => setPermissions(await window.mate.aiPermissions()))}>{t("Revocar")}</button>}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {run && detail && (
        <>
          <div className="card pad">
            <div className="usage-head">
              <div><b className="mono">{run.status}</b> <span className="muted small auto-wrap">{run.workspacePath}</span></div>
              <div className="auto-row">
                {active && run.status !== "paused" && <button onClick={() => void window.mate.aiPause(run.id)}>{t("Pausar")}</button>}
                {(run.status === "paused" || run.status === "interrupted") && <button onClick={() => void resume()}>{t("Reanudar")}</button>}
                {(active || run.status === "interrupted") && <button onClick={() => void window.mate.aiCancel(run.id).then(() => refresh(run.id))}>{t("Cancelar")}</button>}
                {!active && detail.live?.lastCheckpoint && <button onClick={() => void window.mate.aiRestore(run.id).then((r) => setError(r.ok ? "" : r.error))}>{t("Restaurar punto de control")}</button>}
                <button onClick={() => void window.mate.aiOpen(run.id)}>{t("Abrir el proyecto")}</button>
              </div>
            </div>
            <p className="muted small auto-wrap">{run.prompt}</p>
            <p className="small">{t("Tokens: {in} de entrada + {out} de salida = {total}. Quedan {left} del presupuesto.", { in: detail.usage.total.inputTokens, out: detail.usage.total.outputTokens, total: detail.usage.total.totalTokens, left: Math.max(0, detail.tokenBudget - detail.usage.total.totalTokens) })}{detail.usage.total.estimatedTokens > 0 ? ` ${t("({n} estimados)", { n: detail.usage.total.estimatedTokens })}` : ""}{detail.usage.total.tokensPerSecond ? ` · ${detail.usage.total.tokensPerSecond} tok/s` : ""}</p>
          </div>

          {detail.live && (
            <div className="card pad">
              <b>{t("Estado del ciclo")}</b>
              <table className="auto-table">
                <tbody>
                  {([
                    [t("Agente actual"), active ? agentName(events.filter((e) => e.type === "agent.started").at(-1)?.agentId ?? null) : "—"],
                    [t("Tarea actual"), detail.live.task ? `${detail.live.task} · ${t("iteración {n}", { n: detail.live.iteration })}` : "—"],
                    [t("Estrategia"), detail.live.strategy ?? "—"],
                    [t("Requisitos cumplidos"), `${detail.live.requirementsPassed}/${detail.live.requirementsTotal}`],
                    [t("Tests"), t("{a} pasan · {b} fallan", { a: detail.live.testsPassed, b: detail.live.testsFailed })],
                    [t("Correcciones"), String(detail.live.corrections)],
                    [t("Presupuesto restante"), t("{r} inferencias · {n} tokens", { r: detail.live.remainingRequests, n: detail.live.remainingTokens })],
                    [t("Tiempo transcurrido"), duration(detail.live.elapsedMs)],
                    [t("Tokens consumidos"), String(detail.live.tokens)],
                    [t("Último error"), detail.live.lastError ?? "—"],
                    [t("Último punto de control"), detail.live.lastCheckpoint ?? "—"],
                  ] as [string, string][]).map(([label, value]) => <tr key={label}><td className="muted small">{label}</td><td className="auto-wrap">{value}</td></tr>)}
                </tbody>
              </table>
            </div>
          )}

          <div className="usage-cards">
            {AGENTS.filter((a) => a.enabled).map((a) => {
              const s = agentState(a.id);
              const used = detail.usage.byAgent[a.id];
              return (
                <div key={a.id} className="card pad">
                  <b>{a.displayName}</b>
                  <div className="mono small">{s.state}</div>
                  <div className="muted small">{s.task}</div>
                  <div className="muted small">{a.role === "orchestrator" ? t("sin modelo (código)") : run.model}</div>
                  <div className="small">{used ? `${used.totalTokens} tokens · ${duration(used.totalMs)}` : "—"}</div>
                </div>
              );
            })}
          </div>

          <div className="card pad">
            <b>{t("Tareas")}</b>
            {detail.tasks.length === 0 && <p className="muted small">{t("Todavía no hay plan.")}</p>}
            <table className="auto-table">
              <tbody>
                {detail.tasks.map((x) => (
                  <tr key={x.id}>
                    <td className="mono">{x.status}</td>
                    <td>{x.title}<div className="muted small">{x.expectedFiles.join(", ")}{x.dependsOn.length ? ` · ${t("depende de {d}", { d: x.dependsOn.join(", ") })}` : ""}</div></td>
                    <td className="muted small">{t("Reintentos: {n}", { n: Math.max(0, x.attempts - 1) })}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          {run.summary && (
            <div className="card pad">
              <b>{t("Resumen")}</b>
              <p className="small">{t("Estado: {s} · tareas {a}/{b} · tests {c}/{d} · correcciones {e} · {f} tokens · {g}", { s: run.summary.status, a: run.summary.tasksPassed, b: run.summary.tasksTotal, c: run.summary.testsPassed, d: run.summary.testsRun, e: run.summary.corrections, f: run.summary.totalTokens, g: duration(run.summary.durationMs) })}</p>
              <p className="small mono auto-wrap">{run.summary.files.join(", ") || "—"}</p>
              {run.summary.reason && <p className="small mono">{run.summary.reason}</p>}
              {run.summary.errors.map((x, i) => <p key={i} className="error small auto-wrap">{x}</p>)}
            </div>
          )}

          <div className="card pad">
            <b>{t("Actividad")}</b>
            <ul className="auto-timeline">
              {events.filter((e) => e.type !== "usage.updated").map((e) => (
                <li key={e.eventId}>
                  <span className="mono muted">{new Date(e.timestamp).toLocaleTimeString()}</span> <b>{agentName(e.agentId)}</b> <span className="auto-wrap">{describe(e)}</span>
                </li>
              ))}
            </ul>
          </div>
        </>
      )}

      {runs.length > 0 && (
        <div className="card pad">
          <b>{t("Historial de ejecuciones")}</b>
          {runs.map((r) => (
            <button key={r.id} className={`auto-history ${r.id === runId ? "active" : ""}`} onClick={() => select(r.id)}>
              <span className="mono">{r.status}</span> <span>{new Date(r.createdAt).toLocaleString()}</span> <span className="muted">{r.prompt.slice(0, 80)}</span>
            </button>
          ))}
        </div>
      )}

      {detail?.pending && <PermissionDialog request={detail.pending} onDecide={(c) => void window.mate.aiDecide(detail.pending!.id, c).then(() => refresh(runId))} />}
    </div>
  );
}
