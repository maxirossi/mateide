// Sorting of the Live Tasks grid: click a column header to sort by it, click again to flip, a third click is back to the default
// (most recent activity first). Pure, so it is testable.

export type SortKey = "state" | "agent" | "ws" | "dur" | "act" | "action";
export interface SortSpec { key: SortKey; dir: "asc" | "desc" }

/** What the grid shows when nobody chose a column: the most recently active first. */
export const DEFAULT_SORT: SortSpec = { key: "act", dir: "desc" };

/** The state of the header click: a new column starts ascending (activity starts with the newest), the same column flips, and landing on the default clears the choice. */
export function nextSort(cur: SortSpec | null, key: SortKey): SortSpec | null {
  const eff = cur ?? DEFAULT_SORT;
  const next: SortSpec = eff.key === key ? { key, dir: eff.dir === "asc" ? "desc" : "asc" } : { key, dir: key === "act" ? "desc" : "asc" };
  return next.key === DEFAULT_SORT.key && next.dir === DEFAULT_SORT.dir ? null : next;
}

export type SortValue = string | number | null | undefined;

/** Comparator for `spec`: empty values always go last (whatever the direction), then `tie` decides. */
export function comparator<T>(spec: SortSpec, value: (t: T, key: SortKey) => SortValue, tie: (a: T, b: T) => number): (a: T, b: T) => number {
  const sign = spec.dir === "asc" ? 1 : -1;
  return (a, b) => {
    const x = value(a, spec.key), y = value(b, spec.key);
    const xe = x === null || x === undefined || x === "", ye = y === null || y === undefined || y === "";
    if (xe !== ye) return xe ? 1 : -1;
    if (!xe && !ye) {
      const c = typeof x === "number" && typeof y === "number" ? x - y : String(x).localeCompare(String(y), "es", { numeric: true, sensitivity: "base" });
      if (c !== 0) return c * sign;
    }
    return tie(a, b);
  };
}
