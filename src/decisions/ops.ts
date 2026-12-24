import { t } from "../i18n/index.ts";
import { blankRecord, cleanCopy, cleanManual } from "./schema";
import { LIMITS, type Op, type OpResult, type Patch, type PersonalRecord, type StoreFile } from "./types";

// The only way personal decision state changes. A pure function from (file, operation) to (file, result), so the rules (no write when
// nothing changed, field-level patches, a revision guard on the draft, atomic reminder claims) are testable without a disk. The store
// (main/decisionStore.ts) applies it under the single-threaded main process, which is what makes it safe across windows.

export interface Applied {
  file: StoreFile;
  result: OpResult;
  upserts: PersonalRecord[];
  removed: string[];
}

const fail = (code: Extract<OpResult, { ok: false }>["code"], message: string, current?: PersonalRecord): Applied => ({ file: undefined as never, result: { ok: false, code, message, current }, upserts: [], removed: [] });
const same = (file: StoreFile, record?: PersonalRecord): Applied => ({ file, result: { ok: true, rev: file.rev, record, changed: false }, upserts: [], removed: [] });

function touch(r: PersonalRecord, now: number): PersonalRecord { return { ...r, rev: r.rev + 1, updatedAt: now }; }

/** Applies a patch to a record. `null` = nothing changed; a string = refused (with a code). */
function patchRecord(r: PersonalRecord, p: Patch, now: number): PersonalRecord | null | { code: "invalid" | "conflict"; message: string } {
  switch (p.type) {
    case "priority": return r.priority === p.value ? null : touch({ ...r, priority: p.value }, now);
    case "investigating": return r.investigating === p.value ? null : touch({ ...r, investigating: p.value }, now);
    case "snooze": {
      if (p.until !== null && !(typeof p.until === "number" && Number.isFinite(p.until))) return { code: "invalid", message: t("Fecha de postergación inválida.") };
      if (r.snooze && r.snooze.until === p.until && !r.snooze.fired) return null;
      return touch({ ...r, snooze: { until: p.until, fired: false } }, now);
    }
    case "unsnooze": return r.snooze === null ? null : touch({ ...r, snooze: null }, now);
    case "archive": return r.archived === p.value ? null : touch({ ...r, archived: p.value }, now);
    case "done": return r.origin !== "manual" ? { code: "invalid", message: t("Solo las decisiones manuales se marcan como resueltas a mano.") } : (r.doneAt !== null) === p.value ? null : touch({ ...r, doneAt: p.value ? now : null }, now);
    case "seen": return r.origin !== "observed" || r.lastSeen?.status === p.status ? null : touch({ ...r, lastSeen: { status: p.status, at: now } }, now);
    case "manual": {
      if (r.origin !== "manual") return { code: "invalid", message: t("Solo se edita el contenido de decisiones manuales.") };
      const m = cleanManual(p.content);
      if (!m) return { code: "invalid", message: t("La decisión necesita un título o una pregunta.") };
      return JSON.stringify(m) === JSON.stringify(r.manual) ? null : touch({ ...r, manual: m }, now);
    }
    case "draft": {
      if (typeof p.text !== "string" || p.text.length > LIMITS.draftChars) return { code: "invalid", message: t("El borrador supera {n} caracteres.", { n: LIMITS.draftChars }) };
      const cur = r.draft?.text ?? "";
      if (p.text === cur) return null; // what the editor has is already what is stored: no write, and no false conflict
      if (p.baseDraftRev !== r.draftRev) return { code: "conflict", message: t("El borrador cambió desde otra ventana.") };
      return touch({ ...r, draft: p.text === "" ? null : { text: p.text, updatedAt: now }, draftRev: r.draftRev + 1 }, now);
    }
  }
}

export function applyOp(file: StoreFile, op: Op, now: number): Applied {
  const idx = (id: string) => file.records.findIndex((r) => r.id === id);
  const commit = (records: PersonalRecord[], upserts: PersonalRecord[], removed: string[], extra: Partial<OpResult & { ok: true }> = {}): Applied => {
    const next: StoreFile = { ...file, records, rev: file.rev + 1, updatedAt: now };
    return { file: next, result: { ok: true, rev: next.rev, changed: true, record: upserts[0], ...extra } as OpResult, upserts, removed };
  };
  switch (op.type) {
    case "patch": {
      if (typeof op.id !== "string" || !op.id) return fail("invalid", t("Falta el id de la decisión."));
      let i = idx(op.id);
      let base: PersonalRecord;
      let created = false;
      if (i < 0) {
        if (!op.seed) return fail("missing", t("La decisión no existe en tu estado personal."));
        const copy = cleanCopy(op.seed);
        if (!copy) return fail("invalid", t("La decisión observada no tiene identidad suficiente."));
        if (file.records.length >= LIMITS.records) return fail("limit", t("Se alcanzó el máximo de {n} decisiones propias. Archivá o eliminá algunas.", { n: LIMITS.records }));
        base = { ...blankRecord(op.id, "observed", now), observed: copy };
        created = true;
      } else base = file.records[i];
      const out = patchRecord(base, op.patch, now);
      if (out === null) {
        if (!created) return same(file, base);
        // The patch changed nothing but the record did not exist: do not create an empty personal record for a no-op.
        return same(file);
      }
      if ("code" in out && !("id" in out)) return fail(out.code, out.message, i >= 0 ? base : undefined);
      const rec = out as PersonalRecord;
      const records = file.records.slice();
      if (created) { records.push(rec); i = records.length - 1; } else records[i] = rec;
      return commit(records, [rec], []);
    }
    case "create-manual": {
      if (typeof op.id !== "string" || !op.id) return fail("invalid", t("Falta el id de la decisión."));
      if (idx(op.id) >= 0) return same(file, file.records[idx(op.id)]); // a retried create does not duplicate
      const m = cleanManual(op.manual);
      if (!m) return fail("invalid", t("La decisión necesita un título o una pregunta."));
      if (file.records.length >= LIMITS.records) return fail("limit", t("Se alcanzó el máximo de {n} decisiones propias.", { n: LIMITS.records }));
      const rec: PersonalRecord = { ...blankRecord(op.id, "manual", now), manual: m, ...(op.priority ? { priority: op.priority } : {}) };
      return commit([...file.records, rec], [rec], []);
    }
    case "delete": {
      const i = idx(op.id);
      if (i < 0) return same(file);
      return commit(file.records.filter((r) => r.id !== op.id), [], [op.id]);
    }
    case "claim": {
      const claimed: string[] = []; const upserts: PersonalRecord[] = [];
      const records = file.records.map((r) => {
        const it = (op.items ?? []).find((x) => x.id === r.id);
        if (!it || !r.snooze || r.snooze.fired || r.snooze.until === null || r.snooze.until !== it.until) return r;
        const n = touch({ ...r, snooze: { until: r.snooze.until, fired: true } }, now);
        claimed.push(r.id); upserts.push(n);
        return n;
      });
      if (claimed.length === 0) return { file, result: { ok: true, rev: file.rev, changed: false, claimed }, upserts: [], removed: [] };
      return commit(records, upserts, [], { claimed });
    }
    case "purge": {
      if (file.records.length === 0 && !file.quarantine) return same(file);
      const removed = file.records.map((r) => r.id);
      const next: StoreFile = { ...file, records: [], rev: file.rev + 1, updatedAt: now };
      delete next.quarantine;
      return { file: next, result: { ok: true, rev: next.rev, changed: true }, upserts: [], removed };
    }
  }
  return fail("invalid", t("Operación desconocida."));
}
