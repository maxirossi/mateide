import type { DbChain, DbRef, DbSnapshot, DbTable } from "../../shared";
import { cardinality, completeTable, findColumn, findTable, historyOf, incoming, isFk, isPk, outgoing, qname, refText } from "./schemaLogic";
import { t as tr } from "../../i18n/index.ts";

// Guided questions about the structure. They run on the SchemaSnapshot only (metadata); they never touch a database and they
// never turn "not found" into "does not exist" when the interpreted sources are incomplete.

export type QueryOp = "tables" | "describe" | "fk-in" | "fk-out" | "nullable" | "keys" | "indexes" | "history" | "where-added" | "columns";
// Getters: each label is translated when read, not when the module loads.
export const QUERY_LABEL: Record<QueryOp, string> = {
  get tables() { return tr("Listar tablas"); },
  get columns() { return tr("Listar columnas de una tabla"); },
  get describe() { return tr("Describir una tabla"); },
  get "fk-in"() { return tr("Tablas que referencian a una tabla (FK entrantes)"); },
  get "fk-out"() { return tr("FK salientes de una tabla"); },
  get nullable() { return tr("Columnas que admiten NULL"); },
  get keys() { return tr("PK y UNIQUE de una tabla"); },
  get indexes() { return tr("Índices de una tabla"); },
  get history() { return tr("Historial de una tabla o columna"); },
  get "where-added"() { return tr("¿Qué migración creó esta tabla o columna?"); },
};
export const NEEDS_TABLE = new Set<QueryOp>(["columns", "describe", "fk-in", "fk-out", "nullable", "keys", "indexes", "history", "where-added"]);
export interface AnswerLine { text: string; ref?: DbRef; tag?: string }
export interface Answer { title: string; lines: AnswerLine[]; limits: string[]; ok: boolean }

const NOT_STRUCTURE = "Esto describe la estructura que dicen las migraciones del repositorio. No incluye datos (filas, cantidades), rendimiento medido ni qué migraciones se aplicaron en una base real.";

