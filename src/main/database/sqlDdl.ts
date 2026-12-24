import { t as tr } from "../../i18n/index.ts";
// A restricted SQL DDL reader: tokenises a migration and turns each statement into a structural operation, a "data" marker,
// an unsupported-object marker or a blocker. It never executes anything: the SQL is only read as text. Regex is not used to
// understand statements, only (in `doBlock`) to find candidate table names inside procedural blocks, which stay uncertain.

export type TokKind = "word" | "qid" | "str" | "num" | "punct";
export interface Tok { k: TokKind; v: string; line: number; quote?: string }
export interface Stmt { toks: Tok[]; startLine: number; endLine: number }

const isWordStart = (c: string) => /[A-Za-z_\u0080-￿]/.test(c);
const isWordPart = (c: string) => /[A-Za-z0-9_$\u0080-￿]/.test(c);

export function tokenize(src: string): Tok[] {
  const out: Tok[] = [];
  let i = 0;
  let line = 1;
  const n = src.length;
  while (i < n) {
    const c = src[i];
    if (c === "\n") { line++; i++; continue; }
    if (/\s/.test(c)) { i++; continue; }
    if (c === "-" && src[i + 1] === "-") { while (i < n && src[i] !== "\n") i++; continue; }
    if (c === "#" && false) continue;
    if (c === "/" && src[i + 1] === "*") {
      i += 2;
      while (i < n && !(src[i] === "*" && src[i + 1] === "/")) { if (src[i] === "\n") line++; i++; }
      i += 2;
      continue;
    }
    if (c === "'") {
      const start = line; let j = i + 1; let v = "";
      while (j < n) {
        if (src[j] === "'" && src[j + 1] === "'") { v += "'"; j += 2; continue; }
        if (src[j] === "\\" && src[j + 1] === "'") { v += "'"; j += 2; continue; }
        if (src[j] === "'") break;
        if (src[j] === "\n") line++;
        v += src[j++];
      }
      out.push({ k: "str", v, line: start });
      i = j + 1;
      continue;
    }
    if (c === '"' || c === "`" || c === "[") {
      const close = c === "[" ? "]" : c;
      let j = i + 1; let v = "";
      while (j < n && !(src[j] === close && src[j + 1] !== close || src[j] === close && close === "]")) {
        if (src[j] === close && src[j + 1] === close) { v += close; j += 2; continue; }
        if (src[j] === "\n") break;
        v += src[j++];
      }
      if (src[j] === close) { out.push({ k: "qid", v, line, quote: c }); i = j + 1; continue; }
      if (c === "[") { out.push({ k: "punct", v: "[", line }); i++; continue; }
    }
    if (c === "$") {
      const m = /^\$([A-Za-z_][A-Za-z0-9_]*)?\$/.exec(src.slice(i, i + 64));
      if (m) {
        const tag = m[0];
        const end = src.indexOf(tag, i + tag.length);
        const body = end < 0 ? src.slice(i + tag.length) : src.slice(i + tag.length, end);
        out.push({ k: "str", v: body, line, quote: "$" });
        for (const ch of src.slice(i, end < 0 ? n : end + tag.length)) if (ch === "\n") line++;
        i = end < 0 ? n : end + tag.length;
        continue;
      }
    }
    if (/[0-9]/.test(c)) { let j = i; while (j < n && /[0-9.]/.test(src[j])) j++; out.push({ k: "num", v: src.slice(i, j), line }); i = j; continue; }
    if (isWordStart(c)) { let j = i; while (j < n && isWordPart(src[j])) j++; out.push({ k: "word", v: src.slice(i, j), line }); i = j; continue; }
    if (c === ":" && src[i + 1] === ":") { out.push({ k: "punct", v: "::", line }); i += 2; continue; }
    out.push({ k: "punct", v: c, line });
    i++;
  }
  return out;
}

const up = (t?: Tok) => (t && t.k === "word" ? t.v.toUpperCase() : "");

/** Splits into statements at top-level `;`. Procedural bodies without dollar quoting (BEGIN … END) are kept in one statement. */
export function splitStatements(toks: Tok[]): Stmt[] {
  const out: Stmt[] = [];
  let cur: Tok[] = [];
  let depthBlock = 0;
  const flush = () => { if (cur.length) out.push({ toks: cur, startLine: cur[0].line, endLine: cur[cur.length - 1].line }); cur = []; depthBlock = 0; };
  for (let i = 0; i < toks.length; i++) {
    const t = toks[i];
    cur.push(t);
    const w = up(t);
    const head = up(cur[0]) + " " + up(cur[1]) + " " + up(cur[2]) + " " + up(cur[3]);
    const proc = /^CREATE (OR (REPLACE|ALTER) )?(DEFINER|FUNCTION|PROCEDURE|TRIGGER)|^CREATE (DEFINER|OR|FUNCTION|PROCEDURE|TRIGGER)/.test(head);
    if (proc) {
      if (w === "BEGIN" || w === "CASE") depthBlock++;
      if (w === "END") { const nx = up(toks[i + 1]); if (!["IF", "LOOP", "WHILE", "REPEAT"].includes(nx)) depthBlock--; }
    }
    if (t.k === "punct" && t.v === ";" && depthBlock <= 0) { cur.pop(); flush(); }
  }
  flush();
  return out;
}

