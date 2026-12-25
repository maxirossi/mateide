import { posix } from "node:path";
import type { FileKind } from "../diagrams/inventory";
import { t as tr } from "../../i18n/index.ts";

// Which files matter for the schema, and how each migration format orders them. Detecting a format is not the same as
// understanding it: only the formats listed in SUPPORTED are interpreted; the rest are reported as detected without support.

export const DB_ANALYZER_VERSION = "db-sql@1";

// Getters: translated when read, not when the module loads.
export const SUPPORTED = [
  { framework: "Alembic", get note() { return tr("upgrade() leído sin ejecutar Python, en el orden de down_revision."); } },
  { framework: "Flyway (SQL)", get note() { return tr("V<versión>__nombre.sql ordenados por versión; los repetibles R__ al final; los U__ (undo) se ignoran."); } },
  { framework: "golang-migrate (SQL)", get note() { return tr("<n>_nombre.up.sql; los .down.sql se ignoran."); } },
  { framework: "goose / dbmate / sql-migrate (SQL)", get note() { return tr("Solo la sección Up (marcadores -- +goose Up, -- migrate:up, -- +migrate Up)."); } },
  { framework: "Prisma Migrate (SQL) + schema.prisma", get note() { return tr("migration.sql ordenados por carpeta; schema.prisma como fuente ORM separada."); } },
  { get framework() { return tr("SQL numerado"); }, get note() { return tr("<n>_nombre.sql en carpetas migrations/ o similares, orden numérico."); } },
  { get framework() { return tr("Archivo de esquema SQL"); }, get note() { return tr("schema.sql / structure.sql / dump.sql / init.sql como una fuente propia (no se mezcla con las migraciones)."); } },
];

export type SqlFormat = "alembic" | "flyway" | "golang-migrate" | "numbered" | "prisma" | "schema-file" | "unrecognized";
export interface Classified { format: SqlFormat; chainKey: string; framework: string; order: (string | number)[]; role: "up" | "down" | "repeatable" | "baseline"; label: string; description?: string }

const FLY_V = /^([VB])(\d+(?:[._]\d+)*)__(.*)\.sql$/i;
const FLY_U = /^U(\d+(?:[._]\d+)*)__(.*)\.sql$/i;
const FLY_R = /^R__(.*)\.sql$/i;
const GOLANG = /^(\d+)_(.*)\.(up|down)\.sql$/i;
const NUMBERED = /^(\d+)[_-](.*)\.sql$/i;
const SCHEMA_FILE = /^(schema|structure|dump|init|create[_-]?tables?|ddl)([_.-].*)?\.sql$/i;
const MIGR_DIR = /(^|\/)(migrations?|migrate|db|database|sql|schema|flyway)(\/|$)/i;

