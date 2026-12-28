// Problems found during an execution. They are never deleted: a finding changes state, with who did it and why.
import { createHash, randomUUID } from "node:crypto";
import { clean, type Ledger } from "./ledger.ts";
import { nowIso } from "./store.ts";

export type Severity = "critical" | "high" | "medium" | "low" | "info";
export type FindingStatus = "DETECTED" | "INVESTIGATING" | "CORRECTED" | "VERIFIED" | "UNRESOLVED" | "FALSE_POSITIVE" | "ACCEPTED";
export type FindingSource = "test" | "review" | "qa" | "scan" | "agent" | "human";
const ORDER: Severity[] = ["info", "low", "medium", "high", "critical"];

const NEXT: Record<FindingStatus, FindingStatus[]> = {
  DETECTED: ["INVESTIGATING", "CORRECTED", "UNRESOLVED", "FALSE_POSITIVE", "ACCEPTED"],
  INVESTIGATING: ["CORRECTED", "UNRESOLVED", "FALSE_POSITIVE", "ACCEPTED"],
  CORRECTED: ["VERIFIED", "DETECTED", "UNRESOLVED"],
  VERIFIED: ["DETECTED"],
  UNRESOLVED: ["INVESTIGATING", "CORRECTED", "FALSE_POSITIVE", "ACCEPTED", "DETECTED"],
  // A person's decision stays; seeing the problem again is only noted.
  FALSE_POSITIVE: ["DETECTED"],
  ACCEPTED: ["DETECTED"],
};

export interface TestBinding { findingId: string; suiteId: string; suiteIdentity: string | null; testCaseId: string | null; failedResultId: string; failedRevision: string; passedResultId: string | null; passedRevision: string | null }
export interface NewFinding {
  /** The failed result this finding comes from, and the case inside it when known. */
  testResultId?: string; testCaseId?: string | null;
  executionId: string; source: FindingSource; severity: Severity; message: string; foundAtRevision: string;
  blocking?: boolean; criterion?: string | null; file?: string | null; line?: number | null; code?: string | null;
}
export interface Finding {
  id: string; executionId: string; fingerprint: string; source: FindingSource; severity: Severity; blocking: boolean; criterion: string | null; message: string;
  file: string | null; line: number | null; foundAtRevision: string; assignedTo: string | null; status: FindingStatus; createdAt: string; updatedAt: string;
  resolution: string | null; verificationEvidence: Evidence | null; reappearances: number;
}
export type Evidence = { kind: "test"; testResultId: string } | { kind: "review"; reviewId: string };
export interface Change { from: FindingStatus | null; to: FindingStatus; actor: string; reason: string | null; revision: string | null; at: string }

/** Same problem across attempts and sources: what it is and where, not how it was worded in numbers. */
export function findingFingerprint(f: Pick<NewFinding, "code" | "criterion" | "file" | "message">): string {
  const what = f.code ?? f.message.toLowerCase().replace(/\d+/g, "#").replace(/\s+/g, " ").trim();
  return createHash("sha256").update(JSON.stringify([what, f.criterion ?? "", f.file ?? ""])).digest("hex").slice(0, 16);
}

type Row = Record<string, string | number | null>;

export class FindingRegistry {
  ledger: Ledger;
  constructor(ledger: Ledger) {
    this.ledger = ledger;
  }
  private get store() {
    return this.ledger.store;
  }
  private rows(sql: string, ...p: string[]): Row[] {
    return this.store.db.prepare(sql).all(...p) as Row[];
  }
  private note(id: string, from: FindingStatus | null, to: FindingStatus, actor: string, reason: string | null, revision: string | null) {
    this.store.run("INSERT INTO ai_finding_history (finding_id, from_status, to_status, actor, reason, revision_id, at) VALUES (?,?,?,?,?,?,?)", id, from, to, actor, reason ? clean(reason) : null, revision, nowIso());
  }

