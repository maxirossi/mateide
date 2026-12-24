import { useEffect, useMemo, useState } from "react";
import type { CatalogItem, CatalogKind, CatalogResult } from "../shared";
import { useStatusInfo } from "./Status";
import { Prose, cleanText } from "./Prose";
import { AppSelect } from "./AppSelect";
import { t } from "../i18n/index.ts";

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
        {t(KIND_LABEL[item.kind])} · {item.defined ? t("definido en el repo") : t("no está en el repo (global, de otro origen o integrado)")}
      </p>
      <p className="muted small">{t(KIND_HELP[item.kind])}</p>
      {item.description && <Prose text={item.description} />}
      {item.hint && <p className="small"><span className="label">{t("Argumentos")}</span> <code className="mono inline-code">{item.hint}</code></p>}
      {item.path && <p className="mono muted small">{item.path}</p>}
      {item.kind === "hook" && (
        <>
          <h2>{t("Cableado")}</h2>
          {item.wiredIn.length === 0 ? <p className="g-warn">{t("No figura en .claude/settings.json: el script existe pero no se ejecuta solo.")}</p> : <div className="chips">{item.wiredIn.map((w) => <span key={w} className="tool-badge">{w}</span>)}</div>}
        </>
      )}
      {item.hasUsage ? (
        <>
          <div className="stats">
            <div><div className="label">{t("Usos")}</div>{item.uses}</div>
            <div><div className="label">{t("Sesiones")}</div>{item.sessions}</div>
            <div><div className="label">{t("Última vez")}</div>{fmtDate(item.lastUsed)}</div>
          </div>
          <h2>{t("Últimos usos")}</h2>
          {item.recent.length === 0 ? (
            <p className="muted">{t("Sin usos en las sesiones indexadas.")}</p>
          ) : (
            <section className="card">
              <table>
                <tbody>
                  {item.recent.map((u, i) => (
                    <tr key={i} className="clickable" onClick={() => onOpenFlow(u.sessionId)} title={t("Ver el flujo de esa sesión")}>
                      <td className="nowrap muted">{fmtDate(u.time)}</td>
                      <td>{u.sessionTitle}{u.args && <div className="muted small mono">{cleanText(u.args).slice(0, 160)}</div>}</td>
                      <td className="nowrap muted">{u.via === "slash" ? `/${item.name}` : t("herramienta Skill")}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </section>
          )}
        </>
      ) : (
        <p className="muted">{t("Sin métrica de uso para este tipo.")}</p>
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
  useStatusInfo(res?.ok ? [t("{n} ítems", { n: items.length }), t("{n} usos", { n: items.reduce((n, i) => n + i.uses, 0) })] : []);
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

  if (!res) return <p className="muted pad-page">{t("Cargando…")}</p>;
  if (!res.ok) return <p className="error pad-page">{res.error}</p>;
  const current = items.find((i) => `${i.kind}:${i.name}` === selected) ?? null;
  return (
    <div className="sdd">
      <ul className="specs">
        <li>
          <input className="search" placeholder={t("Buscar en el catálogo…")} value={q} onChange={(e) => setQ(e.target.value)} />
          <div className="chips">
            <button className={`tool-badge ${kind === "all" ? "tool-agent" : ""}`} onClick={() => setKind("all")}>{t("Todo")} {items.length}</button>
            {(Object.keys(KIND_PLURAL) as CatalogKind[]).map((k) => (
              <button key={k} className={`tool-badge ${kind === k ? "tool-agent" : ""}`} onClick={() => setKind(k)}>{t(KIND_PLURAL[k])} {counts[k] ?? 0}</button>
            ))}
          </div>
          <div className="sort-row">
            <label className="muted small" htmlFor="cat-sort">{t("Ordenar por")}</label>
            <AppSelect size="compact" id="cat-sort" value={sortKey} onChange={(v) => setSortKey(v as SortKey)}>
              <option value="uses">{t("Usos")}</option>
              <option value="last">{t("Última vez")}</option>
              <option value="name">{t("Nombre")}</option>
            </AppSelect>
            <button className={`tool-badge ${unused ? "tool-agent" : ""}`} onClick={() => setUnused(!unused)} title={t("Skills y comandos del repo que nunca se usaron")}>{t("Sin uso")}</button>
          </div>
          <p className="muted small">{t("{shown} de {total}", { shown: shown.length, total: items.length })}</p>
        </li>
        {shown.map((i) => {
          const key = `${i.kind}:${i.name}`;
          return (
            <li key={key}>
              <button className={key === selected ? "active" : ""} onClick={() => setSelected(key)}>
                <span><span className="mono">{i.kind === "command" ? `/${i.name}` : i.name}</span> <span className="tool-badge">{t(KIND_LABEL[i.kind])}</span></span>
                {i.hasUsage && <div className="bar"><div className="bar-fill" style={{ width: `${maxUses ? (i.uses / maxUses) * 100 : 0}%` }} /></div>}
                <span className="muted">
                  {i.hasUsage ? (i.uses === 0 ? t("sin uso") : `${i.uses === 1 ? t("{n} uso", { n: i.uses }) : t("{n} usos", { n: i.uses })} · ${i.sessions === 1 ? t("{n} sesión", { n: i.sessions }) : t("{n} sesiones", { n: i.sessions })}`) : i.kind === "hook" ? (i.wiredIn.length ? i.wiredIn.join(", ") : t("sin cablear")) : t("sin métrica")}
                  {!i.defined && ` · ${t("externo")}`}
                </span>
              </button>
            </li>
          );
        })}
      </ul>
      <main>{current ? <Detail item={current} onOpenFlow={onOpenFlow} /> : <p className="muted pad-page">{t("Elegí un ítem del catálogo.")}</p>}</main>
    </div>
  );
}