export function classifySql(rel: string, text: string): Classified {
  const dir = posix.dirname(rel);
  const base = posix.basename(rel);
  let m: RegExpExecArray | null;
  if (base === "migration.sql" && /^\d{8,}_/.test(posix.basename(dir)) && posix.basename(posix.dirname(dir)) !== "")
    return { format: "prisma", chainKey: `prisma:${posix.dirname(dir)}`, framework: "Prisma Migrate", order: [posix.basename(dir)], role: "up", label: posix.basename(dir) };
  if ((m = FLY_V.exec(base))) return { format: "flyway", chainKey: `flyway:${dir}`, framework: "Flyway", order: m[2].split(/[._]/).map(Number), role: m[1].toUpperCase() === "B" ? "baseline" : "up", label: `${m[1].toUpperCase()}${m[2]}`, description: m[3] };
  if ((m = FLY_U.exec(base))) return { format: "flyway", chainKey: `flyway:${dir}`, framework: "Flyway", order: m[1].split(/[._]/).map(Number), role: "down", label: `U${m[1]}` };
  if ((m = FLY_R.exec(base))) return { format: "flyway", chainKey: `flyway:${dir}`, framework: "Flyway", order: [m[1]], role: "repeatable", label: `R__${m[1]}` };
  if ((m = GOLANG.exec(base))) return { format: "golang-migrate", chainKey: `golang-migrate:${dir}`, framework: "golang-migrate", order: [Number(m[1])], role: m[3].toLowerCase() === "down" ? "down" : "up", label: `${m[1]}_${m[2]}` };
  const marker = /^\s*--\s*(\+goose\s+(up|down)|migrate:(up|down)|\+migrate\s+(up|down))/im.test(text);
  if ((m = NUMBERED.exec(base)) && (marker || MIGR_DIR.test(dir + "/")))
    return { format: "numbered", chainKey: `numbered:${dir}`, framework: marker ? "goose / dbmate / sql-migrate" : tr("SQL numerado"), order: [Number(m[1])], role: "up", label: base.replace(/\.sql$/i, "") };
  if (SCHEMA_FILE.test(base)) return { format: "schema-file", chainKey: `schema:${rel}`, framework: tr("Archivo de esquema SQL"), order: [0], role: "up", label: base };
  return { format: "unrecognized", chainKey: "", framework: "", order: [], role: "up", label: base };
}

export const cmpOrder = (a: (string | number)[], b: (string | number)[]) => {
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const x = a[i] ?? 0; const y = b[i] ?? 0;
    if (x === y) continue;
    return typeof x === "number" && typeof y === "number" ? x - y : String(x) < String(y) ? -1 : 1;
  }
  return 0;
};

/** Strips the down sections (goose/dbmate/sql-migrate markers) keeping line numbers, so only the forward direction is read. */
export function upSection(text: string): { text: string; hadDown: boolean } {
  let mode: "up" | "down" = "up";
  let hadDown = false;
  const out = text.split("\n").map((l) => {
    const t = l.trim().toLowerCase();
    if (/^--\s*\+goose\s+up\b|^--\s*migrate:up\b|^--\s*\+migrate\s+up\b/.test(t)) { mode = "up"; return ""; }
    if (/^--\s*\+goose\s+down\b|^--\s*migrate:down\b|^--\s*\+migrate\s+down\b/.test(t)) { mode = "down"; hadDown = true; return ""; }
    return mode === "up" ? l : "";
  });
  return { text: out.join("\n"), hadDown };
}

/** What the inventory should hand us. SQL and ORM schema files, dialect configs, and path patterns of formats we only detect. */
export function acceptDbFile(rel: string): FileKind | null {
  const base = posix.basename(rel);
  if (/\.sql$/i.test(base)) return "sql";
  if (base === "schema.prisma") return "orm";
  if (base === "migration_lock.toml") return "config";
  if (/(^|\/)(alembic|migrations)\/versions\/[^/]+\.py$/.test(rel) && base !== "__init__.py") return "alembic";
  if (/^(requirements[\w.-]*\.txt|pyproject\.toml)$/i.test(base)) return "config";
  if (/^(package\.json|pom\.xml|build\.gradle(\.kts)?|application[\w.-]*\.(ya?ml|properties)|(docker-)?compose[\w.-]*\.ya?ml|alembic\.ini)$/i.test(base)) return "config";
  if (detectOther(rel)) return "other";
  return null;
}

/** Formats that are only detected (never interpreted), from path patterns alone. */
export function detectOther(rel: string): { framework: string; where: string } | null {
  const dir = posix.dirname(rel);
  const base = posix.basename(rel);
  if (/(^|\/)migrations\/\d{4}_[^/]+\.py$/.test(rel)) return { framework: "Django", where: dir };
  if (/(^|\/)database\/migrations\/[^/]+\.php$/.test(rel)) return { framework: "Laravel", where: dir };
  if (/(^|\/)db\/migrate\/\d+_[^/]+\.rb$/.test(rel)) return { framework: "Rails (Active Record)", where: dir };
  if (/(^|\/)migrations?\/[^/]+\.(js|ts|cjs|mjs)$/.test(rel) && !/\.(test|spec)\./.test(base)) return { framework: tr("Migraciones JS/TS (Knex, TypeORM, Sequelize…)"), where: dir };
  if (/(^|\/)(db\.)?changelog[\w.-]*\.(xml|ya?ml|json)$/i.test(rel)) return { framework: "Liquibase", where: dir };
  return null;
}

