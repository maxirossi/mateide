import { useEffect, useState } from "react";
import type { HealthIssue, HealthResult } from "../shared";
import { useStatusInfo } from "./Status";

// "Salud": read-only checks of the repo's Claude Code setup and of the tools MateIDE needs. It points at what to look at; it fixes nothing.

const LEVEL = { error: ["✕", "err-flag"], warn: ["⚠", "g-warn"], ok: ["✓", "g-ok"] } as const;

export function HealthView({ root, branch, onOpenFile }: { root: string; branch: string | null; onOpenFile: (path: string) => void }) {
  const [res, setRes] = useState<HealthResult | null>(null);
  const [busy, setBusy] = useState(false);
  const run = () => {
    setBusy(true);
    void window.mate.health(root, branch).then((r) => (setRes(r), setBusy(false)));
  };
  useEffect(run, [root, branch]); // eslint-disable-line react-hooks/exhaustive-deps
  const errors = res?.ok ? res.issues.filter((i) => i.level === "error").length : 0;
  const warns = res?.ok ? res.issues.filter((i) => i.level === "warn").length : 0;
  useStatusInfo(res?.ok ? [`${errors} errores`, `${warns} avisos`] : []);
  if (!res) return <p className="muted pad-page">Revisando…</p>;
  if (!res.ok) return <p className="error pad-page">{res.error}</p>;
  const row = (i: HealthIssue, n: number) => (
    <tr key={n} className={i.path ? "clickable" : ""} onClick={() => i.path && onOpenFile(i.path)} title={i.path ? `Abrir ${i.path}` : undefined}>
      <td className="nowrap"><span className={LEVEL[i.level][1]}>{LEVEL[i.level][0]}</span></td>
      <td className="nowrap muted">{i.scope}</td>
      <td>{i.message}{i.path && <div className="mono muted small">{i.path}</div>}</td>
    </tr>
  );
  return (
    <div className="health-page">
      <div className="detail">
        <h1>Salud</h1>
        <p className="muted">Revisa las herramientas que usa MateIDE y la configuración de Claude Code del repo (agentes, comandos, skills, hooks, memoria). Solo lectura: indica qué mirar, no arregla nada.{branch ? " Estás viendo una rama sin checkout: se revisan sus archivos commiteados." : ""}</p>
        <div className="stats">
          <div><div className="label">Errores</div><span className={errors ? "err-flag" : ""}>{errors}</span></div>
          <div><div className="label">Avisos</div>{warns}</div>
          <div><div className="label">Revisado</div>{new Date(res.checkedAt).toLocaleTimeString()}</div>
        </div>
        <button onClick={run} disabled={busy}>{busy ? "Revisando…" : "Volver a revisar"}</button>
        <section className="card"><table><tbody>{res.issues.map(row)}</tbody></table></section>
      </div>
    </div>
  );
}