  /** Engine side: a new problem, or another sighting of a known one. */
  report(n: NewFinding): Finding {
    return this.store.tx(() => {
      const f = this.upsert(n);
      if (n.testResultId) this.bind(f, n.testResultId, n.testCaseId ?? null, n.foundAtRevision);
      return f;
    });
  }
  /** Ties a finding to the exact suite (and case) that was red. */
  private bind(f: Finding, resultId: string, caseId: string | null, revision: string) {
    const r = this.rows("SELECT suite_id, identity, cases_json FROM ai_test_results WHERE id = ? AND run_id = ? AND revision_id = ? AND suite_id IS NOT NULL AND (failed > 0 OR errors > 0 OR outcome = 'FAILED')", resultId, f.executionId, revision)[0];
    const red = caseId === null || ["failed", "error"].includes((JSON.parse(String(r?.cases_json ?? "{}")) as Record<string, string>)[caseId]);
    if (!r || !red) throw new Error("A test binding needs a failed result of that suite and revision.");
    this.store.run("INSERT INTO ai_finding_tests (finding_id, suite_id, suite_identity, test_case_id, failed_result_id, failed_revision) VALUES (?,?,?,?,?,?)", f.id, String(r.suite_id), r.identity as string | null, caseId, resultId, revision);
  }
  testBinding(findingId: string): TestBinding | null {
    const r = this.rows("SELECT * FROM ai_finding_tests WHERE finding_id = ? ORDER BY id DESC LIMIT 1", findingId)[0];
    return r ? { findingId, suiteId: String(r.suite_id), suiteIdentity: r.suite_identity as string | null, testCaseId: r.test_case_id as string | null, failedResultId: String(r.failed_result_id), failedRevision: String(r.failed_revision), passedResultId: r.passed_result_id as string | null, passedRevision: r.passed_revision as string | null } : null;
  }
  /** Why this result does not prove the finding fixed, or null. */
  private refuted(b: TestBinding, executionId: string, resultId: string, head: string): string | null {
    const r = this.rows("SELECT v.* FROM ai_test_results v JOIN ai_runs x ON x.id = v.run_id AND x.evidence_epoch = v.epoch WHERE v.id = ? AND v.run_id = ? AND v.revision_id = ?", resultId, executionId, head)[0];
    if (!r) return "there is no valid result of the current revision";
    if (r.suite_id !== b.suiteId) return "it is another suite";
    if (!b.suiteIdentity || r.identity !== b.suiteIdentity) return "the suite changed identity";
    if (r.timed_out) return "the run timed out";
    if (b.testCaseId) return (JSON.parse(String(r.cases_json)) as Record<string, string>)[b.testCaseId] === "passed" ? null : "that test case did not pass";
    const before = this.rows("SELECT total FROM ai_test_results WHERE id = ?", b.failedResultId)[0];
    return this.ledger.testPassed(executionId, resultId, head) && Number(r.total) >= Number(before?.total ?? 0) ? null : "the suite did not pass complete";
  }
  private upsert(n: NewFinding): Finding {
    const fingerprint = findingFingerprint(n);
    const blocking = n.blocking ?? ORDER.indexOf(n.severity) >= ORDER.indexOf("medium");
    return this.store.tx(() => {
      const row = this.rows("SELECT * FROM ai_findings WHERE run_id = ? AND fingerprint = ?", n.executionId, fingerprint)[0];
      if (!row) {
        const id = randomUUID();
        this.store.run("INSERT INTO ai_findings (id, run_id, fingerprint, source, severity, blocking, criterion, message, file, line, found_revision, status, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,'DETECTED',?,?)",
          id, n.executionId, fingerprint, n.source, n.severity, blocking ? 1 : 0, n.criterion ?? null, clean(n.message), n.file ?? null, n.line ?? null, n.foundAtRevision, nowIso(), nowIso());
        this.note(id, null, "DETECTED", "engine", n.source, n.foundAtRevision);
        return this.get(id)!;
      }
      const was = toFinding(row);
      const worse = ORDER.indexOf(n.severity) > ORDER.indexOf(was.severity) ? n.severity : was.severity;
      this.store.run("UPDATE ai_findings SET severity = ?, blocking = ?, updated_at = ? WHERE id = ?", worse, blocking || was.blocking ? 1 : 0, nowIso(), was.id);
      if (["CORRECTED", "VERIFIED", "UNRESOLVED"].includes(was.status)) {
        this.store.run("UPDATE ai_findings SET status = 'DETECTED', reappearances = reappearances + 1, resolution = NULL, evidence_json = NULL WHERE id = ?", was.id);
        this.note(was.id, was.status, "DETECTED", "engine", "reappeared", n.foundAtRevision);
      } else this.note(was.id, was.status, was.status, "engine", "seen again", n.foundAtRevision);
      return this.get(was.id)!;
    });
  }

  private move(id: string, to: FindingStatus, actor: string, reason: string | null, revision: string | null, evidence: Evidence | null = null): Finding {
    return this.store.tx(() => {
      const f = this.get(id);
      if (!f || !NEXT[f.status].includes(to)) throw new Error(`Invalid finding transition: ${f?.status ?? "missing"} -> ${to}`);
      this.store.run("UPDATE ai_findings SET status = ?, resolution = ?, evidence_json = ?, updated_at = ? WHERE id = ?", to, reason ? clean(reason) : null, evidence ? JSON.stringify(evidence) : null, nowIso(), id);
      this.note(id, f.status, to, actor, reason, revision);
      return this.get(id)!;
    });
  }

