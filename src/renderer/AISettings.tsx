// AI settings of a project: provider, model, preset, per-agent choices and the authorization of an external service.
// A change applies to new runs only: a run keeps the provider it started with.
import { useEffect, useState } from "react";
import { AGENTS } from "../autonomous/agents.ts";
import { defaultAIConfig, PROVIDER_NAMES, type AIConfig } from "../autonomous/providers/config.ts";
import type { PermissionRecord, ProviderId } from "../autonomous/types.ts";
import type { ProjectAI } from "../main/providers.ts";
import { PRESETS } from "../project/catalog.ts";
import { t } from "../i18n/index.ts";
import { useLang } from "../i18n/useLang.ts";
import { AppSelect } from "./AppSelect";
import { Dialog } from "./Dialog";
import { firstModel, ProviderCards, useProviders } from "./ProviderCards";

const OVERRIDABLE = AGENTS.filter((a) => a.enabled && a.role !== "orchestrator");

export function AISettings({ workspace, onClose, onSaved }: { workspace: string; onClose: () => void; onSaved: () => void }) {
  useLang();
  const { cards, busy, refresh } = useProviders();
  const [project, setProject] = useState<ProjectAI | null>(null);
  const [config, setConfig] = useState<AIConfig | null>(null);
  const [permissions, setPermissions] = useState<PermissionRecord[]>([]);
  const [error, setError] = useState<string | null>(null);

  const load = () => {
    void window.mate.providersProject(workspace).then((p) => {
      setProject(p);
      setConfig((current) => current ?? p.config);
    });
    void window.mate.aiEnabled().then(async (on) => {
      if (on) setPermissions((await window.mate.aiPermissions()).filter((r) => !r.revokedAt && r.persistenceScope === "workspace"));
    });
  };
  useEffect(load, [workspace]);

  const change = (patch: Partial<AIConfig>) => setConfig((c) => ({ ...(c ?? defaultAIConfig("ollama", "")), ...patch }));
  const save = async () => {
    if (!config?.defaultModel) return setError(t("Elegí un proveedor y un modelo."));
    if (!(await window.mate.providersSave(workspace, config))) return setError(t("No se pudo guardar: la carpeta no es un proyecto creado con MateIDE."));
    onSaved();
    onClose();
  };

  const external: ProviderId = "claude-code";
  const override = (agent: string, provider: string) => {
    const agents = { ...(config?.agents ?? {}) };
    if (provider === "inherit") delete agents[agent];
    else agents[agent] = { provider: provider as ProviderId, model: firstModel(cards?.find((c) => c.id === provider)) };
    change({ agents });
  };

  return (
    <Dialog title={t("Inteligencia artificial del proyecto")} onClose={onClose}>
      <p className="muted small mono auto-wrap">{workspace}</p>
      {project && !project.isProject && <p className="error">{t("Solo los proyectos creados con MateIDE guardan su configuración.")}</p>}
      <h3>{t("Proveedor predeterminado")}</h3>
      <ProviderCards cards={cards} busy={busy} refresh={refresh} value={{ provider: config?.defaultProvider ?? null, model: config?.defaultModel ?? "" }}
        onChange={(v) => v.provider && change({ defaultProvider: v.provider, defaultModel: v.model })} />

      <div className="wiz-form">
        <label>{t("Equipo de agentes")}
          <AppSelect value={config?.agentPreset ?? "minimal"} onChange={(agentPreset) => change({ agentPreset })} aria-label={t("Equipo de agentes")}>
            {Object.entries(PRESETS).map(([id, p]) => <option key={id} value={id}>{p.name}</option>)}
          </AppSelect>
        </label>
        <p className="muted small">{t("Modo de ejecución: autónomo, un agente a la vez, sin cambiar de proveedor por su cuenta.")}</p>
      </div>

      <h3>{t("Proveedor por agente")}</h3>
      <table className="auto-table">
        <tbody>
          {OVERRIDABLE.map((a) => (
            <tr key={a.id}>
              <td>{a.displayName}</td>
              <td>
                <AppSelect value={config?.agents[a.id]?.provider ?? "inherit"} onChange={(v) => override(a.id, v)} aria-label={a.displayName}>
                  <option value="inherit">{t("Heredar")}</option>
                  <option value="claude-code">{PROVIDER_NAMES["claude-code"]}</option>
                  <option value="ollama">{PROVIDER_NAMES.ollama}</option>
                </AppSelect>
              </td>
              <td className="mono small">{config?.agents[a.id]?.model ?? "—"}</td>
            </tr>
          ))}
        </tbody>
      </table>

      <h3>{t("Permisos")}</h3>
      <p className="small">
        {PROVIDER_NAMES[external]}: {project?.authorized.includes(external) ? t("autorizado para esta carpeta") : t("no autorizado")}{" "}
        {project?.authorized.includes(external)
          ? <button onClick={() => void window.mate.providersRevoke(workspace, external).then(load)}>{t("Revocar")}</button>
          : <button onClick={() => void window.mate.providersAuthorize(workspace, external).then(load)}>{t("Autorizar")}</button>}
      </p>
      {permissions.map((p) => (
        <p key={p.id} className="small auto-wrap">
          {p.agentId} · {p.capability} · {p.decision} · <span className="mono">{p.resourceScope}</span>{" "}
          <button onClick={() => void window.mate.aiRevoke(p.id).then(load)}>{t("Revocar")}</button>
        </p>
      ))}

      <p className="muted small">{t("Los límites de cada ejecución se eligen al iniciarla. Los cambios valen para las ejecuciones nuevas.")}</p>
      {error && <p className="error">{error}</p>}
      <div className="dialog-actions">
        <button onClick={onClose}>{t("Cancelar")}</button>
        <button className="primary" disabled={!project?.isProject} onClick={() => void save()}>{t("Guardar")}</button>
      </div>
    </Dialog>
  );
}
