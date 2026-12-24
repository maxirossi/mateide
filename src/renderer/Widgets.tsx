import { Fragment, type ReactNode } from "react";

/** A whole translated sentence with elements in the middle: `{name}` placeholders are replaced by `parts[name]`. */
export const rich = (text: string, parts: Record<string, ReactNode>): ReactNode[] =>
  text.split(/\{(\w+)\}/g).map((s, i) => <Fragment key={i}>{i % 2 ? parts[s] : s}</Fragment>);

/** Indeterminate or measured activity bar. */
const STATUS_LABEL: Record<string, string> = {
  "in-progress": "En curso",
  completed: "Completa",
  done: "Hecha",
  pending: "Pendiente",
  skipped: "Omitida",
  blocked: "Bloqueada",
};
export function Activity({ value, label, estimated, tone = "run", title }: { value?: number; label?: string; estimated?: boolean; tone?: "run" | "warn"; title?: string }) {
  const pct = value === undefined ? null : Math.max(0, Math.min(100, Math.round(value * 100)));
  return (
    <div className="act-row" title={title}>
      <div className={`act-bar act-${tone}`} role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={pct ?? undefined}>
        <div className={`act-fill${pct === null ? " act-indeterminate" : ""}`} style={pct === null ? undefined : { width: `${pct}%` }} />
      </div>
      {(label || pct !== null) && <span className="act-text muted small">{label ?? ""}{pct !== null ? `${label ? " · " : ""}${estimated ? "~" : ""}${pct}%` : ""}</span>}
    </div>
  );
}
