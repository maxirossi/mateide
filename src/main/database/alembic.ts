// Alembic migrations (Python), read as text: `upgrade()` is turned into the same structural operations the SQL reader
// produces. Nothing is executed. Conditional guards ("only if the column is missing") are taken as applied, and counted;
// anything else that may change the structure and cannot be read becomes a blocker, never a silent skip.
import { t as tr } from "../../i18n/index.ts";
import { dotted, parsePython, readExpr, type PyNode, type PyStmt, type PyTok } from "./pyread";
import { parseStatement, splitStatements, tokenize, type ColDef, type ConDef, type FkDef, type IdxDef, type Name, type Op } from "./sqlDdl";

export interface AlembicStep { ops: Op[]; startLine: number; endLine: number }
export interface AlembicFile { revision: string; down: string[]; depends: string[]; steps: AlembicStep[]; guarded: number; dialects: string[] }

type Env = Map<string, PyNode>;
type Guard = "create" | "drop" | null;
interface Ctx { env: Env; guard: Guard; batch: { name: string; table: Name } | null; depth: number }

const nm = (name: string, schema: string | null = null): Name => ({ schema, name, quoted: true, schemaQuoted: true });
const DATA_SQL = /^\s*(update|insert|delete|select|with|truncate|set)\b/i;
const MAX_DEPTH = 4;
const MAX_LOOP = 100;
/** Imports that cannot change the schema: the libraries of a migration and the usual standard modules. */
const HARMLESS_IMPORTS = new Set(["alembic", "sqlalchemy", "typing", "collections", "datetime", "decimal", "enum", "functools", "hashlib", "itertools", "json", "logging", "math", "os", "pathlib", "random", "re", "secrets", "string", "sys", "textwrap", "time", "unicodedata", "uuid"]);

