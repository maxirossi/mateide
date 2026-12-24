import { useEffect, useState } from "react";
import type { PrFileDiffResult } from "../shared";
import { Dialog } from "./Dialog";
import { t } from "../i18n/index.ts";

// Modal with the diff of one file of a PR: lines coloured as added / removed, hunks marked, previous and next file at hand.

function lineClass(l: string): string {
  if (l.startsWith("@@")) return "df-hunk";
  if (l.startsWith("+++") || l.startsWith("---") || l.startsWith("diff ") || l.startsWith("index ") || l.startsWith("new file") || l.startsWith("deleted file") || l.startsWith("similarity") || l.startsWith("rename ")) return "df-meta";
  if (l.startsWith("+")) return "df-add";
  if (l.startsWith("-")) return "df-del";
  return "";
}

export function DiffModal({ repo, number, files, index, onIndex, onClose }: { repo: string; number: number; files: string[]; index: number; onIndex: (i: number) => void; onClose: () => void }) {
  const path = files[index];
  const [res, setRes] = useState<PrFileDiffResult | null>(null);
  useEffect(() => {
    let alive = true;
    setRes(null);
    void window.mate.githubPrFileDiff(repo, number, path).then((r) => alive && setRes(r));
    return () => { alive = false; };
  }, [repo, number, path]);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "ArrowLeft" && index > 0) onIndex(index - 1);
      if (e.key === "ArrowRight" && index < files.length - 1) onIndex(index + 1);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [index, files.length, onIndex]);
  const lines = res?.ok ? res.patch.replace(/\n$/, "").split("\n") : [];
  return (
    <Dialog title={path.split("/").pop() ?? path} onClose={onClose}>
      <div className="df-bar">
        <span className="mono small df-path" title={path}>{path}</span>
        <span className="df-nav">
          <button disabled={index === 0} onClick={() => onIndex(index - 1)} title={t("Archivo anterior (←)")}>←</button>
          <span className="muted small">{index + 1} / {files.length}</span>
          <button disabled={index >= files.length - 1} onClick={() => onIndex(index + 1)} title={t("Archivo siguiente (→)")}>→</button>
        </span>
      </div>
      {res === null ? <p className="muted">{t("Consultando el diff…")}</p> : !res.ok ? <p className="error">{res.message}</p> : (
        <>
          <div className="diff-view mono" role="region" aria-label={t("Diff de {path}", { path })}>
            {lines.map((l, i) => <div key={i} className={`df-line ${lineClass(l)}`}>{l || " "}</div>)}
          </div>
          {res.truncated && <p className="muted small">{t("El diff es muy largo: se muestra solo el principio.")}</p>}
        </>
      )}
    </Dialog>
  );
}