  assign(id: string, agentId: string): Finding {
    this.store.run("UPDATE ai_findings SET assigned_to = ?, updated_at = ? WHERE id = ?", agentId, nowIso(), id);
    return this.move(id, "INVESTIGATING", "engine", `assigned to ${agentId}`, null);
  }
  /** A later judgement says it is still there. */
  reopen(id: string, reason: string, revision: string): Finding {
    const f = this.get(id)!;
    return f.status === "CORRECTED" ? this.move(id, "DETECTED", "engine", reason, revision) : f;
  }
  /** The only thing an agent's word can do. */
  claimCorrected(id: string, invocationId: string): Finding {
    const inv = this.ledger.invocation(invocationId);
    if (!inv || inv.status !== "COMPLETED" || inv.executionId !== this.get(id)?.executionId) throw new Error("A completed invocation of this execution is required.");
    return this.move(id, "CORRECTED", `agent:${inv.agentId}`, "declared by the agent", inv.outputRevision);
  }
  /**
   * Engine only. A test proves a finding fixed when it is the test bound to it that now passes. A review proves it
   * only by naming the finding as RESOLVED; a general approval says nothing about it.
   */
  verify(id: string, evidence: Evidence): Finding {
    const f = this.get(id);
    const head = f && this.ledger.head(f.executionId);
    if (!f || !head) throw new Error("No revision to verify against.");
    if (head === f.foundAtRevision) throw new Error("The code has not changed since the problem was found.");
    const binding = this.testBinding(id);
    if (evidence.kind === "test") {
      const why = !binding ? "no test is bound to this finding" : binding.failedRevision === head ? "the revision is the one that failed" : this.refuted(binding, f.executionId, evidence.testResultId, head);
      if (why) throw new Error(`The evidence does not prove it: ${why}.`);
    } else {
      // What a test found, only that test can clear.
      if (binding) throw new Error("A finding bound to a test is verified by that test.");
      if (this.ledger.findingVerdict(f.executionId, evidence.reviewId, head, id) !== "RESOLVED") throw new Error("That review does not say this finding is resolved on this revision.");
    }
    return this.store.tx(() => {
      // Observed by the engine or an independent review: it needs no claim from anyone.
      if (f.status === "DETECTED" || f.status === "INVESTIGATING") this.move(id, "CORRECTED", "engine", `observed by ${evidence.kind}`, head);
      const done = this.move(id, "VERIFIED", "engine", null, head, evidence);
      if (evidence.kind === "test") this.store.run("UPDATE ai_finding_tests SET passed_result_id = ?, passed_revision = ? WHERE id = (SELECT MAX(id) FROM ai_finding_tests WHERE finding_id = ?)", evidence.testResultId, head, id);
      return done;
    });
  }
  unresolved(id: string, reason: string): Finding {
    return this.move(id, "UNRESOLVED", "engine", reason, null);
  }
  /** Accepting a problem or calling it false takes a person and a reason. */
  dismiss(id: string, to: "ACCEPTED" | "FALSE_POSITIVE", authority: { kind: "human"; reason: string }): Finding {
    if (authority?.kind !== "human" || !authority.reason?.trim()) throw new Error("Only a person, with a reason, can dismiss a finding.");
    return this.move(id, to, "human", authority.reason, this.ledger.head(this.get(id)?.executionId ?? ""));
  }

  get(id: string): Finding | null {
    const r = this.rows("SELECT * FROM ai_findings WHERE id = ?", id)[0];
    return r ? toFinding(r) : null;
  }
  list(executionId: string): Finding[] {
    return this.rows("SELECT * FROM ai_findings WHERE run_id = ? ORDER BY created_at, rowid", executionId).map(toFinding);
  }
  history(id: string): Change[] {
    return this.rows("SELECT * FROM ai_finding_history WHERE finding_id = ? ORDER BY seq", id).map((r) => ({
      from: r.from_status as FindingStatus | null, to: r.to_status as FindingStatus, actor: String(r.actor), reason: r.reason as string | null, revision: r.revision_id as string | null, at: String(r.at),
    }));
  }
}

function toFinding(r: Row): Finding {
  const s = (v: string | number | null) => (v === null ? null : String(v));
  return {
    id: String(r.id), executionId: String(r.run_id), fingerprint: String(r.fingerprint), source: r.source as FindingSource, severity: r.severity as Severity, blocking: !!r.blocking,
    criterion: s(r.criterion), message: String(r.message), file: s(r.file), line: r.line === null ? null : Number(r.line), foundAtRevision: String(r.found_revision), assignedTo: s(r.assigned_to),
    status: r.status as FindingStatus, createdAt: String(r.created_at), updatedAt: String(r.updated_at), resolution: s(r.resolution),
    verificationEvidence: r.evidence_json ? (JSON.parse(String(r.evidence_json)) as Evidence) : null, reappearances: Number(r.reappearances),
  };
}