/** Dialect evidence from a config file's text: only the dialect keyword and its line are kept (never URLs, users or passwords). */
export function dialectHits(rel: string, text: string): { dialect: string; line: number }[] {
  const base = posix.basename(rel).toLowerCase();
  const out: { dialect: string; line: number }[] = [];
  const seen = new Set<string>();
  const add = (d: string, line: number) => { if (!seen.has(d)) { seen.add(d); out.push({ dialect: d, line }); } };
  const lines = text.split("\n");
  if (base === "package.json") {
    try {
      const j = JSON.parse(text) as { dependencies?: Record<string, string>; devDependencies?: Record<string, string> };
      const map: Record<string, string> = { pg: "postgresql", "pg-promise": "postgresql", postgres: "postgresql", mysql: "mysql", mysql2: "mysql", mariadb: "mariadb", "better-sqlite3": "sqlite", sqlite3: "sqlite", mssql: "sqlserver", tedious: "sqlserver", oracledb: "oracle" };
      for (const k of Object.keys({ ...j.dependencies, ...j.devDependencies })) if (map[k]) { const idx = text.indexOf(`"${k}"`); add(map[k], idx < 0 ? 1 : text.slice(0, idx).split("\n").length); }
    } catch { /* not valid JSON: no evidence */ }
    return out;
  }
  const python = /^(requirements[\w.-]*\.txt|pyproject\.toml)$/.test(base);
  lines.forEach((l, i) => {
    const t = l.toLowerCase();
    if (python) {
      if (/\b(psycopg|asyncpg)/.test(t)) add("postgresql", i + 1);
      else if (/\b(pymysql|mysqlclient|aiomysql)\b/.test(t)) add("mysql", i + 1);
      return;
    }
    if (/jdbc:postgresql|org\.postgresql|<artifactid>postgresql<|image:\s*["']?(postgres|postgis)|r2dbc:postgresql/.test(t) || /(runtimeonly|implementation)\W+.*postgresql/.test(t)) add("postgresql", i + 1);
    else if (/jdbc:mysql|mysql-connector|<artifactid>mysql-connector|image:\s*["']?mysql/.test(t)) add("mysql", i + 1);
    else if (/jdbc:mariadb|mariadb-java-client|image:\s*["']?mariadb/.test(t)) add("mariadb", i + 1);
    else if (/jdbc:sqlserver|mssql-jdbc|image:\s*["']?mcr\.microsoft\.com\/mssql/.test(t)) add("sqlserver", i + 1);
    else if (/jdbc:sqlite|sqlite-jdbc/.test(t)) add("sqlite", i + 1);
    else if (/jdbc:oracle|ojdbc/.test(t)) add("oracle", i + 1);
  });
  return out;
}

/** Syntax that only one dialect has: a weaker hint than configuration. */
export function sqlSyntaxHint(text: string): string[] {
  const out = new Set<string>();
  if (/::\s*[a-z]|\b(timestamptz|jsonb|bigserial|serial\b|uuid_generate|create\s+extension|\$\$)/i.test(text)) out.add("postgresql");
  if (/\bengine\s*=|\bauto_increment\b|\bunsigned\b|`[a-z_]+`/i.test(text)) out.add("mysql");
  if (/\bautoincrement\b|\bpragma\b/i.test(text)) out.add("sqlite");
  if (/\bidentity\s*\(\s*\d|\bnvarchar\b|\[dbo\]|^\s*go\s*$/im.test(text)) out.add("sqlserver");
  return [...out];
}
