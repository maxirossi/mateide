import { ReactNode, useCallback, useEffect, useLayoutEffect, useRef } from "react";
import type { FileContentResult } from "../shared";
import { Viewer } from "./FileViewer";
import { TabStrip, type EditorTabs } from "./Tabs";

interface Props {
  tabs: EditorTabs;
  root: string;
  branch: string | null;
  read?: (path: string) => Promise<FileContentResult>;
  githubUrl?: (path: string) => string | null;
  onLink?: (href: string, from: string) => void;
  /** Opens a repo file mentioned in the text; defaults to a pinned tab of this editor (not for custom readers like Docs). */
  onOpenPath?: (path: string) => void;
  labelOf?: (path: string) => string | undefined;
  /** Shown when no tab is open. */
  empty: ReactNode;
}

/**
 * The right-hand editor of a file view: fixed tab bar, the scrolling file body (its scroll position is remembered per tab)
 * and VS Code's tab shortcuts: Ctrl+W close, Ctrl+Tab / Ctrl+Shift+Tab (or Ctrl+PageDown / PageUp) cycle, Ctrl+K W close all.
 */
export function EditorArea({ tabs, root, branch, read, githubUrl, onLink, onOpenPath, labelOf, empty }: Props) {
  const body = useRef<HTMLDivElement>(null);
  const scroll = useRef(new Map<string, number>());
  const restoring = useRef(false);
  const chord = useRef(0);
  const api = useRef(tabs);
  api.current = tabs;
  const openPath = useCallback((p: string) => api.current.open(p, { pin: true }), []);

  useLayoutEffect(() => {
    restoring.current = true; // ignore the scroll clamp that happens while the new content is still loading
  }, [tabs.active]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const t = api.current;
      if (t.tabs.length === 0) return;
      const ctrl = e.ctrlKey || e.metaKey;
      const key = e.key.toLowerCase();
      if (chord.current && Date.now() - chord.current < 1500) {
        chord.current = 0;
        if (key === "w" && !ctrl) {
          e.preventDefault();
          t.closeAll();
          return;
        }
      }
      if (!ctrl) return;
      if (key === "k") {
        chord.current = Date.now();
        e.preventDefault();
      } else if (key === "w") {
        e.preventDefault();
        if (t.active) t.close(t.active);
      } else if (e.key === "Tab" || e.key === "PageDown" || e.key === "PageUp") {
        e.preventDefault();
        t.cycle(e.key === "PageUp" || (e.key === "Tab" && e.shiftKey) ? -1 : 1);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  if (tabs.tabs.length === 0 || !tabs.active) return <main className="editor-main"><div className="editor-body">{empty}</div></main>;
  return (
    <main className="editor-main">
      <TabStrip tabs={tabs} labelOf={labelOf} githubUrl={githubUrl} />
      <div
        className="editor-body"
        ref={body}
        onScroll={(e) => {
          if (!restoring.current) scroll.current.set(tabs.active, e.currentTarget.scrollTop);
        }}
      >
        <Viewer
          root={root}
          branch={branch}
          path={tabs.active}
          read={read}
          githubUrl={githubUrl}
          onLink={onLink}
          onOpenPath={onOpenPath ?? (read ? undefined : openPath)}
          onLoaded={() => {
            if (body.current) body.current.scrollTop = scroll.current.get(tabs.active) ?? 0;
            requestAnimationFrame(() => {
              restoring.current = false;
            });
          }}
        />
      </div>
    </main>
  );
}
