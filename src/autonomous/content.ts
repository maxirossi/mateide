// Content addressed by SHA-256 over ai_blobs. What was SENT and what is KEPT can differ: secrets are masked before
// anything reaches disk, so each content records the hash of the original and the hash of what was stored.
import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { redact } from "../decisions/redact.ts";

const MAX_STORED = 4 * 1024 * 1024;
const SECRET_KEY = /(password|passwd|secret|api[_-]?key|authorization|cookie|credentials?|token)$/i;
const ENV_KEY = /^(env|environment)$/i;

export const sha256 = (data: string) => createHash("sha256").update(data).digest("hex");

/** Fixed texts that stand where a content is not, or no longer, kept. */
export const NOT_KEPT = "[not kept: HASH_ONLY]";
export const REMOVED = "[content removed by retention]";
export const DISABLED_TEXT = "[not recorded: DISABLED]";
/** The reference a snapshot carries for a prompt when its project records none. */
export const DISABLED_HASH = "disabled";

/** Same value, same text: object keys are sorted. */
export function canonical(value: unknown): string {
  if (value === undefined || value === null) return "null";
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (typeof value !== "object") return JSON.stringify(value);
  const o = value as Record<string, unknown>;
  return `{${Object.keys(o).filter((k) => o[k] !== undefined).sort().map((k) => `${JSON.stringify(k)}:${canonical(o[k])}`).join(",")}}`;
}

/** Secrets by field name and by shape. Environment variables keep their names and lose their values. */
export function scrub(value: unknown, key = ""): unknown {
  if (SECRET_KEY.test(key) && typeof value === "string" && value) return "[omitido]";
  if (typeof value === "string") return redact(value);
  if (Array.isArray(value)) return value.map((v) => scrub(v, key));
  if (value === null || typeof value !== "object") return value;
  const entries = Object.entries(value as Record<string, unknown>);
  if (ENV_KEY.test(key)) return Object.fromEntries(entries.map(([k]) => [k, "[omitido]"]));
  return Object.fromEntries(entries.map(([k, v]) => [k, scrub(v, k)]));
}

export interface Stored { hash: string; storedHash: string; redacted: boolean }

function putBlob(db: DatabaseSync, text: string): string {
  const hash = sha256(text);
  db.prepare("INSERT OR IGNORE INTO ai_blobs (hash, data) VALUES (?,?)").run(hash, Buffer.from(text));
  return hash;
}

/**
 * A string is kept as text, anything else as canonical JSON. Returns the hash of what was sent. With `keep: false` only
 * the hash survives; the same content kept by another project stays as it is.
 */
export function putContent(db: DatabaseSync, value: unknown, o: { keep?: boolean } = {}): Stored {
  const sent = typeof value === "string" ? value : canonical(value);
  const hash = sha256(sent);
  const keep = o.keep !== false;
  const known = db.prepare("SELECT stored_hash, redacted FROM ai_contents WHERE hash = ?").get(hash);
  const empty = known && [sha256(NOT_KEPT), sha256(REMOVED)].includes(String(known.stored_hash));
  if (known && !(empty && keep)) return { hash, storedHash: String(known.stored_hash), redacted: !!known.redacted };
  let kept = !keep ? NOT_KEPT : typeof value === "string" ? redact(value) : canonical(scrub(value));
  const redacted = keep && kept !== sent;
  if (kept.length > MAX_STORED) kept = `[content of ${kept.length} characters not kept]`;
  const storedHash = putBlob(db, kept);
  if (known) db.prepare("UPDATE ai_contents SET stored_hash = ?, redacted = ? WHERE hash = ?").run(storedHash, redacted ? 1 : 0, hash);
  else db.prepare("INSERT INTO ai_contents (hash, stored_hash, redacted, bytes, created_at) VALUES (?,?,?,?,?)").run(hash, storedHash, redacted ? 1 : 0, Buffer.byteLength(sent), new Date().toISOString());
  return { hash, storedHash, redacted };
}

/** The reference of a project that records nothing: one shared row with no content. */
export function disabledContent(db: DatabaseSync): string {
  db.prepare("INSERT OR IGNORE INTO ai_contents (hash, stored_hash, redacted, bytes, created_at) VALUES (?,?,0,0,?)").run(DISABLED_HASH, putBlob(db, DISABLED_TEXT), new Date().toISOString());
  return DISABLED_HASH;
}

/** Stores the text that replaces a removed content and returns its hash. */
export const removedBlob = (db: DatabaseSync) => putBlob(db, REMOVED);

/** The kept (possibly masked) text of a content, looked up by the hash of what was sent. */
export function getContent(db: DatabaseSync, hash: string): string | null {
  const r = db.prepare("SELECT b.data FROM ai_contents c JOIN ai_blobs b ON b.hash = c.stored_hash WHERE c.hash = ?").get(hash);
  return r ? Buffer.from(r.data as Uint8Array).toString("utf8") : null;
}

/** A new version only when the definition differs from the latest one; going back to an old one is a new version too. */
export function recordAgentVersion(db: DatabaseSync, agentId: string, definition: unknown): { version: number; hash: string } {
  const { hash } = putContent(db, definition);
  const last = db.prepare("SELECT version, definition_hash FROM ai_agent_versions WHERE agent_id = ? ORDER BY version DESC LIMIT 1").get(agentId);
  if (last && String(last.definition_hash) === hash) return { version: Number(last.version), hash };
  const version = last ? Number(last.version) + 1 : 1;
  db.prepare("INSERT INTO ai_agent_versions (agent_id, version, definition_hash, created_at) VALUES (?,?,?,?)").run(agentId, version, hash, new Date().toISOString());
  return { version, hash };
}
