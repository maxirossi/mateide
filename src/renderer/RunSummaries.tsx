// What happened in each native run of the chosen folder, as consolidated by the lifecycle manager, and the notification
// settings. Every number comes from there; nothing is worked out here.
import { useCallback, useEffect, useState } from "react";
import type { LifecyclePrefs, Workflow } from "../lifecycle/manager.ts";
import { AuditActions } from "./AuditActions";
import { fmtTokens } from "./delegation";
import { openTerminalAt } from "./workspaceActions";
import { t } from "../i18n/index.ts";

const time = (ms: number) => {
  const s = Math.round(ms / 1000);
  return s < 60 ? `${s} s` : `${Math.floor(s / 60)} min ${s % 60} s`;
};

const PREFS: [keyof LifecyclePrefs, () => string][] = [
  ["desktop", () => t("Notificaciones de escritorio")],
  ["sound", () => t("Sonido")],
  ["completion", () => t("Al terminar")],
  ["error", () => t("Ante errores")],
  ["intervention", () => t("Cuando necesita intervención")],
];

function NotifySettings() {
  const [prefs, setPrefs] = useState<LifecyclePrefs | null>(null);
  const [note, setNote] = useState("");
  useEffect(() => void window.mate.lifecyclePrefs().then(setPrefs), []);
  if (!prefs) return null;
  return (
    <details>
      <summary>{t("Notificaciones de ejecuciones")}</summary>
      <div className="auto-row">
        {PREFS.map(([key, label]) => (
          <label key={key} className="small"><input type="checkbox" checked={prefs[key]} onChange={(e) => void window.mate.lifecyclePrefs({ [key]: e.target.checked }).then(setPrefs)} /> {label()}</label>
        ))}
        <button onClick={() => void window.mate.lifecycleTest().then((ok) => setNote(ok ? t("Notificación enviada.") : t("El sistema no pudo mostrar la notificación.")))}>{t("Probar notificación")}</button>
        {note && <span className="muted small">{note}</span>}
      </div>
    </details>
  );
}

interface Props { workspace: string; projectRoot: string | null; focus?: string; canOpenClaude: boolean; onOpenFlow: (sessionId: string) => void; onOpenProject: (root: string) => void }

export function RunSummaries({ workspace, projectRoot, focus, canOpenClaude, onOpenFlow, onOpenProject }: Props) {
  const root = workspace || projectRoot || "";
  const [list, setList] = useState<Workflow[]>([]);
  const [picked, setPicked] = useState("");
  const [panel, setPanel] = useState<"" | "files" | "report">("");
  const [note, setNote] = useState("");
  const refresh = useCallback(() => (root ? void window.mate.lifecycleList(root).then(setList) : setList([])), [root]);
  useEffect(() => {
    refresh();
    const timer = setInterval(refresh, 5000);
    return () => clearInterval(timer);
  }, [refresh]);
  useEffect(() => setPicked(focus ?? ""), [focus]);
  const w = list.find((x) => x.key === picked) ?? list[0];

  const claude = () => openTerminalAt(w.root, "Claude Code", "claude");
  const flow = () => (w.root === projectRoot ? onOpenFlow(w.sessionId) : onOpenProject(w.root));
  const rows: [string, string][] = w
    ? [
        [t("Proveedor"), w.provider],
        [t("Modelo"), w.model ?? "—"],
        [t("Duración total"), time(w.durationMs)],
        [t("Trabajo de agentes (suma / reloj)"), `${time(w.agentMs)} / ${time(w.agentWallMs)}`],
        [t("Agentes · delegaciones"), `${w.agentsUsed} · ${w.delegations}`],
        ["Tool calls", String(w.toolCalls)],
        [t("Tokens (con cache y subagentes)"), fmtTokens(w.tokens)],
        [t("Requisitos cumplidos"), w.requirementsPassed === null ? t("sin informar (de {n})", { n: w.requirementsTotal }) : `${w.requirementsPassed}/${w.requirementsTotal}`],
        [t("Tareas del plan"), `${w.tasksDone}/${w.tasksTotal}`],
        [t("Tests observados"), `${w.testsPassed}/${w.testsExecuted}`],
        [t("Correcciones"), String(w.corrections)],
        [t("Intervenciones humanas"), String(w.interventions)],
        [t("Archivos generados"), String(w.files.length)],
      ]
    : [];

  return (
    <div className="card pad">
      <b>{t("Resumen de ejecuciones")}</b>
      <NotifySettings />
      {!w && <p className="muted small">{t("Todavía no hay ejecuciones de Claude Code registradas en esta carpeta.")}</p>}
      {w && (
        <>
          {list.length > 1 && (
            <div className="chips">
              {list.map((x) => <button key={x.key} className={`tool-badge ${x.key === w.key ? "tool-agent" : ""}`} onClick={() => setPicked(x.key)}>{new Date(x.startedAt).toLocaleString()}</button>)}
            </div>
          )}
          <p><b className="mono">{w.label}</b> <span>{w.project}</span></p>
          <p className="muted small auto-wrap">{w.requirement}</p>
          <table className="auto-table">
            <tbody>{rows.map(([label, value]) => <tr key={label}><td className="muted small">{label}</td><td className="auto-wrap">{value}</td></tr>)}</tbody>
          </table>
          <table className="auto-table small">
            <tbody>
              {w.agents.map((a, i) => <tr key={i}><td className="mono">{a.status}</td><td>{a.type}</td><td className="auto-wrap">{a.description}</td><td>{time(a.activeMs)}</td><td>{fmtTokens(a.tokens)}</td></tr>)}
            </tbody>
          </table>
          {[...w.missing, ...w.pendingIssues].map((m) => <p key={m} className="small auto-wrap">• {m}</p>)}
          <div className="auto-row">
            <button onClick={() => void window.mate.lifecycleOpenProject(w.root, w.key)}>{t("Abrir el proyecto")}</button>
            <button onClick={() => openTerminalAt(w.root, w.project)}>{t("Abrir terminal")}</button>
            <button onClick={flow}>{w.root === projectRoot ? t("Ver línea de tiempo y grafo") : t("Abrir el proyecto para ver el grafo")}</button>
            <button onClick={() => setPanel(panel === "files" ? "" : "files")}>{t("Ver archivos generados")}</button>
            <button onClick={() => setPanel(panel === "report" ? "" : "report")}>{t("Ver informe")}</button>
            <button onClick={() => void window.mate.lifecycleExport(w.root, w.key).then((path) => setNote(path ? t("Evidencia guardada en {path}", { path }) : ""))}>{t("Exportar evidencia")}</button>
            {w.tasksDone < w.tasksTotal && <button disabled={!canOpenClaude} onClick={() => { claude(); setNote(t("En Claude Code escribí /mate-resume")); }}>{t("Retomar lo pendiente")}</button>}
            <button disabled={!canOpenClaude} onClick={() => { claude(); setNote(t("En Claude Code escribí /mate-start seguido del requisito")); }}>{t("Nueva tarea")}</button>
          </div>
          <AuditActions root={w.root} id={w.sessionId} />
          {note && <p className="small auto-wrap">{note}</p>}
          {panel === "files" && <p className="small mono auto-wrap">{w.files.join(", ") || "—"}</p>}
          {panel === "report" && <pre className="small auto-wrap">{w.summary}</pre>}
        </>
      )}
    </div>
  );
}
