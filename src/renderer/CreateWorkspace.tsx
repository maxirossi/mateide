import { useEffect, useState } from "react";
import type { BranchRef, WsCreatePreview } from "../shared";
import { ConfirmDialog, Dialog } from "./Dialog";
import { pushToast } from "./Toasts";
import { AppSelect } from "./AppSelect";
import { t } from "../i18n/index.ts";
import { useLang } from "../i18n/useLang.ts";

// Create a worktree: choose base, new branch and destination; the exact git command is shown and needs a confirmation.
// A failure keeps every field so the person can fix it and try again.

export function CreateWorkspaceDialog({ root, repoRoot, onClose, onDone }: { root: string; repoRoot: string; onClose: () => void; onDone: (id: string) => void }) {
  useLang();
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
    <Dialog title={t("Crear workspace")} onClose={onClose}>
      <div className="ws-form">
        <label>Base<AppSelect searchable searchPlaceholder={t("Buscar rama…")} value={base} onChange={(v) => setBase(v)}>{branches.map((b) => <option key={b.ref} value={b.ref}>{b.name}{b.remote ? ` ${t("(remoto)")}` : ""}</option>)}</AppSelect></label>
        <label>{t("Rama nueva")}<input value={branch} onChange={(e) => setBranch(e.target.value)} placeholder={t("feature/mi-trabajo")} spellCheck={false} /></label>
        <label>{t("Carpeta destino")}
          <span className="ws-row">
            <input value={dest} onChange={(e) => { setDest(e.target.value); setDestTouched(true); }} spellCheck={false} />
            <button type="button" onClick={() => void window.mate.pickFolder().then((p) => { if (p) { setDest(`${p}${p.includes("\\") ? "\\" : "/"}${branch.trim().replace(/[^A-Za-z0-9._-]+/g, "_") || "worktree"}`); setDestTouched(true); } })}>{t("Elegir…")}</button>
          </span>
        </label>
        <label>{t("Nombre del workspace (opcional)")}<input value={name} onChange={(e) => setName(e.target.value)} placeholder={branch || t("se usa la rama")} /></label>
      </div>
      {preview && (
        <div className="ws-preview">
          <p className="small muted">{t("Se ejecutaría exactamente:")}</p>
          <pre className="ws-changes">{preview.command}</pre>
          {preview.problems.map((p) => <p key={p} className="error small">✕ {p}</p>)}
          {preview.notes.map((p) => <p key={p} className="muted small">{p}</p>)}
        </div>
      )}
      {result && <p className={`small ${result.tone === "error" ? "error" : "notice"}`}>{result.text}</p>}
      <div className="dialog-actions">
        <button onClick={onClose}>{t("Cancelar")}</button>
        <button className="primary" disabled={!preview?.ok || busy} onClick={() => setConfirm(true)}>{t("Crear worktree…")}</button>
      </div>
      {confirm && preview && (
        <ConfirmDialog title={t("Crear worktree")} confirmLabel={t("Crear")} busyLabel={t("Creando…")} busy={busy} onCancel={() => setConfirm(false)} onConfirm={() => void run()}>
          <p>{t("Esto crea una carpeta nueva con una rama nueva. No cambia tu árbol actual.")}</p>
          <pre className="ws-changes">{preview.command}</pre>
        </ConfirmDialog>
      )}
    </Dialog>
  );
}
