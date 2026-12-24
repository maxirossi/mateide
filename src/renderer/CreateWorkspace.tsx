import { useEffect, useState } from "react";
import type { BranchRef, WsCreatePreview } from "../shared";
import { ConfirmDialog, Dialog } from "./Dialog";
import { pushToast } from "./Toasts";
import { AppSelect } from "./AppSelect";

// Create a worktree: choose base, new branch and destination; the exact git command is shown and needs a confirmation.
// A failure keeps every field so the person can fix it and try again.

export function CreateWorkspaceDialog({ root, repoRoot, onClose, onDone }: { root: string; repoRoot: string; onClose: () => void; onDone: (id: string) => void }) {
  const [branches, setBranches] = useState<BranchRef[]>([]);
  const [base, setBase] = useState("");
  const [branch, setBranch] = useState("");
  const [dest, setDest] = useState("");
  const [destTouched, setDestTouched] = useState(false);
  const [name, setName] = useState("");
  const [preview, setPreview] = useState<WsCreatePreview | null>(null);
  const [confirm, setConfirm] = useState(false);
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<{ tone: "error" | "warn"; text: string } | null>(null);

  useEffect(() => {
    void window.mate.branches(root).then((r) => {
      if (!r.ok) return;
      setBranches(r.branches);
      setBase((cur) => cur || r.branches.find((b) => !b.remote && b.name === r.current)?.ref || r.branches[0]?.ref || "");
    });
  }, [root]);

  // Suggested destination next to the repo, like the rest of the app does; the person can overwrite it.
  useEffect(() => {
    if (destTouched) return;
    const sep = repoRoot.includes("\\") ? "\\" : "/";
    const cut = repoRoot.lastIndexOf(sep);
    const parent = cut > 0 ? repoRoot.slice(0, cut) : repoRoot;
    const leaf = repoRoot.slice(cut + 1);
    setDest(branch.trim() ? `${parent}${sep}${leaf}.worktrees${sep}${branch.trim().replace(/[^A-Za-z0-9._-]+/g, "_")}` : "");
  }, [branch, repoRoot, destTouched]);

  const req = { base, branch: branch.trim(), dest: dest.trim(), name: name.trim() || undefined };
  useEffect(() => {
    setPreview(null);
    if (!req.base || !req.branch || !req.dest) return;
    let alive = true;
    const t = setTimeout(() => void window.mate.workspaceCreatePreview(root, req).then((p) => alive && setPreview(p)), 250);
    return () => {
      alive = false;
      clearTimeout(t);
    };
  }, [root, base, branch, dest]); // eslint-disable-line react-hooks/exhaustive-deps

  const run = async () => {
    setBusy(true);
    setResult(null);
    const r = await window.mate.workspaceCreate(root, req);
    setBusy(false);
    setConfirm(false);
    if (r.status === "created" || r.status === "adopted-existing") {
      pushToast({ title: "Workspace", body: r.message, tone: "ok" });
      onDone(r.id);
    } else setResult({ tone: r.status === "uncertain" ? "warn" : "error", text: r.message });
  };

  return (
    <Dialog title="Crear workspace" onClose={onClose}>
      <div className="ws-form">
        <label>Base<AppSelect searchable searchPlaceholder="Buscar rama…" value={base} onChange={(v) => setBase(v)}>{branches.map((b) => <option key={b.ref} value={b.ref}>{b.name}{b.remote ? " (remoto)" : ""}</option>)}</AppSelect></label>
        <label>Rama nueva<input value={branch} onChange={(e) => setBranch(e.target.value)} placeholder="feature/mi-trabajo" spellCheck={false} /></label>
        <label>Carpeta destino
          <span className="ws-row">
            <input value={dest} onChange={(e) => { setDest(e.target.value); setDestTouched(true); }} spellCheck={false} />
            <button type="button" onClick={() => void window.mate.pickFolder().then((p) => { if (p) { setDest(`${p}${p.includes("\\") ? "\\" : "/"}${branch.trim().replace(/[^A-Za-z0-9._-]+/g, "_") || "worktree"}`); setDestTouched(true); } })}>Elegir…</button>
          </span>
        </label>
        <label>Nombre del workspace (opcional)<input value={name} onChange={(e) => setName(e.target.value)} placeholder={branch || "se usa la rama"} /></label>
      </div>
      {preview && (
        <div className="ws-preview">
          <p className="small muted">Se ejecutaría exactamente:</p>
          <pre className="ws-changes">{preview.command}</pre>
          {preview.problems.map((p) => <p key={p} className="error small">✕ {p}</p>)}
          {preview.notes.map((p) => <p key={p} className="muted small">{p}</p>)}
        </div>
      )}
      {result && <p className={`small ${result.tone === "error" ? "error" : "notice"}`}>{result.text}</p>}
      <div className="dialog-actions">
        <button onClick={onClose}>Cancelar</button>
        <button className="primary" disabled={!preview?.ok || busy} onClick={() => setConfirm(true)}>Crear worktree…</button>
      </div>
      {confirm && preview && (
        <ConfirmDialog title="Crear worktree" confirmLabel="Crear" busyLabel="Creando…" busy={busy} onCancel={() => setConfirm(false)} onConfirm={() => void run()}>
          <p>Esto crea una carpeta nueva con una rama nueva. No cambia tu árbol actual.</p>
          <pre className="ws-changes">{preview.command}</pre>
        </ConfirmDialog>
      )}
    </Dialog>
  );
}
