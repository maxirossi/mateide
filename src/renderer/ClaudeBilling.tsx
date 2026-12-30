import { useCallback, useEffect, useState } from "react";
import type { BillingReport } from "../billing/claudeBillingPolicy.ts";
import type { NativeState } from "../claudeNative/project.ts";
import { openTerminalAt } from "./workspaceActions";
import { t } from "../i18n/index.ts";

/** What the billing policy knows. Plan and session are shown only when the CLI reported them. */
export function useBilling(cwd: string) {
  const [report, setReport] = useState<BillingReport | null>(null);
  const refresh = useCallback(() => void window.mate.billingStatus(cwd).then(setReport), [cwd]);
  useEffect(refresh, [refresh]);
  return { report, refresh, setReport };
}

export function BillingPanel({ cwd, billing }: { cwd: string; billing: ReturnType<typeof useBilling> }) {
  const { report: r, refresh, setReport } = billing;
  if (!r) return <p className="muted small">{t("Comprobando la facturación de Claude…")}</p>;
  const rows: [string, string][] = [
    [t("Proveedor"), "Claude Code CLI"],
    [t("Suscripción"), r.plan ?? t("no verificada")],
    [t("Autenticación"), r.authentication ? "Claude.ai" : t("no verificada")],
    [t("Política de facturación"), "Subscription only"],
    [t("Créditos de uso"), r.usageCredits === "user_confirmed_disabled" ? t("desactivados, confirmado por vos") : t("sin confirmar")],
    ["API key", r.apiKey === "detected" ? t("detectada") : t("no detectada")],
    [t("Cambio automático a cobro"), t("desactivado")],
  ];
  const problems = r.blocks.filter((b) => b.code !== "unconfirmed");
  return (
    <div className="billing">
      <table className="small">
        <tbody>{rows.map(([label, value]) => <tr key={label}><td className="muted">{label}</td><td>{value}</td></tr>)}</tbody>
      </table>
      {problems.map((b) => <p key={b.detail} className="error small auto-wrap">{b.detail}</p>)}
      <span className="auto-row">
        {r.usageCredits === "user_confirmed_disabled"
          ? <button onClick={() => void window.mate.billingRevoke().then(refresh)}>{t("Revocar la confirmación")}</button>
          : <button disabled={problems.length > 0} onClick={() => void window.mate.billingConfirm(cwd).then(setReport)}>{t("Confirmar créditos desactivados…")}</button>}
        <button onClick={refresh}>{t("Volver a comprobar")}</button>
      </span>
    </div>
  );
}

const STATUS = { running: () => t("en curso"), paused_usage_limit: () => "PAUSED_USAGE_LIMIT", interrupted: () => t("interrumpido"), finished: () => t("terminado"), paused: () => t("en pausa"), cancelled: () => t("cancelado") };

/** The main mode: an ordinary interactive Claude Code session with MateIDE's agents, skills and hook. */
export function ClaudeNative({ workspace, billing }: { workspace: string; billing: ReturnType<typeof useBilling> }) {
  const [state, setState] = useState<NativeState | null>(null);
  const [note, setNote] = useState("");
  const load = useCallback(() => void (workspace ? window.mate.nativeState(workspace).then(setState) : setState(null)), [workspace]);
  useEffect(() => {
    setNote("");
    load();
    const timer = setInterval(load, 4000);
    return () => clearInterval(timer);
  }, [load]);
  const install = async () => {
    const res = await window.mate.nativeInstall(workspace);
    setNote(res.ok ? t("Instalado: {n} archivos. Ya existían y no se tocaron: {k}.", { n: res.created.length, k: res.kept.length }) : res.error);
    load();
  };
  return (
    <div className="card pad">
      <b>{t("Claude Code · Terminal nativa")}</b> <span className="badge">{t("Principal")}</span>
      <BillingPanel cwd={workspace} billing={billing} />
      <p className="muted small">{t("Instalá los agentes en la carpeta elegida, abrí Claude Code y escribí /mate-start seguido del pedido. Para seguir después de una pausa: /mate-resume.")}</p>
      {!workspace && <p className="error small">{t("Primero elegí la carpeta abajo, con «Carpeta vacía o proyecto de MateIDE…».")}</p>}
      {state?.agents && !state.installed && <p className="small">{t("El proyecto ya tiene los agentes. Faltan las skills /mate-start y /mate-resume y el hook.")}</p>}
      <span className="auto-row">
        <button disabled={!workspace} onClick={() => void install()}>{state?.installed || state?.agents ? t("Completar la instalación") : t("Instalar agentes y skills en el proyecto")}</button>
        <button disabled={!workspace || !state?.installed || !billing.report?.allowed} onClick={() => openTerminalAt(workspace, "Claude Code", "claude")}>{t("Abrir Claude Code")}</button>
      </span>
      {note && <p className="small auto-wrap">{note}</p>}
      {!!state?.runs.length && (
        <table className="auto-table small">
          <tbody>
            {state.runs.map((r) => (
              <tr key={r.id}>
                <td className="mono">{STATUS[r.status]?.() ?? r.status}</td>
                <td className="auto-wrap">{r.requirement}{r.reason && <div className="muted">{r.reason}</div>}</td>
                <td>{t("{done}/{total} tareas · {n} delegaciones", { done: r.done, total: r.total, n: r.delegations })}</td>
                <td className="muted">{r.lastAgent ?? "—"}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </div>
  );
}
