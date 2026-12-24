import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { Note } from "../shared";
import { ConfirmDialog, Dialog } from "./Dialog";
import { Icon, LayoutGrid, List, Plus, Search } from "./icons";
import { NoteEditor, NoteView, type EditorValue } from "./NoteDetail";
import { NoteItem } from "./NoteItem";
import { deriveFromText, getNoteContext, noteSection } from "./noteContext";
import { dropId, errText, filterBySource, matchesQuery, moveId, noteExcerpt, noteTitle, normalizeCapture, SOURCE_LABEL, sortNotes, withOrder, type NoteSort, type NoteSourceFilter } from "./notesLogic";
import { pushToast } from "./Toasts";
import { t } from "../i18n/index.ts";
import { ContextMenu, type MenuItem } from "./Tabs";

// "Notas": snippets and ideas for the open project. Notes belong to the repository (they are listed per repo root).
// They come from selecting text (on a screen or in the terminal, "Agregar a notas") or from writing one here, and keep the
// PR, branch and date known when they were saved. Stored in the app's SQLite database.

export const NOTES_EVENT = "mateide-notes";
export const OPEN_NOTE_EVENT = "mateide-open-note";
export const OPEN_TERMINAL_EVENT = "mateide-open-terminal";
const SECTION_LABEL: Record<string, string> = { files: "Archivos", git: "Git", github: "GitHub", agents: "Agentes", notes: "Notas" };

/** Note to show the next time (or right now, if mounted) the Notas screen is up: set by the "Ver nota" toast action. */
let pendingOpen: number | null = null;
export function requestOpenNote(id: number): void {
  pendingOpen = id;
  window.dispatchEvent(new Event(OPEN_NOTE_EVENT));
}

interface SaveFrom { source: Note["source"]; origin?: string; title?: string }

/** Persists a note with the context available now. Throws if the database write fails, so callers can show it and offer a retry. */
async function saveNote(root: string, branch: string, text: string, from: SaveFrom): Promise<Note> {
  const section = noteSection();
  const screen = getNoteContext();
  const own = deriveFromText(text);
  return window.mate.notesAdd(root, {
    text,
    title: from.title ?? "",
    source: from.source,
    origin: from.origin ?? SECTION_LABEL[section] ?? section,
    section,
    branch,
    pr: own.pr ?? screen.pr ?? "",
  });
}

/** Capture from a selection (terminal or screen). Confirms after it is stored; on failure it says so and offers to retry the same text. */
export async function addNote(root: string, branch: string, text: string, from: { source: "terminal" | "pantalla"; origin?: string }): Promise<void> {
  const clean = normalizeCapture(text);
  if (!clean.trim() || !root) return;
  try {
    const note = await saveNote(root, branch, clean, from);
    window.dispatchEvent(new Event(NOTES_EVENT));
    pushToast({ title: t("Nota guardada"), body: noteTitle(note), tone: "ok", actions: [{ label: t("Ver nota"), run: () => requestOpenNote(note.id) }] });
  } catch (e) {
    pushToast({ title: t("No se pudo guardar la nota"), body: errText(e, t("Error al escribir en la base de datos.")), tone: "warn", actions: [{ label: t("Reintentar"), run: () => void addNote(root, branch, clean, from) }] });
  }
}

