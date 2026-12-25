import { useEffect, useMemo, useRef, useState } from "react";
import type { FileGroup, RepoFilesResult } from "../shared";
import { EditorArea } from "./Editor";
import { iconOf } from "./fileIcons";
import { useEditorTabs } from "./Tabs";
import { t } from "../i18n/index.ts";

interface Node { name: string; path: string; children: Map<string, Node>; file: boolean }

/** Folder tree of a group, with each path shown relative to the group's base. */
function buildTree(files: string[], strip: string): Node {
  const root: Node = { name: "", path: "", children: new Map(), file: false };
  for (const f of files) {
    const parts = (strip && f.startsWith(strip) ? f.slice(strip.length) : f).split("/");
    let cur = root;
    parts.forEach((p, i) => {
      const path = i === parts.length - 1 ? f : `${cur.path}/${p}`.replace(/^\//, "");
      if (!cur.children.has(p)) cur.children.set(p, { name: p, path, children: new Map(), file: i === parts.length - 1 });
      cur = cur.children.get(p)!;
    });
  }
  return root;
}

const sortNodes = (n: Node) => [...n.children.values()].sort((a, b) => Number(a.file) - Number(b.file) || a.name.localeCompare(b.name));
const countFiles = (n: Node): number => (n.file ? 1 : [...n.children.values()].reduce((s, c) => s + countFiles(c), 0));
const STRIP: Record<string, string> = {};

/** VS Code "compact folders": a folder whose only child is a folder is shown as `a/b/c`. */
function compact(n: Node): Node {
  let cur = n;
  const names = [n.name];
  while (!cur.file && cur.children.size === 1) {
    const only = [...cur.children.values()][0];
    if (only.file) break;
    names.push(only.name);
    cur = only;
  }
  return { ...cur, name: names.join("/"), children: new Map([...cur.children].map(([k, v]) => [k, compact(v)])) };
}

interface Row { id: string; depth: number; kind: "group" | "dir" | "file"; name: string; path: string; count: number; open: boolean; parent: string | null }

/** Flattens the visible part of every group into rows (what the keyboard navigates). */
function flatten(groups: FileGroup[], expanded: Set<string>, query: string, strips: Record<string, string>, matchLabels = false): Row[] {
  const rows: Row[] = [];
  for (const g of groups) {
    const files = query ? g.files.filter((f) => f.toLowerCase().includes(query) || (matchLabels && (g.labels?.[f] ?? "").toLowerCase().includes(query))) : g.files;
    if (files.length === 0) continue;
    const gid = `g:${g.id}`;
    const open = !!query || expanded.has(gid);
    rows.push({ id: gid, depth: 0, kind: "group", name: g.label, path: "", count: files.length, open, parent: null });
    if (!open) continue;
    const walk = (nodes: Node[], depth: number, parent: string) => {
      for (const raw of nodes) {
        const n = raw.file ? raw : compact(raw);
        if (n.file) {
          rows.push({ id: `f:${n.path}`, depth, kind: "file", name: g.labels?.[n.path] ?? n.name, path: n.path, count: 0, open: false, parent });
          continue;
        }
        const id = `d:${g.id}:${n.path}`;
        const isOpen = !!query || expanded.has(id);
        rows.push({ id, depth, kind: "dir", name: n.name, path: n.path, count: countFiles(n), open: isOpen, parent });
        if (isOpen) walk(sortNodes(n), depth + 1, id);
      }
    };
    walk(sortNodes(buildTree(files, strips[g.id] ?? "")), 1, gid);
  }
  return rows;
}

export function Explorer({ groups, selected, onSelect, onPin, query, strips = STRIP, defaultOpen = ["g:all"], matchLabels = false }: { groups: FileGroup[]; selected: string; onSelect: (p: string) => void; /** Double click: open the file as a pinned tab. */ onPin?: (p: string) => void; query: string; strips?: Record<string, string>; defaultOpen?: string[]; matchLabels?: boolean }) {
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set(defaultOpen));
  const [focus, setFocus] = useState("");
  const rowEls = useRef(new Map<string, HTMLDivElement>());
  const rows = useMemo(() => flatten(groups, expanded, query, strips, matchLabels), [groups, expanded, query, strips, matchLabels]);

  useEffect(() => {
    rowEls.current.get(focus)?.scrollIntoView({ block: "nearest" });
  }, [focus]);

  // Auto-reveal: when the active file changes (another tab, a followed link), open its folders and highlight it in the tree.
  useEffect(() => {
    const g = selected ? groups.find((x) => x.files.includes(selected)) : undefined;
    if (!g) return;
    const strip = strips[g.id] ?? "";
    const rel = strip && selected.startsWith(strip) ? selected.slice(strip.length) : selected;
    const parts = rel.split("/");
    setExpanded((cur) => {
      const next = new Set(cur);
      next.add(`g:${g.id}`);
      for (let i = 1; i < parts.length; i++) next.add(`d:${g.id}:${parts.slice(0, i).join("/")}`);
      return next;
    });
    setFocus(`f:${selected}`);
  }, [selected]); // eslint-disable-line react-hooks/exhaustive-deps

  const toggle = (id: string, open: boolean) =>
    setExpanded((cur) => {
      const next = new Set(cur);
      if (open) next.add(id);
      else next.delete(id);
      return next;
    });

  const activate = (r: Row) => {
    setFocus(r.id);
    if (r.kind === "file") onSelect(r.path);
    else toggle(r.id, !r.open);
  };

  const onKey = (e: React.KeyboardEvent) => {
    const i = rows.findIndex((r) => r.id === focus);
    const r = rows[i];
    const go = (j: number) => rows[j] && setFocus(rows[j].id);
    switch (e.key) {
      case "ArrowDown": go(i < 0 ? 0 : i + 1); break;
      case "ArrowUp": go(i < 0 ? 0 : i - 1); break;
      case "Home": go(0); break;
      case "End": go(rows.length - 1); break;
      case "ArrowRight":
        if (r && r.kind !== "file") (r.open ? go(i + 1) : toggle(r.id, true));
        break;
      case "ArrowLeft":
        if (r && r.kind !== "file" && r.open) toggle(r.id, false);
        else if (r?.parent) setFocus(r.parent);
        break;
      case "Enter":
      case " ":
        if (r) activate(r);
        break;
      default:
        return;
    }
    e.preventDefault();
  };

  return (
    <div className="vtree" role="tree" tabIndex={0} onKeyDown={onKey} onFocus={() => !focus && rows[0] && setFocus(rows[0].id)}>
      {rows.map((r) => {
        const ic = r.kind === "file" ? iconOf(r.name) : null;
        return (
          <div
            key={r.id}
            ref={(el) => { if (el) rowEls.current.set(r.id, el); else rowEls.current.delete(r.id); }}
            role="treeitem"
            aria-expanded={r.kind === "file" ? undefined : r.open}
            aria-selected={r.kind === "file" && r.path === selected}
            className={`vrow vrow-${r.kind} ${r.kind === "file" && r.path === selected ? "sel" : ""} ${r.id === focus ? "focus" : ""}`}
            style={{ paddingLeft: 6 + r.depth * 12 }}
            title={r.path || r.name}
            onClick={() => activate(r)}
            onDoubleClick={() => r.kind === "file" && onPin?.(r.path)}
          >
            {Array.from({ length: Math.max(0, r.depth - 1) }, (_, d) => <i key={d} className="vguide" style={{ left: 6 + (d + 1) * 12 + 5 }} />)}
            <span className="vchev" aria-hidden>{r.kind === "file" ? "" : r.open ? "▾" : "▸"}</span>
            {ic && <span className="vicon mono" style={{ color: ic.color }} aria-hidden>{ic.glyph}</span>}
            <span className="vname">{r.name}</span>
            {r.kind !== "file" && <span className="vcount">{r.count}</span>}
          </div>
        );
      })}
      {rows.length === 0 && <p className="muted small vpad">{t("Sin resultados.")}</p>}
    </div>
  );
}

