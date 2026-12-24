import type { DbChain, DbRef, DbSnapshot, DbTable } from "../../shared";
import { cardinality, completeTable, findColumn, findTable, historyOf, incoming, isFk, isPk, outgoing, qname, refText } from "./schemaLogic";

// Guided questions about the structure. They run on the SchemaSnapshot only (metadata); they never touch a database and they
// never turn "not found" into "does not exist" when the interpreted sources are incomplete.

export type QueryOp = "tables" | "describe" | "fk-in" | "fk-out" | "nullable" | "keys" | "indexes" | "history" | "where-added" | "columns";
export const QUERY_LABEL: Record<QueryOp, string> = {
  tables: "Listar tablas", columns: "Listar columnas de una tabla", describe: "Describir una tabla", "fk-in": "Tablas que referencian a una tabla (FK entrantes)", "fk-out": "FK salientes de una tabla",
  nullable: "Columnas que admiten NULL", keys: "PK y UNIQUE de una tabla", indexes: "Índices de una tabla", history: "Historial de una tabla o columna", "where-added": "¿Qué migración creó esta tabla o columna?",
};
export const NEEDS_TABLE = new Set<QueryOp>(["columns", "describe", "fk-in", "fk-out", "nullable", "keys", "indexes", "history", "where-added"]);
export interface AnswerLine { text: string; ref?: DbRef; tag?: string }
export interface Answer { title: string; lines: AnswerLine[]; limits: string[]; ok: boolean }

const NOT_STRUCTURE = "Esto describe la estructura que dicen las migraciones del repositorio. No incluye datos (filas, cantidades), rendimiento medido ni qué migraciones se aplicaron en una base real.";

