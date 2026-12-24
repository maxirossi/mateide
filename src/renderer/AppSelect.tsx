import { Children, Fragment, ReactElement, ReactNode, isValidElement, useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Check, ChevronDown, Icon } from "./icons";
import { t } from "../i18n/index.ts";

// The single selector of the IDE: replaces every native <AppSelect>. It keeps the markup of one (<option>, <optgroup>) so call sites stay
// declarative, but the value is delivered as a string (`onChange(value)`), never as a DOM event.
// Pattern: WAI-ARIA "select-only combobox" (button + listbox, focus stays on the trigger, aria-activedescendant). With `searchable`
// the popup holds a filter input that takes the focus (editable combobox) and the trigger gets it back on close.

type Item = { kind: "option"; value: string; label: string; disabled: boolean; id: string } | { kind: "group"; label: string; key: string };

const text = (n: ReactNode): string => (n == null || typeof n === "boolean" ? "" : Array.isArray(n) ? n.map(text).join("") : isValidElement(n) ? text((n.props as { children?: ReactNode }).children) : String(n));
const fold = (s: string) => s.normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase();

function parse(children: ReactNode, uid: string): Item[] {
  const out: Item[] = [];
  let n = 0;
  const walk = (nodes: ReactNode) => {
    Children.forEach(nodes, (c) => {
      if (!isValidElement(c)) return;
      const el = c as ReactElement<{ value?: string | number; disabled?: boolean; label?: string; children?: ReactNode }>;
      if (el.type === Fragment) walk(el.props.children);
      else if (el.type === "optgroup") { out.push({ kind: "group", label: el.props.label ?? "", key: `${uid}-g${n++}` }); walk(el.props.children); }
      else if (el.type === "option") { const label = text(el.props.children); out.push({ kind: "option", value: String(el.props.value ?? label), label, disabled: !!el.props.disabled, id: `${uid}-o${n++}` }); }
    });
  };
  walk(children);
  return out;
}

export type AppSelectProps = {
  value: string;
  onChange: (value: string) => void;
  children: ReactNode;
  /** Accessible name when there is no visible <label>. */
  "aria-label"?: string;
  id?: string;
  disabled?: boolean;
  /** compact (28px, toolbars) or default (32px, forms). */
  size?: "compact" | "default";
  /** Adds a filter field to the popup; meant for long lists. */
  searchable?: boolean;
  searchPlaceholder?: string;
  placeholder?: string;
  invalid?: boolean;
  /** Shown instead of the options when there are none (initial empty state). */
  emptyText?: string;
  className?: string;
  title?: string;
};

