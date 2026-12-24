const STORE = "mateide.filepane.width";
export const MIN_PANE_WIDTH = 320;

export function loadPaneWidth(): number {
  try {
    const w = Number(localStorage.getItem(STORE));
    return Number.isFinite(w) && w >= MIN_PANE_WIDTH ? w : 560;
  } catch {
    return 560;
  }
}
