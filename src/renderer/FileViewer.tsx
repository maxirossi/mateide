import { useEffect, useMemo, useState } from "react";
import type { FileContentResult } from "../shared";
import { CodeView } from "./CodeView";
import { Markdown, FileRef } from "./Markdown";
import { resolveRepoFile } from "./QuickOpen";
import { kb, useStatusInfo } from "./Status";
import { getLang, t } from "../i18n/index.ts";

/** Content of one file: breadcrumbs, view actions and the rendered body. The tab bar lives outside (see Editor). */
export function Viewer({ root, branch, path, read, githubUrl, onLink, onOpenPath, onLoaded, mark }: {
  /** Lines to highlight and scroll to (e.g. the evidence of a diagram element). */
  mark?: { start: number; end: number } | null;
  root: string;
  branch: string | null;
  path: string;
  /** Alternative reader (docs use their own allow-list); defaults to the harness files reader. */
  read?: (path: string) => Promise<FileContentResult>;
  /** Builds the GitHub URL of this file, to offer "Abrir en GitHub". */
  githubUrl?: (path: string) => string | null;
  /** Relative link clicked inside a Markdown doc. */
  onLink?: (href: string, from: string) => void;
  /** Opens a repo file mentioned in the text (inline code that resolves to a file). Off when not given. */
  onOpenPath?: (path: string) => void;
  /** Called once the content is rendered, so the editor can restore the scroll position. */
  onLoaded?: () => void;
}) {
  const [res, setRes] = useState<FileContentResult | null>(null);
  const [raw, setRaw] = useState(false);
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    setRes(null);
    setRaw(false);
    setCopied(false);
    let alive = true;
    void (read ? read(path) : window.mate.readRepoFile(root, branch, path)).then(async (r) => {
      if (!alive) return;
      setRes(r);
    });
    return () => {
      alive = false;
    };
  }, [root, branch, path]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    if (res) onLoaded?.();
  }, [res]); // eslint-disable-line react-hooks/exhaustive-deps

  const fr = useMemo<FileRef | undefined>(() => (onOpenPath ? { resolve: (t) => resolveRepoFile(root, branch, t), open: onOpenPath } : undefined), [root, branch, onOpenPath]);
  const isMd = /\.md$/i.test(path);
  const isJson = /\.json$/i.test(path);
  const name = path.split("/").pop() ?? path;
  const ext = (name.split(".").pop() ?? "").toUpperCase();
  useStatusInfo(res?.ok ? [t("{n} líneas", { n: res.content.split("\n").length }), kb(res.size), isMd ? "Markdown" : isJson ? "JSON" : ext, "UTF-8"] : []);
  const crumbs = path.split("/");

  return (
    <div className="detail">
      <div className="file-toolbar">
        <div className="crumbs mono" title={path}>
          {crumbs.map((c, i) => (
            <span key={i} className={i === crumbs.length - 1 ? "last" : undefined}>
              {c}
              {i < crumbs.length - 1 && <span className="sep"> ›</span>}
            </span>
          ))}
        </div>
        <div className="tab-actions">
          {isMd && <button className={`tool-badge ${!raw ? "tool-agent" : ""}`} onClick={() => setRaw(false)}>{getLang() === "en" ? "Preview" : "Vista"}</button>}
          {isMd && <button className={`tool-badge ${raw ? "tool-agent" : ""}`} onClick={() => setRaw(true)}>{t("Texto")}</button>}
          {githubUrl?.(path) && <button className="tool-badge" onClick={() => void window.mate.openExternal(githubUrl(path)!)}>{t("Abrir en GitHub ↗")}</button>}
          <button className="tool-badge" onClick={() => void navigator.clipboard.writeText(path).then(() => setCopied(true))}>{copied ? t("Ruta copiada ✓") : t("Copiar ruta")}</button>
        </div>
      </div>
      {!res && <p className="muted">{t("Cargando…")}</p>}
      {res && !res.ok && <p className="error">{res.error}</p>}
      {res?.ok && res.truncated && <p className="notice">{t("Archivo grande ({kb} KB): se muestra solo el comienzo.", { kb: Math.round(res.size / 1024) })}</p>}
      {res?.ok && (isMd && !raw ? <Markdown source={res.content} fileRef={fr} onLink={onLink ? (h) => onLink(h, path) : undefined} /> : <CodeView text={res.content} path={path} mark={mark} />)}
    </div>
  );
}
