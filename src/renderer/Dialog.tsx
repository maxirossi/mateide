import { ReactNode, useEffect } from "react";
import { t } from "../i18n/index.ts";

export function Dialog({ title, onClose, children }: { title: string; onClose: () => void; children: ReactNode }) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);
  return (
    <div className="backdrop" onClick={onClose}>
      <div className="dialog" role="dialog" aria-label={title} onClick={(e) => e.stopPropagation()}>
        <header>
          <h2>{title}</h2>
          <button onClick={onClose} aria-label={t("Cerrar")}>
            ✕
          </button>
        </header>
        <div className="dialog-body">{children}</div>
      </div>
    </div>
  );
}

export function Field({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="field">
      <div className="label">{label}</div>
      <div>{children}</div>
    </div>
  );
}

/** Styled replacement for window.confirm: a small modal with a clear primary action. Enter confirms, Esc cancels. */
export function ConfirmDialog({ title, children, confirmLabel = t("Confirmar"), cancelLabel = t("Cancelar"), tone = "default", busy, busyLabel = t("Publicando…"), onConfirm, onCancel }: { title: string; children: ReactNode; confirmLabel?: string; cancelLabel?: string; tone?: "default" | "danger"; busy?: boolean; busyLabel?: string; onConfirm: () => void; onCancel: () => void }) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onCancel();
      else if (e.key === "Enter" && !busy) onConfirm();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onConfirm, onCancel, busy]);
  return (
    <div className="backdrop" onClick={onCancel}>
      <div className="dialog dialog-sm" role="alertdialog" aria-label={title} onClick={(e) => e.stopPropagation()}>
        <header>
          <h2>{title}</h2>
          <button onClick={onCancel} aria-label={t("Cerrar")}>✕</button>
        </header>
        <div className="dialog-body confirm-body">{children}</div>
        <div className="dialog-actions confirm-actions">
          <button onClick={onCancel}>{cancelLabel}</button>
          <button className={tone === "danger" ? "confirm-danger" : "primary"} onClick={onConfirm} disabled={busy} autoFocus>{busy ? busyLabel : confirmLabel}</button>
        </div>
      </div>
    </div>
  );
}
