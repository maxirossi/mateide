import type { DbChain, DbSnapshot, DbTable } from "../../shared";
import { cardinality, colName, isFk, isPk, isUniqueAlone, outgoing, qname } from "./schemaLogic";

// Portable renderings of the schema snapshot. Deterministic; paths are repo-relative; no row data exists in the snapshot to leak.

export function toJson(s: DbSnapshot, chainId: string | null): string {
  const chains = chainId ? s.chains.filter((c) => c.id === chainId) : s.chains;
  const out = {
    format: "mateide-schema", note: "Esquema reconstruido desde el repositorio (migraciones/DDL/ORM). No es la estructura comprobada de una base de datos real ni indica qué migraciones se aplicaron. Los valores 'unknown' son desconocidos, no falsos.",
    schemaVersion: s.schemaVersion, createdAt: s.createdAt, branch: s.branch, headCommit: s.headCommit, dirty: s.dirty, scope: s.scope.length ? s.scope : ["."], analyzerVersions: s.analyzerVersions, coverage: s.coverage,
    chains: chains.map((c) => ({ ...c, history: c.history })), discrepancies: s.discrepancies.filter((d) => !chainId || d.chainId === chainId || d.ormChainId === chainId),
  };
  return `${JSON.stringify(out, null, 2)}\n`;
}

const word = (v: string) => v.replace(/[^A-Za-z0-9_]/g, "_").replace(/^(\d)/, "_$1") || "_";
const quoteText = (v: string) => v.replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/["\\]/g, "'").replace(/\s+/g, " ").trim().slice(0, 60);

export function toMermaidEr(s: DbSnapshot, chain: DbChain): string {
  const lines: string[] = [];
  lines.push(`%% MateIDE · esquema ${quoteText(chain.label).replace(/\n/g, " ")} · ${chain.source === "orm" ? "definido por modelos (ORM)" : "reconstruido desde el repositorio"} · estado ${chain.status === "interpreted" ? "interpretado" : chain.status === "partial" ? "PARCIAL" : "no soportado"}`);
  lines.push(`%% Generado ${s.createdAt}. No es la estructura comprobada de una base real ni indica migraciones aplicadas.`);
  if (chain.status === "partial") lines.push("%% Resultado parcial: pueden faltar tablas, columnas o relaciones.");
  lines.push("erDiagram");
  const names = new Map<string, string>();
  const used = new Set<string>();
  for (const t of chain.tables) { let n = word(qname(t)); let k = 1; while (used.has(n)) n = `${word(qname(t))}_${k++}`; used.add(n); names.set(t.id, n); }
  const sorted = [...chain.tables].sort((a, b) => (qname(a) < qname(b) ? -1 : 1));
  for (const t of sorted) {
    lines.push(`  ${names.get(t.id)} {`);
    for (const c of t.columns) {
      const keys = [isPk(t, c) ? "PK" : "", isFk(t, c) ? "FK" : "", isUniqueAlone(t, c) && !isPk(t, c) ? "UK" : ""].filter(Boolean).join(",");
      const note = c.nullable === "yes" ? "nullable" : c.nullable === "unknown" ? "nulabilidad desconocida" : "";
      lines.push(`    ${word(c.type ?? "desconocido")} ${word(c.name)}${keys ? ` ${keys}` : ""}${note ? ` "${note}"` : ""}`);
    }
    lines.push("  }");
  }
  let unknown = 0;
  for (const t of sorted) for (const { fk, target } of outgoing(chain, t)) {
    if (!target) { lines.push(`  %% FK sin destino interpretado: ${word(qname(t))}(${fk.columns.map((id) => colName(t, id)).join(",")}) -> ${word(fk.ref?.table ?? "?")}`); unknown++; continue; }
    const card = cardinality(t, fk);
    const label = quoteText(`${fk.name ?? "fk"} (${fk.columns.map((id) => colName(t, id)).join(", ")} → ${fk.ref?.columnNames.join(", ")})`).replace(/[()]/g, " ");
    if (!card.parent || !card.child) { lines.push(`  %% FK sin cardinalidad determinable: ${names.get(t.id)} -> ${names.get(target.id)} : ${label}`); unknown++; continue; }
    lines.push(`  ${names.get(target.id)} ${card.parent}--${card.child} ${names.get(t.id)} : "${label}"`);
  }
  if (unknown) lines.push(`  %% ${unknown} relación(es) FK no se dibujan porque Mermaid exige una cardinalidad y aquí no se puede determinar: están en el JSON exportado.`);
  return `${lines.join("\n")}\n`;
}

export function mermaidErProblems(text: string): string[] {
  const errs: string[] = [];
  if (!/^erDiagram$/m.test(text)) errs.push("falta la cabecera erDiagram");
  let open = false;
  for (const raw of text.split("\n")) {
    const l = raw.trim();
    if (!l || l.startsWith("%%")) continue;
    if (/\{$/.test(l) && !open) { open = true; if (!/^[A-Za-z0-9_]+ \{$/.test(l)) errs.push(`entidad inválida: ${l.slice(0, 40)}`); continue; }
    if (l === "}") { if (!open) errs.push("llave sin abrir"); open = false; continue; }
    if (open) { if (!/^[A-Za-z0-9_]+ [A-Za-z0-9_]+( (PK|FK|UK)(,(PK|FK|UK))*)?( "[^"]*")?$/.test(l)) errs.push(`atributo inválido: ${l.slice(0, 50)}`); continue; }
    if (l === "erDiagram") continue;
    if (!/^[A-Za-z0-9_]+ (\|\||\|o)--(o\{|o\|) [A-Za-z0-9_]+ : "[^"]*"$/.test(l)) errs.push(`relación inválida: ${l.slice(0, 60)}`);
  }
  if (open) errs.push("entidad sin cerrar");
  return errs;
}
export type { DbTable };
