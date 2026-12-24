import { useEffect, useMemo, useState } from "react";
import { Payload } from "./JsonView";
import { useStatusInfo } from "./Status";
import { Prose } from "./Prose";
import type { MemoryResult } from "../shared";
import { t } from "../i18n/index.ts";
import { rich } from "./rich";

export function MemoryView({ root }: { root: string }) {
  const [res, setRes] = useState<MemoryResult | null>(null);
  const [selected, setSelected] = useState("");
  const [type, setType] = useState("all");
  const [q, setQ] = useState("");
  useEffect(() => {
    void window.mate.memory(root).then(setRes);
  }, [root]);

  const entries = res?.ok ? res.entries : [];
  useStatusInfo(res?.ok ? [t("{n} notas", { n: entries.length })] : []);
  const types = useMemo(() => [...new Set(entries.map((e) => e.type))].sort(), [entries]);
  const shown = useMemo(() => {
    const t = q.trim().toLowerCase();
    return entries.filter((e) => (type === "all" || e.type === type) && (!t || `${e.name} ${e.description} ${e.body}`.toLowerCase().includes(t)));
  }, [entries, type, q]);

  if (!res) return <p className="muted pad-page">{t("Cargando…")}</p>;
  if (!res.ok) return <p className="error pad-page">{res.error}</p>;
  const entry = entries.find((e) => e.file === selected) ?? null;
  return (
    <div className="sdd">
      <ul className="specs">
        <li>
          <input className="search" placeholder={t("Buscar en la memoria…")} value={q} onChange={(e) => setQ(e.target.value)} />
          <div className="chips">
            {["all", ...types].map((x) => (
              <button key={x} className={`tool-badge ${x === type ? "tool-agent" : ""}`} onClick={() => setType(x)}>{x === "all" ? t("todas") : x}</button>
            ))}
          </div>
        </li>
        {shown.length === 0 && <li className="muted">{t("Sin resultados.")}</li>}
        {shown.map((e) => (
          <li key={e.file}>
            <button className={e.file === selected ? "active" : ""} onClick={() => setSelected(e.file)}>
              <span>{e.name}</span>
              <span className="muted">{e.type} · {new Date(e.mtimeMs).toLocaleDateString()}</span>
            </button>
          </li>
        ))}
      </ul>
      <main>
        {entry ? (
          <div className="detail">
            <h1>{entry.name}</h1>
            <Prose text={entry.description} className="muted" />
            <p className="muted mono">{entry.file} · {entry.type}</p>
            <Payload text={entry.body} />
          </div>
        ) : (
          <div className="detail">
            <h1>{t("Memoria del proyecto")}</h1>
            <div className="memory-intro">
              <p>
                {rich(t("La memoria que {guarda} y vuelve a leer al empezar cada conversación. Se lee de los archivos {md} de la carpeta de memoria del repo y esta pantalla {solo}."), { guarda: <strong>{t("Claude Code guarda para este proyecto")}</strong>, md: <code className="mono inline-code">.md</code>, solo: <strong>{t("solo la muestra, no escribe nada")}</strong> })}
              </p>
              <ul>
                <li><strong>{t("Índice (abajo):")}</strong> {rich(t("el archivo {file}, con una línea por recuerdo, su descripción corta y etiquetas como {rule}, {current} o {resume}."), { file: <code className="mono inline-code">MEMORY.md</code>, rule: <em>REGLA</em>, current: <em>VIGENTE</em>, resume: <em>RETOMAR</em> })}</li>
                <li><strong>{t("Lista de la izquierda:")}</strong> {rich(t("cada recuerdo individual, que se abre para leerlo completo. Se puede buscar y filtrar por tipo: {feedback} (cómo querés que trabaje Claude), {project} (estado de trabajos en curso) y {reference} (dónde encontrar cosas)."), { feedback: <span className="mono">feedback</span>, project: <span className="mono">project</span>, reference: <span className="mono">reference</span> })}</li>
                <li><strong>{t("Solo lectura:")}</strong> {t("MateIDE nunca escribe en la memoria.")}</li>
              </ul>
              <p className="muted small">{t("No es el historial de conversaciones (eso está en Flujos). Para cambiar un recuerdo, pedíselo a Claude o editá el archivo a mano.")}</p>
            </div>
            <p className="muted mono">{res.dir} · {t("{n} entradas · solo lectura", { n: entries.length })}</p>
            {res.index && <pre>{res.index}</pre>}
          </div>
        )}
      </main>
    </div>
  );
}
