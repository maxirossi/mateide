import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { iconOf } from "./fileIcons";
import { t } from "../i18n/index.ts";
import { Icon, Ellipsis, X } from "./icons";

// VS Code-style editor tabs: a single click opens a *preview* tab (italic) that the next single click replaces,
// a double click (or following a link) pins it. Tabs survive switching sections while the app is open.

export interface Tab {
  path: string;
  pinned: boolean;
}
interface TabState {
  tabs: Tab[];
  active: string;
}

const store = new Map<string, TabState>();

export interface EditorTabs {
  tabs: Tab[];
  active: string;
  open: (path: string, opts?: { pin?: boolean }) => void;
  pin: (path: string) => void;
  activate: (path: string) => void;
  close: (path: string) => void;
  closeOthers: (path: string) => void;
  closeRight: (path: string) => void;
  closeUnpinned: () => void;
  closeAll: () => void;
  move: (from: string, to: string) => void;
  cycle: (dir: 1 | -1) => void;
}

export function useEditorTabs(key: string): EditorTabs {
  const [state, setState] = useState<TabState>(() => store.get(key) ?? { tabs: [], active: "" });
  const update = useCallback(
    (fn: (cur: TabState) => TabState) =>
      setState((cur) => {
        const next = fn(cur);
        store.set(key, next);
        return next;
      }),
    [key],
  );

  /** After closing, the tab to the right (or else the left one) takes over, as in VS Code. */
  const afterClose = (tabs: Tab[], closedIndex: number, active: string, closed: Set<string>): string => {
    if (!closed.has(active)) return active;
    return (tabs[closedIndex] ?? tabs[closedIndex - 1] ?? { path: "" }).path;
  };

  return {
    tabs: state.tabs,
    active: state.active,
    open: (path, opts) =>
      update((cur) => {
        const existing = cur.tabs.find((t) => t.path === path);
        if (existing) return { tabs: opts?.pin && !existing.pinned ? cur.tabs.map((t) => (t.path === path ? { ...t, pinned: true } : t)) : cur.tabs, active: path };
        const fresh: Tab = { path, pinned: !!opts?.pin };
        const preview = fresh.pinned ? -1 : cur.tabs.findIndex((t) => !t.pinned);
        if (preview >= 0) return { tabs: cur.tabs.map((t, i) => (i === preview ? fresh : t)), active: path };
        const at = Math.max(cur.tabs.findIndex((t) => t.path === cur.active) + 1, 0) || cur.tabs.length;
        return { tabs: [...cur.tabs.slice(0, at), fresh, ...cur.tabs.slice(at)], active: path };
      }),
    pin: (path) => update((cur) => ({ ...cur, tabs: cur.tabs.map((t) => (t.path === path ? { ...t, pinned: true } : t)) })),
    activate: (path) => update((cur) => (cur.tabs.some((t) => t.path === path) ? { ...cur, active: path } : cur)),
    close: (path) =>
      update((cur) => {
        const i = cur.tabs.findIndex((t) => t.path === path);
        if (i < 0) return cur;
        const tabs = cur.tabs.filter((t) => t.path !== path);
        return { tabs, active: afterClose(tabs, i, cur.active, new Set([path])) };
      }),
    closeOthers: (path) => update((cur) => ({ tabs: cur.tabs.filter((t) => t.path === path), active: cur.tabs.some((t) => t.path === path) ? path : "" })),
    closeRight: (path) =>
      update((cur) => {
        const i = cur.tabs.findIndex((t) => t.path === path);
        if (i < 0) return cur;
        const tabs = cur.tabs.slice(0, i + 1);
        return { tabs, active: tabs.some((t) => t.path === cur.active) ? cur.active : path };
      }),
    closeUnpinned: () =>
      update((cur) => {
        const tabs = cur.tabs.filter((t) => t.pinned);
        return { tabs, active: tabs.some((t) => t.path === cur.active) ? cur.active : (tabs[tabs.length - 1]?.path ?? "") };
      }),
    closeAll: () => update(() => ({ tabs: [], active: "" })),
    move: (from, to) =>
      update((cur) => {
        const a = cur.tabs.findIndex((t) => t.path === from);
        const b = cur.tabs.findIndex((t) => t.path === to);
        if (a < 0 || b < 0 || a === b) return cur;
        const tabs = [...cur.tabs];
        const [m] = tabs.splice(a, 1);
        tabs.splice(b, 0, m);
        return { ...cur, tabs };
      }),
    cycle: (dir) =>
      update((cur) => {
        if (cur.tabs.length < 2) return cur;
        const i = cur.tabs.findIndex((t) => t.path === cur.active);
        return { ...cur, active: cur.tabs[(i + dir + cur.tabs.length) % cur.tabs.length].path };
      }),
  };
}

