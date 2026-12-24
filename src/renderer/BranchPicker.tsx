import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { BranchRef, BranchesResult } from "../shared";
import { ChevronDown, GitBranch, Icon, ICON_SIZE } from "./icons";

const MAX_SHOWN = 80;

/** Sidebar dropdown to view another branch (read from git, no checkout). null = working tree. */
export function BranchPicker({ root, branch, onChange, open: openProp, onOpenChange }: { root: string; branch: BranchRef | null; onChange: (b: BranchRef | null) => void; open?: boolean; onOpenChange?: (open: boolean) => void }) {
  const [res, setRes] = useState<BranchesResult | null>(null);
  const [innerOpen, setInnerOpen] = useState(false);
  // Controlled when the parent passes `open` (the status bar can open it too).
  const open = openProp ?? innerOpen;
  const setOpen = (v: boolean) => (onOpenChange ? onOpenChange(v) : setInnerOpen(v));
  const [q, setQ] = useState("");
  // The list is drawn on <body>, positioned under the button: inside the sidebar it would be clipped by its scroll area and
  // would stretch it. It floats over everything and takes no room in the layout.
  const btn = useRef<HTMLButtonElement>(null);
  const [pos, setPos] = useState<{ left: number; top: number } | null>(null);
  useLayoutEffect(() => {
    if (!open) return;
    const place = () => {
      const r = btn.current?.getBoundingClientRect();
      if (r) setPos({ left: Math.max(4, Math.min(r.left, window.innerWidth - 324)), top: r.bottom + 4 });
    };
    place();
    window.addEventListener("resize", place);
    return () => window.removeEventListener("resize", place);
  }, [open]);

  useEffect(() => {
    setRes(null);
    void window.mate.branches(root).then(setRes);
  }, [root]);

  const list = res?.ok ? res.branches : [];
  const t = q.trim().toLowerCase();
  const matches = useMemo(() => (t ? list.filter((b) => b.name.toLowerCase().includes(t)) : list), [list, t]);
  const current = res?.ok ? res.current : "";
  const label = branch ? branch.name : current || "carpeta de trabajo";
  const pick = (b: BranchRef | null) => {
    setOpen(false);
    setQ("");
    // Choosing the checked-out branch from the list is the same as the working tree.
    onChange(b && b.ref === `refs/heads/${current}` ? null : b);
  };

  return (
    <div className="branch-picker">
      <button ref={btn} className="branch-btn" onClick={() => setOpen(!open)} aria-haspopup="listbox" aria-expanded={open} title="Cambiar de branch (solo lectura, sin checkout)">
        <Icon icon={GitBranch} size={ICON_SIZE.action} />
        <span className="mono branch-label">{label}</span>
        <Icon icon={ChevronDown} size={ICON_SIZE.action} />
      </button>
      {open && pos && createPortal(
        <>
          <div className="branch-backdrop" onClick={() => setOpen(false)} />
          <div className="branch-pop" role="listbox" style={{ left: pos.left, top: pos.top }}>
            <input autoFocus className="search" placeholder="Buscar branch…" value={q} onChange={(e) => setQ(e.target.value)} />
            {!res && <p className="muted small">Cargando branches…</p>}
            {res && !res.ok && <p className="error small">{res.error}</p>}
            {res?.ok && (
              <ul className="plain branch-list">
                {!t && (
                  <li>
                    <button className={`linklike ${branch === null ? "active" : ""}`} onClick={() => pick(null)}>
                      <span className="mono">{current || "(sin branch)"}</span>
                      <div className="muted small">Carpeta de trabajo · todas las sesiones</div>
                    </button>
                  </li>
                )}
                {matches.slice(0, MAX_SHOWN).map((b) => (
                  <li key={b.ref}>
                    <button className={`linklike ${branch?.ref === b.ref ? "active" : ""}`} onClick={() => pick(b)}>
                      <span className="mono">{b.name}</span>
                      {b.remote && <span className="muted small"> · remoto</span>}
                    </button>
                  </li>
                ))}
                {matches.length === 0 && <li className="muted small">Sin resultados.</li>}
                {matches.length > MAX_SHOWN && <li className="muted small">Mostrando {MAX_SHOWN} de {matches.length}: refiná la búsqueda.</li>}
              </ul>
            )}
          </div>
        </>,
        document.body,
      )}
    </div>
  );
}