export function readAlembic(src: string): AlembicFile | null {
  const module = parsePython(src);
  const env: Env = new Map();
  const funcs = new Map<string, { params: string[]; body: PyStmt[] }>();
  const imported = new Set<string>();
  for (const s of module) {
    const [a, b] = s.toks;
    if (a.v === "def" && b) funcs.set(b.v, { params: paramNames(s.toks.slice(2)), body: s.body });
    else if (a.v === "from" && !HARMLESS_IMPORTS.has(b?.v ?? "")) {
      const at = s.toks.findIndex((t) => t.v === "import");
      for (const t of s.toks.slice(at + 1)) if (t.k === "name") imported.add(t.v);
    } else {
      const as = assignment(s.toks);
      if (as) env.set(as.name, resolve(as.value, env));
    }
  }
  const ids = (n: PyNode | undefined): string[] => (!n ? [] : n.t === "str" ? [n.v] : n.t === "list" ? n.items.flatMap(ids) : []);
  const revision = ids(env.get("revision"))[0];
  const upgrade = funcs.get("upgrade");
  if (!revision || !env.has("down_revision") || !upgrade) return null;

  const out: AlembicFile = {
    revision, down: ids(env.get("down_revision")), depends: ids(env.get("depends_on")), steps: [], guarded: 0,
    dialects: ["postgresql", "mysql", "sqlite", "mssql"].filter((d) => new RegExp(`sqlalchemy\\.dialects(\\.| import .*\\b)${d}\\b`).test(src)).map((d) => (d === "mssql" ? "sqlserver" : d)),
  };
  let current: AlembicStep = { ops: [], startLine: 1, endLine: 1 };
  const emit = (...ops: Op[]) => current.ops.push(...ops);
  const block = (message: string, tables: Name[] = []) => emit({ op: "blocker", message, tables });

  /** Does this block (or a local function it calls) use `op`? */
  const touches = (stmts: PyStmt[], seen = new Set<string>()): boolean => stmts.some((s) =>
    s.toks.some((t, i) => (t.k === "name" && t.v === "op" && s.toks[i + 1]?.v === ".") || (t.k === "name" && funcs.has(t.v) && s.toks[i + 1]?.v === "(" && !seen.has(t.v) && (seen.add(t.v), touches(funcs.get(t.v)!.body, seen)))) || touches(s.body, seen));

  /** Returns true when the block ends early (`return`), and the guard that early return leaves for what follows. */
  const run = (stmts: PyStmt[], ctx: Ctx): boolean => {
    let guard = ctx.guard;
    let lastIf = null as { taken: boolean | null } | null;
    for (const s of stmts) {
      const c: Ctx = { ...ctx, guard };
      const head = s.toks[0].v;
      if (head !== "elif" && head !== "else") lastIf = null;
      if (head === "return") return true;
      if (head === "def" || head === "class" || head === "pass" || head === "import" || head === "from") continue;
      if (head === "if" || head === "elif") {
        const test = readExpr(s.toks.slice(1));
        const dialect = dialectTest(test);
        if (dialect) {
          const taken: boolean = !lastIf?.taken && dialect.matches;
          if (taken && run(s.body, c)) return true;
          lastIf = { taken: taken || !!lastIf?.taken };
          continue;
        }
        const kind = existenceTest(test);
        if (kind && head === "if") {
          // `if exists: return` leaves the rest as "create if missing"; `if missing: …` / `if exists: …` wrap one change.
          if (s.body.some((b) => b.toks[0].v === "return") && !touches(s.body)) { guard = kind === "present" ? "create" : "drop"; continue; }
          if (touches(s.body)) out.guarded++;
          run(s.body, { ...c, guard: kind === "missing" ? "create" : "drop" });
          lastIf = { taken: null };
          continue;
        }
        if (touches(s.body)) { current = step(s); block(tr("cambio condicional que depende de datos o del entorno: no se sabe si se aplica"), tablesIn(s.body, c.env)); }
        lastIf = { taken: null };
        continue;
      }
      if (head === "else") { if (lastIf?.taken !== true && touches(s.body)) { if (lastIf?.taken === false) { if (run(s.body, c)) return true; } else { current = step(s); block(tr("cambio condicional que depende de datos o del entorno: no se sabe si se aplica"), tablesIn(s.body, c.env)); } } continue; }
      if (head === "for") { loop(s, c); continue; }
      if (head === "while") { if (touches(s.body)) { current = step(s); block(tr("cambios dentro de un bucle que no se puede recorrer sin ejecutar el código"), tablesIn(s.body, c.env)); } continue; }
      if (head === "with") { withBlock(s, c); continue; }
      if (head === "try" || head === "finally") { if (run(s.body, c)) return true; continue; }
      if (head === "except") continue;

      const as = assignment(s.toks);
      const value = as ? as.value : readExpr(s.toks);
      current = step(s);
      visit(value, c);
      if (as) c.env.set(as.name, resolve(value, c.env));
    }
    return false;
  };

  function step(s: PyStmt): AlembicStep {
    const next = { ops: [] as Op[], startLine: s.line, endLine: s.endLine };
    out.steps.push(next);
    return next;
  }

  function loop(s: PyStmt, ctx: Ctx) {
    const at = s.toks.findIndex((t) => t.v === "in");
    const targets = s.toks.slice(1, at).filter((t) => t.k === "name").map((t) => t.v);
    const over = resolve(readExpr(s.toks.slice(at + 1)), ctx.env);
    if (over.t === "list" && over.items.length <= MAX_LOOP) {
      for (const item of over.items) {
        const env = new Map(ctx.env);
        const value = resolve(item, ctx.env);
        if (targets.length === 1) env.set(targets[0], value);
        else if (value.t === "list") targets.forEach((name, i) => value.items[i] && env.set(name, value.items[i]));
        run(s.body, { ...ctx, env });
      }
    } else if (s.body.length && touches(s.body)) {
      current = step(s);
      block(tr("cambios dentro de un bucle que no se puede recorrer sin ejecutar el código"), tablesIn(s.body, ctx.env));
    }
  }

  function withBlock(s: PyStmt, ctx: Ctx) {
    const asAt = s.toks.findIndex((t) => t.v === "as");
    const value = readExpr(s.toks.slice(1, asAt < 0 ? undefined : asAt));
    let inner = ctx;
    if (value.t === "call" && dotted(value.fn) === "op.batch_alter_table") {
      const table = str(value.args[0] ?? value.kwargs.table_name, ctx.env);
      if (table === null) { current = step(s); block(tr("tabla que no se puede determinar sin ejecutar el código")); return; }
      inner = { ...ctx, batch: { name: s.toks[asAt + 1]?.v ?? "batch_op", table: nm(table, str(value.kwargs.schema, ctx.env)) } };
    }
    run(s.body, inner);
  }

  /** Looks for calls that change the schema anywhere in an expression. */
  function visit(node: PyNode, ctx: Ctx) {
    if (node.t === "op") { visit(node.left, ctx); visit(node.right, ctx); return; }
    if (node.t === "list") { node.items.forEach((n) => visit(n, ctx)); return; }
    if (node.t === "attr") { visit(node.obj, ctx); return; }
    if (node.t !== "call") return;
    const name = dotted(node.fn);
    if (ctx.batch && name.startsWith(`${ctx.batch.name}.`)) return operation(name.slice(ctx.batch.name.length + 1), node, ctx);
    if (name.startsWith("op.")) return operation(name.slice(3), node, ctx);
    if (node.fn.t === "attr" && node.fn.name === "execute") return execute(node.args[0], ctx);
    const local = node.fn.t === "name" ? funcs.get(node.fn.id) : undefined;
    if (local && touches(local.body)) {
      if (ctx.depth >= MAX_DEPTH) return block(tr("función auxiliar demasiado anidada: {name}", { name }));
      const env = new Map(env0);
      local.params.forEach((p, i) => { const arg = node.kwargs[p] ?? node.args[i]; if (arg) env.set(p, resolve(arg, ctx.env)); });
      const step0 = current;
      run(local.body, { env, guard: ctx.guard, batch: null, depth: ctx.depth + 1 });
      current = step0;
      return;
    }
    if (node.fn.t === "name" && imported.has(node.fn.id)) return block(tr("llama a {name}, definida en otro archivo: no se sabe qué cambia", { name }));
    visit(node.fn, ctx);
    node.args.forEach((n) => visit(n, ctx));
  }
  const env0 = env;

  /** SQL passed to execute(): a literal (possibly through sa.text) is read with the SQL reader. */
  function execute(arg: PyNode | undefined, ctx: Ctx) {
    const sql = arg ? sqlText(resolve(arg, ctx.env), ctx.env) : null;
    if (sql === null) return block(tr("SQL armado en tiempo de ejecución: no se puede leer"));
    if (DATA_SQL.test(sql.text)) return emit({ op: "data", what: "execute" });
    if (sql.dynamic) return block(tr("SQL armado en tiempo de ejecución: no se puede leer"));
    for (const s of splitStatements(tokenize(sql.text))) emit(...parseStatement(s));
  }

  function operation(kind: string, call: Extract<PyNode, { t: "call" }>, ctx: Ctx) {
    const { args, kwargs } = call;
    const batch = ctx.batch;
    const s = (n: PyNode | undefined) => str(n, ctx.env);
    /** Positional argument, or the keyword one. In batch mode the table is not among the arguments. */
    const arg = (i: number, key: string) => kwargs[key] ?? args[i];
    const schema = s(kwargs.schema);
    const table = (i: number, key = "table_name"): Name | null => {
      if (batch) return batch.table;
      const v = s(arg(i, key));
      return v === null ? null : nm(v, schema);
    };
    const unreadable = (t: Name | null = null) => block(tr("op.{kind} con argumentos que no se pueden determinar sin ejecutar el código", { kind }), t ? [t] : []);
    const cols = (n: PyNode | undefined): string[] | null => {
      const v = n ? resolve(n, ctx.env) : null;
      if (!v || v.t !== "list") return null;
      const names = v.items.map(s);
      return names.every((x) => x !== null) ? (names as string[]) : null;
    };
    const first = batch ? 0 : 1; // position of the first argument after the table
    const creating = ctx.guard === "create";
    const dropping = ctx.guard === "drop";

    switch (kind) {
      case "create_table": {
        const t = table(0);
        if (!t) return unreadable();
        const parts = tableParts(t, args.slice(1), ctx.env);
        return emit({ op: "createTable", table: t, ifNotExists: creating || kwargs.if_not_exists !== undefined, ...parts });
      }
      case "drop_table": { const t = table(0); return t ? emit({ op: "dropTable", tables: [t], ifExists: dropping, cascade: false }) : unreadable(); }
      case "rename_table": { const from = table(0, "old_table_name"); const to = s(arg(1, "new_table_name")); return from && to !== null ? emit({ op: "renameTable", from, to }) : unreadable(from); }
      case "add_column": {
        const t = table(0);
        const node = arg(first, "column");
        const col = t && node ? column(t, resolve(node, ctx.env), ctx.env) : null;
        if (!t || !col) return unreadable(t);
        return emit({ op: "addColumn", table: t, col: col.col, ifNotExists: creating, ifTableExists: false }, ...col.after);
      }
      case "drop_column": { const t = table(0); const name = s(arg(first, "column_name")); return t && name !== null ? emit({ op: "dropColumn", table: t, column: name, ifExists: dropping, cascade: false }) : unreadable(t); }
      case "alter_column": {
        const t = table(0);
        const name = s(arg(first, "column_name"));
        if (!t || name === null) return unreadable(t);
        const change: Extract<Op, { op: "alterColumn" }> = { op: "alterColumn", table: t, column: name };
        if (kwargs.type_) change.type = typeName(resolve(kwargs.type_, ctx.env), ctx.env);
        const nullable = bool(kwargs.nullable);
        if (nullable !== null) change.nullable = nullable ? "yes" : "no";
        const def = kwargs.server_default;
        if (def && !(def.t === "const" && def.v === "False")) change.default = defaultOf(def, ctx.env);
        if (change.type !== undefined || change.nullable || change.default) emit(change);
        const renamed = s(kwargs.new_column_name);
        if (renamed !== null) emit({ op: "renameColumn", table: t, from: name, to: renamed });
        return;
      }
      case "create_index": {
        const name = s(arg(0, "index_name"));
        const t = table(1);
        const list = resolve(arg(batch ? 1 : 2, "columns") ?? { t: "unknown" }, ctx.env);
        if (!t || list.t !== "list") return unreadable(t);
        const parts = list.items.map((n) => { const c = s(n); if (c !== null) return { col: c }; const sql = sqlText(resolve(n, ctx.env), ctx.env); return { expr: sql ? sql.text : "?" }; });
        const where = kwargs.postgresql_where ? sqlText(resolve(kwargs.postgresql_where, ctx.env), ctx.env)?.text : undefined;
        return emit({ op: "createIndex", idx: { name: name === null ? null : nm(name), table: t, parts, unique: bool(kwargs.unique) === true, where, method: s(kwargs.postgresql_using) ?? undefined, include: [], ifNotExists: creating } });
      }
      case "drop_index": {
        const name = s(arg(0, "index_name"));
        const t = batch ? batch.table : (arg(1, "table_name") ? table(1) : null);
        return name !== null ? emit({ op: "dropIndex", names: [nm(name)], table: t, ifExists: dropping }) : unreadable(t);
      }
      case "create_unique_constraint":
      case "create_primary_key":
      case "create_check_constraint": {
        const name = s(arg(0, "constraint_name"));
        const t = table(1);
        const what = arg(batch ? 1 : 2, kind === "create_check_constraint" ? "condition" : "columns");
        if (!t || !what) return unreadable(t);
        if (kind === "create_check_constraint") return emit({ op: "addConstraint", table: t, con: { kind: "check", name, columns: [], expr: sqlText(resolve(what, ctx.env), ctx.env)?.text ?? "?", line: call.line } });
        const list = cols(what);
        return list ? emit({ op: "addConstraint", table: t, con: { kind: kind === "create_primary_key" ? "pk" : "unique", name, columns: list, line: call.line } }) : unreadable(t);
      }
      case "create_foreign_key": {
        const name = s(arg(0, "constraint_name"));
        const source = batch ? batch.table : table(1, "source_table");
        const referent = s(arg(batch ? 1 : 2, "referent_table"));
        const local = cols(arg(batch ? 2 : 3, "local_cols"));
        const remote = cols(arg(batch ? 3 : 4, "remote_cols"));
        if (!source || referent === null || !local || !remote) return unreadable(source);
        const fk: FkDef = { name, columns: local, refTable: nm(referent, s(kwargs.referent_schema)), refColumns: remote, onDelete: s(kwargs.ondelete)?.toUpperCase(), onUpdate: s(kwargs.onupdate)?.toUpperCase(), line: call.line };
        return emit({ op: "addConstraint", table: source, con: { kind: "fk", name, columns: local, fk, line: call.line } });
      }
      case "drop_constraint": {
        const name = s(arg(0, "constraint_name"));
        const t = table(1);
        return t && name !== null ? emit({ op: "dropConstraint", table: t, name, ifExists: dropping, cascade: false }) : unreadable(t);
      }
      case "execute": return execute(arg(0, "sqltext"), ctx);
      case "bulk_insert": return emit({ op: "data", what: "bulk_insert" });
      case "get_bind": case "get_context": case "f": case "batch_alter_table": case "inline_literal": return;
      default: return block(tr("op.{kind} no está soportado", { kind }));
    }
  }

  /** Columns, constraints and indexes written inside create_table(). */
  function tableParts(table: Name, nodes: PyNode[], env: Env): { cols: ColDef[]; cons: ConDef[]; indexes: IdxDef[]; unknownBody?: string } {
    const colsOut: ColDef[] = [];
    const cons: ConDef[] = [];
    const indexes: IdxDef[] = [];
    let unknownBody: string | undefined;
    for (const raw of nodes) {
      const node = resolve(raw, env);
      const kind = node.t === "call" ? dotted(node.fn).split(".").pop() : "";
      if (node.t !== "call") { unknownBody = tr("parte de la tabla se arma en tiempo de ejecución: puede tener más columnas"); continue; }
      const s = (n: PyNode | undefined) => str(n, env);
      const list = (n: PyNode | undefined) => (n && n.t === "list" ? n.items.map(s).filter((x): x is string => x !== null) : []);
      const conName = s(node.kwargs.name);
      if (kind === "Column") {
        const col = column(table, node, env);
        if (!col) { unknownBody = tr("una columna se arma en tiempo de ejecución"); continue; }
        colsOut.push(col.col);
        for (const o of col.after) if (o.op === "createIndex") indexes.push(o.idx);
      } else if (kind === "PrimaryKeyConstraint") cons.push({ kind: "pk", name: conName, columns: node.args.map(s).filter((x): x is string => x !== null), line: node.line });
      else if (kind === "UniqueConstraint") cons.push({ kind: "unique", name: conName, columns: node.args.map(s).filter((x): x is string => x !== null), line: node.line });
      else if (kind === "CheckConstraint") cons.push({ kind: "check", name: conName, columns: [], expr: node.args[0] ? sqlText(node.args[0], env)?.text ?? "?" : "?", line: node.line });
      else if (kind === "ForeignKeyConstraint") {
        const columns = list(node.args[0]);
        const targets = list(node.args[1]).map(splitTarget);
        if (!targets.length) { unknownBody = tr("una clave foránea se arma en tiempo de ejecución"); continue; }
        const fk: FkDef = { name: conName, columns, refTable: targets[0].table, refColumns: targets.map((x) => x.column), onDelete: s(node.kwargs.ondelete)?.toUpperCase(), onUpdate: s(node.kwargs.onupdate)?.toUpperCase(), line: node.line };
        cons.push({ kind: "fk", name: conName, columns, fk, line: node.line });
      } else if (kind === "Index") {
        const name = s(node.args[0]);
        indexes.push({ name: name === null ? null : nm(name), table, parts: node.args.slice(1).map((n) => ({ col: s(n) ?? "?" })), unique: bool(node.kwargs.unique) === true, include: [], ifNotExists: false });
      } else unknownBody = tr("parte de la tabla se arma en tiempo de ejecución: puede tener más columnas");
    }
    return { cols: colsOut, cons, indexes, ...(unknownBody ? { unknownBody } : {}) };
  }

  function column(table: Name, node: PyNode, env: Env): { col: ColDef; after: Op[] } | null {
    if (node.t !== "call" || !dotted(node.fn).endsWith("Column")) return null;
    const name = str(node.args[0], env);
    if (name === null) return null;
    const rest = node.args.slice(1).map((n) => resolve(n, env));
    let fk: FkDef | null = null;
    let identity: string | null = null;
    let type: string | null = null;
    const checks: string[] = [];
    for (const a of rest) {
      const kind = a.t === "call" ? dotted(a.fn).split(".").pop() : "";
      if (a.t === "call" && kind === "ForeignKey") {
        const target = str(a.args[0] ?? a.kwargs.column, env);
        if (target !== null) {
          const to = splitTarget(target);
          fk = { name: str(a.kwargs.name, env), columns: [name], refTable: to.table, refColumns: [to.column], onDelete: str(a.kwargs.ondelete, env)?.toUpperCase(), onUpdate: str(a.kwargs.onupdate, env)?.toUpperCase(), line: a.line };
        }
      } else if (kind === "Identity") identity = "identity";
      else if (a.t === "call" && kind === "CheckConstraint") checks.push(a.args[0] ? sqlText(a.args[0], env)?.text ?? "?" : "?");
      else type ??= typeName(a, env);
    }
    if (!type && node.kwargs.type_) type = typeName(resolve(node.kwargs.type_, env), env);
    const pk = bool(node.kwargs.primary_key) === true;
    const unique = bool(node.kwargs.unique) === true;
    const indexed = bool(node.kwargs.index) === true;
    const def = node.kwargs.server_default;
    const col: ColDef = {
      name, nameQuoted: true, type, nullable: pk || bool(node.kwargs.nullable) === false ? "no" : "yes",
      default: def ? defaultOf(def, env) : { kind: "none" }, identity, comment: str(node.kwargs.comment, env),
      inlinePk: pk, inlineUnique: unique && !indexed, inlineFk: fk, inlineChecks: checks, line: node.line,
    };
    const after: Op[] = indexed ? [{ op: "createIndex", idx: { name: nm(`ix_${table.name}_${name}`), table, parts: [{ col: name }], unique, include: [], ifNotExists: false } }] : [];
    return { col, after };
  }

  /** Names of the tables a block that cannot be interpreted writes literally, so only those become uncertain. */
  function tablesIn(stmts: PyStmt[], env: Env): Name[] {
    const found = new Set<string>();
    const walk = (list: PyStmt[]) => {
      for (const s of list) {
        for (let i = 0; i + 3 < s.toks.length; i++) {
          if (s.toks[i].v !== "op" || s.toks[i + 1].v !== ".") continue;
          const kind = s.toks[i + 2].v;
          const at = /^(create|drop)_(index|constraint|unique_constraint|check_constraint|foreign_key|primary_key)$/.test(kind) ? 1 : 0;
          const call = readExpr(s.toks.slice(i));
          if (call.t === "call") { const v = str(call.kwargs.table_name ?? call.args[at], env); if (v !== null) found.add(v); }
        }
        walk(s.body);
      }
    };
    walk(stmts);
    return [...found].map((n) => nm(n));
  }

  run(upgrade.body, { env: new Map(env), guard: null, batch: null, depth: 0 });
  out.steps = out.steps.filter((s) => s.ops.length);
  return out;
}

