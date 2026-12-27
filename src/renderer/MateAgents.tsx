// The MateIDE catalog inside the Agents screen: built-in definitions, what the open project has, and copies.
import { useCallback, useEffect, useState } from "react";
import { agentMarkdown, CATALOG, CORE_IDS, permissionsFor, PRESETS, type CatalogAgent } from "../project/catalog.ts";
import type { AgentDef, ProjectInfo } from "../shared";
import { t } from "../i18n/index.ts";
import { useLang } from "../i18n/useLang.ts";
import { AppSelect } from "./AppSelect";
import { Dialog } from "./Dialog";

export function MateAgents({ root, claudeAgents }: { root: string; claudeAgents: AgentDef[] }) {
  useLang();
  const [info, setInfo] = useState<ProjectInfo | null>(null);
  const [copies, setCopies] = useState<string[]>([]);
  const [viewing, setViewing] = useState<CatalogAgent | null>(null);
  const [running, setRunning] = useState(false);
  const [message, setMessage] = useState<string | null>(null);

  const load = useCallback(async () => {
    setInfo(await window.mate.projectInfo(root));
    const res = await window.mate.repoFiles(root, null);
    const files = res.ok ? res.files : [];
    setCopies(files.filter((f) => f.startsWith(".mateide/agents/") && f.endsWith(".md")).map((f) => f.slice(16, -3)));
    setRunning((await window.mate.aiEnabled()) && (await window.mate.aiActive()) !== null);
  }, [root]);
  useEffect(() => void load(), [load]);

  const setAgents = async (ids: string[]) => {
    await window.mate.projectSetAgents(root, ids);
    await load();
  };
  const copy = async (id: string, target: "mateide" | "claude") => {
    const res = await window.mate.projectCopyAgent(root, id, target);
    setMessage(res.ok ? t("Copiado a {path}", { path: res.path }) : res.error);
    await load();
  };

  const custom = copies.filter((id) => !CATALOG.some((a) => a.id === id));
  return (
    <section className="mate-agents">
      <div className="usage-head">
        <h2>{t("Catálogo nativo de MateIDE")}</h2>
        {info && (
          <AppSelect size="compact" value="" placeholder={t("Aplicar un preset…")} disabled={running} aria-label={t("Aplicar un preset…")} onChange={(v) => void setAgents([...PRESETS[v as keyof typeof PRESETS].extra])}>
            {Object.entries(PRESETS).map(([id, p]) => <option key={id} value={id}>{p.name}</option>)}
          </AppSelect>
        )}
      </div>
      <p className="muted small">{info ? t("Proyecto creado con MateIDE: podés activar o desactivar los especialistas.") : t("Carpeta no creada con MateIDE: se muestra el catálogo incluido.")}</p>
      {message && <p className="small mono">{message}</p>}
      <table className="auto-table">
        <tbody>
          {CATALOG.map((a) => {
            const active = info ? info.agents.includes(a.id) : a.category === "core";
            return (
              <tr key={a.id}>
                <td>
                  <b>{a.displayName}</b> <span className="badge">{t("Incluido")}</span> {copies.includes(a.id) && <span className="badge">{t("En el proyecto")}</span>} {claudeAgents.some((c) => c.name === a.id) && <span className="badge">Claude Code</span>}
                  <div className="muted small">{a.description}</div>
                  <div className="muted small mono">{a.category} · Ollama · {a.role === "orchestrator" ? t("sin modelo (código)") : (info?.model ?? t("el de la ejecución"))} · {permissionsFor(a).join(", ") || "—"}</div>
                </td>
                <td className="small mono">{active ? (running ? t("activo (ejecución en curso)") : t("activo")) : t("inactivo")}</td>
                <td>
                  <div className="auto-row">
                    <button onClick={() => setViewing(a)}>{t("Ver")}</button>
                    {info && !CORE_IDS.includes(a.id) && <button disabled={running} onClick={() => void setAgents(active ? info.agents.filter((x) => x !== a.id) : [...info.agents, a.id])}>{active ? t("Desactivar") : t("Activar")}</button>}
                    {!copies.includes(a.id) && <button onClick={() => void copy(a.id, "mateide")}>{t("Copiar al proyecto")}</button>}
                    <button onClick={() => void copy(a.id, "claude")}>{t("Exportar a Claude Code")}</button>
                  </div>
                </td>
              </tr>
            );
          })}
          {custom.map((id) => (
            <tr key={id}><td><b>{id}</b> <span className="badge">{t("Personalizado")}</span><div className="muted small">{t("Definición del proyecto: MateIDE no la ejecuta.")}</div></td><td /><td /></tr>
          ))}
        </tbody>
      </table>
      {viewing && (
        <Dialog title={viewing.displayName} onClose={() => setViewing(null)}>
          <pre className="wiz-files mono">{agentMarkdown(viewing)}</pre>
        </Dialog>
      )}
    </section>
  );
}
