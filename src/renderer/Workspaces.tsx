import { useCallback, useContext, useEffect, useState } from "react";
import { ContinueContext } from "./Continue";
import { HistoricalTerminalControl } from "./TerminalControl";
import type { WorkspaceInfo, WorkspacesResult, WsDiagnosis } from "../shared";
import { CreateWorkspaceDialog } from "./CreateWorkspace";
import { ConfirmDialog } from "./Dialog";
import { pushToast } from "./Toasts";
import { openTerminalAt } from "./workspaceActions";
import { getLang, t } from "../i18n/index.ts";
import { useLang } from "../i18n/useLang.ts";

// Workspaces: cards over the git worktrees of the opened repo. A card is created only when the person adopts a worktree
// (or creates one here). Archiving hides the card and deletes nothing.

type View = "active" | "adopted" | "free" | "archived";
const VIEW_LABEL: Record<View, string> = { active: "Activos", adopted: "Adoptados", free: "Sin adoptar", archived: "Archivados" };

const ago = (ms: number | null) => {
  if (ms === null) return t("sin actividad vista");
  const m = Math.max(0, Math.round((Date.now() - ms) / 60000));
  return m < 1 ? t("hace instantes") : m < 60 ? t("hace {n} min", { n: m }) : m < 2880 ? t("hace {n} h", { n: Math.round(m / 60) }) : t("hace {n} d", { n: Math.round(m / 1440) });
};

const problem = (w: WorkspaceInfo): string | null =>
  w.orphan ? t("Git ya no conoce este worktree (se podó o se borró fuera de MateIDE).") : w.missing ? t("La carpeta no existe (¿se movió o se borró?). Git todavía la lista.") : w.prunable ? t("Git la marca como podable: {reason}.", { reason: w.prunable }) : w.bare ? t("Repositorio bare: no tiene árbol de trabajo.") : null;

const matches = (w: WorkspaceInfo, view: View) =>
  view === "archived" ? w.archived : view === "adopted" ? w.adopted && !w.archived : view === "free" ? !w.adopted : !w.archived;

