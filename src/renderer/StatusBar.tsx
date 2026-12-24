import type { ReactNode } from "react";
import type { BranchRef, RepoSnapshot, RepoStatus } from "../shared";
import { Icon, SquareTerminal } from "./icons";
import { ClaudeAccountItem } from "./ClaudeAccountItem";
import { ago, homeShort } from "./Status";
import { t } from "../i18n/index.ts";

export type SyncView = { status: string; message?: string } | null;

interface Props {
  snapshot: RepoSnapshot;
  status: RepoStatus | null;
  branch: BranchRef | null;
  sync: SyncView;
  sectionLabel: string;
  viewInfo: string[] | null;
  onBranch: () => void;
  onSync: () => void;
  /** Terminal panel: shown/hidden state, how many terminals are open, and the toggle. */
  termOpen: boolean;
  termCount: number;
  onTerminal: () => void;
  /** The notification bell (FL-06), always visible. */
  bell?: ReactNode;
}

const copy = (text: string) => void navigator.clipboard.writeText(text);

/** VS Code-style bottom bar: branch and sync on the left, problems, view facts and repo info on the right. */
export function StatusBar({ snapshot, status, branch, sync, sectionLabel, viewInfo, onBranch, onSync, termOpen, termCount, onTerminal, bell }: Props) {
  const readonly = !!branch;
  const syncing = sync?.status === "running";
  const dirty = status && status.changed > 0 ? "*" : "";
  const name = status?.branch || branch?.name || "…";
  const lc = status?.lastCommit;

  return (
    <footer className={`statusbar ${readonly ? "readonly" : ""}`} role="contentinfo">
      <div className="group">
        <button className="sb-item" onClick={onBranch} title={readonly ? t("Viendo {name} sin checkout. Clic para cambiar de branch.", { name }) : t("Branch actual: {name}. Clic para cambiar de branch.", { name })}>
          <span aria-hidden>⎇</span>
          {status?.detached ? `HEAD ${status.head}` : name}
          {dirty}
        </button>
        {status && (
          <button
            className="sb-item"
            onClick={onSync}
            disabled={syncing}
            title={
              syncing
                ? t("Actualizando desde el remoto…")
                : status.upstream
                  ? t("Upstream {upstream}: {behind} por traer, {ahead} por subir. Clic para traer cambios (solo fast-forward).", { upstream: status.upstream, behind: status.behind, ahead: status.ahead })
                  : t("Sin upstream configurado. Clic para intentar actualizar.")
            }
          >
            <span className={syncing ? "sb-spin" : ""} aria-hidden>⟳</span>
            {status.upstream ? `${status.behind}↓ ${status.ahead}↑` : t("sin upstream")}
          </button>
        )}
        {status && status.changed > 0 && <span className="sb-item" title={t("{n} archivo(s) con cambios sin commitear", { n: status.changed })}>● {status.changed === 1 ? t("{n} cambio", { n: status.changed }) : t("{n} cambios", { n: status.changed })}</span>}
        <button className="sb-item" onClick={onTerminal} aria-pressed={termOpen} title={`${termOpen ? t("Ocultar la terminal (Ctrl+`)") : t("Mostrar la terminal (Ctrl+`)")}${termCount ? ` · ${termCount === 1 ? t("{n} abierta", { n: termCount }) : t("{n} abiertas", { n: termCount })}` : ""}`}>
          <Icon icon={SquareTerminal} size={14} /> Terminal{termCount > 0 ? ` ${termCount}` : ""}
        </button>
        {sync && sync.status !== "running" && sync.message && <span className="sb-item" title={sync.message}>{sync.status === "failed" || sync.status === "skipped" ? "ⓘ" : "✓"} {sync.message}</span>}
      </div>
      <div className="group right">
        {bell}
        <ClaudeAccountItem />
        {viewInfo?.map((info, i) => <span key={i} className="sb-item">{info}</span>)}
        <span className="sb-item" title={t("Sección actual")}>{sectionLabel}</span>
        <span className="sb-item" title={readonly ? t("Leído de git sin hacer checkout: no se toca tu carpeta de trabajo") : t("Datos de tu carpeta de trabajo")}>{readonly ? t("Solo lectura") : t("Carpeta de trabajo")}</span>
        {lc && (
          <span className="sb-item" title={`${lc.hash} · ${lc.author}\n${lc.subject}`}>
            {lc.hash} · {ago(lc.when)}
          </span>
        )}
        {status && status.worktrees > 1 && <span className="sb-item" title={t("Worktrees del repo")}>⑂ {status.worktrees}</span>}
        <button className="sb-item" onClick={() => copy(snapshot.root)} title={`${snapshot.root}\n${t("Clic para copiar la ruta")}`}>{homeShort(snapshot.root)}</button>
        <span className="sb-item" title={t("Versión de MateIDE")}>MateIDE {status?.version ? `v${status.version}` : ""}</span>
      </div>
    </footer>
  );
}