export function runQuery(snap: DbSnapshot, chainId: string, q: { op: QueryOp; table?: string; column?: string }): Answer {
  const chain = snap.chains.find((c) => c.id === chainId);
  if (!chain) return { ok: false, title: tr("Origen no encontrado"), lines: [], limits: [] };
  const limits: string[] = [tr(NOT_STRUCTURE)];
  if (chain.status === "partial") limits.push(tr("El origen «{label}» se reconstruyó de forma parcial: {v}. Un resultado vacío significa «no se encontró en las fuentes interpretadas», no que no exista.", { label: chain.label, v: chain.blockers.length ? tr("hay {n} cambio(s) no interpretados", { n: chain.blockers.length }) : tr("hay incertidumbre") }));
  if (chain.source === "orm") limits.push(tr("Fuente ORM: describe el modelo declarado, que puede diferir de las migraciones."));
  const base = { limits, ok: true };
  if (q.op === "tables") return { ...base, title: tr("Tablas de {label} ({n})", { label: chain.label, n: chain.tables.length }), lines: chain.tables.map((t) => ({ text: tr("{v} · {n} columnas{v2}", { v: qname(t), n: t.columns.length, v2: t.uncertain.length ? tr(" · con incertidumbre") : "" }), ref: t.createdBy ?? undefined })) };
  const t = q.table ? findTable(chain, q.table) : null;
  if (!t) return { ok: false, title: tr("Tabla no encontrada"), lines: [{ text: q.table ? tr("No hay una tabla «{table}» en las fuentes interpretadas de {label}.", { table: q.table, label: chain.label }) : tr("Elegí una tabla.") }], limits };
  if (!completeTable(chain, t)) limits.push(tr("La tabla {v} tiene limitaciones: {v2}", { v: qname(t), v2: t.uncertain.slice(0, 2).join(" · ") || tr("origen parcial") }));
  const col = q.column ? findColumn(t, q.column) : null;
  if (q.column && !col) return { ok: false, title: tr("Columna no encontrada"), lines: [{ text: tr("La tabla {v} no tiene una columna «{column}» en las fuentes interpretadas.", { v: qname(t), column: q.column }) }], limits };
  const empty = (what: string): AnswerLine[] => [{ text: completeTable(chain, t) ? tr("{what}: ninguno.", { what }) : tr("No se encontraron {what} en las fuentes interpretadas.", { what }) }];
  switch (q.op) {
    case "columns": return { ...base, title: tr("Columnas de {v}", { v: qname(t) }), lines: t.columns.map((c) => ({ text: `${c.name} ${c.type ?? tr("(tipo desconocido)")}${isPk(t, c) ? " · PK" : ""}${isFk(t, c) ? " · FK" : ""}`, ref: c.createdBy ?? undefined })) };
    case "describe": return { ...base, title: tr("{v}: {n} columnas, {n2} restricciones, {n3} índices", { v: qname(t), n: t.columns.length, n2: t.constraints.length, n3: t.indexes.length }), lines: [
      ...t.columns.map((c) => ({ text: `${c.name} ${c.type ?? "?"} · ${c.nullable === "no" ? "NOT NULL" : c.nullable === "yes" ? tr("admite NULL") : tr("nulabilidad desconocida")}${c.default.kind === "expr" ? ` · default ${c.default.expr}` : ""}`, ref: c.createdBy ?? undefined })),
      ...t.constraints.map((k) => ({ text: `${k.kind.toUpperCase()}${k.name ? ` ${k.name}` : ""} (${k.columns.map((id) => t.columns.find((c) => c.id === id)?.name).join(", ") || k.expr || ""})`, ref: k.createdBy })),
      ...t.indexes.map((i) => ({ text: tr("ÍNDICE{v} {v2} ({v3}){v4}", { v: i.unique ? tr(" ÚNICO") : "", v2: i.name ?? "", v3: i.parts.map((p) => (p.columnId ? t.columns.find((c) => c.id === p.columnId)?.name : p.expr)).join(", "), v4: i.where ? ` WHERE ${i.where}` : "" }), ref: i.createdBy })),
    ] };
    case "nullable": {
      const l = t.columns.filter((c) => c.nullable === "yes").map((c) => ({ text: `${c.name} ${c.type ?? ""}`.trim(), ref: c.createdBy ?? undefined }));
      const unk = t.columns.filter((c) => c.nullable === "unknown").map((c) => ({ text: tr("{name}: nulabilidad desconocida", { name: c.name }), ref: c.createdBy ?? undefined, tag: tr("desconocido") }));
      return { ...base, title: tr("Columnas de {v} que admiten NULL", { v: qname(t) }), lines: l.length || unk.length ? [...l, ...unk] : empty(tr("columnas que admitan NULL")) };
    }
    case "keys": {
      const l = t.constraints.filter((k) => k.kind === "pk" || k.kind === "unique").map((k) => ({ text: `${k.kind === "pk" ? "PK" : "UNIQUE"}${k.name ? ` ${k.name}` : ""}: (${k.columns.map((id) => t.columns.find((c) => c.id === id)?.name).join(", ")})${k.columns.length > 1 ? tr(" — compuesta: ninguna columna es única por sí sola") : ""}`, ref: k.createdBy }));
      return { ...base, title: tr("Claves de {v}", { v: qname(t) }), lines: l.length ? l : empty(tr("PK ni UNIQUE")) };
    }
    case "indexes": {
      const l = t.indexes.map((i) => ({ text: `${i.unique ? tr("ÚNICO ") : ""}${i.name ?? tr("(sin nombre)")}: (${i.parts.map((p) => (p.columnId ? t.columns.find((c) => c.id === p.columnId)?.name : p.expr)).join(", ")})${i.where ? tr(" WHERE {where} (parcial: no implica unicidad total)", { where: i.where }) : ""}${i.method ? ` USING ${i.method}` : ""}`, ref: i.createdBy }));
      limits.push(tr("Se listan los índices declarados con CREATE INDEX; los que el motor genera por una restricción PK/UNIQUE no se duplican aquí (ver «Claves»)."));
      return { ...base, title: tr("Índices de {v}", { v: qname(t) }), lines: l.length ? l : empty(tr("índices declarados")) };
    }
    case "fk-out": {
      const l = outgoing(chain, t).map(({ fk, target }) => ({ text: `${fk.name ?? tr("(sin nombre)")}: (${fk.columns.map((id) => t.columns.find((c) => c.id === id)?.name).join(", ")}) → ${target ? qname(target) : fk.ref?.table ?? "?"}(${fk.ref?.columnNames.join(", ") ?? ""})${fk.onDelete ? ` ON DELETE ${fk.onDelete}` : ""}${fk.onUpdate ? ` ON UPDATE ${fk.onUpdate}` : ""}${target ? "" : tr(" — destino fuera de las fuentes interpretadas")}`, ref: fk.createdBy }));
      return { ...base, title: tr("FK salientes de {v}", { v: qname(t) }), lines: l.length ? l : empty(tr("claves foráneas salientes")) };
    }
    case "fk-in": {
      const l = incoming(chain, t).map(({ table: o, fk }) => ({ text: `${qname(o)}(${fk.columns.map((id) => o.columns.find((c) => c.id === id)?.name).join(", ")}) → ${qname(t)}(${fk.ref?.columnNames.join(", ")})${fk.name ? ` · ${fk.name}` : ""}${fk.onDelete ? ` ON DELETE ${fk.onDelete}` : ""}${cardinality(o, fk).text ? ` · ${cardinality(o, fk).text}` : ""}`, ref: fk.createdBy }));
      limits.push(tr("Solo se cuentan las FK declaradas explícitamente (FOREIGN KEY / REFERENCES). Una columna llamada user_id sin restricción no se considera una relación."));
      return { ...base, title: tr("Tablas que referencian a {v}", { v: qname(t) }), lines: l.length ? l : empty(tr("claves foráneas entrantes")) };
    }
    case "where-added": {
      if (col) { return { ...base, title: tr("Origen de {v}.{name}", { v: qname(t), name: col.name }), lines: [col.createdBy ? { text: tr("Creada en {step}", { step: col.createdBy.step }), ref: col.createdBy } : { text: tr("Su creación no está en las fuentes interpretadas (baseline desconocido).") }, ...(col.modifiedBy ? [{ text: tr("Última modificación en {step}", { step: col.modifiedBy.step }), ref: col.modifiedBy }] : [])] }; }
      return { ...base, title: tr("Origen de {v}", { v: qname(t) }), lines: [t.createdBy ? { text: tr("Creada en {step}", { step: t.createdBy.step }), ref: t.createdBy } : { text: tr("Su creación no está en las fuentes interpretadas (baseline desconocido).") }] };
    }
    case "history": {
      const hs = historyOf(t, col?.id);
      return { ...base, title: tr("Historial de {v}{v2} ({n})", { v: qname(t), v2: col ? `.${col.name}` : "", n: hs.length }), lines: hs.length ? hs.map((h) => ({ text: `${h.ref.step} · ${h.op} · ${h.description}${h.uncertain ? tr(" (incierto)") : ""}`, ref: h.ref })) : [{ text: tr("Sin historial en las fuentes interpretadas.") }] };
    }
  }
  return { ok: false, title: tr("Consulta no soportada"), lines: [], limits };
}

/** Table/column names the AI is allowed to mention (so it can only pick objects that exist). */
export function schemaVocabulary(snap: DbSnapshot, chain: DbChain): { tables: { name: string; columns: string[] }[] } {
  return { tables: chain.tables.slice(0, 300).map((t: DbTable) => ({ name: qname(t), columns: t.columns.slice(0, 80).map((c) => c.name) })) };
}
export { refText };