export function AppSelect({ value, onChange, children, id, disabled, size = "default", searchable, searchPlaceholder = t("Buscar…"), placeholder = t("Elegir…"), invalid, emptyText = t("Sin opciones"), className, title, ...rest }: AppSelectProps) {
  const uid = useId().replace(/:/g, "");
  const items = useMemo(() => parse(children, uid), [children, uid]);
  const options = useMemo(() => items.filter((i): i is Extract<Item, { kind: "option" }> => i.kind === "option"), [items]);
  const current = options.find((o) => o.value === value);
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [active, setActive] = useState<string | null>(null);
  const [pos, setPos] = useState<{ left: number; top?: number; bottom?: number; minWidth: number; maxHeight: number } | null>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const pop = useRef<HTMLDivElement>(null);
  const filter = useRef<HTMLInputElement>(null);
  const typed = useRef({ s: "", t: 0 });

  const shown = useMemo(() => {
    if (!searchable || !query.trim()) return items;
    const q = fold(query.trim());
    const hit = options.filter((o) => fold(o.label).includes(q));
    // a group header stays only while one of its options survives
    const out: Item[] = [];
    let header: Item | null = null;
    for (const i of items) {
      if (i.kind === "group") header = i;
      else if (hit.includes(i)) { if (header) { out.push(header); header = null; } out.push(i); }
    }
    return out;
  }, [items, options, query, searchable]);
  const enabled = shown.filter((i): i is Extract<Item, { kind: "option" }> => i.kind === "option" && !i.disabled);

  const place = useCallback(() => {
    const btn = trigger.current;
    if (!btn) return;
    const r = btn.getBoundingClientRect();
    const below = window.innerHeight - r.bottom - 12;
    const above = r.top - 12;
    const up = below < 180 && above > below;
    const left = Math.max(8, Math.min(r.left, window.innerWidth - Math.max(r.width, 160) - 8));
    setPos({ left, minWidth: r.width, maxHeight: Math.max(120, Math.min(320, up ? above : below)), ...(up ? { bottom: window.innerHeight - r.top + 4 } : { top: r.bottom + 4 }) });
  }, []);

  const close = useCallback((refocus = true) => {
    setOpen(false);
    setQuery("");
    if (refocus) trigger.current?.focus();
  }, []);
  const choose = (o: Extract<Item, { kind: "option" }>) => {
    if (o.disabled) return;
    if (o.value !== value) onChange(o.value);
    close();
  };
  const openList = () => {
    if (disabled) return;
    place();
    setActive(current && !current.disabled ? current.id : (options.find((o) => !o.disabled)?.id ?? null));
    setOpen(true);
  };

  useLayoutEffect(() => { if (open) place(); }, [open, place]);
  useEffect(() => {
    if (!open) return;
    if (searchable) filter.current?.focus();
    const down = (e: PointerEvent) => { const t = e.target as Node; if (!pop.current?.contains(t) && !trigger.current?.contains(t)) close(false); };
    const move = (e: Event) => { if (e.type === "scroll" && pop.current?.contains(e.target as Node)) return; place(); };
    document.addEventListener("pointerdown", down, true);
    window.addEventListener("resize", move);
    window.addEventListener("scroll", move, true);
    return () => { document.removeEventListener("pointerdown", down, true); window.removeEventListener("resize", move); window.removeEventListener("scroll", move, true); };
  }, [open, searchable, close, place]);
  // the active option stays visible while walking the list
  useEffect(() => { if (open && active) document.getElementById(active)?.scrollIntoView({ block: "nearest" }); }, [open, active, pos]);
  // a filter that leaves the active option out moves the highlight to the first match (it never confirms anything)
  useEffect(() => { if (open && searchable && !enabled.some((o) => o.id === active)) setActive(enabled[0]?.id ?? null); }, [open, searchable, enabled, active]);
  useEffect(() => { if (disabled && open) close(false); }, [disabled, open, close]);

  const step = (dir: 1 | -1 | "first" | "last") => {
    if (!enabled.length) return;
    const i = enabled.findIndex((o) => o.id === active);
    const next = dir === "first" ? 0 : dir === "last" ? enabled.length - 1 : Math.max(0, Math.min(enabled.length - 1, i < 0 ? 0 : i + dir));
    setActive(enabled[next].id);
  };
  const onKeyDown = (e: React.KeyboardEvent) => {
    const k = e.key;
    if (!open) {
      if (k === "ArrowDown" || k === "ArrowUp" || k === "Enter" || k === " ") { e.preventDefault(); openList(); }
      return;
    }
    if (k === "Escape") { e.preventDefault(); e.stopPropagation(); e.nativeEvent.stopPropagation(); close(); }
    else if (k === "ArrowDown") { e.preventDefault(); step(1); }
    else if (k === "ArrowUp") { e.preventDefault(); step(-1); }
    else if (k === "Home" && !searchable) { e.preventDefault(); step("first"); }
    else if (k === "End" && !searchable) { e.preventDefault(); step("last"); }
    else if (k === "Enter" || (k === " " && !searchable)) { e.preventDefault(); const o = options.find((x) => x.id === active); if (o) choose(o); }
    else if (k === "Tab") close(false);
    else if (!searchable && k.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey) {
      // type-ahead on short lists
      const now = Date.now();
      typed.current = { s: now - typed.current.t > 700 ? k : typed.current.s + k, t: now };
      const hit = enabled.find((o) => fold(o.label).startsWith(fold(typed.current.s)));
      if (hit) setActive(hit.id);
    }
  };

  const label = current?.label ?? "";
  const dim = size === "compact" ? "compact" : "default";
  const popId = `${uid}-list`;
  return (
    <>
      <button
        ref={trigger}
        type="button"
        id={id}
        role="combobox"
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={open ? popId : undefined}
        aria-activedescendant={open && !searchable && active ? active : undefined}
        aria-label={rest["aria-label"]}
        aria-invalid={invalid || undefined}
        disabled={disabled}
        title={title ?? (label || undefined)}
        className={`app-select ${dim}${invalid ? " invalid" : ""}${className ? ` ${className}` : ""}`}
        onClick={() => (open ? close() : openList())}
        onKeyDown={onKeyDown}
      >
        <span className={`app-select-value${current ? "" : " placeholder"}`}>{current ? label : placeholder}</span>
        <Icon icon={ChevronDown} size={15} className="app-select-chevron" />
      </button>
      {open && pos && createPortal(
        <div ref={pop} className="app-select-pop" style={pos} onKeyDown={searchable ? onKeyDown : undefined}>
          {searchable && (
            <input
              ref={filter}
              className="app-select-filter"
              role="combobox"
              aria-expanded="true"
              aria-controls={popId}
              aria-activedescendant={active ?? undefined}
              aria-autocomplete="list"
              aria-label={searchPlaceholder}
              placeholder={searchPlaceholder}
              value={query}
              onChange={(e) => setQuery(e.target.value)}
            />
          )}
          <div id={popId} role="listbox" aria-label={rest["aria-label"] ?? (label || placeholder)} className="app-select-list" onMouseDown={(e) => e.preventDefault()}>
            {options.length === 0 && <div className="app-select-empty">{emptyText}</div>}
            {options.length > 0 && enabled.length === 0 && shown.every((i) => i.kind !== "option") && <div className="app-select-empty">{t("Sin resultados")}</div>}
            {shown.map((i) => i.kind === "group" ? (
              <div key={i.key} className="app-select-group" role="presentation">{i.label}</div>
            ) : (
              <div
                key={i.id}
                id={i.id}
                role="option"
                aria-selected={i.value === value}
                aria-disabled={i.disabled || undefined}
                className={`app-select-option${i.id === active ? " active" : ""}${i.disabled ? " disabled" : ""}`}
                title={i.label}
                onMouseMove={() => !i.disabled && active !== i.id && setActive(i.id)}
                onClick={() => choose(i)}
              >
                <span className="app-select-check">{i.value === value && <Icon icon={Check} size={14} />}</span>
                <span className="app-select-text">{i.label}</span>
              </div>
            ))}
          </div>
        </div>,
        document.body,
      )}
    </>
  );
}
