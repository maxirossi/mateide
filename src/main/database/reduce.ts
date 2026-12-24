import { createHash } from "node:crypto";
import type { DbChain, DbColumn, DbConstraint, DbHistory, DbIndex, DbRef, DbTable } from "../../shared";
import type { ColDef, ConDef, IdxDef, Name, Op } from "./sqlDdl";
import { t as tr } from "../../i18n/index.ts";

// Step "reduce state": applies structural operations (forward direction only) to an in-memory model of the schema.
// It transforms metadata; nothing is executed. When an operation cannot be understood it is never skipped quietly: the
// affected tables are marked uncertain and, when the reach is unknown, the whole chain becomes partial.

const sha = (s: string) => createHash("sha1").update(s).digest("hex").slice(0, 10);
const foldsToLower = (d: string) => d === "postgresql" || d === "unknown";

export class Reducer {
  tables = new Map<string, DbTable>();
  dropped: DbChain["dropped"] = [];
  history: DbHistory[] = [];
  objects: DbChain["unsupportedObjects"] = [];
  blockers: DbChain["blockers"] = [];
  warnings: string[] = [];
  conflicts: string[] = [];
  data = 0;
  baselineUnknown = false;
  unknownReach: DbRef | null = null;

  constructor(public chainId: string, public dialect: string, public source: DbChain["source"]) {}

  // ---- identity ----
  canon(v: string, quoted: boolean) { return quoted && foldsToLower(this.dialect) ? v : v.toLowerCase(); }
  private key(n: Name) {
    const sch = n.schema === null ? (this.dialect === "postgresql" ? "public" : "") : this.canon(n.schema, n.schemaQuoted);
    return `${sch === "public" && this.dialect === "postgresql" ? "public" : sch}.${this.canon(n.name, n.quoted)}`;
  }
  private find(n: Name): DbTable | undefined { return this.tables.get(this.key(n)); }
  private reKey(t: DbTable, oldKey: string) { this.tables.delete(oldKey); this.tables.set(this.key({ schema: t.schema, name: t.name, quoted: true, schemaQuoted: true }), t); }
  private same(a: string, b: string) { return a === b || a.toLowerCase() === b.toLowerCase(); }

  /** Which table owns each object id, so the history of dropped columns/constraints still shows up under their table. */
  owner = new Map<string, string>();
  private hist(objectId: string, kind: DbHistory["kind"], op: DbHistory["op"], description: string, ref: DbRef, uncertain?: boolean, tableId?: string) {
    if (tableId) this.owner.set(objectId, tableId);
    this.history.push({ objectId, kind, op, description, ref, ...(uncertain ? { uncertain } : {}) });
  }
  private uncertain(t: DbTable, reason: string) { if (!t.uncertain.includes(reason)) t.uncertain.push(reason); }
  private at(ref: DbRef, line?: number): DbRef { return line ? { ...ref, startLine: line, endLine: line } : ref; }

  private mkCol(def: ColDef, t: DbTable, ref: DbRef): DbColumn {
    const id = `col_${sha(`${t.id}|${def.name}|${ref.file}|${def.line}`)}`;
    this.owner.set(id, t.id);
    return {
      id, name: def.name, type: def.type, nullable: def.nullable, default: def.default.kind === "none" ? { kind: "none" } : { kind: "expr", expr: def.default.expr },
      identity: def.identity, comment: def.comment, createdBy: this.at(ref, def.line), modifiedBy: null, uncertain: [],
    };
  }
  private colByName(t: DbTable, name: string) { return t.columns.find((c) => this.same(c.name, name)); }
  private colIds(t: DbTable, names: string[], ref: DbRef, what: string): { ids: string[]; missing: string[] } {
    const ids: string[] = []; const missing: string[] = [];
    for (const n of names) { const c = this.colByName(t, n); if (c) ids.push(c.id); else missing.push(n); }
    if (missing.length) {
      if (t.knownCreation && t.uncertain.length === 0) this.conflicts.push(tr("{what}: {name}({v}) usa columnas que no existen en el estado reconstruido ({file}:{startLine}).", { what, name: t.name, v: missing.join(", "), file: ref.file, startLine: ref.startLine }));
      this.uncertain(t, tr("{what} usa columnas no encontradas ({v}) en {file}:{startLine}", { what, v: missing.join(", "), file: ref.file, startLine: ref.startLine }));
    }
    return { ids, missing };
  }