function paramNames(toks: PyTok[]): string[] {
  const out: string[] = [];
  let depth = 0;
  for (let i = 0; i < toks.length; i++) {
    const v = toks[i].v;
    if (toks[i].k === "punct" && "([{".includes(v)) depth++;
    else if (toks[i].k === "punct" && ")]}".includes(v)) depth--;
    else if (depth === 1 && toks[i].k === "name" && ["(", ",", "*"].includes(toks[i - 1]?.v ?? "")) out.push(v);
  }
  return out;
}

/** `name = value` or `name: annotation = value`. */
function assignment(toks: PyTok[]): { name: string; value: PyNode } | null {
  if (toks[0]?.k !== "name" || !["=", ":"].includes(toks[1]?.v ?? "")) return null;
  let depth = 0;
  for (let i = 1; i < toks.length; i++) {
    const t = toks[i];
    if (t.k !== "punct") continue;
    if ("([{".includes(t.v)) depth++;
    else if (")]}".includes(t.v)) depth--;
    else if (depth === 0 && t.v === "=") return { name: toks[0].v, value: readExpr(toks.slice(i + 1)) };
  }
  return null;
}

/** Replaces known names, fills f-strings and joins literal concatenations. */
function resolve(node: PyNode, env: Env, depth = 0): PyNode {
  if (depth > 8) return node;
  if (node.t === "name") { const v = env.get(node.id); return v && !(v.t === "name" && v.id === node.id) ? resolve(v, env, depth + 1) : node; }
  if (node.t === "str" && node.f) {
    let complete = true;
    const v = node.v.replace(/\{([^{}]*)\}|\{\{|\}\}/g, (m, name: string | undefined) => {
      if (name === undefined) return m[0];
      const found = env.get(name.trim());
      const r = found ? resolve(found, env, depth + 1) : null;
      if (r?.t === "str" && !r.f) return r.v;
      complete = false;
      return m;
    });
    return { t: "str", v, ...(complete ? {} : { f: true }) };
  }
  if (node.t === "op" && node.op === "+") {
    const l = resolve(node.left, env, depth + 1);
    const r = resolve(node.right, env, depth + 1);
    if (l.t === "str" && r.t === "str") return { t: "str", v: l.v + r.v, ...(l.f || r.f ? { f: true } : {}) };
  }
  return node;
}

