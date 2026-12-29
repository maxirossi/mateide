// Sealed evidence. Each piece is written once, under the attempt that produced it, and its record joins a hash chain.
// This keeps agents from replacing evidence and makes later changes detectable. It does not protect against a person
// with full access to the machine, who can rewrite files, database and chain together unless head() was kept elsewhere.
import { randomUUID } from "node:crypto";
import { chmodSync, closeSync, existsSync, fsyncSync, linkSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, join, relative, resolve } from "node:path";
import { redact } from "../../decisions/redact.ts";
import { canonical, scrub, sha256 } from "../content.ts";
import { rows } from "../lineage.ts";
import type { RetentionMode } from "../provenance.ts";
import { nowIso, type Store } from "../store.ts";

export type Category = "evidence" | "manifests" | "logs" | "tests" | "reports";
export interface NewEvidence {
  projectId: string; runId: string; branchId: string; milestoneId: string; taskId: string | null; invocationId: string | null; attemptId: string;
  author: string; agentId: string | null; agentVersion: string | null;
  category: Category; type: string; name: string; content: unknown;
  revision: string; requirements?: string[]; previousId?: string | null; retention?: RetentionMode;
}
export interface EvidenceRecord extends Omit<NewEvidence, "content" | "retention" | "requirements" | "previousId"> {
  evidenceId: string; at: string; requirements: string[]; previousId: string | null;
  /** null when the project's retention keeps no content: the hash still identifies it, and it cannot be audited. */
  path: string | null; sha256: string; size: number; state: "SEALED" | "NOT_KEPT" | "PURGED"; redacted: boolean;
}
export interface IntegrityProblem { code: "MISSING" | "MODIFIED" | "CHAIN_BROKEN" | "UNSEALED"; evidenceId: string | null; path: string | null }

const GENESIS = "0".repeat(64);
const segment = (s: string) => {
  const clean = s.replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 80);
  return !clean || /^\.+$/.test(clean) ? "_" : clean;
};

export class EvidenceStore {
  private store: Store;
  readonly root: string;
  /** Test seam: called between the stages of a publication. */
  onStage: (stage: "written" | "linked") => void = () => {};

  /** `root` must be outside every workspace and staging folder. */
  constructor(store: Store, root: string) {
    this.store = store;
    this.root = resolve(root);
    mkdirSync(this.root, { recursive: true, mode: 0o700 });
  }

