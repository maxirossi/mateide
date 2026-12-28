// The AI providers as selectable cards, used by the wizard and by the AI settings of a project. Everything shown comes
// from detection in the main process, which runs no inference.
import { useCallback, useEffect, useState } from "react";
import type { ProviderId } from "../autonomous/types.ts";
import type { ProviderState } from "../autonomous/providers/types.ts";
import type { ProviderCard } from "../main/providers.ts";
import { t } from "../i18n/index.ts";
import { AppSelect } from "./AppSelect";
import { openTerminalAt } from "./workspaceActions";
import { BillingPanel, useBilling } from "./ClaudeBilling";

function ClaudeCardBilling() {
  const billing = useBilling("");
  return <BillingPanel cwd="" billing={billing} />;
}

export const STATE: Record<ProviderState, () => string> = {
  NOT_INSTALLED: () => t("No instalado"),
  INSTALLED: () => t("Instalado, sin modelos"),
  AUTHENTICATED: () => t("Con sesión iniciada"),
  AUTHENTICATION_REQUIRED: () => t("Falta iniciar sesión"),
  AVAILABLE: () => t("Disponible"),
  UNAVAILABLE: () => t("No disponible"),
  INCOMPATIBLE_VERSION: () => t("Versión incompatible"),
  RATE_LIMITED: () => t("Límite de uso alcanzado"),
  CONFIGURATION_ERROR: () => t("Error de configuración"),
};

export function useProviders(): { cards: ProviderCard[] | null; busy: boolean; refresh: () => void } {
  const [cards, setCards] = useState<ProviderCard[] | null>(null);
  const [busy, setBusy] = useState(true);
  const refresh = useCallback(() => {
    setBusy(true);
    void window.mate.providersStatus().then(setCards).finally(() => setBusy(false));
  }, []);
  useEffect(refresh, [refresh]);
  return { cards, busy, refresh };
}

export interface ProviderChoice { provider: ProviderId | null; model: string }

/** The model a provider starts with when the person picks it. */
export const firstModel = (card: ProviderCard | undefined): string => (card?.id === "claude-code" ? "default" : (card?.models.find((m) => m.id === "qwen2.5-coder:7b")?.id ?? card?.models[0]?.id ?? ""));

export function ProviderCards({ cards, busy, refresh, value, onChange, allowNone }: {
  cards: ProviderCard[] | null; busy: boolean; refresh: () => void; value: ProviderChoice; onChange: (v: ProviderChoice) => void; allowNone?: boolean;
}) {
  const [shown, setShown] = useState<ProviderId | null>(null);
  if (!cards) return <p className="muted small">{t("Detectando…")}</p>;
  return (
    <div className="provider-cards">
      {cards.map((c) => {
        const active = value.provider === c.id;
        return (
          <div key={c.id} data-provider={c.id} className={`card pad provider-card ${active ? "active" : ""}`}>
            <button className="provider-pick" aria-pressed={active} onClick={() => onChange({ provider: c.id, model: active ? value.model : firstModel(c) })}>
              <b>{c.name}</b> <span className="badge">{STATE[c.state]()}</span>
            </button>
            <p className="muted small">
              {c.id === "claude-code" ? t("Usa la CLI instalada y tu sesión. El código se envía al servicio de Claude.") : t("Modelos instalados en este equipo. La inferencia es local.")}
            </p>
            <table className="small">
              <tbody>
                <tr><td className="muted">{t("Instalado")}</td><td>{c.state === "NOT_INSTALLED" || c.state === "UNAVAILABLE" ? t("no") : t("sí")}</td></tr>
                <tr><td className="muted">{t("Versión")}</td><td className="mono">{c.version ?? "—"}</td></tr>
                {c.authentication && <tr><td className="muted">{t("Sesión")}</td><td>{c.authentication.authenticated ? (c.authentication.method ?? t("sí")) : t("no")}</td></tr>}
                <tr><td className="muted">{t("Ejecución")}</td><td>{c.capabilities.execution === "local" ? t("local") : t("servicio externo")}</td></tr>
                <tr><td className="muted">{t("Modelo")}</td><td className="mono">{active ? value.model : "—"}</td></tr>
              </tbody>
            </table>
            {active && c.models.length > 0 && (
              <AppSelect value={value.model} onChange={(model) => onChange({ provider: c.id, model })} aria-label={t("Modelo")}>
                {c.models.map((m) => <option key={m.id} value={m.id}>{m.id === "default" ? t("El predeterminado de la CLI") : m.label}</option>)}
              </AppSelect>
            )}
            <span className="auto-row">
              <button onClick={() => setShown(shown === c.id ? null : c.id)}>{t("Configurar")}</button>
              <button disabled={busy} onClick={() => { setShown(c.id); refresh(); }}>{busy ? t("Probando…") : t("Probar conexión")}</button>
            </span>
            {shown === c.id && (
              <div className="small">
                {c.id === "claude-code" && c.state === "AVAILABLE" && <ClaudeCardBilling />}
                <p className="auto-wrap">{STATE[c.state]()}</p>
                {c.state !== "AVAILABLE" && <p className="muted auto-wrap">{t("Detalle técnico")}: {c.detail}</p>}
                {c.executable && <p className="muted mono auto-wrap">{c.executable}</p>}
                {c.id === "claude-code" && c.state === "AUTHENTICATION_REQUIRED" && (
                  <button onClick={() => openTerminalAt("", "Claude Code", "claude auth login")}>{t("Iniciar sesión en una terminal")}</button>
                )}
                {c.id === "ollama" && <p className="muted">{t("Los modelos se instalan con Ollama, fuera de MateIDE.")}</p>}
                <p className="muted">{t("La prueba no hace ninguna inferencia: no consume nada.")}</p>
              </div>
            )}
          </div>
        );
      })}
      {allowNone && (
        <div data-provider="none" className={`card pad provider-card ${value.provider === null ? "active" : ""}`}>
          <button className="provider-pick" aria-pressed={value.provider === null} onClick={() => onChange({ provider: null, model: "" })}><b>{t("Sin proveedor de IA")}</b></button>
          <p className="muted small">{t("Crea un proyecto común. La IA se puede configurar después.")}</p>
        </div>
      )}
    </div>
  );
}
