import { useEffect, useMemo, useState } from "react";
import { Payload } from "./JsonView";
import { useStatusInfo } from "./Status";
import { Prose } from "./Prose";
import type { MemoryResult } from "../shared";

export function MemoryView({ root }: { root: string }) {
  const [res, setRes] = useState<MemoryResult | null>(null);
  const [selected, setSelected] = useState("");
  const [type, setType] = useState("all");
  const [q, setQ] = useState("");
  useEffect(() => {
    void window.mate.memory(root).then(setRes);
  }, [root]);

  const entries = res?.ok ? res.entries : [];
  useStatusInfo(res?.ok ? [`${entries.length} notas`] : []);
  const types = useMemo(() => [...new Set(entries.map((e) => e.type))].sort(), [entries]);
  const shown = useMemo(() => {
    const t = q.trim().toLowerCase();
    return entries.filter((e) => (type === "all" || e.type === type) && (!t || `${e.name} ${e.description} ${e.body}`.toLowerCase().includes(t)));
  }, [entries, type, q]);

  if (!res) return <p className="muted pad-page">Cargando…</p>;
  if (!res.ok) return <p className="error pad-page">{res.error}</p>;
  const entry = entries.find((e) => e.file === selected) ?? null;
  return (
    <div className="sdd">
      <ul className="specs">
        <li>
          <input className="search" placeholder="Buscar en la memoria…" value={q} onChange={(e) => setQ(e.target.value)} />
          <div className="chips">
            {["all", ...types].map((t) => (
              <button key={t} className={`tool-badge ${t === type ? "tool-agent" : ""}`} onClick={() => setType(t)}>{t === "all" ? "todas" : t}</button>
            ))}
          </div>
        </li>
        {shown.length === 0 && <li className="muted">Sin resultados.</li>}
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
            <h1>Memoria del proyecto</h1>
            <div className="memory-intro">
              <p>
                La memoria que <strong>Claude Code guarda para este proyecto</strong> y vuelve a leer al empezar cada conversación. Se lee de los archivos <code className="mono inline-code">.md</code> de la carpeta de memoria del repo y esta pantalla <strong>solo la muestra, no escribe nada</strong>.
              </p>
              <ul>
                <li><strong>Índice (abajo):</strong> el archivo <code className="mono inline-code">MEMORY.md</code>, con una línea por recuerdo, su descripción corta y etiquetas como <em>REGLA</em>, <em>VIGENTE</em> o <em>RETOMAR</em>.</li>
                <li><strong>Lista de la izquierda:</strong> cada recuerdo individual, que se abre para leerlo completo. Se puede buscar y filtrar por tipo: <span className="mono">feedback</span> (cómo querés que trabaje Claude), <span className="mono">project</span> (estado de trabajos en curso) y <span className="mono">reference</span> (dónde encontrar cosas).</li>
                <li><strong>Solo lectura:</strong> MateIDE nunca escribe en la memoria.</li>
              </ul>
              <p className="muted small">No es el historial de conversaciones (eso está en Flujos). Para cambiar un recuerdo, pedíselo a Claude o editá el archivo a mano.</p>
            </div>
            <p className="muted mono">{res.dir} · {entries.length} entradas · solo lectura</p>
            {res.index && <pre>{res.index}</pre>}
          </div>
        )}
      </main>
    </div>
  );
}