  private newTable(n: Name, ref: DbRef, known: boolean): DbTable {
    const t: DbTable = { id: `tbl_${sha(`${this.chainId}|${ref.file}|${ref.startLine}|${this.canon(n.name, n.quoted)}|${this.history.length}`)}`, chainId: this.chainId, schema: n.schema, name: n.name, columns: [], constraints: [], indexes: [], createdBy: known ? ref : null, knownCreation: known, uncertain: [], history: [] };
    this.tables.set(this.key(n), t);
    this.owner.set(t.id, t.id);
    return t;
  }
  /** Table that the history touches; when it was never created in the interpreted sources it becomes a placeholder (unknown baseline). */
  private ensure(n: Name, ref: DbRef): DbTable {
    const cur = this.find(n);
    if (cur) return cur;
    const t = this.newTable(n, ref, false);
    this.baselineUnknown = true;
    t.uncertain.push(tr("La creación de «{name}» no está en las fuentes interpretadas (baseline desconocido); solo se conocen las operaciones posteriores.", { name: n.name }));
    this.hist(t.id, "table", "alter", tr("Primera aparición de {name} sin su creación", { name: n.name }), ref, true);
    return t;
  }

  private addCon(t: DbTable, kind: DbConstraint["kind"], name: string | null, cols: string[], ref: DbRef, extra: Partial<DbConstraint> = {}) {
    const { ids } = this.colIds(t, cols, ref, kind.toUpperCase());
    if (kind === "pk") { for (const id of ids) { const c = t.columns.find((x) => x.id === id)!; c.nullable = "no"; } t.constraints = t.constraints.filter((c) => c.kind !== "pk"); }
    const con: DbConstraint = { id: `con_${sha(`${t.id}|${kind}|${name ?? ""}|${cols.join(",")}|${ref.file}|${ref.startLine}`)}`, kind, name, columns: ids, createdBy: ref, uncertain: [], ...extra };
    t.constraints.push(con);
    this.owner.set(con.id, t.id);
    this.hist(con.id, "constraint", "create", `${kind.toUpperCase()}${name ? ` ${name}` : ""} (${cols.join(", ") || extra.expr || ""})`, ref);
    return con;
  }
  private fkFrom(t: DbTable, fk: NonNullable<ConDef["fk"]>, ref: DbRef) {
    const target = this.find(fk.refTable) ?? (this.same(fk.refTable.name, t.name) && !fk.refTable.schema ? t : undefined);
    const { ids } = this.colIds(t, fk.columns, ref, "FOREIGN KEY");
    let refIds: string[] = [];
    const unc: string[] = [];
    if (target) {
      const r = fk.refColumns.map((n) => this.colByName(target, n));
      if (fk.refColumns.length && r.every(Boolean)) refIds = r.map((c) => c!.id);
      else if (fk.refColumns.length) unc.push(tr("columnas destino no encontradas en la tabla referenciada"));
    } else unc.push(tr("la tabla destino «{name}» no está en las fuentes interpretadas", { name: fk.refTable.name }));
    const con: DbConstraint = {
      id: `con_${sha(`${t.id}|fk|${fk.name ?? ""}|${fk.columns.join(",")}|${fk.refTable.name}|${ref.file}|${ref.startLine}`)}`, kind: "fk", name: fk.name, columns: ids,
      ref: { tableId: target?.id ?? null, schema: fk.refTable.schema, table: fk.refTable.name, columns: refIds, columnNames: fk.refColumns }, onDelete: fk.onDelete, onUpdate: fk.onUpdate, createdBy: ref, uncertain: unc,
    };
    t.constraints.push(con);
    this.owner.set(con.id, t.id);
    this.hist(con.id, "constraint", "create", `FOREIGN KEY${fk.name ? ` ${fk.name}` : ""} (${fk.columns.join(", ")}) → ${fk.refTable.name}(${fk.refColumns.join(", ")})`, ref, unc.length > 0);
  }
  private addIndex(d: IdxDef, ref: DbRef) {
    const t = this.find(d.table) ?? this.ensure(d.table, ref);
    if (d.name && t.indexes.some((i) => i.name && this.same(i.name, d.name!.name))) { if (d.ifNotExists) return; this.conflicts.push(tr("Índice duplicado {name} en {name2} ({file}:{startLine}).", { name: d.name.name, name2: t.name, file: ref.file, startLine: ref.startLine })); this.uncertain(t, tr("índice {name} definido dos veces", { name: d.name.name })); return; }
    const parts: DbIndex["parts"] = [];
    const unc: string[] = [];
    for (const p of d.parts) {
      if (p.col) { const c = this.colByName(t, p.col); if (c) parts.push({ columnId: c.id }); else { parts.push({ expr: p.col }); unc.push(tr("columna {col} no encontrada", { col: p.col })); if (t.knownCreation) this.uncertain(t, tr("índice {v} usa la columna {col}, que no está en el estado reconstruido", { v: d.name?.name ?? "", col: p.col })); } } else parts.push({ expr: p.expr });
    }
    const idx: DbIndex = { id: `idx_${sha(`${t.id}|${d.name?.name ?? ""}|${ref.file}|${ref.startLine}`)}`, name: d.name?.name ?? null, parts, unique: d.unique, where: d.where, method: d.method, include: d.include, createdBy: ref, uncertain: unc };
    t.indexes.push(idx);
    this.owner.set(idx.id, t.id);
    this.hist(idx.id, "index", "create", tr("{v} {v2} en {name}{v3}", { v: d.unique ? tr("ÍNDICE ÚNICO") : tr("ÍNDICE"), v2: idx.name ?? "", name: t.name, v3: d.where ? tr(" (parcial)") : "" }), ref);
  }