// ---------- operations ----------

export interface Name { schema: string | null; name: string; quoted: boolean; schemaQuoted: boolean }
export interface ColDef {
  name: string; nameQuoted: boolean; type: string | null; nullable: "yes" | "no" | "unknown"; default: { kind: "none" | "expr"; expr?: string }; identity: string | null; comment: string | null;
  inlinePk: boolean; inlineUnique: boolean; inlineFk: FkDef | null; inlineChecks: string[]; line: number;
}
export interface FkDef { name: string | null; columns: string[]; refTable: Name; refColumns: string[]; onDelete?: string; onUpdate?: string; line: number }
export interface ConDef { kind: "pk" | "unique" | "check" | "fk"; name: string | null; columns: string[]; expr?: string; fk?: FkDef; line: number }
export interface IdxDef { name: Name | null; table: Name; parts: { col?: string; expr?: string }[]; unique: boolean; where?: string; method?: string; include: string[]; ifNotExists: boolean }

export type Op =
  | { op: "createTable"; table: Name; ifNotExists: boolean; cols: ColDef[]; cons: ConDef[]; indexes: IdxDef[]; unknownBody?: string }
  | { op: "dropTable"; tables: Name[]; ifExists: boolean; cascade: boolean }
  | { op: "renameTable"; from: Name; to: string }
  | { op: "addColumn"; table: Name; col: ColDef; ifNotExists: boolean; ifTableExists: boolean }
  | { op: "dropColumn"; table: Name; column: string; ifExists: boolean; cascade: boolean }
  | { op: "renameColumn"; table: Name; from: string; to: string }
  | { op: "alterColumn"; table: Name; column: string; type?: string; nullable?: "yes" | "no"; default?: { kind: "none" | "expr"; expr?: string }; identity?: string | null }
  | { op: "redefineColumn"; table: Name; old: string; col: ColDef }
  | { op: "addConstraint"; table: Name; con: ConDef }
  | { op: "dropConstraint"; table: Name; name: string; ifExists: boolean; cascade: boolean }
  | { op: "dropPk"; table: Name }
  | { op: "renameConstraint"; table: Name; from: string; to: string }
  | { op: "createIndex"; idx: IdxDef }
  | { op: "dropIndex"; names: Name[]; table: Name | null; ifExists: boolean }
  | { op: "renameIndex"; from: Name; to: string }
  | { op: "comment"; table: Name; column: string; text: string | null }
  | { op: "tableUncertain"; table: Name; reason: string }
  | { op: "ignored"; why: string }
  | { op: "data"; what: string }
  | { op: "object"; kind: string; name: string }
  | { op: "blocker"; message: string; /** tables possibly affected when they can be named; empty = unknown reach */ tables: Name[] };

const CLAUSE_KW = new Set(["NOT", "NULL", "DEFAULT", "PRIMARY", "UNIQUE", "REFERENCES", "CHECK", "CONSTRAINT", "GENERATED", "AUTO_INCREMENT", "AUTOINCREMENT", "COMMENT", "COLLATE", "IDENTITY", "ON", "CHARACTER", "CHARSET", "AS", "KEY"]);

class Cur {
  i = 0;
  constructor(public t: Tok[]) {}
  get eof() { return this.i >= this.t.length; }
  peek(o = 0) { return this.t[this.i + o]; }
  up(o = 0) { return up(this.t[this.i + o]); }
  isP(v: string, o = 0) { const x = this.t[this.i + o]; return !!x && x.k === "punct" && x.v === v; }
  next() { return this.t[this.i++]; }
  accept(...w: string[]) { if (w.includes(this.up())) { this.i++; return true; } return false; }
  /** Accepts a sequence of keywords (all or nothing). */
  seq(...w: string[]) { if (w.every((x, k) => this.up(k) === x)) { this.i += w.length; return true; } return false; }
}

function readName(c: Cur): Name | null {
  const parts: { v: string; q: boolean }[] = [];
  for (;;) {
    const t = c.peek();
    if (!t || (t.k !== "word" && t.k !== "qid")) break;
    parts.push({ v: t.v, q: t.k === "qid" });
    c.i++;
    if (c.isP(".")) { c.i++; continue; }
    break;
  }
  if (!parts.length) return null;
  const last = parts[parts.length - 1];
  const sch = parts.length >= 2 ? parts[parts.length - 2] : null;
  return { schema: sch ? sch.v : null, name: last.v, quoted: last.q, schemaQuoted: !!sch?.q };
}
const identName = (c: Cur): { v: string; q: boolean } | null => { const t = c.peek(); if (t && (t.k === "word" || t.k === "qid")) { c.i++; return { v: t.v, q: t.k === "qid" }; } return null; };