export function WorkspacesView({ root, gitRef }: { root: string; gitRef: string | null }) {
  useLang();
  const continueApi = useContext(ContinueContext);
  const [res, setRes] = useState<WorkspacesResult | null>(null);
  const [busy, setBusy] = useState(false);
  const [sel, setSel] = useState<string | null>(null);
  const [view, setView] = useState<View>("active");
  const [filter, setFilter] = useState("");
  const [changes, setChanges] = useState<{ lines: string[]; truncated: boolean } | { error: string } | null>(null);
  const [diag, setDiag] = useState<WsDiagnosis | { error: string } | null>(null);
  const [creating, setCreating] = useState(false);
  const [adoptName, setAdoptName] = useState("");
  const [repair, setRepair] = useState<{ w: WorkspaceInfo; path: string } | null>(null);
  const [repairing, setRepairing] = useState(false);

  const load = useCallback(() => {
    setBusy(true);
    void window.mate.workspaces(root).then((r) => {
      setRes(r);
      setBusy(false);
    });
  }, [root]);
  useEffect(() => {
    setRes(null);
    setSel(null);
    load();
  }, [load]);
  useEffect(() => {
    setChanges(null);
    setDiag(null);
    setAdoptName("");
  }, [sel]);

  if (!res) return <p className="muted pad">{t("Leyendo worktrees…")}</p>;
  if (!res.ok) return <p className="error pad">{res.error}</p>;
  const q = filter.trim().toLowerCase();
  const rows = res.workspaces.filter((w) => matches(w, view) && (!q || `${w.path} ${w.branch ?? ""} ${w.name ?? ""}`.toLowerCase().includes(q)));
  const cur = res.workspaces.find((w) => w.id === sel) ?? null;
  const count = (v: View) => res.workspaces.filter((w) => matches(w, v)).length;

  /** Runs an operation, tells the result in a toast and re-reads the inventory. */
  const act = (p: Promise<{ ok: true; message: string } | { ok: false; error: string }>) =>
    void p.then((r) => {
      pushToast(r.ok ? { title: "Workspace", body: r.message, tone: "ok" } : { title: "Workspace", body: r.error, tone: "warn" });
      load();
    });

  const showChanges = (w: WorkspaceInfo) => void window.mate.workspaceChanges(root, w.path).then((r) => setChanges(r.ok ? { lines: r.lines, truncated: r.truncated } : { error: r.error }));
  const diagnose = (w: WorkspaceInfo) => void window.mate.workspaceDiagnose(root, w.id).then((r) => setDiag(r.ok ? r.diagnosis : { error: r.error }));
  const usable = cur && !cur.missing && !cur.bare && !cur.orphan;

  const doRepair = () => {
    if (!repair) return;
    setRepairing(true);
    void window.mate.workspaceRepair(root, repair.w.id, repair.path).then((r) => {
      setRepairing(false);
      setRepair(null);
      pushToast(r.ok ? { title: "Workspace", body: r.message, tone: "ok" } : { title: "Workspace", body: r.error, tone: "warn" });
      load();
    });
  };

  return (
    <div className="ws">
      <div className="ws-top">
        <h1>Workspaces</h1>
        <input aria-label={t("Filtrar workspaces")} placeholder={t("Filtrar por nombre, rama o ruta")} value={filter} onChange={(e) => setFilter(e.target.value)} />
        <button onClick={load} disabled={busy}>{busy ? t("Actualizando…") : t("Actualizar")}</button>
        <button className="primary" onClick={() => setCreating(true)}>{t("Crear workspace…")}</button>
        <span className="muted small">{t("Consultado {time}", { time: new Date(res.queriedAt).toLocaleTimeString(getLang() === "en" ? "en-US" : undefined) })}</span>
      </div>
      <div className="ws-views" role="tablist" aria-label={t("Vista de workspaces")}>
        {(Object.keys(VIEW_LABEL) as View[]).map((v) => (
          <button key={v} role="tab" aria-selected={view === v} className={view === v ? "active" : ""} onClick={() => setView(v)}>{t(VIEW_LABEL[v])} <span className="muted">{count(v)}</span></button>
        ))}
      </div>
      {res.storeProblem && <p className="error small">{res.storeProblem}</p>}
      {gitRef && <p className="muted small">{t("Estás viendo un branch sin checkout: los worktrees y sus cambios son los reales del disco, no los de ese branch.")}</p>}
      <div className="ws-body">
        <table className="ws-table">
          <thead>
            <tr><th>Workspace</th><th>{t("Ruta")}</th><th>{t("Cambios")}</th><th>{t("Sesiones / terminales")}</th><th>{t("Actividad")}</th></tr>
          </thead>
          <tbody>
            {rows.map((w) => {
              const p = problem(w);
              return (
                <tr key={w.id} className={`clickable${w.id === sel ? " selected" : ""}`} onClick={() => setSel(w.id)} tabIndex={0} onKeyDown={(e) => (e.key === "Enter" || e.key === " ") && setSel(w.id)}>
                  <td>
                    <strong>{w.name ?? w.branch ?? (w.detached ? t("(HEAD desacoplado {head})", { head: w.head }) : "—")}</strong>
                    {w.name && w.branch && w.name !== w.branch && <span className="muted small"> · {w.branch}</span>}
                    {w.current && <span className="badge">{` ${t("abierto aquí")}`}</span>}
                    {!w.adopted && <span className="muted small">{` · ${t("sin adoptar")}`}</span>}
                    {p && <div className="error small">{p}</div>}
                    {w.locked && <div className="muted small">{t("Bloqueado: {reason}", { reason: w.locked })}</div>}
                  </td>
                  <td className="mono small">{w.path}</td>
                  <td className="small">{w.changes === null ? <span className="muted">{t("No leído")}</span> : w.changes.tracked + w.changes.untracked === 0 ? <span className="muted">{t("Limpio")}</span> : t("{tracked} versionados · {untracked} sin versionar", { tracked: w.changes.tracked, untracked: w.changes.untracked })}</td>
                  <td className="small">{w.liveSessions} · {w.terminals}</td>
                  <td className="small muted">{ago(w.lastActivityMs)}</td>
                </tr>
              );
            })}
            {rows.length === 0 && <tr><td colSpan={5} className="muted">{view === "adopted" ? t("Todavía no adoptaste ningún worktree: elegí uno de «Sin adoptar» o creá uno.") : t("Ningún worktree coincide.")}</td></tr>}
          </tbody>
        </table>
        {cur && (
          <aside className="ws-detail" aria-label={t("Detalle del workspace")}>
            <h2>{cur.name ?? cur.branch ?? t("Sin rama")}</h2>
            <p className="mono small">{cur.path}</p>
            <p className="small">{t("Rama")} <span className="mono">{cur.branch ?? "—"}</span> · commit <span className="mono">{cur.head || "—"}</span> · {t("Disco:")} <span className="muted">{t("No medido")}</span></p>
            {problem(cur) && <p className="error small">{problem(cur)}</p>}

            {!cur.adopted && (
              <div className="ws-adopt">
                <p className="small muted">{t("Adoptar crea la ficha en MateIDE. No mueve archivos ni cambia la rama.")}</p>
                <input aria-label={t("Nombre del workspace")} placeholder={cur.branch ?? t("Nombre")} value={adoptName} onChange={(e) => setAdoptName(e.target.value)} />
                <button className="primary" disabled={!usable} onClick={() => act(window.mate.workspaceAdopt(root, cur.path, adoptName))}>{t("Adoptar")}</button>
              </div>
            )}

            <p className="small">{t("Sesiones de Claude con actividad reciente que MateIDE ve: {sessions}. Terminales de esta ventana: {terminals}. La actividad de otros programas no se ve.", { sessions: cur.liveSessions, terminals: cur.terminals })}</p>
            <div className="ws-actions">
              <button disabled={!usable} onClick={() => openTerminalAt(cur.path, cur.name ?? cur.branch ?? "worktree")}>{t("Abrir terminal aquí")}</button>
              {!cur.current && <button disabled={!usable} onClick={() => void window.mate.workspaceOpen(root, cur.path).then((r) => !r.ok && pushToast({ title: "Workspace", body: r.error ?? t("No se pudo abrir."), tone: "warn" }))}>{t("Abrir en otra ventana")}</button>}
              <button disabled={!usable} onClick={() => showChanges(cur)}>{t("Ver cambios")}</button>
              <button disabled={!usable} onClick={() => diagnose(cur)}>{t("Diagnóstico de limpieza")}</button>
              {(cur.missing || cur.orphan) && !cur.bare && (
                <button onClick={() => void window.mate.pickFolder().then((p) => p && setRepair({ w: cur, path: p }))}>{t("Reconciliar ubicación…")}</button>
              )}
              {cur.adopted && <button onClick={() => act(window.mate.workspaceArchive(root, cur.id, !cur.archived))}>{cur.archived ? t("Restaurar ficha") : t("Archivar ficha")}</button>}
            </div>
            {cur.adopted && !cur.archived && <p className="muted small">{t("Archivar oculta la ficha de las vistas activas; no borra código ni detiene procesos.")}</p>}

            {changes && ("error" in changes ? <p className="error small">{changes.error}</p> : changes.lines.length === 0 ? <p className="muted small">{t("Sin cambios.")}</p> : (
              <pre className="ws-changes">{changes.lines.join("\n")}{changes.truncated ? "\n…" : ""}</pre>
            ))}
            {diag && ("error" in diag ? <p className="error small">{diag.error}</p> : (
              <div className="ws-diag small">
                <strong>{t("Diagnóstico (no elimina nada)")}</strong>
                <ul className="plain">
                  <li>{t("Cambios locales:")} {diag.changes ? t("{tracked} versionados, {untracked} sin versionar", { tracked: diag.changes.tracked, untracked: diag.changes.untracked }) : t("no leídos")}</li>
                  <li>{t("Bloqueo:")} {diag.locked ?? t("ninguno")}</li>
                  <li>Upstream: {diag.upstream ?? t("sin upstream")}{diag.unpushed !== null ? ` · ${t("{n} commit(s) sin publicar", { n: diag.unpushed })}` : ""}</li>
                  <li>{t("Dentro de {branch}:", { branch: diag.defaultBranch ?? t("la rama principal") })} {diag.reachableFromDefault === null ? t("no se pudo comprobar") : diag.reachableFromDefault ? t("sí (HEAD es ancestro)") : t("no detectado")}</li>
                  <li>{t("Terminales en esta ventana: {n}", { n: diag.terminals })}</li>
                </ul>
                {diag.sessions.length > 0 && (
                  <>
                    <strong>{t("Sesiones conocidas")}</strong>
                    <ul className="plain">
                      {diag.sessions.map((s) => (
                        <li key={s.id}>{s.title} <span className="muted">· {ago(s.lastActivityMs)}</span>{" "}
                          <HistoricalTerminalControl h={{ id: s.id, title: s.title, mtimeMs: s.lastActivityMs }} root={cur.path} api={continueApi} />
                        </li>
                      ))}
                    </ul>
                    <p className="muted">{t("Retomar usa `claude --resume` en este worktree, siempre con un clic explícito, y no se ofrece si la sesión parece seguir activa.")}</p>
                  </>
                )}
                {diag.notes.map((n) => <p key={n} className="muted">{n}</p>)}
              </div>
            ))}
          </aside>
        )}
      </div>
      {creating && <CreateWorkspaceDialog root={root} repoRoot={res.repoRoot} onClose={() => setCreating(false)} onDone={(id) => { setCreating(false); setView("active"); setSel(id); load(); }} />}
      {repair && (
        <ConfirmDialog title={t("Reconciliar ubicación")} confirmLabel={t("Reparar vínculo")} busyLabel={t("Reparando…")} busy={repairing} onCancel={() => setRepair(null)} onConfirm={doRepair}>
          <p>{t("Se va a decirle a git que el worktree «{name}» ahora está en:", { name: repair.w.name ?? repair.w.branch ?? "" })}</p>
          <pre className="ws-changes">{repair.path}</pre>
          <p className="muted small">{t("Se ejecuta `git worktree repair` con esa carpeta, solo si su `.git` apunta a este worktree. No mueve ni borra archivos.")}</p>
        </ConfirmDialog>
      )}
    </div>
  );
}
