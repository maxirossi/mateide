import { useEffect, useMemo, useState } from "react";
import type { CatalogItem, CatalogKind, CatalogResult } from "../shared";
import { plural, useStatusInfo } from "./Status";
import { Prose, cleanText } from "./Prose";
import { AppSelect } from "./AppSelect";

const KIND_LABEL: Record<CatalogKind, string> = { skill: "Skill", command: "Comando", hook: "Hook" };
const KIND_PLURAL: Record<CatalogKind, string> = { skill: "Skills", command: "Comandos", hook: "Hooks" };
const KIND_HELP: Record<CatalogKind, string> = {
  skill: "Capacidad que Claude carga cuando la tarea coincide (herramienta Skill) o que se invoca con /nombre.",
  command: "Atajo que se escribe como /nombre y expande un prompt guardado.",
  hook: "Script que se ejecuta solo ante un evento (por ejemplo antes de un comando). No deja huella de uso en los transcripts.",
};

type SortKey = "uses" | "name" | "last";
const fmtDate = (iso: string) => (iso ? new Date(iso).toLocaleString() : "—");

function Detail({ item, onOpenFlow }: { item: CatalogItem; onOpenFlow: (id: string) => void }) {
  return (
    <div className="detail">
      <h1>{item.kind === "command" ? `/${item.name}` : item.name}</h1>
      <p className="muted">
        {KIND_LABEL[item.kind]} · {item.defined ? "definido en el repo" : "no está en el repo (global, de otro origen o integrado)"}
      </p>
      <p className="muted small">{KIND_HELP[item.kind]}</p>
      {item.description && <Prose text={item.description} />}
      {item.hint && <p className="small"><span className="label">Argumentos</span> <code className="mono inline-code">{item.hint}</code></p>}
      {item.path && <p className="mono muted small">{item.path}</p>}
      {item.kind === "hook" && (
        <>
          <h2>Cableado</h2>
          {item.wiredIn.length === 0 ? <p className="g-warn">No figura en .claude/settings.json: el script existe pero no se ejecuta solo.</p> : <div className="chips">{item.wiredIn.map((w) => <span key={w} className="tool-badge">{w}</span>)}</div>}
        </>
      )}
      {item.hasUsage ? (
        <>
          <div className="stats">
            <div><div className="label">Usos</div>{item.uses}</div>
            <div><div className="label">Sesiones</div>{item.sessions}</div>
            <div><div className="label">Última vez</div>{fmtDate(item.lastUsed)}</div>
          </div>
          <h2>Últimos usos</h2>
          {item.recent.length === 0 ? (
            <p className="muted">Sin usos en las sesiones indexadas.</p>
          ) : (
            <section className="card">
              <table>
                <tbody>
                  {item.recent.map((u, i) => (
                    <tr key={i} className="clickable" onClick={() => onOpenFlow(u.sessionId)} title="Ver el flujo de esa sesión">
                      <td className="nowrap muted">{fmtDate(u.time)}</td>
                      <td>{u.sessionTitle}{u.args && <div className="muted small mono">{cleanText(u.args).slice(0, 160)}</div>}</td>
                      <td className="nowrap muted">{u.via === "slash" ? `/${item.name}` : "herramienta Skill"}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </section>
          )}
        </>
      ) : (
        <p className="muted">Sin métrica de uso para este tipo.</p>
      )}
    </div>
  );
}

export function CatalogView({ root, branch, onOpenFlow }: { root: string; branch: string | null; onOpenFlow: (id: string) => void }) {
  const [res, setRes] = useState<CatalogResult | null>(null);
  const [selected, setSelected] = useState("");
  const [kind, setKind] = useState<CatalogKind | "all">("all");
  const [q, setQ] = useState("");
  const [sortKey, setSortKey] = useState<SortKey>("uses");
  const [unused, setUnused] = useState(false);
  useEffect(() => {
    void window.mate.catalog(root, branch).then(setRes);
  }, [root, branch]);

  const items = res?.ok ? res.items : [];
  useStatusInfo(res?.ok ? [`${items.length} ítems`, `${items.reduce((n, i) => n + i.uses, 0)} usos`] : []);
  const counts = useMemo(() => {
    const c: Record<string, number> = {};
    for (const i of items) c[i.kind] = (c[i.kind] ?? 0) + 1;
    return c;
  }, [items]);
  const maxUses = items.reduce((m, i) => Math.max(m, i.uses), 0);
  const shown = useMemo(() => {
    const t = q.trim().toLowerCase();
    return items
      .filter((i) => (kind === "all" || i.kind === kind) && (!unused || (i.hasUsage && i.defined && i.uses === 0)) && (!t || `${i.name} ${i.description}`.toLowerCase().includes(t)))
      .sort((a, b) =>
        sortKey === "name" ? a.name.localeCompare(b.name) : sortKey === "last" ? b.lastUsed.localeCompare(a.lastUsed) || a.name.localeCompare(b.name) : b.uses - a.uses || a.name.localeCompare(b.name),
      );
  }, [items, kind, q, sortKey, unused]);

  if (!res) return <p className="muted pad-page">Cargando…</p>;
  if (!res.ok) return <p className="error pad-page">{res.error}</p>;
  const current = items.find((i) => `${i.kind}:${i.name}` === selected) ?? null;
  return (
    <div className="sdd">
      <ul className="specs">
        <li>
          <input className="search" placeholder="Buscar en el catálogo…" value={q} onChange={(e) => setQ(e.target.value)} />
          <div className="chips">
            <button className={`tool-badge ${kind === "all" ? "tool-agent" : ""}`} onClick={() => setKind("all")}>Todo {items.length}</button>
            {(Object.keys(KIND_PLURAL) as CatalogKind[]).map((k) => (
              <button key={k} className={`tool-badge ${kind === k ? "tool-agent" : ""}`} onClick={() => setKind(k)}>{KIND_PLURAL[k]} {counts[k] ?? 0}</button>
            ))}
          </div>
          <div className="sort-row">
            <label className="muted small" htmlFor="cat-sort">Ordenar por</label>
            <AppSelect size="compact" id="cat-sort" value={sortKey} onChange={(v) => setSortKey(v as SortKey)}>
              <option value="uses">Usos</option>
              <option value="last">Última vez</option>
              <option value="name">Nombre</option>
            </AppSelect>
            <button className={`tool-badge ${unused ? "tool-agent" : ""}`} onClick={() => setUnused(!unused)} title="Skills y comandos del repo que nunca se usaron">Sin uso</button>
          </div>
          <p className="muted small">{shown.length} de {items.length}</p>
        </li>
        {shown.map((i) => {
          const key = `${i.kind}:${i.name}`;
          return (
            <li key={key}>
              <button className={key === selected ? "active" : ""} onClick={() => setSelected(key)}>
                <span><span className="mono">{i.kind === "command" ? `/${i.name}` : i.name}</span> <span className="tool-badge">{KIND_LABEL[i.kind]}</span></span>
                {i.hasUsage && <div className="bar"><div className="bar-fill" style={{ width: `${maxUses ? (i.uses / maxUses) * 100 : 0}%` }} /></div>}
                <span className="muted">
                  {i.hasUsage ? (i.uses === 0 ? "sin uso" : `${plural(i.uses, "uso", "usos")} · ${plural(i.sessions, "sesión", "sesiones")}`) : i.kind === "hook" ? (i.wiredIn.length ? i.wiredIn.join(", ") : "sin cablear") : "sin métrica"}
                  {!i.defined && " · externo"}
                </span>
              </button>
            </li>
          );
        })}
      </ul>
      <main>{current ? <Detail item={current} onOpenFlow={onOpenFlow} /> : <p className="muted pad-page">Elegí un ítem del catálogo.</p>}</main>
    </div>
  );
}
