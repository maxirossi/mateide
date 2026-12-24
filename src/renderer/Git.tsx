import { useEffect, useState } from "react";
import type { BranchRef, BranchesResult, RepoStatus } from "../shared";
import { ago } from "./Status";
import { t } from "../i18n/index.ts";

// "Git" section: the state of the repo at a glance and its branches. Switching a branch goes through the same dialog as the
// sidebar picker (checkout or read-only view); nothing here writes to the repo by itself.

export function GitView({ root, status, onPick, onSync }: { root: string; status: RepoStatus | null; onPick: (b: BranchRef) => void; onSync: () => void }) {
  const [res, setRes] = useState<BranchesResult | null>(null);
  const [q, setQ] = useState("");
  useEffect(() => {
    setRes(null);
    void window.mate.branches(root).then(setRes);
  }, [root, status?.branch]);

  const lc = status?.lastCommit;
  const list = res?.ok ? res.branches.filter((b) => b.name.toLowerCase().includes(q.trim().toLowerCase())) : [];
  return (
    <div className="detail">
      <h1>Git</h1>
      {!status ? <p className="muted">{t("Leyendo el repo…")}</p> : (
        <div className="summary">
          <div><div className="label">Branch</div><div className="mono">{status.detached ? `HEAD ${status.head}` : status.branch}</div></div>
          <div>
            <div className="label">Upstream</div>
            <div>{status.upstream ? <><span className="mono">{status.upstream}</span> · {status.behind}↓ {status.ahead}↑</> : <span className="muted">{t("sin upstream")}</span>}</div>
          </div>
          <div><div className="label">{t("Cambios sin commitear")}</div><div>{status.changed}</div></div>
          <div><div className="label">Worktrees</div><div>{status.worktrees}</div></div>
        </div>
      )}
      {lc && <p className="muted"><span className="mono">{lc.hash}</span> · {lc.subject} · {lc.author} · {ago(lc.when)}</p>}
      <p><button onClick={onSync} title={t("Trae cambios del remoto solo si es fast-forward")}>{t("Traer cambios (fast-forward)")}</button></p>
      <h2>Branches</h2>
      <input className="search" placeholder={t("Filtrar branches…")} value={q} onChange={(e) => setQ(e.target.value)} />
      {!res && <p className="muted">{t("Cargando…")}</p>}
      {res && !res.ok && <p className="error">{res.error}</p>}
      {res?.ok && (
        <ul className="plain">
          {list.map((b) => (
            <li key={b.ref}>
              <button className="linklike" onClick={() => onPick(b)} title={t("Elegir cómo abrir este branch")}>
                <span className="mono">{b.name}</span>
                {b.name === res.current && <span className="muted"> · {t("actual")}</span>}
                {b.remote && <span className="muted"> · {t("remoto")}</span>}
              </button>
            </li>
          ))}
          {list.length === 0 && <li className="muted">{t("Sin resultados.")}</li>}
        </ul>
      )}
    </div>
  );
}
