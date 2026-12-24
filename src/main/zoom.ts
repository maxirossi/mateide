// Window zoom with the keyboard, as in VS Code: Ctrl/Cmd with "+" (or "="), "-" and "0", including the numeric keypad.
// The keys are taken in the main process, before the page, so they work from the terminal and from any field.

export type ZoomAction = "in" | "out" | "reset";

/** The same step as the "Acercar" and "Alejar" entries of the menu. */
const STEP = 0.5;
const MIN = -3;
const MAX = 5;

export interface ZoomKey { type: string; key: string; control: boolean; meta: boolean; alt: boolean }

export function zoomAction(input: ZoomKey, platform: string = process.platform): ZoomAction | null {
  const mod = platform === "darwin" ? input.meta : input.control;
  // Alt is excluded because AltGr, used to type symbols on many layouts, arrives as Ctrl+Alt.
  if (input.type !== "keyDown" || !mod || input.alt) return null;
  if (input.key === "+" || input.key === "=") return "in";
  if (input.key === "-" || input.key === "_") return "out";
  return input.key === "0" ? "reset" : null;
}

export const nextZoom = (level: number, action: ZoomAction): number =>
  action === "reset" ? 0 : Math.min(MAX, Math.max(MIN, level + (action === "in" ? STEP : -STEP)));

/** A stored value that is not a level in range falls back to the original size. */
export const savedZoom = (value: unknown): number => (typeof value === "number" && value >= MIN && value <= MAX ? value : 0);
