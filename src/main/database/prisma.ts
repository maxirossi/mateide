import { createHash } from "node:crypto";
import type { DbColumn, DbConstraint, DbRef, DbTable } from "../../shared";
import { t as tr } from "../../i18n/index.ts";

// schema.prisma as a declarative ORM source. Read as text: nothing is generated or run. It is kept apart from the
// migration history (see analyzeDb.ts), because a model can differ from what the migrations produce.

const sha = (s: string) => createHash("sha1").update(s).digest("hex").slice(0, 10);
const SCALAR = new Set(["String", "Boolean", "Int", "BigInt", "Float", "Decimal", "DateTime", "Json", "Bytes"]);

export interface PrismaResult { provider: string | null; providerLine: number; tables: DbTable[]; warnings: string[] }

interface Field { name: string; type: string; list: boolean; optional: boolean; attrs: string; line: number }
interface Model { name: string; map: string | null; fields: Field[]; blockAttrs: { text: string; line: number }[]; line: number; endLine: number }

const parseList = (s: string) => s.split(",").map((x) => x.trim().replace(/\(.*\)$/, "")).filter(Boolean);
const attr = (attrs: string, name: string) => { const m = new RegExp(`@${name}\\(([^)]*(?:\\([^)]*\\)[^)]*)*)\\)`).exec(attrs); return m ? m[1] : null; };