  /** Marks the effect of an unsupported/dynamic change. */
  private block(message: string, tables: Name[], ref: DbRef) {
    this.blockers.push({ ref, message });
    const hit = tables.map((n) => this.find(n)).filter((t): t is DbTable => !!t);
    for (const t of hit) this.uncertain(t, `${message} (${ref.file}:${ref.startLine})`);
    if (tables.length === 0) this.unknownReach ??= ref;
    else if (hit.length === 0) this.unknownReach ??= ref; // names found nowhere: the reach is not known either
    this.hist(`chain:${this.chainId}`, "table", "alter", message, ref, true);
  }

  apply(ops: Op[], ref: DbRef) {
    for (const o of ops) this.one(o, ref);
  }

  private one(o: Op, ref: DbRef) {
    switch (o.op) {
      case "ignored": return;
      case "data": this.data++; return;
      case "object": this.objects.push({ kind: o.kind, name: o.name, ref }); return;
      case "blocker": this.block(o.message, o.tables, ref); return;
      case "createTable": {
        const exist = this.find(o.table);
        if (exist && exist.knownCreation) {
          if (o.ifNotExists) return;
          this.conflicts.push(`CREATE TABLE ${o.table.name} sobre una tabla que ya existía en el estado reconstruido (${ref.file}:${ref.startLine}).`);
          this.uncertain(exist, tr("creada dos veces ({file}:{startLine})", { file: ref.file, startLine: ref.startLine }));
          return;
        }
        if (exist) this.tables.delete(this.key(o.table)); // a placeholder: now its creation is known
        const t = this.newTable(o.table, ref, true);
        if (exist) t.history = [];
        this.hist(t.id, "table", "create", `CREATE TABLE ${o.table.name}`, ref);
        if (o.unknownBody) { this.uncertain(t, o.unknownBody); }
        for (const cd of o.cols) {
          const col = this.mkCol(cd, t, ref);
          t.columns.push(col);
          this.hist(col.id, "column", "create", tr("Columna {name} {v}", { name: col.name, v: col.type ?? "" }).trim(), col.createdBy!);
        }
        for (const cd of o.cols) {
          if (cd.inlinePk) this.addCon(t, "pk", null, [cd.name], this.at(ref, cd.line));
          if (cd.inlineUnique) this.addCon(t, "unique", null, [cd.name], this.at(ref, cd.line));
          if (cd.inlineFk) this.fkFrom(t, cd.inlineFk, this.at(ref, cd.line));
          for (const e of cd.inlineChecks) this.addCon(t, "check", null, [cd.name], this.at(ref, cd.line), { expr: e });
        }
        for (const cn of o.cons) this.con(t, cn, ref);
        for (const ix of o.indexes) this.addIndex({ ...ix, table: o.table }, ref);
        return;
      }
      case "dropTable": {
        for (const n of o.tables) {
          const t = this.find(n);
          if (!t) {
            if (o.ifExists) { if (this.baselineUnknown || this.unknownReach) this.conflicts.push(tr("DROP TABLE IF EXISTS {name}: con historial incompleto no se sabe si existía ({file}:{startLine}).", { name: n.name, file: ref.file, startLine: ref.startLine })); continue; }
            this.baselineUnknown = true;
            this.conflicts.push(tr("DROP TABLE {name}: la tabla no figura en el estado reconstruido (baseline desconocido) ({file}:{startLine}).", { name: n.name, file: ref.file, startLine: ref.startLine }));
            this.dropped.push({ id: `tbl_${sha(`${this.chainId}|${ref.file}|${ref.startLine}|${n.name}`)}`, schema: n.schema, name: n.name, ref });
            continue;
          }
          this.tables.delete(this.key(n));
          this.dropped.push({ id: t.id, schema: t.schema, name: t.name, ref });
          this.hist(t.id, "table", "drop", `DROP TABLE ${t.name}`, ref);
          for (const other of this.tables.values()) {
            const gone = other.constraints.filter((c) => c.kind === "fk" && c.ref?.tableId === t.id);
            if (gone.length) { other.constraints = other.constraints.filter((c) => !gone.includes(c)); for (const g of gone) this.hist(g.id, "constraint", "drop", tr("FK {v} eliminada al borrar {name}", { v: g.name ?? "", name: t.name }), ref); }
          }
        }
        return;
      }
      case "renameTable": {
        const t = this.ensure(o.from, ref);
        const oldKey = this.key(o.from);
        const was = t.name;
        t.name = o.to;
        this.reKey(t, oldKey);
        this.hist(t.id, "table", "rename", `${was} → ${o.to}`, ref);
        return;
      }
      case "addColumn": {
        const t = o.ifTableExists && !this.find(o.table) ? null : this.ensure(o.table, ref);
        if (!t) return;
        const ex = this.colByName(t, o.col.name);
        if (ex) { if (o.ifNotExists) return; this.conflicts.push(tr("ADD COLUMN {name}.{name2}: la columna ya existía ({file}:{startLine}).", { name: t.name, name2: o.col.name, file: ref.file, startLine: ref.startLine })); this.uncertain(t, tr("columna {name} agregada dos veces", { name: o.col.name })); return; }
        const col = this.mkCol(o.col, t, ref);
        t.columns.push(col);
        this.hist(col.id, "column", "create", `ADD COLUMN ${col.name} ${col.type ?? ""}`.trim(), col.createdBy!);
        if (o.col.inlinePk) this.addCon(t, "pk", null, [o.col.name], ref);
        if (o.col.inlineUnique) this.addCon(t, "unique", null, [o.col.name], ref);
        if (o.col.inlineFk) this.fkFrom(t, o.col.inlineFk, ref);
        for (const e of o.col.inlineChecks) this.addCon(t, "check", null, [o.col.name], ref, { expr: e });
        return;
      }
      case "dropColumn": {
        const t = this.ensure(o.table, ref);
        const c = this.colByName(t, o.column);
        if (!c) {
          if (!o.ifExists && t.knownCreation && t.uncertain.length === 0) { this.conflicts.push(tr("DROP COLUMN {name}.{column}: la columna no existía en el estado reconstruido ({file}:{startLine}).", { name: t.name, column: o.column, file: ref.file, startLine: ref.startLine })); this.uncertain(t, tr("se eliminó {column}, que no figuraba", { column: o.column })); }
          this.hist(`col_${sha(`${t.id}|${o.column}|drop`)}`, "column", "drop", tr("DROP COLUMN {column} (no figuraba en las fuentes interpretadas)", { column: o.column }), ref, true, t.id);
          return;
        }
        t.columns = t.columns.filter((x) => x !== c);
        this.hist(c.id, "column", "drop", `DROP COLUMN ${c.name}`, ref);
        for (const k of t.constraints.filter((k) => k.columns.includes(c.id))) { t.constraints = t.constraints.filter((x) => x !== k); this.hist(k.id, "constraint", "drop", tr("{v} {v2} eliminada con la columna {name}", { v: k.kind.toUpperCase(), v2: k.name ?? "", name: c.name }), ref); }
        for (const ix of t.indexes.filter((i) => i.parts.some((p) => p.columnId === c.id))) { t.indexes = t.indexes.filter((x) => x !== ix); this.hist(ix.id, "index", "drop", tr("Índice {v} eliminado con la columna {name}", { v: ix.name ?? "", name: c.name }), ref); }
        for (const other of this.tables.values()) {
          const gone = other.constraints.filter((k) => k.kind === "fk" && k.ref?.tableId === t.id && k.ref.columns.includes(c.id));
          for (const g of gone) { other.constraints = other.constraints.filter((x) => x !== g); this.hist(g.id, "constraint", "drop", tr("FK {v} eliminada al borrar {name}.{name2}", { v: g.name ?? "", name: t.name, name2: c.name }), ref); }
        }
        return;
      }
      case "renameColumn": {
        const t = this.ensure(o.table, ref);
        const c = this.colByName(t, o.from);
        if (!c) { this.uncertain(t, tr("RENAME COLUMN {from} → {to}: la columna no figuraba ({file}:{startLine})", { from: o.from, to: o.to, file: ref.file, startLine: ref.startLine })); const n = this.mkCol({ name: o.to, nameQuoted: false, type: null, nullable: "unknown", default: { kind: "none" }, identity: null, comment: null, inlinePk: false, inlineUnique: false, inlineFk: null, inlineChecks: [], line: ref.startLine }, t, ref); n.uncertain.push(tr("renombrada desde una columna cuya creación no está en las fuentes")); n.type = null; t.columns.push(n); return; }
        c.name = o.to; c.modifiedBy = ref;
        this.hist(c.id, "column", "rename", `${o.from} → ${o.to}`, ref);
        return;
      }
      case "alterColumn": {
        const t = this.ensure(o.table, ref);
        let c = this.colByName(t, o.column);
        if (!c) { c = this.mkCol({ name: o.column, nameQuoted: false, type: null, nullable: "unknown", default: { kind: "none" }, identity: null, comment: null, inlinePk: false, inlineUnique: false, inlineFk: null, inlineChecks: [], line: ref.startLine }, t, ref); c.default = { kind: "unknown" }; c.uncertain.push(tr("su creación no está en las fuentes interpretadas")); c.createdBy = null; t.columns.push(c); if (t.knownCreation) this.uncertain(t, tr("ALTER COLUMN {column}: la columna no figuraba", { column: o.column })); }
        const bits: string[] = [];
        if (o.type !== undefined) { bits.push(tr("tipo {v} → {type}", { v: c.type ?? "?", type: o.type })); c.type = o.type; }
        if (o.nullable) { bits.push(o.nullable === "no" ? "NOT NULL" : tr("admite NULL")); c.nullable = o.nullable; }
        if (o.default) { bits.push(o.default.kind === "none" ? tr("sin default") : `default ${o.default.expr}`); c.default = o.default.kind === "none" ? { kind: "none" } : { kind: "expr", expr: o.default.expr }; }
        if (o.identity !== undefined) { bits.push(tr("sin identidad")); c.identity = o.identity; }
        c.modifiedBy = ref;
        this.hist(c.id, "column", "alter", `ALTER COLUMN ${c.name}: ${bits.join(", ")}`, ref);
        return;
      }
      case "redefineColumn": {
        const t = this.ensure(o.table, ref);
        const old = this.colByName(t, o.old);
        if (!old) { this.uncertain(t, tr("MODIFY/CHANGE {old}: la columna no figuraba", { old: o.old })); return; }
        const was = old.name;
        old.name = o.col.name; old.type = o.col.type; old.nullable = o.col.nullable; old.default = o.col.default.kind === "none" ? { kind: "none" } : { kind: "expr", expr: o.col.default.expr }; old.identity = o.col.identity; old.comment = o.col.comment ?? old.comment; old.modifiedBy = ref;
        this.hist(old.id, "column", was === old.name ? "alter" : "rename", `MODIFY/CHANGE ${was}${was === old.name ? "" : ` → ${old.name}`}: ${old.type ?? ""}`, ref);
        return;
      }
      case "addConstraint": this.con(this.ensure(o.table, ref), o.con, ref); return;
      case "dropConstraint": {
        const t = this.ensure(o.table, ref);
        const k = this.findCon(t, o.name);
        if (!k) {
          if (o.ifExists && t.knownCreation) return;
          this.uncertain(t, tr("DROP CONSTRAINT {name}: no coincide con ninguna restricción reconstruida ({file}:{startLine})", { name: o.name, file: ref.file, startLine: ref.startLine }));
          this.hist(`con_${sha(`${t.id}|${o.name}|drop`)}`, "constraint", "drop", tr("DROP CONSTRAINT {name} (no figuraba)", { name: o.name }), ref, true, t.id);
          return;
        }
        t.constraints = t.constraints.filter((x) => x !== k);
        this.hist(k.id, "constraint", "drop", `DROP CONSTRAINT ${k.name ?? o.name}`, ref);
        return;
      }
      case "dropPk": { const t = this.ensure(o.table, ref); const k = t.constraints.find((x) => x.kind === "pk"); if (k) { t.constraints = t.constraints.filter((x) => x !== k); this.hist(k.id, "constraint", "drop", "DROP PRIMARY KEY", ref); } else this.uncertain(t, tr("DROP PRIMARY KEY sin clave primaria reconstruida")); return; }
      case "renameConstraint": { const t = this.ensure(o.table, ref); const k = this.findCon(t, o.from); if (k) { k.name = o.to; this.hist(k.id, "constraint", "rename", `${o.from} → ${o.to}`, ref); } else this.uncertain(t, tr("RENAME CONSTRAINT {from}: no figuraba", { from: o.from })); return; }
      case "createIndex": this.addIndex(o.idx, ref); return;
      case "dropIndex": {
        for (const n of o.names) {
          const hits: { t: DbTable; i: DbIndex }[] = [];
          for (const t of this.tables.values()) for (const i of t.indexes) if (i.name && this.same(i.name, n.name) && (!o.table || this.find(o.table) === t)) hits.push({ t, i });
          if (hits.length === 0) {
            if (o.ifExists && !this.baselineUnknown && !this.unknownReach) continue;
            this.conflicts.push(tr("DROP INDEX {name}: no figura en el estado reconstruido ({file}:{startLine}).", { name: n.name, file: ref.file, startLine: ref.startLine }));
            this.unknownReach ??= ref;
            continue;
          }
          const h = hits[0];
          h.t.indexes = h.t.indexes.filter((x) => x !== h.i);
          this.hist(h.i.id, "index", "drop", `DROP INDEX ${n.name}`, ref);
        }
        return;
      }
      case "renameIndex": { for (const t of this.tables.values()) { const i = t.indexes.find((x) => x.name && this.same(x.name, o.from.name)); if (i) { i.name = o.to; this.hist(i.id, "index", "rename", `${o.from.name} → ${o.to}`, ref); return; } } this.conflicts.push(tr("RENAME INDEX {name}: no figura ({file}:{startLine}).", { name: o.from.name, file: ref.file, startLine: ref.startLine })); return; }
      case "comment": { const t = this.find(o.table); const c = t && this.colByName(t, o.column); if (c) c.comment = o.text; return; }
      case "tableUncertain": { const t = this.ensure(o.table, ref); this.uncertain(t, `${o.reason} (${ref.file}:${ref.startLine})`); this.blockers.push({ ref, message: o.reason }); this.hist(t.id, "table", "alter", o.reason, ref, true, t.id); return; }
    }
  }