/** Tokens up to the matching `)` (cursor is just after the opening one); leaves the cursor after the `)`. */
function balanced(c: Cur): Tok[] {
  const out: Tok[] = [];
  let d = 1;
  while (!c.eof) {
    const t = c.next();
    if (t.k === "punct" && t.v === "(") d++;
    if (t.k === "punct" && t.v === ")") { d--; if (d === 0) break; }
    out.push(t);
  }
  return out;
}
const text = (ts: Tok[]) => ts.map((t, i) => {
  const s = t.k === "str" ? (t.quote === "$" ? `$$${t.v}$$` : `'${t.v.replace(/'/g, "''")}'`) : t.k === "qid" ? `${t.quote}${t.v}${t.quote === "[" ? "]" : t.quote}` : t.v;
  const prev = ts[i - 1];
  const noSpace = !prev || (t.k === "punct" && [",", ")", ".", "::", "["].includes(t.v)) || (prev.k === "punct" && ["(", ".", "::"].includes(prev.v)) || (t.k === "punct" && t.v === "(" && prev.k === "word");
  return (noSpace ? "" : " ") + s;
}).join("");
const colList = (ts: Tok[]): string[] => {
  const cols: string[] = []; let d = 0;
  for (let i = 0; i < ts.length; i++) {
    const t = ts[i];
    if (t.k === "punct" && t.v === "(") d++;
    else if (t.k === "punct" && t.v === ")") d--;
    else if (d === 0 && (t.k === "word" || t.k === "qid") && (i === 0 || (ts[i - 1].k === "punct" && ts[i - 1].v === ","))) cols.push(t.v);
  }
  return cols;
};
function splitTop(ts: Tok[]): Tok[][] {
  const out: Tok[][] = []; let cur: Tok[] = []; let d = 0;
  for (const t of ts) {
    if (t.k === "punct" && t.v === "(") d++;
    if (t.k === "punct" && t.v === ")") d--;
    if (d === 0 && t.k === "punct" && t.v === ",") { out.push(cur); cur = []; continue; }
    cur.push(t);
  }
  if (cur.length) out.push(cur);
  return out;
}

function readFkTail(c: Cur, base: Omit<FkDef, "refTable" | "refColumns" | "onDelete" | "onUpdate">): FkDef | null {
  if (!c.accept("REFERENCES")) return null;
  const refTable = readName(c);
  if (!refTable) return null;
  let refColumns: string[] = [];
  if (c.isP("(")) { c.i++; refColumns = colList(balanced(c)); }
  const fk: FkDef = { ...base, refTable, refColumns };
  for (;;) {
    if (c.up() === "ON" && (c.up(1) === "DELETE" || c.up(1) === "UPDATE")) {
      const which = c.up(1); c.i += 2;
      let act = c.next()?.v.toUpperCase() ?? "";
      if (act === "NO" || act === "SET") act += " " + (c.next()?.v.toUpperCase() ?? "");
      if (which === "DELETE") fk.onDelete = act; else fk.onUpdate = act;
    } else if (c.up() === "MATCH") c.i += 2;
    else if (c.up() === "DEFERRABLE" || (c.up() === "NOT" && c.up(1) === "DEFERRABLE") || c.up() === "INITIALLY") c.i += c.up() === "NOT" ? 2 : c.up() === "INITIALLY" ? 2 : 1;
    else break;
  }
  return fk;
}

