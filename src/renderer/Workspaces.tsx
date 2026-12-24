import { useCallback, useContext, useEffect, useState } from "react";
import { ContinueContext } from "./Continue";
import { HistoricalTerminalControl } from "./TerminalControl";
import type { WorkspaceInfo, WorkspacesResult, WsDiagnosis } from "../shared";
import { CreateWorkspaceDialog } from "./CreateWorkspace";
import { ConfirmDialog } from "./Dialog";
import { pushToast } from "./Toasts";
import { openTerminalAt } from "./workspaceActions";

// Workspaces: cards over the git worktrees of the opened repo. A card is created only when the person adopts a worktree
// (or creates one here). Archiving hides the card and deletes nothing.

type View = "active" | "adopted" | "free" | "archived";
const VIEW_LABEL: Record<View, string> = { active: "Activos", adopted: "Adoptados", free: "Sin adoptar", archived: "Archivados" };

const ago = (ms: number | null) => {
  if (ms === null) return "sin actividad vista";
  const m = Math.max(0, Math.round((Date.now() - ms) / 60000));
  return m < 1 ? "hace instantes" : m < 60 ? `hace ${m} min` : m < 2880 ? `hace ${Math.round(m / 60)} h` : `hace ${Math.round(m / 1440)} d`;
};

const problem = (w: WorkspaceInfo): string | null =>
  w.orphan ? "Git ya no conoce este worktree (se podó o se borró fuera de MateIDE)." : w.missing ? "La carpeta no existe (¿se movió o se borró?). Git todavía la lista." : w.prunable ? `Git la marca como podable: ${w.prunable}.` : w.bare ? "Repositorio bare: no tiene árbol de trabajo." : null;

const matches = (w: WorkspaceInfo, view: View) =>
  view === "archived" ? w.archived : view === "adopted" ? w.adopted && !w.archived : view === "free" ? !w.adopted : !w.archived;