  private con(t: DbTable, cn: ConDef, ref: DbRef) {
    const r = this.at(ref, cn.line);
    if (cn.kind === "fk" && cn.fk) this.fkFrom(t, cn.fk, r);
    else if (cn.kind === "check") this.addCon(t, "check", cn.name, cn.columns, r, { expr: cn.expr });
    else this.addCon(t, cn.kind, cn.name, cn.columns, r);
  }
  /** Finds a constraint by name, including the names PostgreSQL gives to unnamed ones (table_pkey, table_col_key, table_col_fkey). */
  private findCon(t: DbTable, name: string): DbConstraint | undefined {
    const direct = t.constraints.find((k) => k.name && this.same(k.name, name));
    if (direct) return direct;
    if (!foldsToLower(this.dialect)) return undefined;
    const colName = (id: string) => t.columns.find((c) => c.id === id)?.name ?? "";
    return t.constraints.find((k) => {
      if (k.name) return false;
      const base = `${t.name}_`;
      if (k.kind === "pk") return this.same(name, `${t.name}_pkey`);
      if (k.kind === "unique") return this.same(name, `${base}${k.columns.map(colName).join("_")}_key`);
      if (k.kind === "fk") return this.same(name, `${base}${k.columns.map(colName).join("_")}_fkey`);
      if (k.kind === "check") return this.same(name, `${base}${k.columns.map(colName).join("_")}_check`);
      return false;
    });
  }

