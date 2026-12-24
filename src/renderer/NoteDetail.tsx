import { useEffect, useRef, useState, type MutableRefObject } from "react";
import type { Note } from "../shared";
import { Markdown } from "./Markdown";
import { Copy, Eye, EyeOff, Icon, Pencil, Trash2, X } from "./icons";
import { NoteMeta, SourceTag } from "./NoteItem";
import { errText, noteTitle } from "./notesLogic";
import { pushToast } from "./Toasts";
import { t } from "../i18n/index.ts";

// Right-hand panel of Notas: the full note (read), or the editor (new / edit). The content is only ever displayed:
// Markdown goes through the app's safe renderer (no raw HTML) and plain text is shown as-is. Nothing in a note is executed.

const copy = (text: string) =>
  navigator.clipboard.writeText(text).then(
    () => pushToast({ title: t("Contenido copiado"), tone: "ok" }),
    () => pushToast({ title: t("No se pudo copiar"), tone: "warn" }),
  );

export function NoteView({ n, revealed, onReveal, onHide, onClose, onEdit, onDelete }: { n: Note; /** A private note whose text is being shown. */ revealed: boolean; onReveal: () => void; onHide: () => void; onClose: () => void; onEdit: () => void; onDelete: () => void }) {
  const hidden = n.isPrivate && !revealed;
  // Text selected on a screen is usually prose or Markdown; terminal output keeps its layout unless the person asks for Markdown.
  const [md, setMd] = useState(n.source === "pantalla" || n.source === "manual");
  useEffect(() => setMd(n.source !== "terminal"), [n.id, n.source]);
  return (
    <div className="nt-panel-in">
      <header className="nt-panel-head">
        <SourceTag source={n.source} />
        <button type="button" className="nt-iconbtn" onClick={onClose} aria-label={t("Cerrar nota y volver a la lista")}><Icon icon={X} size={16} /></button>
      </header>
      <h2 className="nt-detail-title">{hidden && !n.title.trim() ? t("Nota privada") : noteTitle(n)}</h2>
      <NoteMeta n={n} />
      {n.origin && <div className="nt-origin muted small">{t("Origen: {origin}", { origin: n.source === "terminal" ? n.origin : t(n.origin) })}</div>}
      {n.isPrivate && (
        <button type="button" className="nt-linkbtn" onClick={hidden ? onReveal : onHide}><Icon icon={hidden ? Eye : EyeOff} size={14} /> {hidden ? t("Mostrar contenido") : t("Ocultar contenido")}</button>
      )}
      <div className="nt-content">
        {hidden ? <p className="muted">{t("Nota privada: el contenido está oculto.")}</p> : md ? (
          <div className="nt-md"><Markdown source={n.text} copyCode /></div>
        ) : (
          <div className="nt-raw">
            <button type="button" className="nt-copycode" aria-label={t("Copiar todo el texto")} onClick={() => void copy(n.text)}>{t("Copiar")}</button>
            <pre>{n.text}</pre>
          </div>
        )}
      </div>
      <button type="button" className="nt-linkbtn" onClick={() => setMd((v) => !v)}>{md ? t("Ver como texto") : t("Ver como Markdown")}</button>
      <div className="nt-actions">
        <button type="button" className="nt-btn primary" onClick={onEdit} disabled={hidden}><Icon icon={Pencil} size={14} /> {t("Editar nota")}</button>
        <button type="button" className="nt-btn" onClick={() => void copy(n.text)} disabled={hidden}><Icon icon={Copy} size={14} /> {t("Copiar contenido")}</button>
        <button type="button" className="nt-btn danger" onClick={onDelete}><Icon icon={Trash2} size={14} /> {t("Eliminar")}</button>
      </div>
    </div>
  );
}

export interface EditorValue { title: string; text: string }

/** New / edit form. `onSave` must throw if persistence failed: then the editor stays open with the error and nothing is lost. */
export function NoteEditor({ mode, initial, onSave, onCancel, onDirty, saveRef }: { mode: "new" | "edit"; initial: EditorValue; onSave: (v: EditorValue) => Promise<void>; onCancel: () => void; onDirty: (d: boolean) => void; saveRef: MutableRefObject<(() => Promise<boolean>) | null> }) {
  const [title, setTitle] = useState(initial.title);
  const [text, setText] = useState(initial.text);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const titleRef = useRef<HTMLInputElement>(null);
  const dirty = title !== initial.title || text !== initial.text;
  useEffect(() => titleRef.current?.focus(), []);
  useEffect(() => onDirty(dirty), [dirty, onDirty]);
  const live = useRef({ title, text, saving });
  live.current = { title, text, saving };
  const save = async (): Promise<boolean> => {
    const v = live.current;
    if (v.saving) return false;
    if (!v.text.trim()) {
      setError(t("Escribí el contenido de la nota."));
      return false;
    }
    setSaving(true);
    setError("");
    try {
      await onSave({ title: v.title, text: v.text });
      return true;
    } catch (e) {
      const cause = errText(e, "");
      setError(cause ? t("No se pudo guardar la nota: {error} Tus cambios siguen acá; podés reintentar.", { error: cause }) : t("No se pudo guardar la nota. Tus cambios siguen acá; podés reintentar."));
      return false;
    } finally {
      setSaving(false);
    }
  };
  saveRef.current = save;
  // Keys act only inside this form (the terminal is a different element and never sees them).
  const onKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      onCancel();
    } else if ((e.ctrlKey || e.metaKey) && (e.key === "Enter" || e.key.toLowerCase() === "s")) {
      e.preventDefault();
      void save();
    }
  };
  return (
    <form className="nt-panel-in nt-editor" onKeyDown={onKeyDown} onSubmit={(e) => { e.preventDefault(); void save(); }} aria-label={mode === "new" ? t("Nueva nota") : t("Editar nota")}>
      <header className="nt-panel-head">
        <strong>{mode === "new" ? t("Nueva nota") : t("Editar nota")}</strong>
        <button type="button" className="nt-iconbtn" onClick={onCancel} aria-label={t("Cancelar edición")}><Icon icon={X} size={16} /></button>
      </header>
      <label className="nt-field">
        <span>{t("Título (opcional)")}</span>
        <input ref={titleRef} className="nt-input" value={title} maxLength={200} onChange={(e) => setTitle(e.target.value)} placeholder={t("Si lo dejás vacío se usa la primera línea")} />
      </label>
      <label className="nt-field nt-grow">
        <span>{t("Contenido")}</span>
        <textarea className="nt-input nt-textarea" value={text} onChange={(e) => setText(e.target.value)} placeholder={t("Una idea, una decisión o algo para retomar después… (Ctrl+Enter para guardar)")} spellCheck={false} />
      </label>
      {error && <p className="nt-error" role="alert">{error}</p>}
      <div className="nt-actions">
        <button type="submit" className="nt-btn primary" disabled={saving}>{saving ? t("Guardando…") : t("Guardar")}</button>
        <button type="button" className="nt-btn" onClick={onCancel} disabled={saving}>{t("Cancelar")}</button>
      </div>
    </form>
  );
}