export function runQuery(snap: DbSnapshot, chainId: string, q: { op: QueryOp; table?: string; column?: string }): Answer {
  const chain = snap.chains.find((c) => c.id === chainId);
  if (!chain) return { ok: false, title: "Origen no encontrado", lines: [], limits: [] };
  const limits: string[] = [NOT_STRUCTURE];
  if (chain.status === "partial") limits.push(`El origen «${chain.label}» se reconstruyó de forma parcial: ${chain.blockers.length ? `hay ${chain.blockers.length} cambio(s) no interpretados` : "hay incertidumbre"}. Un resultado vacío significa «no se encontró en las fuentes interpretadas», no que no exista.`);
  if (chain.source === "orm") limits.push("Fuente ORM: describe el modelo declarado, que puede diferir de las migraciones.");
  const base = { limits, ok: true };
  if (q.op === "tables") return { ...base, title: `Tablas de ${chain.label} (${chain.tables.length})`, lines: chain.tables.map((t) => ({ text: `${qname(t)} · ${t.columns.length} columnas${t.uncertain.length ? " · con incertidumbre" : ""}`, ref: t.createdBy ?? undefined })) };
  const t = q.table ? findTable(chain, q.table) : null;
  if (!t) return { ok: false, title: "Tabla no encontrada", lines: [{ text: q.table ? `No hay una tabla «${q.table}» en las fuentes interpretadas de ${chain.label}.` : "Elegí una tabla." }], limits };
  if (!completeTable(chain, t)) limits.push(`La tabla ${qname(t)} tiene limitaciones: ${t.uncertain.slice(0, 2).join(" · ") || "origen parcial"}`);
  const col = q.column ? findColumn(t, q.column) : null;
  if (q.column && !col) return { ok: false, title: "Columna no encontrada", lines: [{ text: `La tabla ${qname(t)} no tiene una columna «${q.column}» en las fuentes interpretadas.` }], limits };
  const empty = (what: string): AnswerLine[] => [{ text: completeTable(chain, t) ? `${what}: ninguno.` : `No se encontraron ${what} en las fuentes interpretadas.` }];
  switch (q.op) {
    case "columns": return { ...base, title: `Columnas de ${qname(t)}`, lines: t.columns.map((c) => ({ text: `${c.name} ${c.type ?? "(tipo desconocido)"}${isPk(t, c) ? " · PK" : ""}${isFk(t, c) ? " · FK" : ""}`, ref: c.createdBy ?? undefined })) };
    case "describe": return { ...base, title: `${qname(t)}: ${t.columns.length} columnas, ${t.constraints.length} restricciones, ${t.indexes.length} índices`, lines: [
      ...t.columns.map((c) => ({ text: `${c.name} ${c.type ?? "?"} · ${c.nullable === "no" ? "NOT NULL" : c.nullable === "yes" ? "admite NULL" : "nulabilidad desconocida"}${c.default.kind === "expr" ? ` · default ${c.default.expr}` : ""}`, ref: c.createdBy ?? undefined })),
      ...t.constraints.map((k) => ({ text: `${k.kind.toUpperCase()}${k.name ? ` ${k.name}` : ""} (${k.columns.map((id) => t.columns.find((c) => c.id === id)?.name).join(", ") || k.expr || ""})`, ref: k.createdBy })),
      ...t.indexes.map((i) => ({ text: `ÍNDICE${i.unique ? " ÚNICO" : ""} ${i.name ?? ""} (${i.parts.map((p) => (p.columnId ? t.columns.find((c) => c.id === p.columnId)?.name : p.expr)).join(", ")})${i.where ? ` WHERE ${i.where}` : ""}`, ref: i.createdBy })),
    ] };
    case "nullable": {
      const l = t.columns.filter((c) => c.nullable === "yes").map((c) => ({ text: `${c.name} ${c.type ?? ""}`.trim(), ref: c.createdBy ?? undefined }));
      const unk = t.columns.filter((c) => c.nullable === "unknown").map((c) => ({ text: `${c.name}: nulabilidad desconocida`, ref: c.createdBy ?? undefined, tag: "desconocido" }));
      return { ...base, title: `Columnas de ${qname(t)} que admiten NULL`, lines: l.length || unk.length ? [...l, ...unk] : empty("columnas que admitan NULL") };
    }
    case "keys": {
      const l = t.constraints.filter((k) => k.kind === "pk" || k.kind === "unique").map((k) => ({ text: `${k.kind === "pk" ? "PK" : "UNIQUE"}${k.name ? ` ${k.name}` : ""}: (${k.columns.map((id) => t.columns.find((c) => c.id === id)?.name).join(", ")})${k.columns.length > 1 ? " — compuesta: ninguna columna es única por sí sola" : ""}`, ref: k.createdBy }));
      return { ...base, title: `Claves de ${qname(t)}`, lines: l.length ? l : empty("PK ni UNIQUE") };
    }
    case "indexes": {
      const l = t.indexes.map((i) => ({ text: `${i.unique ? "ÚNICO " : ""}${i.name ?? "(sin nombre)"}: (${i.parts.map((p) => (p.columnId ? t.columns.find((c) => c.id === p.columnId)?.name : p.expr)).join(", ")})${i.where ? ` WHERE ${i.where} (parcial: no implica unicidad total)` : ""}${i.method ? ` USING ${i.method}` : ""}`, ref: i.createdBy }));
      limits.push("Se listan los índices declarados con CREATE INDEX; los que el motor genera por una restricción PK/UNIQUE no se duplican aquí (ver «Claves»).");
      return { ...base, title: `Índices de ${qname(t)}`, lines: l.length ? l : empty("índices declarados") };
    }
    case "fk-out": {
      const l = outgoing(chain, t).map(({ fk, target }) => ({ text: `${fk.name ?? "(sin nombre)"}: (${fk.columns.map((id) => t.columns.find((c) => c.id === id)?.name).join(", ")}) → ${target ? qname(target) : fk.ref?.table ?? "?"}(${fk.ref?.columnNames.join(", ") ?? ""})${fk.onDelete ? ` ON DELETE ${fk.onDelete}` : ""}${fk.onUpdate ? ` ON UPDATE ${fk.onUpdate}` : ""}${target ? "" : " — destino fuera de las fuentes interpretadas"}`, ref: fk.createdBy }));
      return { ...base, title: `FK salientes de ${qname(t)}`, lines: l.length ? l : empty("claves foráneas salientes") };
    }
    case "fk-in": {
      const l = incoming(chain, t).map(({ table: o, fk }) => ({ text: `${qname(o)}(${fk.columns.map((id) => o.columns.find((c) => c.id === id)?.name).join(", ")}) → ${qname(t)}(${fk.ref?.columnNames.join(", ")})${fk.name ? ` · ${fk.name}` : ""}${fk.onDelete ? ` ON DELETE ${fk.onDelete}` : ""}${cardinality(o, fk).text ? ` · ${cardinality(o, fk).text}` : ""}`, ref: fk.createdBy }));
      limits.push("Solo se cuentan las FK declaradas explícitamente (FOREIGN KEY / REFERENCES). Una columna llamada user_id sin restricción no se considera una relación.");
      return { ...base, title: `Tablas que referencian a ${qname(t)}`, lines: l.length ? l : empty("claves foráneas entrantes") };
    }
    case "where-added": {
      if (col) { return { ...base, title: `Origen de ${qname(t)}.${col.name}`, lines: [col.createdBy ? { text: `Creada en ${col.createdBy.step}`, ref: col.createdBy } : { text: "Su creación no está en las fuentes interpretadas (baseline desconocido)." }, ...(col.modifiedBy ? [{ text: `Última modificación en ${col.modifiedBy.step}`, ref: col.modifiedBy }] : [])] }; }
      return { ...base, title: `Origen de ${qname(t)}`, lines: [t.createdBy ? { text: `Creada en ${t.createdBy.step}`, ref: t.createdBy } : { text: "Su creación no está en las fuentes interpretadas (baseline desconocido)." }] };
    }
    case "history": {
      const hs = historyOf(t, col?.id);
      return { ...base, title: `Historial de ${qname(t)}${col ? `.${col.name}` : ""} (${hs.length})`, lines: hs.length ? hs.map((h) => ({ text: `${h.ref.step} · ${h.op} · ${h.description}${h.uncertain ? " (incierto)" : ""}`, ref: h.ref })) : [{ text: "Sin historial en las fuentes interpretadas." }] };
    }
  }
  return { ok: false, title: "Consulta no soportada", lines: [], limits };
}

/** Table/column names the AI is allowed to mention (so it can only pick objects that exist). */
export function schemaVocabulary(snap: DbSnapshot, chain: DbChain): { tables: { name: string; columns: string[] }[] } {
  return { tables: chain.tables.slice(0, 300).map((t: DbTable) => ({ name: qname(t), columns: t.columns.slice(0, 80).map((c) => c.name) })) };
}
export { refText };