/** A column definition (name already consumed). */
function readColumn(c: Cur, name: { v: string; q: boolean }, line: number): ColDef {
  const typeToks: Tok[] = [];
  while (!c.eof) {
    const w = c.up();
    if (w && CLAUSE_KW.has(w) && !(w === "ON" && false)) break;
    if (c.isP("(")) { typeToks.push(c.next()); typeToks.push(...balancedKeep(c)); continue; }
    typeToks.push(c.next());
  }
  const col: ColDef = { name: name.v, nameQuoted: name.q, type: typeToks.length ? text(typeToks) : null, nullable: "unknown", default: { kind: "none" }, identity: null, comment: null, inlinePk: false, inlineUnique: false, inlineFk: null, inlineChecks: [], line };
  let explicit: "yes" | "no" | null = null;
  while (!c.eof) {
    const w = c.up();
    if (w === "CONSTRAINT") { c.i++; identName(c); continue; }
    if (w === "NOT" && c.up(1) === "NULL") { c.i += 2; explicit = "no"; continue; }
    if (w === "NULL") { c.i++; explicit = "yes"; continue; }
    if (w === "PRIMARY") { c.i++; c.accept("KEY"); col.inlinePk = true; continue; }
    if (w === "UNIQUE") { c.i++; c.accept("KEY"); col.inlineUnique = true; continue; }
    if (w === "KEY") { c.i++; col.inlinePk = true; continue; }
    if (w === "REFERENCES") { col.inlineFk = readFkTail(c, { name: null, columns: [col.name], line }); continue; }
    if (w === "CHECK") { c.i++; if (c.isP("(")) { c.i++; col.inlineChecks.push(text(balanced(c))); } continue; }
    if (w === "AUTO_INCREMENT" || w === "AUTOINCREMENT") { c.i++; col.identity = "auto_increment"; continue; }
    if (w === "IDENTITY") { c.i++; if (c.isP("(")) { c.i++; balanced(c); } col.identity = "identity"; continue; }
    if (w === "GENERATED") {
      c.i++;
      const mode = c.up();
      if (mode === "ALWAYS" || mode === "BY") { c.i += mode === "BY" ? 2 : 1; if (c.accept("AS")) { if (c.up() === "IDENTITY") { c.i++; col.identity = mode === "BY" ? "generated by default as identity" : "generated always as identity"; if (c.isP("(")) { c.i++; balanced(c); } } else if (c.isP("(")) { c.i++; col.identity = `generated: ${text(balanced(c))}`; c.accept("STORED", "VIRTUAL"); } } }
      continue;
    }
    if (w === "AS" && c.isP("(", 1)) { c.i += 2; col.identity = `generated: ${text(balanced(c))}`; c.accept("STORED", "VIRTUAL", "PERSISTED"); continue; }
    if (w === "COMMENT") { c.i++; const s = c.next(); if (s?.k === "str") col.comment = s.v; continue; }
    if (w === "COLLATE") { c.i += 2; continue; }
    if (w === "CHARACTER" || w === "CHARSET") { c.i += w === "CHARACTER" ? 3 : 2; continue; }
    if (w === "ON" && (c.up(1) === "UPDATE" || c.up(1) === "DELETE")) { c.i += 2; while (!c.eof && !CLAUSE_KW.has(c.up())) c.i++; continue; }
    if (w === "DEFAULT") {
      c.i++;
      const e: Tok[] = [];
      let d = 0;
      while (!c.eof) {
        const x = c.peek();
        if (d === 0 && x.k === "word" && CLAUSE_KW.has(x.v.toUpperCase()) && !(x.v.toUpperCase() === "ON" && !["UPDATE", "DELETE"].includes(c.up(1)))) break;
        if (x.k === "punct" && x.v === "(") d++;
        if (x.k === "punct" && x.v === ")") d--;
        e.push(c.next());
      }
      col.default = { kind: "expr", expr: text(e) };
      continue;
    }
    c.i++; // an unknown column option: skip the token, keep the column
  }
  const t = (col.type ?? "").toUpperCase();
  const serial = /^(BIG|SMALL)?SERIAL/.test(t);
  col.nullable = explicit ?? (col.inlinePk || col.identity !== null && col.inlinePk || serial ? "no" : "yes");
  if (serial && !col.identity) col.identity = t.toLowerCase();
  return col;
}
function balancedKeep(c: Cur): Tok[] {
  const out: Tok[] = []; let d = 1;
  while (!c.eof) { const t = c.next(); out.push(t); if (t.k === "punct" && t.v === "(") d++; if (t.k === "punct" && t.v === ")") { d--; if (d === 0) break; } }
  return out;
}

function readTableConstraint(c: Cur, line: number): ConDef | "unknown" | null {
  let name: string | null = null;
  if (c.up() === "CONSTRAINT") { c.i++; name = identName(c)?.v ?? null; }
  const w = c.up();
  if (w === "PRIMARY") { c.i++; c.accept("KEY"); c.accept("CLUSTERED", "NONCLUSTERED"); if (!c.isP("(")) return "unknown"; c.i++; return { kind: "pk", name, columns: colList(balanced(c)), line }; }
  if (w === "UNIQUE") { c.i++; c.accept("KEY", "INDEX"); c.accept("CLUSTERED", "NONCLUSTERED"); if (!c.isP("(") && (c.peek()?.k === "word" || c.peek()?.k === "qid")) { const n = identName(c); name = name ?? n?.v ?? null; } if (!c.isP("(")) return "unknown"; c.i++; return { kind: "unique", name, columns: colList(balanced(c)), line }; }
  if (w === "FOREIGN") { c.i++; c.accept("KEY"); let nm = name; if (!c.isP("(")) nm = nm ?? identName(c)?.v ?? null; if (!c.isP("(")) return "unknown"; c.i++; const cols = colList(balanced(c)); const fk = readFkTail(c, { name: nm, columns: cols, line }); return fk ? { kind: "fk", name: nm, columns: cols, fk, line } : "unknown"; }
  if (w === "CHECK") { c.i++; if (!c.isP("(")) return "unknown"; c.i++; return { kind: "check", name, columns: [], expr: text(balanced(c)), line }; }
  return name ? "unknown" : null;
}

function readIndexParts(ts: Tok[]): IdxDef["parts"] {
  return splitTop(ts).map((p) => {
    const ws = p.filter((t) => !(t.k === "word" && ["ASC", "DESC"].includes(t.v.toUpperCase())));
    const stripped: Tok[] = [];
    for (let i = 0; i < ws.length; i++) { if (ws[i].k === "word" && ws[i].v.toUpperCase() === "NULLS") { i++; continue; } stripped.push(ws[i]); }
    if ((stripped.length === 1 || (stripped.length === 2 && stripped[1].k === "word" && /_ops$/i.test(stripped[1].v))) && (stripped[0].k === "word" || stripped[0].k === "qid")) return { col: stripped[0].v };
    if (stripped.length >= 4 && stripped[0].k !== "punct" && stripped[1].v === "(") return { expr: text(stripped) };
    return { expr: text(stripped) };
  });
}

