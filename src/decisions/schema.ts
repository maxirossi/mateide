import { LIMITS, PRIORITIES, SCHEMA_VERSION, type DecisionOption, type DecisionQuestion, type ManualContent, type ObservedCopy, type PersonalRecord, type Priority, type StoreFile } from "./types";
import { redact } from "./redact";
import { t } from "../i18n/index.ts";

// Reading, validating, migrating and sizing what is stored. Pure: the file system lives in main/decisionStore.ts. Reading is lenient
// (an unknown extra field is kept, an invalid one falls back to a default); a record that cannot be understood at all is quarantined,
// never deleted. A file from a newer schema is NEVER interpreted for writing.

const isObj = (v: unknown): v is Record<string, any> => typeof v === "object" && v !== null && !Array.isArray(v);
const str = (v: unknown, n: number, fallback = ""): string => (typeof v === "string" ? v.slice(0, n) : fallback);
const num = (v: unknown, fallback: number): number => (typeof v === "number" && Number.isFinite(v) ? v : fallback);
const STATUSES = ["pending", "resolved", "cancelled", "superseded", "unknown"];

export const clipRedact = (v: unknown, n: number): string => redact(str(v, n * 2)).slice(0, n);

export function cleanOptions(v: unknown, redactIt: boolean): DecisionOption[] {
  if (!Array.isArray(v)) return [];
  const t = (x: unknown, n: number) => (redactIt ? clipRedact(x, n) : str(x, n));
  return v.slice(0, LIMITS.options).filter(isObj).map((o) => ({ label: t(o.label, LIMITS.optionChars), ...(typeof o.description === "string" && o.description ? { description: t(o.description, LIMITS.descChars) } : {}) })).filter((o) => o.label !== "");
}

export function cleanQuestions(v: unknown, redactIt: boolean): DecisionQuestion[] {
  if (!Array.isArray(v)) return [];
  const t = (x: unknown, n: number) => (redactIt ? clipRedact(x, n) : str(x, n));
  return v.slice(0, LIMITS.questions).filter(isObj).map((q) => ({ text: t(q.text, LIMITS.questionChars), ...(typeof q.header === "string" && q.header ? { header: t(q.header, 120) } : {}), multiSelect: q.multiSelect === true, options: cleanOptions(q.options, redactIt) }));
}

/** What gets persisted about an observed decision. Everything free-text goes through the redaction. */
export function cleanCopy(v: unknown): ObservedCopy | null {
  if (!isObj(v) || typeof v.sessionKey !== "string" || typeof v.attentionId !== "string") return null;
  const confidence = v.confidence === "confirmed" || v.confidence === "inferred" ? v.confidence : "unknown";
  return {
    sessionKey: str(v.sessionKey, 400), attentionId: str(v.attentionId, 600), agentId: str(v.agentId, 200), agentLabel: clipRedact(v.agentLabel, 120),
    kind: ["structured-question", "possible-question", "permission-request", "approval-request"].includes(v.kind) ? v.kind : "unknown",
    confidence, eventAt: num(v.eventAt, 0), source: clipRedact(v.source, 400),
    questions: cleanQuestions(v.questions, true), excerpt: clipRedact(v.excerpt, LIMITS.questionChars),
    alternatives: Array.isArray(v.alternatives) ? v.alternatives.slice(0, LIMITS.options).filter((x: unknown) => typeof x === "string").map((x: string) => clipRedact(x, LIMITS.optionChars)) : [],
    ...(typeof v.branch === "string" ? { branch: str(v.branch, 200) } : {}), ...(typeof v.worktree === "string" ? { worktree: str(v.worktree, 200) } : {}),
    ...(typeof v.sessionTitle === "string" ? { sessionTitle: clipRedact(v.sessionTitle, 200) } : {}),
  };
}

/** Manual content is the person's own text: it is clipped, not redacted. */
export function cleanManual(v: unknown): ManualContent | null {
  if (!isObj(v)) return null;
  const title = str(v.title, LIMITS.titleChars).trim();
  const question = str(v.question, LIMITS.questionChars * 4);
  if (!title && !question.trim()) return null;
  const opt = (k: string, n: number) => (typeof v[k] === "string" && v[k].trim() ? { [k]: str(v[k], n).trim() } : {});
  return { title: title || question.trim().slice(0, 80), question, options: cleanOptions(v.options, false), ...opt("workspace", 200), ...opt("sessionKey", 400) } as ManualContent;
}

export const blankRecord = (id: string, origin: "observed" | "manual", now: number): PersonalRecord => ({
  id, origin, rev: 1, priority: "normal", investigating: false, snooze: null, archived: false, doneAt: null, draft: null, draftRev: 0, lastSeen: null, createdAt: now, updatedAt: now,
});

