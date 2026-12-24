import { useEffect, useState } from "react";
import { X } from "./icons";
import { Icon } from "./icons";

// Small toast stack, bottom right. Anything in the renderer can call pushToast(); the host renders them.

export interface ToastData {
  title: string;
  body?: string;
  tone?: "ok" | "warn" | "info";
  /** Buttons under the message. */
  actions?: { label: string; run: () => void }[];
}
type Toast = ToastData & { id: number };

const SHOW_MS = 20_000;
let nextId = 1;
let current: Toast[] = [];
const listeners = new Set<(t: Toast[]) => void>();
const emit = () => listeners.forEach((l) => l(current));

export function pushToast(t: ToastData): void {
  const toast = { ...t, id: nextId++ };
  current = [...current, toast].slice(-5);
  emit();
  setTimeout(() => dismiss(toast.id), SHOW_MS);
}
const dismiss = (id: number) => {
  current = current.filter((t) => t.id !== id);
  emit();
};

export function ToastHost() {
  const [toasts, setToasts] = useState<Toast[]>(current);
  useEffect(() => {
    listeners.add(setToasts);
    return () => void listeners.delete(setToasts);
  }, []);
  if (toasts.length === 0) return null;
  return (
    <div className="toasts" role="region" aria-label="Avisos" aria-live="polite">
      {toasts.map((t) => (
        <div key={t.id} className={`toast toast-${t.tone ?? "info"}`} role="status">
          <div className="toast-main">
            <strong>{t.title}</strong>
            {t.body && <span className="toast-body">{t.body}</span>}
            {t.actions && (
              <div className="toast-actions">
                {t.actions.map((a) => (
                  <button key={a.label} onClick={() => (a.run(), dismiss(t.id))}>{a.label}</button>
                ))}
              </div>
            )}
          </div>
          <button className="toast-x" aria-label="Cerrar aviso" onClick={() => dismiss(t.id)}>
            <Icon icon={X} size={14} />
          </button>
        </div>
      ))}
    </div>
  );
}
