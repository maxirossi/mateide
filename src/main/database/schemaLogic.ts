import type { DbChain, DbColumn, DbConstraint, DbHistory, DbRef, DbSnapshot, DbTable } from "../../shared";
import { t as tr } from "../../i18n/index.ts";

// Pure helpers over a SchemaSnapshot, shared by queries, export and the UI. Nothing here touches a database or the file system.

export const qname = (t: DbTable) => (t.schema ? `${t.schema}.${t.name}` : t.name);
export const colName = (t: DbTable, id: string) => t.columns.find((c) => c.id === id)?.name ?? "?";
export const tableById = (c: DbChain, id: string | null) => (id ? c.tables.find((t) => t.id === id) ?? null : null);

export interface FkInfo { table: DbTable; fk: DbConstraint; target: DbTable | null }
export function outgoing(c: DbChain, t: DbTable): FkInfo[] {
  return t.constraints.filter((k) => k.kind === "fk").map((fk) => ({ table: t, fk, target: tableById(c, fk.ref?.tableId ?? null) }));
}
export function incoming(c: DbChain, t: DbTable): FkInfo[] {
  const out: FkInfo[] = [];
  for (const o of c.tables) for (const fk of o.constraints) if (fk.kind === "fk" && fk.ref?.tableId === t.id) out.push({ table: o, fk, target: t });
  return out;
}
export const isPk = (t: DbTable, col: DbColumn) => t.constraints.some((k) => k.kind === "pk" && k.columns.includes(col.id));
export const isFk = (t: DbTable, col: DbColumn) => t.constraints.some((k) => k.kind === "fk" && k.columns.includes(col.id));
/** UNIQUE membership that is *individual* (a single-column constraint); a composite one does not make each column unique. */
export const isUniqueAlone = (t: DbTable, col: DbColumn) => t.constraints.some((k) => k.kind === "unique" && k.columns.length === 1 && k.columns[0] === col.id) || t.indexes.some((i) => i.unique && !i.where && i.parts.length === 1 && i.parts[0].columnId === col.id);
export const inCompositeUnique = (t: DbTable, col: DbColumn) => t.constraints.some((k) => (k.kind === "unique" || k.kind === "pk") && k.columns.length > 1 && k.columns.includes(col.id));

export interface Cardinality { parent: "||" | "|o" | null; child: "o{" | "o|" | null; text: string | null }
/** Cardinality only when the constraints settle it (see the module docs): child side from uniqueness of the FK columns, parent side from nullability. */
export function cardinality(t: DbTable, fk: DbConstraint): Cardinality {
  const none: Cardinality = { parent: null, child: null, text: null };
  if (t.uncertain.length || fk.uncertain.length || fk.columns.length === 0) return none;
  const cols = fk.columns.map((id) => t.columns.find((c) => c.id === id)).filter((c): c is DbColumn => !!c);
  if (cols.length !== fk.columns.length || cols.some((c) => c.nullable === "unknown")) return none;
  const parent = cols.every((c) => c.nullable === "no") ? "||" : "|o";
  const same = (ids: string[]) => ids.length === fk.columns.length && ids.every((x) => fk.columns.includes(x));
  const unique = t.constraints.some((k) => (k.kind === "pk" || k.kind === "unique") && same(k.columns)) || t.indexes.some((i) => i.unique && !i.where && i.parts.every((p) => p.columnId) && same(i.parts.map((p) => p.columnId!)));
  const child = unique ? "o|" : "o{";
  return { parent, child, text: tr("{v} hijo(s) por padre · {v2}", { v: unique ? tr("como máximo 1") : tr("0 o más"), v2: parent === "||" ? tr("el hijo siempre tiene padre (FK NOT NULL)") : tr("el hijo puede no tener padre (FK admite NULL)") }) };
}

export const chainsWithTables = (s: DbSnapshot) => s.chains.filter((c) => c.tables.length > 0);
export const completeTable = (c: DbChain, t: DbTable) => c.status === "interpreted" && t.uncertain.length === 0 && t.knownCreation;

export function historyOf(t: DbTable, objectId?: string): DbHistory[] {
  return t.history.filter((h) => !objectId || h.objectId === objectId);
}
export const refText = (r: DbRef) => `${r.file}:${r.startLine}${r.endLine > r.startLine ? `-${r.endLine}` : ""}`;

export function findTable(c: DbChain, name: string): DbTable | null {
  const n = name.trim().toLowerCase();
  return c.tables.find((t) => qname(t).toLowerCase() === n) ?? c.tables.find((t) => t.name.toLowerCase() === n) ?? null;
}
export function findColumn(t: DbTable, name: string): DbColumn | null {
  const n = name.trim().toLowerCase();
  return t.columns.find((c) => c.name.toLowerCase() === n) ?? null;
}
