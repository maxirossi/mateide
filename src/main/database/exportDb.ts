import type { DbChain, DbSnapshot, DbTable } from "../../shared";
import { cardinality, colName, isFk, isPk, isUniqueAlone, outgoing, qname } from "./schemaLogic";
import { t as tr } from "../../i18n/index.ts";

// Portable renderings of the schema snapshot. Deterministic; paths are repo-relative; no row data exists in the snapshot to leak.

export function toJson(s: DbSnapshot, chainId: string | null): string {
  const chains = chainId ? s.chains.filter((c) => c.id === chainId) : s.chains;
  const out = {
    format: "mateide-schema", note: tr("Esquema reconstruido desde el repositorio (migraciones/DDL/ORM). No es la estructura comprobada de una base de datos real ni indica qué migraciones se aplicaron. Los valores 'unknown' son desconocidos, no falsos."),
    schemaVersion: s.schemaVersion, createdAt: s.createdAt, branch: s.branch, headCommit: s.headCommit, dirty: s.dirty, scope: s.scope.length ? s.scope : ["."], analyzerVersions: s.analyzerVersions, coverage: s.coverage,
    chains: chains.map((c) => ({ ...c, history: c.history })), discrepancies: s.discrepancies.filter((d) => !chainId || d.chainId === chainId || d.ormChainId === chainId),
  };
  return `${JSON.stringify(out, null, 2)}\n`;
}

const word = (v: string) => v.replace(/[^A-Za-z0-9_]/g, "_").replace(/^(\d)/, "_$1") || "_";
const quoteText = (v: string) => v.replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/["\\]/g, "'").replace(/\s+/g, " ").trim().slice(0, 60);

export function toMermaidEr(s: DbSnapshot, chain: DbChain): string {
  const lines: string[] = [];
  lines.push(tr("%% MateIDE · esquema {v} · {v2} · estado {v3}", { v: quoteText(chain.label).replace(/\n/g, " "), v2: chain.source === "orm" ? tr("definido por modelos (ORM)") : tr("reconstruido desde el repositorio"), v3: chain.status === "interpreted" ? tr("interpretado") : chain.status === "partial" ? tr("PARCIAL") : tr("no soportado") }));
  lines.push(tr("%% Generado {createdAt}. No es la estructura comprobada de una base real ni indica migraciones aplicadas.", { createdAt: s.createdAt }));
  if (chain.status === "partial") lines.push(tr("%% Resultado parcial: pueden faltar tablas, columnas o relaciones."));
  lines.push("erDiagram");
  const names = new Map<string, string>();
  const used = new Set<string>();
  for (const t of chain.tables) { let n = word(qname(t)); let k = 1; while (used.has(n)) n = `${word(qname(t))}_${k++}`; used.add(n); names.set(t.id, n); }
  const sorted = [...chain.tables].sort((a, b) => (qname(a) < qname(b) ? -1 : 1));
  for (const t of sorted) {
    lines.push(`  ${names.get(t.id)} {`);
    for (const c of t.columns) {
      const keys = [isPk(t, c) ? "PK" : "", isFk(t, c) ? "FK" : "", isUniqueAlone(t, c) && !isPk(t, c) ? "UK" : ""].filter(Boolean).join(",");
      const note = c.nullable === "yes" ? "nullable" : c.nullable === "unknown" ? tr("nulabilidad desconocida") : "";
      lines.push(`    ${word(c.type ?? tr("desconocido"))} ${word(c.name)}${keys ? ` ${keys}` : ""}${note ? ` "${note}"` : ""}`);
    }
    lines.push("  }");
  }
  let unknown = 0;
  for (const t of sorted) for (const { fk, target } of outgoing(chain, t)) {
    if (!target) { lines.push(tr("  %% FK sin destino interpretado: {v}({v2}) -> {v3}", { v: word(qname(t)), v2: fk.columns.map((id) => colName(t, id)).join(","), v3: word(fk.ref?.table ?? "?") })); unknown++; continue; }
    const card = cardinality(t, fk);
    const label = quoteText(`${fk.name ?? "fk"} (${fk.columns.map((id) => colName(t, id)).join(", ")} → ${fk.ref?.columnNames.join(", ")})`).replace(/[()]/g, " ");
    if (!card.parent || !card.child) { lines.push(tr("  %% FK sin cardinalidad determinable: {v} -> {v2} : {label}", { v: names.get(t.id)!, v2: names.get(target.id)!, label })); unknown++; continue; }
    lines.push(`  ${names.get(target.id)} ${card.parent}--${card.child} ${names.get(t.id)} : "${label}"`);
  }
  if (unknown) lines.push(tr("  %% {unknown} relación(es) FK no se dibujan porque Mermaid exige una cardinalidad y aquí no se puede determinar: están en el JSON exportado.", { unknown }));
  return `${lines.join("\n")}\n`;
}

export function mermaidErProblems(text: string): string[] {
  const errs: string[] = [];
  if (!/^erDiagram$/m.test(text)) errs.push(tr("falta la cabecera erDiagram"));
  let open = false;
  for (const raw of text.split("\n")) {
    const l = raw.trim();
    if (!l || l.startsWith("%%")) continue;
    if (/\{$/.test(l) && !open) { open = true; if (!/^[A-Za-z0-9_]+ \{$/.test(l)) errs.push(tr("entidad inválida: {v}", { v: l.slice(0, 40) })); continue; }
    if (l === "}") { if (!open) errs.push(tr("llave sin abrir")); open = false; continue; }
    if (open) { if (!/^[A-Za-z0-9_]+ [A-Za-z0-9_]+( (PK|FK|UK)(,(PK|FK|UK))*)?( "[^"]*")?$/.test(l)) errs.push(tr("atributo inválido: {v}", { v: l.slice(0, 50) })); continue; }
    if (l === "erDiagram") continue;
    if (!/^[A-Za-z0-9_]+ (\|\||\|o)--(o\{|o\|) [A-Za-z0-9_]+ : "[^"]*"$/.test(l)) errs.push(tr("relación inválida: {v}", { v: l.slice(0, 60) }));
  }
  if (open) errs.push(tr("entidad sin cerrar"));
  return errs;
}
export type { DbTable };