function readCreateIndex(c: Cur, unique: boolean): Op {
  c.accept("CONCURRENTLY");
  const ifNotExists = c.seq("IF", "NOT", "EXISTS");
  let name: Name | null = null;
  if (c.up() !== "ON") name = readName(c);
  if (!c.accept("ON")) return { op: "blocker", message: tr("CREATE INDEX con una forma no soportada"), tables: [] };
  c.accept("ONLY");
  const table = readName(c);
  if (!table) return { op: "blocker", message: tr("CREATE INDEX sin tabla reconocible"), tables: [] };
  let method: string | undefined;
  if (c.accept("USING")) method = c.next()?.v.toLowerCase();
  if (!c.isP("(")) return { op: "blocker", message: tr("CREATE INDEX sin lista de columnas reconocible"), tables: [table] };
  c.i++;
  const parts = readIndexParts(balanced(c));
  const idx: IdxDef = { name, table, parts, unique, method, include: [], ifNotExists };
  for (;;) {
    if (c.accept("INCLUDE")) { if (c.isP("(")) { c.i++; idx.include = colList(balanced(c)); } continue; }
    if (c.accept("WHERE")) { const e: Tok[] = []; while (!c.eof && c.up() !== "WITH" && c.up() !== "TABLESPACE") e.push(c.next()); idx.where = text(e); continue; }
    if (c.up() === "WITH" || c.up() === "TABLESPACE" || c.up() === "NULLS" || c.up() === "VISIBLE" || c.up() === "INVISIBLE") { c.i += 1; if (c.isP("(")) { c.i++; balanced(c); } else c.i++; continue; }
    break;
  }
  return { op: "createIndex", idx };
}

const DATA_KW = new Set(["INSERT", "UPDATE", "DELETE", "COPY", "TRUNCATE", "MERGE", "SELECT", "WITH", "REPLACE", "CALL", "PERFORM", "VALUES", "LOCK"]);
const IGNORED_KW = new Set(["SET", "BEGIN", "COMMIT", "ROLLBACK", "START", "END", "GRANT", "REVOKE", "ANALYZE", "VACUUM", "USE", "DELIMITER", "GO", "SAVEPOINT", "RELEASE", "COMMENT_", "REINDEX", "CLUSTER", "REFRESH", "NOTIFY", "LISTEN", "PRAGMA", "DECLARE", "SHOW", "RESET", "DISCARD"]);
const OBJECT_KINDS = ["VIEW", "MATERIALIZED VIEW", "FUNCTION", "PROCEDURE", "TRIGGER", "SEQUENCE", "TYPE", "DOMAIN", "RULE", "POLICY", "EXTENSION", "SCHEMA", "ROLE", "USER", "EVENT", "AGGREGATE", "OPERATOR", "COLLATION", "TABLESPACE", "DATABASE", "PUBLICATION", "SUBSCRIPTION", "CAST", "LANGUAGE", "SERVER", "FOREIGN DATA", "TEMPORARY TABLE"];

const DDL_IN_BLOCK = /\b(CREATE\s+(UNIQUE\s+)?(TABLE|INDEX)|ALTER\s+TABLE|DROP\s+(TABLE|INDEX|COLUMN|CONSTRAINT)|ADD\s+(COLUMN|CONSTRAINT)|RENAME\s+(TO|COLUMN)|EXECUTE)\b/i;