function str(node: PyNode | undefined, env: Env): string | null {
  if (!node) return null;
  const v = resolve(node, env);
  if (v.t === "str") return v.f ? null : v.v;
  return v.t === "call" && dotted(v.fn) === "op.f" ? str(v.args[0], env) : null;
}

const bool = (n: PyNode | undefined): boolean | null => (n?.t === "const" && n.v !== "None" ? n.v === "True" : null);

/** The SQL in a literal, `sa.text(...)`, `text(...).bindparams(...)`. `dynamic` = some part is computed at run time. */
function sqlText(node: PyNode, env: Env): { text: string; dynamic: boolean } | null {
  const v = resolve(node, env);
  if (v.t === "str") return { text: v.v, dynamic: !!v.f };
  if (v.t !== "call") return null;
  if (v.fn.t === "attr" && v.fn.name === "bindparams") return sqlText(v.fn.obj, env);
  return /(^|\.)text$/.test(dotted(v.fn)) && v.args[0] ? sqlText(v.args[0], env) : null;
}

const SQL_TYPES: Record<string, string> = { String: "VARCHAR", Unicode: "VARCHAR", Integer: "INTEGER", BigInteger: "BIGINT", SmallInteger: "SMALLINT", DateTime: "TIMESTAMP", LargeBinary: "BYTEA", Numeric: "NUMERIC", Float: "FLOAT", CHAR: "CHAR" };

