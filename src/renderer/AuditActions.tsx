// "Generate Execution Audit" for one run, wherever that run is listed.
import { useEffect, useState } from "react";
import type { AuditExport } from "../shared";
import { t } from "../i18n/index.ts";

export function AuditActions({ root, id }: { root: string; id: string }) {
  const [ready, setReady] = useState(false);
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState("");
  useEffect(() => {
    setReady(false);
    setNote("");
  }, [root, id]);

  const generate = async () => {
    setBusy(true);
    setNote("");
    const res = await window.mate.auditGenerate(root, id).catch((e: Error) => ({ ok: false as const, error: e.message }));
    setBusy(false);
    setReady(res.ok);
    if (!res.ok) setNote(res.error);
  };
  const save = (kind: AuditExport) => void window.mate.auditExport(root, id, kind).then((path) => setNote(path ? t("Auditoría guardada en {path}", { path }) : ""));

  return (
    <span className="auto-row">
      <button disabled={busy} onClick={() => void generate()}>{busy ? t("Generando…") : ready ? t("Regenerar auditoría") : "Generate Execution Audit"}</button>
      {ready && (
        <>
          <button onClick={() => void window.mate.auditView(root, id)}>{t("Ver auditoría")}</button>
          <button onClick={() => save("html")}>HTML</button>
          <button onClick={() => save("markdown")}>Markdown</button>
          <button onClick={() => save("json")}>JSON</button>
          <button onClick={() => save("zip")}>ZIP</button>
          <button onClick={() => save("ai")}>{t("ZIP para otra IA")}</button>
          <button onClick={() => void window.mate.auditFolder(root, id)}>{t("Abrir carpeta de evidencias")}</button>
        </>
      )}
      {note && <span className="small auto-wrap">{note}</span>}
    </span>
  );
}