/** Reads one stored record. Null when it cannot be understood (the caller quarantines it). Unknown extra fields are preserved. */
export function readRecord(raw: unknown): PersonalRecord | null {
  if (!isObj(raw) || typeof raw.id !== "string" || !raw.id || raw.id.length > 800) return null;
  const origin = raw.origin === "manual" ? "manual" : raw.origin === "observed" ? "observed" : null;
  if (!origin) return null;
  const base = blankRecord(raw.id, origin, num(raw.createdAt, 0));
  const priority: Priority = PRIORITIES.includes(raw.priority) ? raw.priority : "normal";
  const snooze = isObj(raw.snooze) ? { until: typeof raw.snooze.until === "number" && Number.isFinite(raw.snooze.until) ? raw.snooze.until : null, fired: raw.snooze.fired === true } : null;
  const draft = isObj(raw.draft) && typeof raw.draft.text === "string" ? { text: raw.draft.text.slice(0, LIMITS.draftChars), updatedAt: num(raw.draft.updatedAt, 0) } : null;
  const lastSeen = isObj(raw.lastSeen) && STATUSES.includes(raw.lastSeen.status) ? { status: raw.lastSeen.status, at: num(raw.lastSeen.at, 0) } : null;
  const rec: PersonalRecord = { ...raw, ...base, rev: Math.max(1, Math.floor(num(raw.rev, 1))), priority, investigating: raw.investigating === true, snooze, archived: raw.archived === true, doneAt: typeof raw.doneAt === "number" ? raw.doneAt : null, draft, draftRev: Math.max(0, Math.floor(num(raw.draftRev, 0))), lastSeen, updatedAt: num(raw.updatedAt, base.createdAt) } as PersonalRecord;
  if (origin === "observed") { const c = cleanCopy(raw.observed); if (!c) return null; rec.observed = c; delete (rec as any).manual; }
  else { const m = cleanManual(raw.manual); if (!m) return null; rec.manual = m; delete (rec as any).observed; }
  return rec;
}

export type Migration = (file: Record<string, any>) => Record<string, any>;
/** Migrations by the version they produce. `MIGRATIONS[2]` turns a version-1 file into version 2, and so on. None are needed yet. */
export const MIGRATIONS: Record<number, Migration> = {};

export type ParsedFile =
  | { kind: "ok"; file: StoreFile; migrated: boolean }
  /** Written by a newer Mate: usable for reading, never for writing. */
  | { kind: "future"; file: StoreFile; version: number }
  | { kind: "invalid"; reason: string };

export function parseFile(text: string, repoRoot: string, migrations: Record<number, Migration> = MIGRATIONS, current = SCHEMA_VERSION): ParsedFile {
  let raw: unknown;
  try { raw = JSON.parse(text); } catch (e) { return { kind: "invalid", reason: t("JSON inválido ({detail})", { detail: e instanceof Error ? e.message : "?" }) }; }
  if (!isObj(raw) || !Array.isArray(raw.records)) return { kind: "invalid", reason: t("estructura desconocida") };
  const version = typeof raw.schemaVersion === "number" && Number.isInteger(raw.schemaVersion) && raw.schemaVersion >= 1 ? raw.schemaVersion : NaN;
  if (Number.isNaN(version)) return { kind: "invalid", reason: t("falta schemaVersion") };
  let cur: Record<string, any> = raw;
  let migrated = false;
  if (version > current) {
    const file = toFile(cur, repoRoot);
    return { kind: "future", file, version };
  }
  for (let v = version + 1; v <= current; v++) { const m = migrations[v]; if (!m) return { kind: "invalid", reason: t("falta la migración a la versión {v}", { v }) }; cur = m(cur); migrated = true; }
  return { kind: "ok", file: toFile({ ...cur, schemaVersion: current }, repoRoot), migrated };
}

function toFile(raw: Record<string, any>, repoRoot: string): StoreFile {
  const records: PersonalRecord[] = []; const quarantine: unknown[] = Array.isArray(raw.quarantine) ? raw.quarantine.slice(0, LIMITS.quarantine) : [];
  const seen = new Set<string>();
  for (const r of raw.records as unknown[]) {
    const rec = readRecord(r);
    if (rec && !seen.has(rec.id)) { seen.add(rec.id); records.push(rec); }
    else if (quarantine.length < LIMITS.quarantine) quarantine.push(r);
  }
  return { schemaVersion: typeof raw.schemaVersion === "number" ? raw.schemaVersion : SCHEMA_VERSION, repoRoot: typeof raw.repoRoot === "string" ? raw.repoRoot : repoRoot, rev: Math.max(0, Math.floor(num(raw.rev, 0))), updatedAt: num(raw.updatedAt, 0), records, ...(quarantine.length ? { quarantine } : {}) };
}