function typeName(node: PyNode, env: Env): string {
  const call = node.t === "call" ? node : null;
  const base = dotted(call ? call.fn : node).split(".").pop();
  if (!base) return "?";
  if (base === "ARRAY" && call?.args[0]) return `${typeName(resolve(call.args[0], env), env)}[]`;
  if ((base === "Enum" || base === "ENUM") && call) return str(call.kwargs.name, env) ?? "ENUM";
  if (base === "DateTime" && call && bool(call.kwargs.timezone)) return "TIMESTAMPTZ";
  const name = SQL_TYPES[base] ?? base.toUpperCase();
  const size = (call?.args ?? []).map((a) => resolve(a, env)).filter((a): a is Extract<PyNode, { t: "num" }> => a.t === "num").map((a) => a.v);
  return size.length ? `${name}(${size.join(",")})` : name;
}

function defaultOf(node: PyNode, env: Env): { kind: "none" | "expr"; expr?: string } {
  const v = resolve(node, env);
  if (v.t === "const") return v.v === "None" ? { kind: "none" } : { kind: "expr", expr: v.v.toLowerCase() };
  if (v.t === "str") return { kind: "expr", expr: `'${v.v.replace(/'/g, "''")}'` };
  const sql = sqlText(v, env);
  if (sql) return { kind: "expr", expr: sql.text };
  if (v.t === "call") {
    const name = dotted(v.fn);
    const fn = /(?:^|\.)func\.(\w+)$/.exec(name)?.[1];
    if (fn) return { kind: "expr", expr: `${fn}()` };
    if (/(^|\.)true$/.test(name)) return { kind: "expr", expr: "true" };
    if (/(^|\.)false$/.test(name)) return { kind: "expr", expr: "false" };
    if (/(^|\.)null$/.test(name)) return { kind: "expr", expr: "NULL" };
  }
  return { kind: "expr", expr: "?" };
}