/** Name and, when two open tabs share it, the closest parent folder that tells them apart. */
export function tabNames(paths: string[], labelOf?: (p: string) => string | undefined): { path: string; name: string; hint: string }[] {
  const base = (p: string) => labelOf?.(p) ?? p.split("/").pop() ?? p;
  const dupes = new Map<string, string[]>();
  for (const p of paths) dupes.set(base(p), [...(dupes.get(base(p)) ?? []), p]);
  return paths.map((p) => {
    const same = dupes.get(base(p))!;
    if (same.length < 2) return { path: p, name: base(p), hint: "" };
    const parents = (q: string) => q.split("/").slice(0, -1);
    for (let depth = 1; depth <= parents(p).length; depth++) {
      const mine = parents(p).slice(-depth).join("/");
      if (same.every((q) => q === p || parents(q).slice(-depth).join("/") !== mine)) return { path: p, name: base(p), hint: mine };
    }
    return { path: p, name: base(p), hint: parents(p).join("/") };
  });
}

// ---------- context menu ----------

export interface MenuItem {
  label: string;
  onClick?: () => void;
  disabled?: boolean;
  separator?: boolean;
}

export function ContextMenu({ x, y, items, onClose }: { x: number; y: number; items: MenuItem[]; onClose: () => void }) {
  const ref = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState({ x, y });
  useLayoutEffect(() => {
    const r = ref.current?.getBoundingClientRect();
    if (r) setPos({ x: Math.max(4, Math.min(x, window.innerWidth - r.width - 4)), y: Math.max(4, Math.min(y, window.innerHeight - r.height - 4)) });
  }, [x, y]);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);
  return (
    <>
      <div className="ctx-backdrop" onClick={onClose} onContextMenu={(e) => { e.preventDefault(); onClose(); }} />
      <div ref={ref} className="ctx-menu" role="menu" style={{ left: pos.x, top: pos.y }}>
        {items.map((it, i) =>
          it.separator ? (
            <div key={i} className="ctx-sep" role="separator" />
          ) : (
            <button key={i} className="ctx-item" role="menuitem" disabled={it.disabled} onClick={() => { it.onClick?.(); onClose(); }}>
              {it.label}
            </button>
          ),
        )}
      </div>
    </>
  );
}

// ---------- tab bar ----------

