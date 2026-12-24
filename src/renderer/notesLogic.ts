import type { Note } from "../shared";
import { locale, t } from "../i18n/index.ts";

// Pure helpers for the Notas screen (no React, no Electron): titles, excerpts, ordering and filtering.
// Nothing here changes what is stored; titles derived for old notes are only for display.

export type NoteSort = "manual" | "new" | "old";
export type NoteSourceFilter = "all" | Note["source"];

/** Markdown marks and shell prompts that should not become part of a derived title. */
const stripMarks = (l: string) => l.replace(/^\s*(?:[#>*\-+]+\s+|\$\s+|>\s*)/, "").replace(/[*_`]+/g, "").trim();
const isUseful = (l: string) => l.trim() !== "" && !/^\s*```/.test(l) && /[\p{L}\p{N}]/u.test(l);

/** Index of the first line that can serve as a title, or -1. */
const firstUseful = (lines: string[]) => lines.findIndex(isUseful);

/** The stored title, or the first useful line of the text. Full length: truncation is done by CSS only. */
export function noteTitle(n: Pick<Note, "title" | "text">): string {
  if (n.title.trim()) return n.title.trim();
  const lines = n.text.replace(/\r\n/g, "\n").split("\n");
  const i = firstUseful(lines);
  return i < 0 ? t("Nota sin título") : stripMarks(lines[i]) || t("Nota sin título");
}

/** Body shown under the title: the text as written (indentation kept). With a derived title, its source line is left out. */
export function noteExcerpt(n: Pick<Note, "title" | "text">): string {
  const lines = n.text.replace(/\r\n/g, "\n").split("\n");
  const rest = n.title.trim() ? lines : lines.slice(firstUseful(lines) + 1);
  return rest.join("\n").replace(/^\s*\n+/, "").replace(/\s+$/, "");
}

const byDateDesc = (a: Note, b: Note) => b.createdAt.localeCompare(a.createdAt) || b.id - a.id;

/** A sorted copy. "manual" follows the stored position; the others use the creation date and never touch positions. */
export function sortNotes(list: Note[], sort: NoteSort): Note[] {
  const out = [...list];
  if (sort === "old") return out.sort((a, b) => -byDateDesc(a, b));
  if (sort === "new") return out.sort(byDateDesc);
  return out.sort((a, b) => a.position - b.position || a.id - b.id);
}

export const filterBySource = (list: Note[], f: NoteSourceFilter): Note[] => (f === "all" ? list : list.filter((n) => n.source === f));

/** Moves `id` one step ("up" = toward the start). Returns the new id order, or the same order at the edges. */
export function moveId(ids: number[], id: number, dir: "up" | "down"): number[] {
  const i = ids.indexOf(id);
  const j = dir === "up" ? i - 1 : i + 1;
  if (i < 0 || j < 0 || j >= ids.length) return ids;
  const out = [...ids];
  [out[i], out[j]] = [out[j], out[i]];
  return out;
}

/** Drag and drop: `id` takes the place of `onto`. */
export function dropId(ids: number[], id: number, onto: number): number[] {
  const from = ids.indexOf(id);
  const to = ids.indexOf(onto);
  if (from < 0 || to < 0 || from === to) return ids;
  const out = ids.filter((x) => x !== id);
  out.splice(to, 0, id);
  return out;
}

/** Re-applies the manual order of `ordered` ids onto notes (used for optimistic updates). */
export function withOrder(list: Note[], ids: number[]): Note[] {
  const pos = new Map(ids.map((id, i) => [id, i] as const));
  return list.map((n) => (pos.has(n.id) ? { ...n, position: pos.get(n.id)! } : n));
}

export const SOURCE_LABEL: Record<Note["source"], string> = { terminal: "Terminal", pantalla: "Pantalla", manual: "Manual" };

export const fmtDate = (iso: string): string => {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? iso : d.toLocaleString(locale(), { day: "numeric", month: "numeric", year: "numeric", hour: "2-digit", minute: "2-digit" });
};

/** Every word of `query` must appear in the title, text, origin, section, branch, PR, source or date (ISO or as shown). */
export function matchesQuery(n: Note, query: string): boolean {
  const terms = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (terms.length === 0) return true;
  const hay = [n.title, n.text, n.origin, n.section, n.branch, n.pr, t(SOURCE_LABEL[n.source]), n.source, n.createdAt, fmtDate(n.createdAt)].join(" ").toLowerCase();
  return terms.every((t) => hay.includes(t));
}

/** Text captured from a selection: CRLF normalised, blank lines at the ends dropped, indentation of the first line kept. */
export function normalizeCapture(text: string): string {
  return text.replace(/\r\n/g, "\n").replace(/^(?:[ \t]*\n)+/, "").replace(/\s+$/, "");
}

/** Electron prefixes IPC failures with "Error invoking remote method 'x': Error: "; the user only needs the cause. */
export function errText(e: unknown, fallback: string): string {
  const m = e instanceof Error ? e.message : "";
  return m.replace(/^Error invoking remote method '[^']*': (Error: )?/, "").trim() || fallback;
}