  publish(e: NewEvidence): EvidenceRecord {
    const { content, retention = "FULL_REDACTED", requirements = [], previousId = null, ...meta } = e;
    const raw = typeof content === "string" ? content : canonical(content);
    // Masked before it is sealed: a secret never reaches the disk here.
    const kept = typeof content === "string" ? redact(content) : canonical(scrub(content));
    const evidenceId = randomUUID();
    const keep = retention === "FULL_REDACTED";
    let path: string | null = null;
    if (keep) {
      const dir = join(this.root, "runs", segment(e.runId), "branches", segment(e.branchId), "tasks", segment(e.taskId ?? "run"), "attempts", segment(e.attemptId), e.category);
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      const target = join(dir, `${evidenceId}-${segment(e.name)}`);
      const tmp = `${target}.tmp`;
      const fd = openSync(tmp, "wx", 0o600);
      try {
        writeFileSync(fd, kept);
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
      this.onStage("written");
      linkSync(tmp, target); // fails if the name is taken: nothing is ever written over
      rmSync(tmp);
      chmodSync(target, 0o400);
      this.onStage("linked");
      path = relative(this.root, target);
    }
    const record: EvidenceRecord = {
      ...meta, evidenceId, at: nowIso(), requirements, previousId, path,
      sha256: sha256(keep ? kept : raw), size: Buffer.byteLength(keep ? kept : raw), state: keep ? "SEALED" : "NOT_KEPT", redacted: keep && kept !== raw,
    };
    this.append(record);
    return record;
  }

  private append(record: EvidenceRecord) {
    this.store.tx(() => {
      const prev = String(rows(this.store, "SELECT entry_hash FROM ai_evidence ORDER BY seq DESC LIMIT 1")[0]?.entry_hash ?? GENESIS);
      const json = canonical(record);
      // A purge entry repeats the evidence id it retires, so its row has its own.
      this.store.run("INSERT INTO ai_evidence (id, run_id, record_json, prev_hash, entry_hash) VALUES (?,?,?,?,?)",
        record.state === "PURGED" ? `purge:${record.evidenceId}` : record.evidenceId, record.runId, json, prev, sha256(prev + json));
    });
  }

  list(runId?: string): EvidenceRecord[] {
    const all = rows(this.store, `SELECT record_json FROM ai_evidence ${runId ? "WHERE run_id = ?" : ""} ORDER BY seq`, ...(runId ? [runId] : [])).map((r) => JSON.parse(String(r.record_json)) as EvidenceRecord);
    const purged = new Set(all.filter((r) => r.state === "PURGED").map((r) => r.evidenceId));
    return all.filter((r) => r.state !== "PURGED").map((r) => (purged.has(r.evidenceId) ? { ...r, state: "PURGED" as const, path: null } : r));
  }

  /** The content, only if it is still what was sealed. */
  read(evidenceId: string): string {
    const r = this.list().find((x) => x.evidenceId === evidenceId);
    if (!r?.path) throw new Error("That evidence has no content.");
    const text = readFileSync(join(this.root, r.path), "utf8");
    if (sha256(text) !== r.sha256) throw new Error("INTEGRITY: the evidence was modified after it was sealed.");
    return text;
  }

  /** The hash of the last entry. Kept somewhere else, it also shows a chain that was cut or rewritten. */
  head(): string {
    return String(rows(this.store, "SELECT entry_hash FROM ai_evidence ORDER BY seq DESC LIMIT 1")[0]?.entry_hash ?? GENESIS);
  }

  private files(dir: string): string[] {
    if (!existsSync(dir)) return [];
    return readdirSync(dir, { withFileTypes: true }).flatMap((d) => (d.isDirectory() ? this.files(join(dir, d.name)) : [join(dir, d.name)]));
  }

  verify(runId?: string): IntegrityProblem[] {
    const problems: IntegrityProblem[] = [];
    let prev = GENESIS;
    for (const r of rows(this.store, "SELECT id, record_json, prev_hash, entry_hash FROM ai_evidence ORDER BY seq")) {
      if (r.prev_hash !== prev || sha256(prev + String(r.record_json)) !== r.entry_hash) problems.push({ code: "CHAIN_BROKEN", evidenceId: String(r.id), path: null });
      prev = String(r.entry_hash);
    }
    for (const r of this.list(runId)) {
      if (!r.path) continue;
      const full = join(this.root, r.path);
      if (!existsSync(full)) problems.push({ code: "MISSING", evidenceId: r.evidenceId, path: r.path });
      else if (statSync(full).size !== r.size || sha256(readFileSync(full, "utf8")) !== r.sha256) problems.push({ code: "MODIFIED", evidenceId: r.evidenceId, path: r.path });
    }
    const known = new Set(this.list().map((r) => r.path));
    for (const f of this.files(join(this.root, "runs", runId ? segment(runId) : ""))) if (!known.has(relative(this.root, f))) problems.push({ code: "UNSEALED", evidenceId: null, path: relative(this.root, f) });
    return problems;
  }

  /** After an interrupted write: what never got a record is set aside, not deleted. Only call with no writer running. */
  recover(runId?: string): string[] {
    const moved: string[] = [];
    for (const p of this.verify(runId).filter((x) => x.code === "UNSEALED")) {
      const to = join(this.root, "quarantine", `${randomUUID()}-${basename(p.path!)}`);
      mkdirSync(join(this.root, "quarantine"), { recursive: true, mode: 0o700 });
      renameSync(join(this.root, p.path!), to);
      moved.push(p.path!);
    }
    return moved;
  }

  /** An authorised removal of content. The original record stays and the removal is one more entry of the chain. */
  purge(evidenceId: string, authority: { kind: "human"; by: string; reason: string }) {
    if (authority?.kind !== "human" || !authority.reason?.trim() || /^mate-/.test(authority.by)) throw new Error("Only a person, with a reason, can purge evidence.");
    const r = this.list().find((x) => x.evidenceId === evidenceId && x.path);
    if (!r) throw new Error("That evidence has no content.");
    this.append({ ...r, state: "PURGED", path: null, at: nowIso(), author: authority.by, type: `purge: ${redact(authority.reason).slice(0, 200)}` });
    rmSync(join(this.root, r.path!), { force: true });
  }
}