function doBlock(body: string): Op[] {
  if (!DDL_IN_BLOCK.test(body)) return [{ op: "data", what: tr("bloque procedural sin DDL") }];
  const names: Name[] = [];
  const re = /\b(?:ALTER\s+TABLE|CREATE\s+TABLE|DROP\s+TABLE|ON|REFERENCES)\s+(?:ONLY\s+|IF\s+(?:NOT\s+)?EXISTS\s+)*("?[A-Za-z_][\w$]*"?(?:\."?[A-Za-z_][\w$]*"?)?)/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(body))) {
    const parts = m[1].split(".").map((x) => x.replace(/"/g, ""));
    names.push({ schema: parts.length > 1 ? parts[0] : null, name: parts[parts.length - 1], quoted: m[1].includes('"'), schemaQuoted: false });
  }
  const dynamic = /\bEXECUTE\b/i.test(body);
  return [{ op: "blocker", message: tr("bloque procedural (DO/BEGIN) con DDL condicional{v}: su efecto depende del estado de la base", { v: dynamic ? tr(" o dinámico (EXECUTE)") : "" }), tables: dynamic ? [] : names }];
}

/** Parses one statement. Never throws: anything not understood becomes a blocker or an uncertain table. */
export function parseStatement(s: Stmt): Op[] {
  const c = new Cur(s.toks);
  const w = c.up();
  const line = s.startLine;
  if (!w) return [{ op: "ignored", why: tr("vacío") }];
  if (w === "DO") { const body = s.toks.find((t) => t.k === "str"); return doBlock(body ? body.v : s.toks.map((t) => t.v).join(" ")); }
  if (DATA_KW.has(w) && !(w === "WITH" && /\b(CREATE|ALTER|DROP)\b/i.test(s.toks.slice(0, 12).map((t) => t.v).join(" ")))) return [{ op: "data", what: w.toLowerCase() }];
  if (IGNORED_KW.has(w)) return [{ op: "ignored", why: w.toLowerCase() }];
  if (w === "COMMENT") {
    c.i++;
    if (c.accept("ON")) {
      if (c.accept("COLUMN")) { const n = readName(c); if (n && c.accept("IS")) { const t = c.next(); const parts = s.toks.filter((x) => x.k === "word" || x.k === "qid").slice(3); void parts; return [commentOp(s)]; void n; void t; } }
      return [{ op: "ignored", why: "comment on" }];
    }
  }
  if (w === "CREATE") {
    c.i++;
    const orReplace = c.seq("OR", "REPLACE");
    let isTemp = false;
    while (["GLOBAL", "LOCAL", "TEMPORARY", "TEMP", "UNLOGGED", "VOLATILE", "EXTERNAL", "MULTISET", "TRANSIENT"].includes(c.up())) { if (c.up() === "TEMPORARY" || c.up() === "TEMP") isTemp = true; c.i++; }
    if (c.up() === "TABLE") {
      c.i++;
      const ifNot = c.seq("IF", "NOT", "EXISTS");
      const table = readName(c);
      if (!table) return [{ op: "blocker", message: tr("CREATE TABLE sin nombre reconocible"), tables: [] }];
      if (isTemp) return [{ op: "object", kind: tr("tabla temporal"), name: table.name }];
      if (!c.isP("(")) return [{ op: "createTable", table, ifNotExists: ifNot, cols: [], cons: [], indexes: [], unknownBody: tr("CREATE TABLE {v} …: la estructura no se declara en la sentencia (AS/LIKE/PARTITION OF)", { v: c.up() }) }];
      c.i++;
      const body = balanced(c);
      const cols: ColDef[] = []; const cons: ConDef[] = []; const indexes: IdxDef[] = [];
      let unknown: string | undefined;
      for (const el of splitTop(body)) {
        if (!el.length) continue;
        const e = new Cur(el);
        const first = e.up();
        const mysqlIdx = (first === "KEY" || first === "INDEX" || first === "FULLTEXT" || first === "SPATIAL") || ((first === "UNIQUE") && (e.up(1) === "KEY" || e.up(1) === "INDEX") && false);
        if (mysqlIdx) {
          const kind = e.up(); e.i++; e.accept("KEY", "INDEX");
          const nm = e.isP("(") ? null : identName(e);
          if (e.isP("(")) { e.i++; indexes.push({ name: nm ? { schema: null, name: nm.v, quoted: nm.q, schemaQuoted: false } : null, table, parts: readIndexParts(balanced(e)), unique: false, method: kind === "KEY" || kind === "INDEX" ? undefined : kind.toLowerCase(), include: [], ifNotExists: false }); }
          continue;
        }
        if (first === "LIKE") { unknown = tr("columnas heredadas con LIKE"); continue; }
        if (first === "EXCLUDE" || first === "PERIOD") { unknown = unknown ?? tr("elemento {first} no soportado", { first }); continue; }
        if (["CONSTRAINT", "PRIMARY", "UNIQUE", "FOREIGN", "CHECK"].includes(first)) {
          const r = readTableConstraint(e, el[0].line);
          if (r === "unknown" || r === null) unknown = unknown ?? tr("restricción de tabla no soportada (línea {line})", { line: el[0].line });
          else cons.push(r);
          continue;
        }
        const nm = identName(e);
        if (!nm) { unknown = unknown ?? tr("elemento no reconocido (línea {line})", { line: el[0].line }); continue; }
        cols.push(readColumn(e, nm, el[0].line));
      }
      void orReplace;
      return [{ op: "createTable", table, ifNotExists: ifNot, cols, cons, indexes, unknownBody: unknown }];
    }
    if (c.up() === "UNIQUE" && (c.up(1) === "INDEX" || c.up(1) === "CLUSTERED")) { c.i++; c.accept("CLUSTERED", "NONCLUSTERED"); c.accept("INDEX"); return [readCreateIndex(c, true)]; }
    if (c.up() === "INDEX" || c.up() === "CLUSTERED" || c.up() === "NONCLUSTERED") { c.accept("CLUSTERED", "NONCLUSTERED"); c.accept("INDEX"); return [readCreateIndex(c, false)]; }
    const two = `${c.up()} ${c.up(1)}`;
    const kind = OBJECT_KINDS.find((k) => two.startsWith(k)) ?? OBJECT_KINDS.find((k) => c.up() === k);
    if (kind) {
      c.i += kind.split(" ").length; c.seq("IF", "NOT", "EXISTS");
      return [{ op: "object", kind: kind.toLowerCase(), name: readName(c)?.name ?? tr("(sin nombre)") }];
    }
    return [{ op: "blocker", message: tr("CREATE {v} no reconocido", { v: c.up() }), tables: [] }];
  }
  if (w === "DROP") {
    c.i++;
    if (c.up() === "TABLE") {
      c.i++;
      const ifExists = c.seq("IF", "EXISTS");
      const names: Name[] = [];
      for (;;) { const n = readName(c); if (!n) break; names.push(n); if (c.isP(",")) { c.i++; continue; } break; }
      const cascade = s.toks.some((t) => up(t) === "CASCADE");
      return [{ op: "dropTable", tables: names, ifExists, cascade }];
    }
    if (c.up() === "INDEX") {
      c.i++; c.accept("CONCURRENTLY");
      const ifExists = c.seq("IF", "EXISTS");
      const names: Name[] = [];
      for (;;) { const n = readName(c); if (!n) break; names.push(n); if (c.isP(",")) { c.i++; continue; } break; }
      let table: Name | null = null;
      if (c.accept("ON")) table = readName(c);
      return [{ op: "dropIndex", names, table, ifExists }];
    }
    const two = `${c.up()} ${c.up(1)}`;
    const kind = OBJECT_KINDS.find((k) => two.startsWith(k)) ?? OBJECT_KINDS.find((k) => c.up() === k);
    if (kind) { c.i += kind.split(" ").length; c.seq("IF", "EXISTS"); const n = readName(c); return [{ op: "object", kind: `${kind.toLowerCase()} (DROP)`, name: n?.name ?? tr("(sin nombre)") }]; }
    return [{ op: "blocker", message: tr("DROP {v} no reconocido", { v: c.up() }), tables: [] }];
  }
  if (w === "RENAME" && c.up(1) === "TABLE") {
    c.i += 2; const ops: Op[] = [];
    for (;;) { const a = readName(c); if (!a || !c.accept("TO")) break; const b = readName(c); if (!b) break; ops.push({ op: "renameTable", from: a, to: b.name }); if (c.isP(",")) { c.i++; continue; } break; }
    return ops.length ? ops : [{ op: "blocker", message: tr("RENAME TABLE no reconocido"), tables: [] }];
  }
  if (w === "ALTER") {
    c.i++;
    if (c.up() === "INDEX") {
      c.i++; c.seq("IF", "EXISTS"); const a = readName(c);
      if (a && c.accept("RENAME") && c.accept("TO")) { const b = readName(c); if (b) return [{ op: "renameIndex", from: a, to: b.name }]; }
      return [{ op: "object", kind: tr("índice (ALTER no estructural)"), name: a?.name ?? tr("(sin nombre)") }];
    }
    if (c.up() !== "TABLE") {
      const two = `${c.up()} ${c.up(1)}`;
      const kind = OBJECT_KINDS.find((k) => two.startsWith(k)) ?? OBJECT_KINDS.find((k) => c.up() === k);
      if (kind) { c.i += kind.split(" ").length; return [{ op: "object", kind: `${kind.toLowerCase()} (ALTER)`, name: readName(c)?.name ?? tr("(sin nombre)") }]; }
      return [{ op: "blocker", message: tr("ALTER {v} no reconocido", { v: c.up() }), tables: [] }];
    }
    c.i++;
    const tIfExists = c.seq("IF", "EXISTS");
    c.accept("ONLY");
    const table = readName(c);
    if (!table) return [{ op: "blocker", message: tr("ALTER TABLE sin nombre reconocible"), tables: [] }];
    c.accept("*");
    const rest = s.toks.slice(c.i);
    const ops: Op[] = [];
    for (const act of splitTop(rest)) ops.push(...parseAlterAction(new Cur(act), table, tIfExists, line));
    return ops.length ? ops : [{ op: "tableUncertain", table, reason: tr("ALTER TABLE sin acciones reconocibles") }];
  }
  return [{ op: "blocker", message: tr("sentencia {w} no reconocida", { w }), tables: [] }];
}

function commentOp(s: Stmt): Op {
  // COMMENT ON COLUMN [schema.]table.column IS 'text' | NULL
  const c = new Cur(s.toks); c.i = 3;
  const n: { v: string }[] = [];
  while (!c.eof && c.up() !== "IS") { const t = identName(c); if (t) n.push(t); if (c.isP(".")) c.i++; else break; }
  c.accept("IS");
  const t = c.peek();
  if (n.length < 2) return { op: "ignored", why: tr("comment on column sin tabla") };
  const column = n[n.length - 1].v; const tbl = n[n.length - 2].v; const sch = n.length >= 3 ? n[n.length - 3].v : null;
  return { op: "comment", table: { schema: sch, name: tbl, quoted: false, schemaQuoted: false }, column, text: t?.k === "str" ? t.v : null };
}

function parseAlterAction(c: Cur, table: Name, tIfExists: boolean, line: number): Op[] {
  const w = c.up();
  const unsupported = (): Op[] => [{ op: "tableUncertain", table, reason: tr("acción ALTER TABLE no soportada: {v}", { v: c.t.slice(0, 4).map((t) => t.v).join(" ") }) }];
  if (w === "ADD") {
    c.i++;
    const k = c.up();
    if (k === "CONSTRAINT" || k === "PRIMARY" || k === "UNIQUE" || k === "FOREIGN" || k === "CHECK") {
      const r = readTableConstraint(c, line);
      if (r === "unknown" || r === null) return unsupported();
      return [{ op: "addConstraint", table, con: r }];
    }
    if (k === "INDEX" || k === "KEY" || k === "FULLTEXT") { c.i++; const nm = c.isP("(") ? null : identName(c); if (c.isP("(")) { c.i++; return [{ op: "createIndex", idx: { name: nm ? { schema: null, name: nm.v, quoted: nm.q, schemaQuoted: false } : null, table, parts: readIndexParts(balanced(c)), unique: false, include: [], ifNotExists: false } }]; } return unsupported(); }
    c.accept("COLUMN");
    const ifNot = c.seq("IF", "NOT", "EXISTS");
    if (c.isP("(")) return unsupported();
    const nm = identName(c);
    if (!nm) return unsupported();
    return [{ op: "addColumn", table, col: readColumn(c, nm, c.t[0]?.line ?? line), ifNotExists: ifNot, ifTableExists: tIfExists }];
  }
  if (w === "DROP") {
    c.i++;
    const k = c.up();
    if (k === "CONSTRAINT") { c.i++; const ifE = c.seq("IF", "EXISTS"); const nm = identName(c); return nm ? [{ op: "dropConstraint", table, name: nm.v, ifExists: ifE, cascade: c.t.some((t) => up(t) === "CASCADE") }] : unsupported(); }
    if (k === "PRIMARY") return [{ op: "dropPk", table }];
    if (k === "INDEX" || k === "KEY") { c.i++; const nm = readName(c); return nm ? [{ op: "dropIndex", names: [nm], table, ifExists: false }] : unsupported(); }
    if (k === "FOREIGN") { c.i += 2; const nm = identName(c); return nm ? [{ op: "dropConstraint", table, name: nm.v, ifExists: false, cascade: false }] : unsupported(); }
    c.accept("COLUMN");
    const ifE = c.seq("IF", "EXISTS");
    const nm = identName(c);
    return nm ? [{ op: "dropColumn", table, column: nm.v, ifExists: ifE, cascade: c.t.some((t) => up(t) === "CASCADE") }] : unsupported();
  }
  if (w === "RENAME") {
    c.i++;
    if (c.accept("CONSTRAINT")) { const a = identName(c); if (a && c.accept("TO")) { const b = identName(c); if (b) return [{ op: "renameConstraint", table, from: a.v, to: b.v }]; } return unsupported(); }
    if (c.accept("TO") || c.accept("AS")) { const b = identName(c); return b ? [{ op: "renameTable", from: table, to: b.v }] : unsupported(); }
    c.accept("COLUMN");
    const a = identName(c);
    if (a && c.accept("TO")) { const b = identName(c); if (b) return [{ op: "renameColumn", table, from: a.v, to: b.v }]; }
    return unsupported();
  }
  if (w === "ALTER") {
    c.i++; c.accept("COLUMN");
    const nm = identName(c);
    if (!nm) return unsupported();
    if (c.up() === "SET" && c.up(1) === "NOT" && c.up(2) === "NULL") return [{ op: "alterColumn", table, column: nm.v, nullable: "no" }];
    if (c.up() === "DROP" && c.up(1) === "NOT" && c.up(2) === "NULL") return [{ op: "alterColumn", table, column: nm.v, nullable: "yes" }];
    if (c.up() === "SET" && c.up(1) === "DEFAULT") { c.i += 2; return [{ op: "alterColumn", table, column: nm.v, default: { kind: "expr", expr: text(c.t.slice(c.i)) } }]; }
    if (c.up() === "DROP" && c.up(1) === "DEFAULT") return [{ op: "alterColumn", table, column: nm.v, default: { kind: "none" } }];
    if (c.up() === "DROP" && c.up(1) === "IDENTITY") return [{ op: "alterColumn", table, column: nm.v, identity: null }];
    if (c.up() === "TYPE" || (c.up() === "SET" && c.up(1) === "DATA" && c.up(2) === "TYPE")) {
      c.i += c.up() === "TYPE" ? 1 : 3;
      const e: Tok[] = [];
      while (!c.eof && c.up() !== "USING" && c.up() !== "COLLATE") { if (c.isP("(")) { e.push(c.next(), ...balancedKeep(c)); continue; } e.push(c.next()); }
      return [{ op: "alterColumn", table, column: nm.v, type: text(e) }];
    }
    if (c.up() === "SET" && (c.up(1) === "STATISTICS" || c.up(1) === "STORAGE" || c.up(1) === "COMPRESSION")) return [{ op: "ignored", why: tr("opción física de columna") }];
    return unsupported();
  }
  if (w === "MODIFY" || w === "CHANGE") {
    c.i++; c.accept("COLUMN");
    const old = identName(c);
    if (!old) return unsupported();
    const nm = w === "CHANGE" ? identName(c) : old;
    if (!nm) return unsupported();
    return [{ op: "redefineColumn", table, old: old.v, col: readColumn(c, nm, c.t[0]?.line ?? line) }];
  }
  if (["VALIDATE", "ENABLE", "DISABLE", "OWNER", "FORCE", "NO", "CLUSTER", "SET", "REPLICA", "ENGINE", "AUTO_INCREMENT", "COMMENT", "CONVERT", "DEFAULT", "ROW_FORMAT"].includes(w)) {
    if (w === "SET" && (c.up(1) === "SCHEMA" || c.up(1) === "TABLESPACE")) return unsupported();
    return [{ op: "ignored", why: tr("ALTER TABLE {v} (sin efecto en columnas, claves ni índices)", { v: w.toLowerCase() }) }];
  }
  return unsupported();
}
