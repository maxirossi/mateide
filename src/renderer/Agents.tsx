import { useCallback, useEffect, useState } from "react";
import type { AgentDef, BundledAgent, InstallAgentsResult } from "../shared";
import { ConfirmDialog } from "./Dialog";
import { pushToast } from "./Toasts";

// "Agentes" section: MateIDE's own agents (orchestrator + backend, frontend, test) and the ones the repo defines in .claude/agents/.
// MateIDE does not run models: invoking an agent types `claude --agent <name>` into a terminal. Installing copies MateIDE's
// agents into the repo only when the button is pressed, and never overwrites without a confirmation.

export function AgentsView({ root, branch, onTerminal, onOpenFile, installRequest = 0 }: { root: string; branch: string | null; onTerminal: (command: string, title: string) => void; onOpenFile: (path: string) => void; /** Bumped by the "Instalar agentes" offer: opens the confirmation. */ installRequest?: number }) {
  const [list, setList] = useState<AgentDef[] | null>(null);
  const [bundled, setBundled] = useState<BundledAgent[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [last, setLast] = useState<Extract<InstallAgentsResult, { ok: true }> | null>(null);
  const [confirmOverwrite, setConfirmOverwrite] = useState<string[] | null>(null);
  const [confirmInstall, setConfirmInstall] = useState(false);
  const readOnly = branch !== null; // a branch viewed without checkout cannot be written to
  useEffect(() => {
    if (installRequest > 0 && !readOnly) setConfirmInstall(true);
  }, [installRequest, readOnly]);

  const reload = useCallback(() => {
    void window.mate.agents(root, branch).then(setList);
    void window.mate.bundledAgents(root).then(setBundled);
    window.dispatchEvent(new Event("mate:agents-changed"));
  }, [root, branch]);
  useEffect(() => {
    setList(null);
    setBundled(null);
    setLast(null);
    reload();
  }, [reload]);

  const install = async (overwrite: boolean) => {
    setBusy(true);
    const r = await window.mate.installAgents(root, overwrite);
    setBusy(false);
    setConfirmOverwrite(null);
    setConfirmInstall(false);
    if (!r.ok) return pushToast({ title: "No se pudo instalar", body: r.error, tone: "warn" });
    setLast(r);
    const n = r.created.length + r.overwritten.length;
    pushToast({ title: n > 0 ? `Agentes instalados (${n})` : "No se instaló nada", body: n > 0 ? ".claude/agents/" : "Ya existen en este repo.", tone: n > 0 ? "ok" : "info" });
    reload();
  };

  const own = new Set(bundled?.map((b) => b.name));
  const others = list?.filter((a) => !own.has(a.name));
  const installedCount = bundled?.filter((b) => b.installed).length ?? 0;
  const existing = bundled?.filter((b) => b.installed).map((b) => b.name) ?? [];

  return (
    <div className="detail">
      <h1>Agentes</h1>
      <p className="muted">Agentes de Claude Code. También podés escribir <span className="mono">@</span> al inicio de una línea en la terminal.</p>

      {list && list.length === 0 && (
        <section className="card pad ag-empty" role="note">
          <strong>Este repo no tiene agentes.</strong>
          <p className="muted">Instalá los agentes básicos de MateIDE (<span className="mono">mate-help</span>, <span className="mono">mate-backend</span>, <span className="mono">mate-frontend</span>, <span className="mono">mate-test</span>) en <span className="mono">.claude/agents/</span>. Antes de copiar nada te muestro los archivos y pido confirmación.</p>
          <button className="primary" disabled={busy || readOnly || !bundled} onClick={() => setConfirmInstall(true)} title={readOnly ? "Estás viendo una rama sin checkout" : undefined}>Instalar agentes básicos</button>
          {readOnly && <p className="muted">Vista de solo lectura de una rama: cambiá a la rama (checkout) para instalar.</p>}
        </section>
      )}

      <h2>Agentes MateIDE</h2>
      <p className="muted"><span className="mono">mate-help</span> orquesta y delega en <span className="mono">mate-backend</span>, <span className="mono">mate-frontend</span> y <span className="mono">mate-test</span>. No dependen de ninguna tecnología: detectan el stack leyendo el repo.</p>
      <div className="links">
        <button className="primary" disabled={busy || readOnly || !bundled} onClick={() => setConfirmInstall(true)} title={readOnly ? "Estás viendo una rama sin checkout" : "Copia los que falten a .claude/agents/ de este repo"}>
          Instalar agentes MateIDE
        </button>
        {installedCount > 0 && <button disabled={busy || readOnly} onClick={() => setConfirmOverwrite(existing)}>Reinstalar (sobrescribir {installedCount})</button>}
      </div>
      {readOnly && <p className="muted">Vista de solo lectura de una rama: cambiá a la rama (checkout) para instalar.</p>}
      {last && (
        <p className="muted">
          {last.created.length > 0 && <>Creados: <span className="mono">{last.created.join(", ")}</span>. </>}
          {last.overwritten.length > 0 && <>Sobrescritos: <span className="mono">{last.overwritten.join(", ")}</span>. </>}
          {last.skipped.length > 0 && <>Omitidos (ya existían): <span className="mono">{last.skipped.join(", ")}</span>.</>}
        </p>
      )}
      {!bundled && <p className="muted">Cargando…</p>}
      {bundled?.map((a) => (
        <section className="card pad" key={a.name}>
          <div className="story-head">
            <strong className="mono">{a.name}</strong>
            <span className="muted">{a.installed ? "instalado en este repo" : "no instalado"}</span>
            <span className="links">
              <button disabled={!a.installed} onClick={() => onTerminal(`claude --agent ${a.name}`, a.name)}>Invocar en una terminal</button>
              {a.installed && <button onClick={() => onOpenFile(`.claude/agents/${a.name}.md`)}>Ver definición</button>}
            </span>
          </div>
          {a.description && <p>{a.description}</p>}
        </section>
      ))}

      <h2>Agentes de este repo</h2>
      {!list && <p className="muted">Cargando…</p>}
      {others && others.length === 0 && <p className="muted">Este repo no define otros agentes en <span className="mono">.claude/agents/</span>.</p>}
      {others?.map((a) => (
        <section className="card pad" key={a.name}>
          <div className="story-head">
            <strong className="mono">{a.name}</strong>
            <span className="links">
              <button onClick={() => onTerminal(`claude --agent ${a.name}`, a.name)}>Invocar en una terminal</button>
              <button onClick={() => onOpenFile(a.path)}>Ver definición</button>
            </span>
          </div>
          {a.description && <p>{a.description}</p>}
        </section>
      ))}

      {confirmInstall && bundled && (
        <ConfirmDialog title="Instalar agentes MateIDE" confirmLabel="Instalar" busy={busy} onConfirm={() => void install(false)} onCancel={() => setConfirmInstall(false)}>
          <p>Se van a crear estos archivos en <span className="mono">.claude/agents/</span> de este repo:</p>
          <ul className="plain">
            {bundled.map((a) => (
              <li key={a.name}><span className="mono">.claude/agents/{a.name}.md</span> <span className="muted">{a.installed ? "(ya existe: se deja como está)" : "(nuevo)"}</span></li>
            ))}
          </ul>
          <p className="muted">Quedan sin commitear en tu working tree. No se pisa ningún archivo existente.</p>
        </ConfirmDialog>
      )}
      {confirmOverwrite && (
        <ConfirmDialog title="Sobrescribir agentes" confirmLabel="Sobrescribir" tone="danger" busy={busy} onConfirm={() => void install(true)} onCancel={() => setConfirmOverwrite(null)}>
          <p>Se van a reemplazar con la versión de MateIDE estos archivos de <span className="mono">.claude/agents/</span>: <span className="mono">{confirmOverwrite.join(", ")}</span>. Los cambios locales que tengan se pierden.</p>
        </ConfirmDialog>
      )}
    </div>
  );
}
