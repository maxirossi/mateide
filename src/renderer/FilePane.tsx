import { useCallback, useState } from "react";
import { Viewer } from "./FileViewer";
import { resolveDocLink } from "./paths";
import { t } from "../i18n/index.ts";

// Right-hand pane with the files picked in "Buscar archivos". It is a column of the layout (not an overlay), so the
// terminal and the current section keep their place and stay readable next to the file.

const STORE = "mateide.filepane.width";
const MIN_W = 320;

export { loadPaneWidth } from "./paneWidth";

export function FilePane({ root, branch, tabs, active, mark, width, onWidth, onActivate, onClose, onCloseAll, onOpen }: {
  mark?: { start: number; end: number } | null;
  root: string;
  branch: string | null;
  tabs: string[];
  active: string;
  width: number;
  onWidth: (w: number) => void;
  onActivate: (path: string) => void;
  onClose: (path: string) => void;
  onCloseAll: () => void;
  onOpen: (path: string) => void;
}) {
  const [dragging, setDragging] = useState(false);
  const read = useCallback((p: string) => window.mate.readRepoFile(root, branch, p), [root, branch]);

  const startDrag = (e: React.MouseEvent) => {
    e.preventDefault();
    const startX = e.clientX;
    const startW = width;
    let last = startW;
    const max = () => Math.max(MIN_W, window.innerWidth - 220 - 320);
    const move = (ev: MouseEvent) => {
      last = Math.min(max(), Math.max(MIN_W, startW + (startX - ev.clientX)));
      onWidth(last);
    };
    const up = () => {
      window.removeEventListener("mousemove", move);
      window.removeEventListener("mouseup", up);
      document.body.classList.remove("resizing");
      setDragging(false);
      try {
        localStorage.setItem(STORE, String(last));
      } catch {
        /* private mode */
      }
    };
    document.body.classList.add("resizing");
    setDragging(true);
    window.addEventListener("mousemove", move);
    window.addEventListener("mouseup", up);
  };

  return (
    <aside className={`file-pane ${dragging ? "dragging" : ""}`} aria-label={t("Archivos abiertos")}>
      <div className="pane-resizer" onMouseDown={startDrag} />
      <div className="pane-tabs">
        <div className="pane-tablist" role="tablist">
          {tabs.map((p) => (
            <div key={p} role="tab" aria-selected={p === active} className={`pane-tab ${p === active ? "active" : ""}`} title={p} onClick={() => onActivate(p)} onAuxClick={() => onClose(p)}>
              <span className="clip">{p.split("/").pop()}</span>
              <button aria-label={t("Cerrar {name}", { name: p })} onClick={(e) => (e.stopPropagation(), onClose(p))}>✕</button>
            </div>
          ))}
        </div>
        <button className="pane-close-all" onClick={onCloseAll} title={t("Cerrar el panel")} aria-label={t("Cerrar el panel")}>✕</button>
      </div>
      <div className="pane-body">
        {active && (
          <Viewer
            key={active}
            root={root}
            branch={branch}
            path={active}
            mark={mark}
            read={read}
            onOpenPath={onOpen}
            onLink={(href, from) => {
              const target = resolveDocLink(from, href);
              if (target) onOpen(target);
            }}
          />
        )}
      </div>
    </aside>
  );
}