export function WorkspacesView({ root, gitRef }: { root: string; gitRef: string | null }) {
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

  if (!res) return <p className="muted pad">Leyendo worktrees…</p>;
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
        <input aria-label="Filtrar workspaces" placeholder="Filtrar por nombre, rama o ruta" value={filter} onChange={(e) => setFilter(e.target.value)} />
        <button onClick={load} disabled={busy}>{busy ? "Actualizando…" : "Actualizar"}</button>
        <button className="primary" onClick={() => setCreating(true)}>Crear workspace…</button>
        <span className="muted small">Consultado {new Date(res.queriedAt).toLocaleTimeString()}</span>
      </div>
      <div className="ws-views" role="tablist" aria-label="Vista de workspaces">
        {(Object.keys(VIEW_LABEL) as View[]).map((v) => (
          <button key={v} role="tab" aria-selected={view === v} className={view === v ? "active" : ""} onClick={() => setView(v)}>{VIEW_LABEL[v]} <span className="muted">{count(v)}</span></button>
        ))}
      </div>
      {res.storeProblem && <p className="error small">{res.storeProblem}</p>}
      {gitRef && <p className="muted small">Estás viendo un branch sin checkout: los worktrees y sus cambios son los reales del disco, no los de ese branch.</p>}
      <div className="ws-body">
        <table className="ws-table">
          <thead>
            <tr><th>Workspace</th><th>Ruta</th><th>Cambios</th><th>Sesiones / terminales</th><th>Actividad</th></tr>
          </thead>
          <tbody>
            {rows.map((w) => {
              const p = problem(w);
              return (
                <tr key={w.id} className={`clickable${w.id === sel ? " selected" : ""}`} onClick={() => setSel(w.id)} tabIndex={0} onKeyDown={(e) => (e.key === "Enter" || e.key === " ") && setSel(w.id)}>
                  <td>
                    <strong>{w.name ?? w.branch ?? (w.detached ? `(HEAD desacoplado ${w.head})` : "—")}</strong>
                    {w.name && w.branch && w.name !== w.branch && <span className="muted small"> · {w.branch}</span>}
                    {w.current && <span className="badge"> abierto aquí</span>}
                    {!w.adopted && <span className="muted small"> · sin adoptar</span>}
                    {p && <div className="error small">{p}</div>}
                    {w.locked && <div className="muted small">Bloqueado: {w.locked}</div>}
                  </td>
                  <td className="mono small">{w.path}</td>
                  <td className="small">{w.changes === null ? <span className="muted">No leído</span> : w.changes.tracked + w.changes.untracked === 0 ? <span className="muted">Limpio</span> : `${w.changes.tracked} versionados · ${w.changes.untracked} sin versionar`}</td>
                  <td className="small">{w.liveSessions} · {w.terminals}</td>
                  <td className="small muted">{ago(w.lastActivityMs)}</td>
                </tr>
              );
            })}
            {rows.length === 0 && <tr><td colSpan={5} className="muted">{view === "adopted" ? "Todavía no adoptaste ningún worktree: elegí uno de «Sin adoptar» o creá uno." : "Ningún worktree coincide."}</td></tr>}
          </tbody>
        </table>
        {cur && (
          <aside className="ws-detail" aria-label="Detalle del workspace">
            <h2>{cur.name ?? cur.branch ?? "Sin rama"}</h2>
            <p className="mono small">{cur.path}</p>
            <p className="small">Rama <span className="mono">{cur.branch ?? "—"}</span> · commit <span className="mono">{cur.head || "—"}</span> · Disco: <span className="muted">No medido</span></p>
            {problem(cur) && <p className="error small">{problem(cur)}</p>}

            {!cur.adopted && (
              <div className="ws-adopt">
                <p className="small muted">Adoptar crea la ficha en MateIDE. No mueve archivos ni cambia la rama.</p>
                <input aria-label="Nombre del workspace" placeholder={cur.branch ?? "Nombre"} value={adoptName} onChange={(e) => setAdoptName(e.target.value)} />
                <button className="primary" disabled={!usable} onClick={() => act(window.mate.workspaceAdopt(root, cur.path, adoptName))}>Adoptar</button>
              </div>
            )}

            <p className="small">Sesiones de Claude con actividad reciente que MateIDE ve: {cur.liveSessions}. Terminales de esta ventana: {cur.terminals}. La actividad de otros programas no se ve.</p>
            <div className="ws-actions">
              <button disabled={!usable} onClick={() => openTerminalAt(cur.path, cur.name ?? cur.branch ?? "worktree")}>Abrir terminal aquí</button>
              {!cur.current && <button disabled={!usable} onClick={() => void window.mate.workspaceOpen(root, cur.path).then((r) => !r.ok && pushToast({ title: "Workspace", body: r.error ?? "No se pudo abrir.", tone: "warn" }))}>Abrir en otra ventana</button>}
              <button disabled={!usable} onClick={() => showChanges(cur)}>Ver cambios</button>
              <button disabled={!usable} onClick={() => diagnose(cur)}>Diagnóstico de limpieza</button>
              {(cur.missing || cur.orphan) && !cur.bare && (
                <button onClick={() => void window.mate.pickFolder().then((p) => p && setRepair({ w: cur, path: p }))}>Reconciliar ubicación…</button>
              )}
              {cur.adopted && <button onClick={() => act(window.mate.workspaceArchive(root, cur.id, !cur.archived))}>{cur.archived ? "Restaurar ficha" : "Archivar ficha"}</button>}
            </div>
            {cur.adopted && !cur.archived && <p className="muted small">Archivar oculta la ficha de las vistas activas; no borra código ni detiene procesos.</p>}

            {changes && ("error" in changes ? <p className="error small">{changes.error}</p> : changes.lines.length === 0 ? <p className="muted small">Sin cambios.</p> : (
              <pre className="ws-changes">{changes.lines.join("\n")}{changes.truncated ? "\n…" : ""}</pre>
            ))}
            {diag && ("error" in diag ? <p className="error small">{diag.error}</p> : (
              <div className="ws-diag small">
                <strong>Diagnóstico (no elimina nada)</strong>
                <ul className="plain">
                  <li>Cambios locales: {diag.changes ? `${diag.changes.tracked} versionados, ${diag.changes.untracked} sin versionar` : "no leídos"}</li>
                  <li>Bloqueo: {diag.locked ?? "ninguno"}</li>
                  <li>Upstream: {diag.upstream ?? "sin upstream"}{diag.unpushed !== null ? ` · ${diag.unpushed} commit(s) sin publicar` : ""}</li>
                  <li>Dentro de {diag.defaultBranch ?? "la rama principal"}: {diag.reachableFromDefault === null ? "no se pudo comprobar" : diag.reachableFromDefault ? "sí (HEAD es ancestro)" : "no detectado"}</li>
                  <li>Terminales en esta ventana: {diag.terminals}</li>
                </ul>
                {diag.sessions.length > 0 && (
                  <>
                    <strong>Sesiones conocidas</strong>
                    <ul className="plain">
                      {diag.sessions.map((s) => (
                        <li key={s.id}>{s.title} <span className="muted">· {ago(s.lastActivityMs)}</span>{" "}
                          <HistoricalTerminalControl h={{ id: s.id, title: s.title, mtimeMs: s.lastActivityMs }} root={cur.path} api={continueApi} />
                        </li>
                      ))}
                    </ul>
                    <p className="muted">Retomar usa `claude --resume` en este worktree, siempre con un clic explícito, y no se ofrece si la sesión parece seguir activa.</p>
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
        <ConfirmDialog title="Reconciliar ubicación" confirmLabel="Reparar vínculo" busyLabel="Reparando…" busy={repairing} onCancel={() => setRepair(null)} onConfirm={doRepair}>
          <p>Se va a decirle a git que el worktree «{repair.w.name ?? repair.w.branch}» ahora está en:</p>
          <pre className="ws-changes">{repair.path}</pre>
          <p className="muted small">Se ejecuta `git worktree repair` con esa carpeta, solo si su `.git` apunta a este worktree. No mueve ni borra archivos.</p>
        </ConfirmDialog>
      )}
    </div>
  );
}
