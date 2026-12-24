import { useState } from "react";
import type { BranchRef, CheckoutResult } from "../shared";
import { Dialog } from "./Dialog";

/** Asked when picking another branch: really switch to it, or just look at it read-only. */
export function SwitchDialog(props: { root: string; branch: BranchRef; onCheckedOut: () => void; onViewOnly: () => void; onCancel: () => void }) {
  const { root, branch, onCheckedOut, onViewOnly, onCancel } = props;
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<CheckoutResult | null>(null);
  const [copied, setCopied] = useState(false);

  const worktree = () => {
    setBusy(true);
    setFailure(null);
    void window.mate.openWorktree(root, branch.ref).then((r) => {
      setBusy(false);
      if (r.ok) onCancel(); // the branch opened in its own window; this one stays as it was
      else setFailure({ ok: false, message: r.message, command: r.command });
    });
  };

  const checkout = () => {
    setBusy(true);
    setFailure(null);
    void window.mate.checkout(root, branch.ref).then((r) => {
      setBusy(false);
      if (r.ok) onCheckedOut();
      else setFailure(r);
    });
  };

  return (
    <Dialog title={`Cambiar a ${branch.name}`} onClose={onCancel}>
      <p>
        Para que todo lo que ves corresponda a <strong className="mono">{branch.name}</strong>, lo ideal es cambiar a ese branch. El checkout reescribe los archivos de tu carpeta de trabajo; si
        preferís no tocarla, podés verlo en modo lectura, o abrirlo en otra ventana con su propia carpeta (worktree) para trabajar dos ramas a la vez.
      </p>
      {failure && (
        <div className="sync-note sync-bad" role="alert">
          <span aria-hidden>⚠</span>
          <div className="sync-text">
            <div>{failure.message}</div>
            {failure.command && (
              <div className="sync-cmd">
                <span className="muted small">Para hacerlo vos, en el repo:</span>
                <code className="mono inline-code">{failure.command}</code>
                <button onClick={() => void navigator.clipboard.writeText(failure.command!).then(() => setCopied(true))}>{copied ? "Copiado ✓" : "Copiar comando"}</button>
              </div>
            )}
          </div>
        </div>
      )}
      <div className="dialog-actions">
        <button className="primary" disabled={busy} onClick={checkout}>{busy ? "Cambiando…" : "Hacer checkout"}</button>
        <button disabled={busy} onClick={onViewOnly}>Solo ver (lectura)</button>
        <button disabled={busy} onClick={worktree} title="Crea una carpeta propia para este branch (git worktree) y la abre en otra ventana, sin tocar esta carpeta">Abrir en otra ventana (worktree)</button>
        <button disabled={busy} onClick={onCancel}>Cancelar</button>
      </div>
    </Dialog>
  );
}