  /** Resolves forward references, derives names from ids and attaches per-table history. */
  finalize(): DbTable[] {
    const list = [...this.tables.values()];
    const byId = new Map(list.map((t) => [t.id, t]));
    for (const t of list) {
      for (const k of t.constraints) {
        if (k.kind !== "fk" || !k.ref) continue;
        if (!k.ref.tableId) {
          const target = list.find((x) => this.same(x.name, k.ref!.table) && (!k.ref!.schema || (x.schema && this.same(x.schema, k.ref!.schema))));
          if (target) { k.ref.tableId = target.id; k.uncertain = k.uncertain.filter((u) => !u.includes(tr("no está en las fuentes"))); }
        }
        const target = k.ref.tableId ? byId.get(k.ref.tableId) : undefined;
        if (target) {
          k.ref.table = target.name; k.ref.schema = target.schema;
          if (k.ref.columns.length === 0) {
            if (k.ref.columnNames.length) k.ref.columns = k.ref.columnNames.map((n) => target.columns.find((c) => this.same(c.name, n))?.id).filter((x): x is string => !!x);
            else { const pk = target.constraints.find((c) => c.kind === "pk"); if (pk) k.ref.columns = [...pk.columns]; }
          }
          k.ref.columnNames = k.ref.columns.map((id) => target.columns.find((c) => c.id === id)?.name ?? "?");
          if (k.ref.columns.length && k.ref.columns.length === k.columns.length) k.uncertain = k.uncertain.filter((u) => !u.includes(tr("columnas destino")));
          else if (!k.uncertain.some((u) => u.includes(tr("columnas destino")))) k.uncertain.push(tr("columnas destino no determinadas"));
        }
      }
    }
    for (const t of list) {
      t.history = this.history.filter((h) => this.owner.get(h.objectId) === t.id);
      if (this.unknownReach) this.uncertain(t, tr("Cambio de alcance desconocido en {file}:{startLine}: no se puede afirmar que la tabla esté completa.", { file: this.unknownReach.file, startLine: this.unknownReach.startLine }));
    }
    return list;
  }
}
