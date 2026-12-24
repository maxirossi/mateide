import type { ReactNode } from "react";
import type { BranchRef, RepoSnapshot, RepoStatus } from "../shared";
import { Icon, SquareTerminal } from "./icons";
import { ClaudeAccountItem } from "./ClaudeAccountItem";
import { ago, homeShort } from "./Status";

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
        <button className="sb-item" onClick={onBranch} title={readonly ? `Viendo ${name} sin checkout. Clic para cambiar de branch.` : `Branch actual: ${name}. Clic para cambiar de branch.`}>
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
                ? "Actualizando desde el remoto…"
                : status.upstream
                  ? `Upstream ${status.upstream}: ${status.behind} por traer, ${status.ahead} por subir. Clic para traer cambios (solo fast-forward).`
                  : "Sin upstream configurado. Clic para intentar actualizar."
            }
          >
            <span className={syncing ? "sb-spin" : ""} aria-hidden>⟳</span>
            {status.upstream ? `${status.behind}↓ ${status.ahead}↑` : "sin upstream"}
          </button>
        )}
        {status && status.changed > 0 && <span className="sb-item" title={`${status.changed} archivo(s) con cambios sin commitear`}>● {status.changed} cambio{status.changed === 1 ? "" : "s"}</span>}
        <button className="sb-item" onClick={onTerminal} aria-pressed={termOpen} title={`${termOpen ? "Ocultar" : "Mostrar"} la terminal (Ctrl+\`)${termCount ? ` · ${termCount} abierta${termCount === 1 ? "" : "s"}` : ""}`}>
          <Icon icon={SquareTerminal} size={14} /> Terminal{termCount > 0 ? ` ${termCount}` : ""}
        </button>
        {sync && sync.status !== "running" && sync.message && <span className="sb-item" title={sync.message}>{sync.status === "failed" || sync.status === "skipped" ? "ⓘ" : "✓"} {sync.message}</span>}
      </div>
      <div className="group right">
        {bell}
        <ClaudeAccountItem />
        {viewInfo?.map((t, i) => <span key={i} className="sb-item">{t}</span>)}
        <span className="sb-item" title="Sección actual">{sectionLabel}</span>
        <span className="sb-item" title={readonly ? "Leído de git sin hacer checkout: no se toca tu carpeta de trabajo" : "Datos de tu carpeta de trabajo"}>{readonly ? "Solo lectura" : "Carpeta de trabajo"}</span>
        {lc && (
          <span className="sb-item" title={`${lc.hash} · ${lc.author}\n${lc.subject}`}>
            {lc.hash} · {ago(lc.when)}
          </span>
        )}
        {status && status.worktrees > 1 && <span className="sb-item" title="Worktrees del repo">⑂ {status.worktrees}</span>}
        <button className="sb-item" onClick={() => copy(snapshot.root)} title={`${snapshot.root}\nClic para copiar la ruta`}>{homeShort(snapshot.root)}</button>
        <span className="sb-item" title="Versión de MateIDE">MateIDE {status?.version ? `v${status.version}` : ""}</span>
      </div>
    </footer>
  );
}
