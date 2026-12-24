// What the person was looking at when they saved a note. Screens report it as they go (the PR they have open); the section
// is set by the App, and the report is dropped when the section changes so a note never inherits a screen no longer showing.

export interface NoteContext { pr?: string }

let section = "";
let ctx: NoteContext = {};

/** Called by the App while rendering: a new section starts with an empty context (children report after this, in their effects). */
export function setNoteSection(next: string): void {
  if (next !== section) {
    section = next;
    ctx = {};
  }
}
export const noteSection = (): string => section;

/** A screen reports (or clears, with "") what is open in it. */
export function setNoteContext(patch: NoteContext): void {
  ctx = { ...ctx, ...patch };
}
export const getNoteContext = (): NoteContext => ctx;

/** Ids that the selected text itself names win over the screen: the text says exactly what it is about. */
export function deriveFromText(text: string): NoteContext {
  const pr = [...new Set(text.match(/\b[\w.-]+\/[\w.-]+#\d+\b/g) ?? [])].slice(0, 6).join(", ");
  return { pr: pr || undefined };
}
