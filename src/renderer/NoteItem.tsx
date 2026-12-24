import type { DragEvent } from "react";
import type { Note } from "../shared";
import { Ellipsis, Lock, GitBranch, GitPullRequest, GripVertical, Icon, Monitor, Pencil, SquareTerminal, type LucideIcon } from "./icons";
import { fmtDate, noteExcerpt, noteTitle, SOURCE_LABEL } from "./notesLogic";
import { t } from "../i18n/index.ts";

// One note in the collection, as a card or as a compact row. Selecting and the actions menu are real buttons (not hover-only).

export const SOURCE_ICON: Record<Note["source"], LucideIcon> = { terminal: SquareTerminal, pantalla: Monitor, manual: Pencil };

export function SourceTag({ source }: { source: Note["source"] }) {
  return (
    <span className="nt-src">
      <Icon icon={SOURCE_ICON[source]} size={14} />
      {t(SOURCE_LABEL[source])}
    </span>
  );
}

export function NoteMeta({ n }: { n: Note }) {
  return (
    <span className="nt-meta">
      {n.branch && (
        <span className="nt-chip mono" title={n.branch}>
          <Icon icon={GitBranch} size={12} />
          <span className="nt-chip-text">{n.branch}</span>
        </span>
      )}
      {n.pr && (
        <span className="nt-chip mono" title={n.pr}>
          <Icon icon={GitPullRequest} size={12} />
          <span className="nt-chip-text">{n.pr}</span>
        </span>
      )}
      <time className="nt-date" dateTime={n.createdAt}>{fmtDate(n.createdAt)}</time>
    </span>
  );
}

export interface NoteItemProps {
  n: Note;
  view: "cards" | "list";
  selected: boolean;
  canReorder: boolean;
  over: boolean;
  onSelect: (el: HTMLElement) => void;
  onMenu: (x: number, y: number, el: HTMLElement) => void;
  onDragStart: () => void;
  onDragOver: () => void;
  onDrop: () => void;
  onDragEnd: () => void;
}

export function NoteItem({ n, view, selected, canReorder, over, onSelect, onMenu, onDragStart, onDragOver, onDrop, onDragEnd }: NoteItemProps) {
  const title = n.isPrivate && !n.title.trim() ? t("Nota privada") : noteTitle(n);
  const excerpt = n.isPrivate ? "" : noteExcerpt(n);
  const grabStart = (e: DragEvent<HTMLElement>) => {
    const card = e.currentTarget.closest("li");
    if (card) e.dataTransfer.setDragImage(card, 16, 16);
    e.dataTransfer.effectAllowed = "move";
    e.dataTransfer.setData("text/plain", String(n.id)); // identifies the drag; the id is never executed or interpreted
    onDragStart();
  };
  return (
    <li
      className={`nt-item nt-${view}${selected ? " sel" : ""}${over ? " over" : ""}`}
      onDragOver={(e) => {
        if (!canReorder) return;
        e.preventDefault();
        onDragOver();
      }}
      onDrop={(e) => {
        if (!canReorder) return;
        e.preventDefault();
        onDrop();
      }}
    >
      <div className="nt-top">
        {canReorder && (
          <span className="nt-grip" draggable onDragStart={grabStart} onDragEnd={onDragEnd} title={t("Arrastrá desde el asa para reordenar")} aria-label={t("Asa para reordenar: arrastrá, o usá Mover arriba / Mover abajo en el menú")}>
            <Icon icon={GripVertical} size={16} />
          </span>
        )}
        <SourceTag source={n.source} />
        <button type="button" className="nt-iconbtn" aria-label={t("Acciones de la nota: {title}", { title })} aria-haspopup="menu" onClick={(e) => { const r = e.currentTarget.getBoundingClientRect(); onMenu(r.left, r.bottom + 4, e.currentTarget); }}>
          <Icon icon={Ellipsis} size={16} />
        </button>
      </div>
      <button type="button" className="nt-open" aria-pressed={selected} onClick={(e) => onSelect(e.currentTarget)}>
        <span className="nt-title">{n.isPrivate && <Icon icon={Lock} size={12} />} {title}</span>
        {excerpt && <span className="nt-excerpt">{excerpt}</span>}
        <NoteMeta n={n} />
      </button>
    </li>
  );
}