/** Right-click on selected text anywhere outside the terminal (which has its own menu): Copiar / Agregar a notas. */
export function NotesCapture({ root, branch, onQuote }: { root: string; branch: string; onQuote?: (text: string) => void }) {
  const [menu, setMenu] = useState<{ x: number; y: number; text: string } | null>(null);
  useEffect(() => {
    const onMenu = (e: MouseEvent) => {
      if (e.defaultPrevented) return; // a component with its own menu already took it
      const target = e.target as HTMLElement | null;
      if (target?.closest(".xterm, input, textarea, [contenteditable='true']")) return;
      const text = window.getSelection()?.toString().trim() ?? "";
      if (!text) return;
      e.preventDefault();
      setMenu({ x: e.clientX, y: e.clientY, text });
    };
    document.addEventListener("contextmenu", onMenu);
    return () => document.removeEventListener("contextmenu", onMenu);
  }, []);
  if (!menu) return null;
  const items: MenuItem[] = [
    { label: t("Agregar a notas"), onClick: () => void addNote(root, branch, menu.text, { source: "pantalla" }) },
    ...(onQuote ? [{ label: t("Citar en la terminal"), onClick: () => onQuote(menu.text) }] : []),
    { label: t("Copiar"), onClick: () => void navigator.clipboard.writeText(menu.text) },
  ];
  return <ContextMenu x={menu.x} y={menu.y} items={items} onClose={() => setMenu(null)} />;
}

// ---- view state that survives leaving the screen (per repo): search, filter, open note and scroll. Sort and view persist in localStorage.

interface Remembered { query: string; source: NoteSourceFilter; openId: number | null; scroll: number }
const remembered = new Map<string, Remembered>();
interface Prefs { sort: NoteSort; view: "cards" | "list" }
const prefsKey = (root: string) => `mateide.notes.prefs:${root}`;
function readPrefs(root: string): Prefs {
  try {
    const v = JSON.parse(localStorage.getItem(prefsKey(root)) ?? "{}");
    return { sort: v.sort === "new" || v.sort === "old" ? v.sort : "manual", view: v.view === "list" ? "list" : "cards" };
  } catch {
    return { sort: "manual", view: "cards" };
  }
}
const writePrefs = (root: string, p: Prefs) => {
  try { localStorage.setItem(prefsKey(root), JSON.stringify(p)); } catch { /* not persisted */ }
};

type Panel = { mode: "view"; id: number } | { mode: "new" } | { mode: "edit"; id: number } | null;