export function TabStrip({ tabs, labelOf, githubUrl }: { tabs: EditorTabs; labelOf?: (p: string) => string | undefined; githubUrl?: (p: string) => string | null }) {
  const [menu, setMenu] = useState<{ x: number; y: number; items: MenuItem[] } | null>(null);
  const [dragging, setDragging] = useState("");
  const els = useRef(new Map<string, HTMLDivElement>());
  const names = tabNames(tabs.tabs.map((t) => t.path), labelOf);

  useEffect(() => {
    els.current.get(tabs.active)?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [tabs.active, tabs.tabs.length]);

  const itemsFor = (path: string): MenuItem[] => {
    const i = tabs.tabs.findIndex((t) => t.path === path);
    const gh = githubUrl?.(path);
    return [
      { label: t("Cerrar"), onClick: () => tabs.close(path) },
      { label: t("Cerrar otros"), onClick: () => tabs.closeOthers(path), disabled: tabs.tabs.length < 2 },
      { label: t("Cerrar a la derecha"), onClick: () => tabs.closeRight(path), disabled: i === tabs.tabs.length - 1 },
      { label: t("Cerrar todo"), onClick: tabs.closeAll },
      { label: "", separator: true },
      { label: t("Fijar pestaña"), onClick: () => tabs.pin(path), disabled: tabs.tabs[i]?.pinned },
      { label: t("Copiar ruta"), onClick: () => void navigator.clipboard.writeText(path) },
      ...(gh ? [{ label: t("Abrir en GitHub"), onClick: () => void window.mate.openExternal(gh) }] : []),
    ];
  };

  if (tabs.tabs.length === 0) return null;
  return (
    <div className="tabbar" role="tablist">
      <div
        className="tabs-scroll"
        onWheel={(e) => {
          if (e.deltaX === 0 && e.deltaY !== 0) e.currentTarget.scrollLeft += e.deltaY;
        }}
      >
        {names.map(({ path, name, hint }) => {
          const tab = tabs.tabs.find((t) => t.path === path)!;
          const ic = iconOf(name.includes(".") ? name : path.split("/").pop() ?? path);
          return (
            <div
              key={path}
              ref={(el) => { if (el) els.current.set(path, el); else els.current.delete(path); }}
              role="tab"
              aria-selected={path === tabs.active}
              className={`etab ${path === tabs.active ? "active" : ""} ${tab.pinned ? "" : "preview"} ${dragging === path ? "dragging" : ""}`}
              title={path}
              draggable
              onDragStart={(e) => { setDragging(path); e.dataTransfer.setData("text/plain", path); e.dataTransfer.effectAllowed = "move"; }}
              onDragOver={(e) => e.preventDefault()}
              onDrop={(e) => { e.preventDefault(); tabs.move(e.dataTransfer.getData("text/plain"), path); setDragging(""); }}
              onDragEnd={() => setDragging("")}
              onClick={() => tabs.activate(path)}
              onDoubleClick={() => tabs.pin(path)}
              onMouseDown={(e) => { if (e.button === 1) { e.preventDefault(); tabs.close(path); } }}
              onContextMenu={(e) => { e.preventDefault(); setMenu({ x: e.clientX, y: e.clientY, items: itemsFor(path) }); }}
            >
              <span className="vicon mono" style={{ color: ic.color }} aria-hidden>{ic.glyph}</span>
              <span className="etab-name">{name}</span>
              {hint && <span className="etab-hint">{hint}</span>}
              <button className="etab-close" aria-label={t("Cerrar {name}", { name })} title={t("Cerrar (Ctrl+W)")} onClick={(e) => { e.stopPropagation(); tabs.close(path); }} onMouseDown={(e) => e.stopPropagation()}>
                <Icon icon={X} size={14} />
              </button>
            </div>
          );
        })}
      </div>
      <div className="tabbar-actions">
        <button
          className="icon-btn"
          aria-label={t("Más acciones de pestañas")}
          title={t("Más acciones")}
          onClick={(e) => {
            const r = e.currentTarget.getBoundingClientRect();
            setMenu({
              x: r.right - 190,
              y: r.bottom + 2,
              items: [
                { label: t("Cerrar todo"), onClick: tabs.closeAll },
                { label: t("Cerrar las que no están fijadas"), onClick: tabs.closeUnpinned, disabled: tabs.tabs.every((t) => t.pinned) },
              ],
            });
          }}
        >
          <Icon icon={Ellipsis} size={16} />
        </button>
      </div>
      {menu && <ContextMenu x={menu.x} y={menu.y} items={menu.items} onClose={() => setMenu(null)} />}
    </div>
  );
}