/** "schema.table.column" or "table.column". */
function splitTarget(target: string): { table: Name; column: string } {
  const p = target.split(".");
  const column = p.length > 1 ? p.pop()! : "id";
  const table = p.pop()!;
  return { table: nm(table, p.pop() ?? null), column };
}

/** `x.dialect.name == "postgresql"`: PostgreSQL branches are followed, the others are not. */
function dialectTest(n: PyNode): { matches: boolean } | null {
  if (n.t !== "op" || (n.op !== "==" && n.op !== "!=") || !dotted(n.left).endsWith("dialect.name") || n.right.t !== "str") return null;
  return { matches: (n.right.v === "postgresql") === (n.op === "==") };
}

/** "Is it already there?" checks, the usual way to make a migration repeatable. */
function existenceTest(n: PyNode): "present" | "missing" | null {
  if (n.t === "op" && n.op === "not") { const inner = existenceTest(n.right); return inner ? (inner === "present" ? "missing" : "present") : null; }
  if (n.t === "op" && (n.op === "in" || n.op === "not in")) return n.right.t === "num" ? null : n.op === "in" ? "present" : "missing";
  if (n.t === "call") return /(has|exist)/i.test(dotted(n.fn).split(".").pop() ?? "") ? "present" : null;
  return null;
}