export function NotesView({ root, branch }: { root: string; branch: string }) {
  const mem = remembered.get(root);
  const [notes, setNotes] = useState<Note[] | null>(null);
  const [loadError, setLoadError] = useState("");
  const [tick, setTick] = useState(0);
  const [query, setQuery] = useState(mem?.query ?? "");
  const [source, setSource] = useState<NoteSourceFilter>(mem?.source ?? "all");
  const [prefs, setPrefs] = useState<Prefs>(() => readPrefs(root));
  const [panel, setPanel] = useState<Panel>(mem?.openId != null ? { mode: "view", id: mem.openId } : null);
  const [dirty, setDirty] = useState(false);
  const [leave, setLeave] = useState<{ proceed: () => void } | null>(null);
  const [deleting, setDeleting] = useState<Note | null>(null);
  const [menu, setMenu] = useState<{ x: number; y: number; items: MenuItem[] } | null>(null);
  const [drag, setDrag] = useState<{ id: number; over: number | null } | null>(null);
  const mainRef = useRef<HTMLDivElement>(null);
  const focusBack = useRef<HTMLElement | null>(null);
  const saveRef = useRef<(() => Promise<boolean>) | null>(null);
  const scrollRestore = useRef(mem?.scroll ?? 0);
  // Text of the private notes being shown, only while the window has the focus and this screen is mounted.
  const [revealed, setRevealed] = useState<ReadonlyMap<number, string>>(new Map());
  useEffect(() => {
    const hideAll = () => setRevealed(new Map());
    window.addEventListener("blur", hideAll);
    return () => window.removeEventListener("blur", hideAll);
  }, []);
  const reveal = async (id: number): Promise<string | null> => {
    const text = await window.mate.notesReveal(root, id).catch(() => null);
    if (text !== null) setRevealed((m) => new Map(m).set(id, text));
    return text;
  };
  const hide = (id: number) => setRevealed((m) => { const next = new Map(m); next.delete(id); return next; });

  // Load (and reload when a note is captured elsewhere). A failed read keeps what was already shown.
  const load = useCallback(() => {
    let alive = true;
    window.mate.notesList(root, "").then(
      (l) => { if (alive) { setNotes(l); setLoadError(""); } },
      (e) => { if (alive) setLoadError(errText(e, t("No se pudieron leer las notas."))); },
    );
    return () => { alive = false; };
  }, [root]);
  useEffect(() => load(), [load, tick]);
  useEffect(() => {
    const on = () => setTick((t) => t + 1);
    window.addEventListener(NOTES_EVENT, on);
    return () => window.removeEventListener(NOTES_EVENT, on);
  }, []);

  // "Ver nota" from a capture toast.
  useEffect(() => {
    const consume = () => {
      if (pendingOpen == null) return;
      const id = pendingOpen;
      pendingOpen = null;
      setQuery("");
      setSource("all");
      setPanel({ mode: "view", id });
      setDirty(false);
      setTick((t) => t + 1);
    };
    consume();
    window.addEventListener(OPEN_NOTE_EVENT, consume);
    return () => window.removeEventListener(OPEN_NOTE_EVENT, consume);
  }, []);

  // Remember search / filter / open note / scroll for when the screen is left and re-entered.
  const openId = panel && panel.mode !== "new" ? panel.id : null;
  useEffect(() => { remembered.set(root, { query, source, openId, scroll: mainRef.current?.scrollTop ?? 0 }); }, [root, query, source, openId]);
  useEffect(() => () => { const r = remembered.get(root); if (r) r.scroll = mainRef.current?.scrollTop ?? r.scroll; }, [root]);
  useLayoutEffect(() => {
    if (notes && mainRef.current && scrollRestore.current) { mainRef.current.scrollTop = scrollRestore.current; scrollRestore.current = 0; }
  }, [notes]);

  const setPref = (patch: Partial<Prefs>) => { const next = { ...prefs, ...patch }; setPrefs(next); writePrefs(root, next); };

  const all = notes ?? [];
  const hasFilters = query.trim() !== "" || source !== "all";
  const visible = sortNotes(filterBySource(all.filter((n) => matchesQuery(n, query)), source), prefs.sort);
  const canReorder = prefs.sort === "manual" && !hasFilters;
  const sourcesPresent = (["terminal", "pantalla", "manual"] as const).filter((s) => all.some((n) => n.source === s));
  const found = panel && panel.mode !== "new" ? all.find((n) => n.id === panel.id) ?? null : null;
  const current = found && revealed.has(found.id) ? { ...found, text: revealed.get(found.id)! } : found;

  // ---- leaving the editor with unsaved changes
  const guard = (next: () => void) => {
    if (panel && panel.mode !== "view" && dirty) setLeave({ proceed: next });
    else next();
  };
  const restoreFocus = () => { const el = focusBack.current; focusBack.current = null; if (el && el.isConnected) setTimeout(() => el.focus(), 0); };
  const openNote = (n: Note, el: HTMLElement) => guard(() => { focusBack.current = el; setPanel({ mode: "view", id: n.id }); setDirty(false); });
  const closePanel = () => guard(() => { setPanel(null); setDirty(false); restoreFocus(); });
  const newNote = (el: HTMLElement | null) => guard(() => { focusBack.current = el; setPanel({ mode: "new" }); setDirty(false); });
  const editNote = (n: Note) => guard(() => void (async () => {
    if (n.isPrivate && (await reveal(n.id)) === null) return;
    setPanel({ mode: "edit", id: n.id }); setDirty(false);
  })());
  const cancelEditor = () => guard(() => { setDirty(false); setPanel(panel && panel.mode === "edit" ? { mode: "view", id: panel.id } : null); if (panel?.mode === "new") restoreFocus(); });

  const saveEditor = async (v: EditorValue) => {
    if (!panel || panel.mode === "view") return;
    const text = v.text;
    if (panel.mode === "new") {
      const n = await saveNote(root, branch, text, { source: "manual", origin: "Notas", title: v.title });
      setDirty(false);
      setNotes((cur) => [n, ...(cur ?? [])]);
      setPanel({ mode: "view", id: n.id });
      setTick((t) => t + 1);
    } else {
      const n = await window.mate.notesUpdate(root, panel.id, { title: v.title, text });
      if (!n) throw new Error(t("la base de datos no confirmó el cambio"));
      setDirty(false);
      setNotes((cur) => (cur ?? []).map((x) => (x.id === n.id ? n : x)));
      if (n.isPrivate) setRevealed((m) => new Map(m).set(n.id, text));
      setPanel({ mode: "view", id: n.id });
    }
  };

  // ---- reorder (drag from the handle, or Mover arriba / abajo). Restores the previous order if saving fails.
  const persistOrder = async (ids: number[]) => {
    const before = notes;
    setNotes((cur) => (cur ? withOrder(cur, ids) : cur));
    let ok = false;
    try { ok = await window.mate.notesReorder(root, ids); } catch { ok = false; }
    if (!ok) {
      setNotes(before);
      pushToast({ title: t("No se pudo guardar el orden"), body: t("Se restauró el orden anterior."), tone: "warn" });
    }
  };
  const ids = visible.map((n) => n.id);
  const move = (n: Note, dir: "up" | "down") => { const next = moveId(ids, n.id, dir); if (next !== ids) void persistOrder(next); };
  const onDrop = (onto: number) => {
    if (drag && canReorder) { const next = dropId(ids, drag.id, onto); if (next !== ids) void persistOrder(next); }
    setDrag(null);
  };

  const confirmDelete = async () => {
    const n = deleting;
    if (!n) return;
    try {
      await window.mate.notesDelete(root, n.id);
    } catch (e) {
      pushToast({ title: t("No se pudo eliminar la nota"), body: errText(e, t("Error al escribir en la base de datos.")), tone: "warn" });
      setDeleting(null);
      return;
    }
    setDeleting(null);
    setNotes((cur) => (cur ?? []).filter((x) => x.id !== n.id));
    if (panel && panel.mode !== "new" && panel.id === n.id) { setPanel(null); setDirty(false); restoreFocus(); }
  };

  const togglePrivate = async (n: Note) => {
    const next = await window.mate.notesSetPrivate(root, n.id, !n.isPrivate).catch(() => null);
    if (!next) return void pushToast({ title: t("No se pudo cambiar la privacidad"), tone: "warn" });
    hide(n.id);
    setNotes((cur) => (cur ?? []).map((x) => (x.id === next.id ? next : x)));
  };

  const menuFor = (n: Note, x: number, y: number, el: HTMLElement) => {
    const i = ids.indexOf(n.id);
    const items: MenuItem[] = [
      { label: t("Editar nota"), onClick: () => { focusBack.current = el; editNote(n); } },
      { label: t("Copiar contenido"), onClick: () => void navigator.clipboard.writeText(n.text), disabled: n.isPrivate },
      { label: n.isPrivate ? t("Quitar privacidad") : t("Marcar como privada"), onClick: () => void togglePrivate(n) },
      { label: "", separator: true },
      { label: t("Mover arriba"), onClick: () => move(n, "up"), disabled: !canReorder || i <= 0 },
      { label: t("Mover abajo"), onClick: () => move(n, "down"), disabled: !canReorder || i < 0 || i >= ids.length - 1 },
      { label: "", separator: true },
      { label: t("Eliminar"), onClick: () => setDeleting(n) },
    ];
    setMenu({ x, y, items });
  };

  const clearFilters = () => { setQuery(""); setSource("all"); };
  const total = all.length;
  const reorderHint = prefs.sort !== "manual" ? "" : canReorder ? t("Arrastrá desde el asa para reordenar.") : t("Limpiá la búsqueda y los filtros para reordenar.");

  return (
    <div className="nt-page">
      <div className="nt-main" ref={mainRef}>
        <header className="nt-head">
          <div>
            <h1>{t("Notas")} {notes && <span className="nt-count" aria-label={t("{n} notas", { n: total })}>{total}</span>}</h1>
            <p className="muted nt-sub">{t("Fragmentos, ideas y decisiones de tu proyecto.")}</p>
          </div>
          <button type="button" className="nt-btn primary nt-new" onClick={(e) => newNote(e.currentTarget)}><Icon icon={Plus} size={16} /> {t("Nueva nota")}</button>
        </header>

        {loadError && (
          <div className="nt-banner" role="alert">
            <span>{notes ? t("No se pudieron leer las notas (se muestra lo último que se cargó): {error}", { error: loadError }) : t("No se pudieron leer las notas: {error}", { error: loadError })}</span>
            <button type="button" className="nt-btn" onClick={() => setTick((t) => t + 1)}>{t("Reintentar")}</button>
          </div>
        )}

        {notes === null && !loadError && <p className="muted" role="status">{t("Cargando notas…")}</p>}

        {notes !== null && total === 0 && (
          <section className="nt-empty" aria-label={t("Todavía no hay notas")}>
            <h2>{t("Tu próxima idea empieza acá.")}</h2>
            <p className="muted">{t("Guardá fragmentos de la terminal o escribí tus propias notas. Quedan vinculadas al proyecto para encontrarlas después.")}</p>
            <div className="nt-empty-grid">
              <div className="nt-empty-card">
                <h3>{t("Guardar desde la terminal")}</h3>
                <p className="muted">{t("Seleccioná un texto, hacé clic derecho y elegí “Agregar a notas”.")}</p>
                <button type="button" className="nt-linkbtn" onClick={() => window.dispatchEvent(new Event(OPEN_TERMINAL_EVENT))}>{t("Ir a Terminal")}</button>
              </div>
              <div className="nt-empty-card">
                <h3>{t("Escribir una nota")}</h3>
                <p className="muted">{t("Anotá una idea, una decisión o algo para retomar después.")}</p>
                <button type="button" className="nt-linkbtn" onClick={(e) => newNote(e.currentTarget)}>{t("Crear nota")}</button>
              </div>
            </div>
            <p className="muted small">{t("La rama, la fecha y el PR se agregan cuando están disponibles.")}</p>
          </section>
        )}

        {notes !== null && total > 0 && (
          <>
            <div className="nt-toolbar" role="search">
              <label className="nt-search">
                <Icon icon={Search} size={16} />
                <input type="search" value={query} onChange={(e) => setQuery(e.target.value)} placeholder={t("Buscar en notas: título, texto, rama, PR, fecha…")} aria-label={t("Buscar en notas")} />
              </label>
              {sourcesPresent.length > 1 && (
                <label className="nt-select">
                  <span>{t("Origen")}</span>
                  <select value={source} onChange={(e) => setSource(e.target.value as NoteSourceFilter)}>
                    <option value="all">{t("Todos los orígenes")}</option>
                    {sourcesPresent.map((s) => <option key={s} value={s}>{t(SOURCE_LABEL[s])}</option>)}
                  </select>
                </label>
              )}
              <label className="nt-select">
                <span>{t("Orden")}</span>
                <select value={prefs.sort} onChange={(e) => setPref({ sort: e.target.value as NoteSort })}>
                  <option value="manual">{t("Manual")}</option>
                  <option value="new">{t("Más recientes")}</option>
                  <option value="old">{t("Más antiguas")}</option>
                </select>
              </label>
              <div className="nt-toggle" role="group" aria-label={t("Vista")}>
                <button type="button" aria-pressed={prefs.view === "cards"} aria-label={t("Vista de tarjetas")} title={t("Tarjetas")} onClick={() => setPref({ view: "cards" })}><Icon icon={LayoutGrid} size={16} /></button>
                <button type="button" aria-pressed={prefs.view === "list"} aria-label={t("Vista de lista")} title={t("Lista")} onClick={() => setPref({ view: "list" })}><Icon icon={List} size={16} /></button>
              </div>
            </div>
            {reorderHint && <p className="nt-hint muted small">{reorderHint}</p>}
            {hasFilters && visible.length > 0 && <p className="nt-hint muted small">{total === 1 ? t("{n} de {total} nota.", { n: visible.length, total }) : t("{n} de {total} notas.", { n: visible.length, total })}</p>}

            {visible.length === 0 ? (
              <div className="nt-nomatch" role="status">
                <p>{t("No encontramos notas con esos filtros.")}</p>
                <button type="button" className="nt-btn" onClick={clearFilters}>{t("Limpiar filtros")}</button>
              </div>
            ) : (
              <ul className={`nt-grid nt-${prefs.view}-wrap`} aria-label={t("Notas")}>
                {visible.map((n) => (
                  <NoteItem
                    key={n.id}
                    n={n}
                    view={prefs.view}
                    selected={current?.id === n.id}
                    canReorder={canReorder}
                    over={drag != null && drag.over === n.id && drag.id !== n.id}
                    onSelect={(el) => openNote(n, el)}
                    onMenu={(x, y, el) => menuFor(n, x, y, el)}
                    onDragStart={() => setDrag({ id: n.id, over: null })}
                    onDragOver={() => setDrag((d) => (d && d.over !== n.id ? { ...d, over: n.id } : d))}
                    onDrop={() => onDrop(n.id)}
                    onDragEnd={() => setDrag(null)}
                  />
                ))}
              </ul>
            )}
          </>
        )}
      </div>

      {panel && (panel.mode === "new" || current) && (
        <aside className="nt-panel" aria-label={t("Detalle de la nota")}>
          {panel.mode === "new" ? (
            <NoteEditor key="new" mode="new" initial={{ title: "", text: "" }} onSave={saveEditor} onCancel={cancelEditor} onDirty={setDirty} saveRef={saveRef} />
          ) : panel.mode === "edit" && current ? (
            <NoteEditor key={`edit-${current.id}`} mode="edit" initial={{ title: current.title, text: current.text }} onSave={saveEditor} onCancel={cancelEditor} onDirty={setDirty} saveRef={saveRef} />
          ) : current ? (
            <NoteView key={current.id} n={current} revealed={revealed.has(current.id)} onReveal={() => void reveal(current.id)} onHide={() => hide(current.id)} onClose={closePanel} onEdit={() => editNote(current)} onDelete={() => setDeleting(current)} />
          ) : null}
        </aside>
      )}

      {menu && <ContextMenu x={menu.x} y={menu.y} items={menu.items} onClose={() => setMenu(null)} />}

      {deleting && (
        <ConfirmDialog title={t("Eliminar nota")} confirmLabel={t("Eliminar")} tone="danger" onConfirm={() => void confirmDelete()} onCancel={() => setDeleting(null)}>
          <p><strong>{noteTitle(deleting)}</strong></p>
          <p className="muted small nt-clip">{deleting.isPrivate ? t("Nota privada.") : noteExcerpt(deleting) || deleting.text}</p>
          <p className="muted small">{t("Esta acción no se puede deshacer.")}</p>
        </ConfirmDialog>
      )}

      {leave && (
        <Dialog title={t("Cambios sin guardar")} onClose={() => setLeave(null)}>
          <p>{t("Tenés cambios sin guardar en esta nota.")}</p>
          <div className="nt-actions">
            <button type="button" className="nt-btn primary" autoFocus onClick={() => void (async () => { const ok = await saveRef.current?.(); if (ok) { const p = leave.proceed; setLeave(null); p(); } else setLeave(null); })()}>{t("Guardar")}</button>
            <button type="button" className="nt-btn danger" onClick={() => { const p = leave.proceed; setDirty(false); setLeave(null); p(); }}>{t("Descartar")}</button>
            <button type="button" className="nt-btn" onClick={() => setLeave(null)}>{t("Seguir editando")}</button>
          </div>
        </Dialog>
      )}
    </div>
  );
}