export function readPrisma(rel: string, hash: string, text: string, chainId: string): PrismaResult {
  const lines = text.split("\n");
  const ref = (l: number, e = l): DbRef => ({ file: rel, startLine: l, endLine: e, fileHash: hash, step: "schema.prisma" });
  const models: Model[] = [];
  const enums = new Set<string>();
  let provider: string | null = null; let providerLine = 1;
  const warnings: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i].trim();
    let m = /^datasource\s+\w+\s*\{/.exec(l);
    if (m) { for (let j = i + 1; j < lines.length && !lines[j].trim().startsWith("}"); j++) { const p = /^\s*provider\s*=\s*"([^"]+)"/.exec(lines[j]); if (p) { provider = p[1]; providerLine = j + 1; } } continue; }
    m = /^enum\s+(\w+)\s*\{/.exec(l);
    if (m) { enums.add(m[1]); continue; }
    m = /^model\s+(\w+)\s*\{/.exec(l);
    if (!m) continue;
    const model: Model = { name: m[1], map: null, fields: [], blockAttrs: [], line: i + 1, endLine: i + 1 };
    let j = i + 1;
    for (; j < lines.length; j++) {
      const raw = lines[j].replace(/\/\/.*$/, "").trim();
      if (raw.startsWith("}")) break;
      if (!raw) continue;
      if (raw.startsWith("@@")) { model.blockAttrs.push({ text: raw, line: j + 1 }); const mm = /^@@map\("([^"]+)"\)/.exec(raw); if (mm) model.map = mm[1]; continue; }
      const f = /^(\w+)\s+(\w+)(\[\])?(\?)?\s*(.*)$/.exec(raw);
      if (f) model.fields.push({ name: f[1], type: f[2], list: !!f[3], optional: !!f[4], attrs: f[5], line: j + 1 });
    }
    model.endLine = j + 1;
    models.push(model);
    i = j;
  }
  const tableOf = new Map<string, DbTable>();
  for (const md of models) {
    const t: DbTable = { id: `tbl_${sha(`${chainId}|${md.name}`)}`, chainId, schema: null, name: md.map ?? md.name, columns: [], constraints: [], indexes: [], createdBy: ref(md.line, md.endLine), knownCreation: true, uncertain: [], history: [] };
    tableOf.set(md.name, t);
  }
  for (const md of models) {
    const t = tableOf.get(md.name)!;
    const colOf = new Map<string, DbColumn>();
    for (const f of md.fields) {
      const isScalar = SCALAR.has(f.type) || enums.has(f.type);
      if (!isScalar) continue; // a relation field is not a column
      const native = /@db\.(\w+)(\(([^)]*)\))?/.exec(f.attrs);
      const mapped = attr(f.attrs, "map");
      const def = attr(f.attrs, "default");
      const c: DbColumn = {
        id: `col_${sha(`${t.id}|${f.name}`)}`, name: mapped ? mapped.replace(/"/g, "") : f.name, type: `${native ? `${native[1]}${native[2] ?? ""}` : f.type}${f.list ? "[]" : ""}`,
        nullable: f.optional ? "yes" : "no", default: def ? { kind: "expr", expr: def } : { kind: "none" }, identity: def && /autoincrement|uuid|cuid/.test(def) ? def : null, comment: null, createdBy: ref(f.line), modifiedBy: null, uncertain: [],
      };
      t.columns.push(c); colOf.set(f.name, c);
      if (/@id\b/.test(f.attrs)) t.constraints.push({ id: `con_${sha(`${t.id}|pk`)}`, kind: "pk", name: null, columns: [c.id], createdBy: ref(f.line), uncertain: [] });
      if (/@unique\b/.test(f.attrs)) t.constraints.push({ id: `con_${sha(`${t.id}|uq|${f.name}`)}`, kind: "unique", name: null, columns: [c.id], createdBy: ref(f.line), uncertain: [] });
    }
    for (const b of md.blockAttrs) {
      const cols = (inner: string | null) => (inner ? parseList(/\[([^\]]*)\]/.exec(inner)?.[1] ?? "") : []).map((n) => colOf.get(n)?.id).filter((x): x is string => !!x);
      const inner = /^@@\w+\((.*)\)$/.exec(b.text)?.[1] ?? null;
      if (b.text.startsWith("@@id")) t.constraints.push({ id: `con_${sha(`${t.id}|pk`)}`, kind: "pk", name: null, columns: cols(inner), createdBy: ref(b.line), uncertain: [] });
      else if (b.text.startsWith("@@unique")) t.constraints.push({ id: `con_${sha(`${t.id}|uq|${b.line}`)}`, kind: "unique", name: null, columns: cols(inner), createdBy: ref(b.line), uncertain: [] });
      else if (b.text.startsWith("@@index")) t.indexes.push({ id: `idx_${sha(`${t.id}|${b.line}`)}`, name: null, parts: cols(inner).map((columnId) => ({ columnId })), unique: false, include: [], createdBy: ref(b.line), uncertain: [] });
    }
    for (const f of md.fields) {
      const rel = attr(f.attrs, "relation");
      const target = tableOf.get(f.type);
      if (!rel || !target) continue;
      const fields = /fields:\s*\[([^\]]*)\]/.exec(rel)?.[1];
      const refs = /references:\s*\[([^\]]*)\]/.exec(rel)?.[1];
      if (!fields || !refs) continue; // the other side of the relation: it holds no FK
      const targetModel = models.find((m) => m.name === f.type)!;
      const tcols = parseList(refs).map((n) => { const fld = targetModel.fields.find((x) => x.name === n); return fld ? (attr(fld.attrs, "map")?.replace(/"/g, "") ?? fld.name) : n; });
      const refIds = parseList(refs).map((n) => target.columns.find((c) => c.id === `col_${sha(`${target.id}|${n}`)}`)?.id).filter((x): x is string => !!x);
      const od = /onDelete:\s*(\w+)/.exec(rel)?.[1]; const ou = /onUpdate:\s*(\w+)/.exec(rel)?.[1];
      const nameMatch = /map:\s*"([^"]+)"/.exec(rel)?.[1] ?? null;
      const cons: DbConstraint = {
        id: `con_${sha(`${t.id}|fk|${f.name}`)}`, kind: "fk", name: nameMatch, columns: parseList(fields).map((n) => colOf.get(n)?.id).filter((x): x is string => !!x),
        ref: { tableId: target.id, schema: null, table: target.name, columns: refIds, columnNames: tcols }, onDelete: od?.toUpperCase(), onUpdate: ou?.toUpperCase(), createdBy: ref(f.line), uncertain: [],
      };
      t.constraints.push(cons);
    }
  }
  if (models.length === 0) warnings.push(tr("{rel}: no se encontraron modelos.", { rel }));
  return { provider, providerLine, tables: [...tableOf.values()], warnings };
}