export function FilesView({ root, branch }: { root: string; branch: string | null }) {
  const [res, setRes] = useState<RepoFilesResult | null>(null);
  const [q, setQ] = useState("");
  const tabs = useEditorTabs(`files:${root}:${branch}`);
  useEffect(() => {
    setRes(null);
    void window.mate.repoFiles(root, branch).then(setRes);
  }, [root, branch]);

  const groups = useMemo<FileGroup[]>(() => (res?.ok ? [{ id: "all", label: root.split(/[\\/]/).slice(-1)[0] || "repo", files: res.files }] : []), [res, root]);
  if (!res) return <p className="muted pad-page">{t("Cargando…")}</p>;
  if (!res.ok) return <p className="error pad-page">{res.error}</p>;
  return (
    <div className="sdd">
      <div className="files-side">
        <div className="vpad">
          <input className="search" placeholder={t("Filtrar archivos…")} value={q} onChange={(e) => setQ(e.target.value)} />
          <p className="muted small">{t("{n} archivos", { n: res.files.length })}{res.truncated ? ` ${t("(lista recortada)")}` : ""}{branch ? ` ${t("(leídos del branch)")}` : ""}</p>
        </div>
        <Explorer groups={groups} selected={tabs.active} onSelect={(p) => tabs.open(p)} onPin={(p) => tabs.open(p, { pin: true })} query={q.trim().toLowerCase()} />
      </div>
      <EditorArea tabs={tabs} root={root} branch={branch} empty={<p className="muted">{t("Elegí un archivo para verlo. Un clic lo abre en una pestaña de vista previa; doble clic la fija.")}</p>} />
    </div>
  );
}
