import { createContext, ReactNode, useContext, useEffect, useMemo, useState } from "react";
import { t } from "../i18n/index.ts";

// Reusable JSON viewer: a collapsible, colored tree ("Formateado") or the untouched text ("Crudo").
// <Payload> is what the rest of the app uses for any block of text: it is a plain <pre> unless the text is valid JSON.

type J = null | boolean | number | string | J[] | { [k: string]: J };
const Ctl = createContext<{ tick: number; open: boolean }>({ tick: 0, open: true });

const isContainer = (v: J): v is J[] | { [k: string]: J } => typeof v === "object" && v !== null;
const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n)}…` : s);

/** One-line summary shown next to a collapsed container. */
function preview(v: J[] | { [k: string]: J }): string {
  if (Array.isArray(v)) return v.length === 1 ? t("{n} elemento", { n: v.length }) : t("{n} elementos", { n: v.length });
  const parts: string[] = [];
  for (const [k, x] of Object.entries(v)) {
    if (isContainer(x)) continue;
    parts.push(`${k}: ${typeof x === "string" ? JSON.stringify(clip(x, 28)) : String(x)}`);
    if (parts.length === 3) break;
  }
  return parts.length ? `{ ${parts.join(", ")}${Object.keys(v).length > parts.length ? ", …" : ""} }` : t("{n} claves", { n: Object.keys(v).length });
}

function Scalar({ v }: { v: Exclude<J, J[] | { [k: string]: J }> }) {
  if (v === null) return <span className="j-lit">null</span>;
  if (typeof v === "string") return <span className="j-str">"{v}"</span>;
  if (typeof v === "number") return <span className="j-num">{String(v)}</span>;
  return <span className="j-lit">{String(v)}</span>;
}

function Node({ name, value, depth, defaultDepth }: { name: string | null; value: J; depth: number; defaultDepth: number }) {
  const ctl = useContext(Ctl);
  const container = isContainer(value);
  const [open, setOpen] = useState(depth < defaultDepth);
  useEffect(() => {
    if (ctl.tick > 0) setOpen(ctl.open);
  }, [ctl.tick, ctl.open]);

  const label = name !== null && <span className="j-key">{name}<span className="j-punct">: </span></span>;
  if (!container) {
    return <div className="j-row">{label}<Scalar v={value} /></div>;
  }
  const entries: [string, J][] = Array.isArray(value) ? value.map((x, i) => [String(i), x]) : Object.entries(value);
  return (
    <div>
      <div className="j-row j-toggle" onClick={() => setOpen(!open)}>
        <span className="j-chev" aria-hidden>{entries.length ? (open ? "▾" : "▸") : ""}</span>
        {label}
        <span className="j-punct">{Array.isArray(value) ? "[ ]" : "{ }"}</span>
        {!open && <span className="j-meta"> {preview(value)}</span>}
        {open && <span className="j-meta"> {entries.length}</span>}
      </div>
      {open && entries.length > 0 && (
        <div className="j-children">
          {entries.map(([k, x]) => <Node key={k} name={k} value={x} depth={depth + 1} defaultDepth={defaultDepth} />)}
        </div>
      )}
    </div>
  );
}

export function JsonTree({ value, defaultDepth = 2 }: { value: unknown; defaultDepth?: number }) {
  const [ctl, setCtl] = useState({ tick: 0, open: true });
  return (
    <Ctl.Provider value={ctl}>
      <div className="j-bar">
        <button className="tool-badge" onClick={() => setCtl((c) => ({ tick: c.tick + 1, open: true }))}>{t("Expandir todo")}</button>
        <button className="tool-badge" onClick={() => setCtl((c) => ({ tick: c.tick + 1, open: false }))}>{t("Contraer todo")}</button>
      </div>
      <div className="j-tree"><Node name={null} value={value as J} depth={0} defaultDepth={defaultDepth} /></div>
    </Ctl.Provider>
  );
}

/** Parses text that is a JSON object/array; null for anything else (plain text, scalars, truncated JSON). */
export function tryParseJson(text: string): unknown | null {
  const s = text.trim();
  if (!(s.startsWith("{") || s.startsWith("[")) || s.length < 2) return null;
  try {
    const v = JSON.parse(s);
    return isContainer(v as J) ? v : null;
  } catch {
    return null;
  }
}

/**
 * Any block of text. Valid JSON gets a Formateado / Crudo switch (formatted by default); everything else is a plain <pre>.
 * `className` styles the raw <pre> so existing blocks keep their look.
 */
export function Payload({ text, className, fallback }: { text: string; className?: string; fallback?: ReactNode }) {
  const parsed = useMemo(() => tryParseJson(text), [text]);
  const [raw, setRaw] = useState(false);
  const [copied, setCopied] = useState(false);
  if (parsed === null) return <>{fallback ?? <pre className={className}>{text}</pre>}</>;
  return (
    <div className="j-payload">
      <div className="j-bar">
        <button className={`tool-badge ${!raw ? "tool-agent" : ""}`} onClick={() => setRaw(false)}>{t("Formateado")}</button>
        <button className={`tool-badge ${raw ? "tool-agent" : ""}`} onClick={() => setRaw(true)}>{t("Crudo")}</button>
        <button className="tool-badge" onClick={() => void navigator.clipboard.writeText(text).then(() => setCopied(true))}>{copied ? t("Copiado ✓") : t("Copiar")}</button>
      </div>
      {raw ? <pre className={className}>{text}</pre> : <JsonTree value={parsed} />}
    </div>
  );
}
