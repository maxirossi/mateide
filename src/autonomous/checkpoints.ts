// What a person will need to step in later: restorable checkpoints, branches that leave the original untouched, and a
// record of every human decision. No UI, no parallel execution and no restoring over an existing folder.
import { createHash, randomUUID } from "node:crypto";
import { chmodSync, closeSync, constants, mkdirSync, openSync, readdirSync, readFileSync, readlinkSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { looksSensitive } from "../decisions/redact.ts";
import { FINAL, type ExecutionController, type State } from "./execution.ts";
import type { Finding, TestBinding } from "./findings.ts";
import { clean } from "./ledger.ts";
import { PRODUCT, snapshot, type Revision } from "./revision.ts";
import { Retention } from "./retention.ts";
import { nowIso } from "./store.ts";

export const ACTIONS = ["PAUSE", "RESUME", "RETRY", "OVERRIDE", "FORK", "REPLAN", "REJECT", "APPROVE"] as const;
export type Action = (typeof ACTIONS)[number];
const MAX_FILE = 5 * 1024 * 1024;
const MAX_INSTRUCTIONS = 8000;
const DEPENDENCIES = /(^|\/)(node_modules|\.?venv|vendor)(\/|$)/;

interface StoredFile { hash: string; link: boolean; executable: boolean; protected: boolean }
export interface ExecutionCheckpoint {
  id: string; executionId: string; sequence: number; taskId: string | null; planVersion: number | null; revisionId: string; state: State;
  completedTasks: string[]; pendingTasks: string[]; openFindings: (Finding & { binding: TestBinding | null })[]; artifactReferences: { path: string; hash: string }[];
  files: Record<string, StoredFile>; omitted: { path: string; reason: string }[]; restorable: boolean; createdAt: string;
}
export interface ExecutionBranch { id: string; executionId: string; parentExecutionId: string; parentCheckpointId: string; forkRevisionId: string; name: string; reason: string; createdBy: string; createdAt: string }
export const SCOPES = ["CURRENT_TASK", "CURRENT_PHASE", "REMAINING_EXECUTION", "BRANCH"] as const;
export type Scope = (typeof SCOPES)[number];
export interface HumanIntervention { id: string; executionId: string; checkpointId: string | null; taskId: string | null; action: Action; instructions: string; createdBy: string; createdAt: string; scope: Scope; phase: State | null }

type Row = Record<string, string | number | null | Uint8Array>;
const sha = (data: Buffer | string) => createHash("sha256").update(data).digest("hex");

/** Agents have no way to reach these operations; this also refuses one passing itself off as the author. */
export function person(createdBy: string) {
  if (!createdBy?.trim() || /^(agent:|mate-)/.test(createdBy)) throw new Error("Only a person can intervene.");
}
function readNoFollow(path: string): Buffer {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    return readFileSync(fd);
  } finally {
    closeSync(fd);
  }
}
const inside = (root: string, path: string) => path === root || path.startsWith(root + sep);
function walk(root: string, at = root): string[] {
  return readdirSync(at, { withFileTypes: true }).flatMap((d) => {
    const full = join(at, d.name);
    if (d.isDirectory()) return d.name === "__pycache__" ? [] : walk(root, full);
    return d.isFile() ? [relative(root, full).split(sep).join("/")] : [];
  });
}

export class HumanControl {
  c: ExecutionController;
  constructor(controller: ExecutionController) {
    this.c = controller;
  }
  private rows(sql: string, ...p: (string | number | null)[]): Row[] {
    return this.c.store.db.prepare(sql).all(...p) as Row[];
  }
  private lineage(executionId: string): string[] {
    const parent = this.branch(executionId)?.parentExecutionId;
    return parent ? [executionId, ...this.lineage(parent)] : [executionId];
  }

  /** `current` must be the head revision: a checkpoint of something else would not match its own evidence. */
  checkpoint(executionId: string, current: Revision, o: { taskId?: string | null; completedTasks?: string[]; protectedDir?: string } = {}): ExecutionCheckpoint {
    const v = this.c.view(executionId);
    if (current.revisionId !== v.head) throw new Error("The workspace is not at the recorded revision.");
    const root = realpathSync(this.c.store.getRun(executionId)!.workspacePath);
    const plan = this.c.plan(executionId);
    const tasks = plan?.tasks.map((t) => t.id) ?? [];
    const done = o.completedTasks ?? [];
    if (done.some((t) => !tasks.includes(t)) || (o.taskId && !tasks.includes(o.taskId))) throw new Error("Unknown task.");
    const files: Record<string, StoredFile> = {};
    const blobs = new Map<string, Buffer>();
    const omitted: { path: string; reason: string }[] = [];
    const keep = (path: string, data: Buffer, file: Omit<StoredFile, "hash">) => {
      const name = path.split("/").pop()!;
      if (!file.link && data.length > MAX_FILE) return void omitted.push({ path, reason: "too large" });
      if (/^\.env($|\.(?!example|sample|template))/.test(name) || (!data.includes(0) && looksSensitive(data.toString("utf8")))) return void omitted.push({ path, reason: "may hold a secret" });
      const hash = sha(data);
      blobs.set(hash, data);
      files[`${file.protected ? "protected:" : ""}${path}`] = { hash, ...file };
    };
    for (const e of current.entries) {
      if (!PRODUCT.includes(e.category)) continue;
      if (DEPENDENCIES.test(e.path)) {
        omitted.push({ path: e.path, reason: "installed dependency" });
        continue;
      }
      const full = join(root, e.path);
      if (!inside(root, realpathSync(dirname(full)))) throw new Error(`Outside the workspace: ${e.path}`);
      if (e.type === "link") {
        const target = readlinkSync(full);
        if (e.outside || sha(`link:${target}`) !== e.hash) omitted.push({ path: e.path, reason: e.outside ? "link outside the workspace" : "changed while reading" });
        else keep(e.path, Buffer.from(target), { link: true, executable: false, protected: false });
      } else if (e.type === "file") {
        const data = readNoFollow(full);
        if (sha(data) !== e.hash) throw new Error(`${e.path} changed while the checkpoint was taken.`);
        keep(e.path, data, { link: false, executable: !!e.executable, protected: false });
      } else omitted.push({ path: e.path, reason: "not a regular file" });
    }
    if (o.protectedDir) for (const path of walk(o.protectedDir)) keep(path, readNoFollow(join(o.protectedDir, path)), { link: false, executable: false, protected: true });
    const id = randomUUID();
    const planVersion = (this.rows("SELECT MAX(version) AS v FROM ai_plans WHERE run_id = ?", executionId)[0].v as number | null) ?? null;
    const open = this.c.findings.list(executionId).filter((f) => !["VERIFIED", "ACCEPTED", "FALSE_POSITIVE"].includes(f.status)).map((f) => ({ ...f, binding: this.c.findings.testBinding(f.id) }));
    const artifacts = current.entries.filter((e) => e.category === "artifact" || e.category === "evidence").map((e) => ({ path: e.path, hash: e.hash }));
    this.c.store.tx(() => {
      // Content addressed: the same file in ten checkpoints is stored once.
      for (const [hash, data] of blobs) this.c.store.db.prepare("INSERT OR IGNORE INTO ai_blobs (hash, data) VALUES (?,?)").run(hash, data);
      this.c.store.run("INSERT INTO ai_execution_checkpoints (id, run_id, sequence, task_id, plan_version, revision_id, state, completed_json, pending_json, findings_json, artifacts_json, files_json, omitted_json, restorable, created_at) VALUES (?,?,(SELECT COALESCE(MAX(sequence), 0) + 1 FROM ai_execution_checkpoints WHERE run_id = ?),?,?,?,?,?,?,?,?,?,?,?,?)",
        id, executionId, executionId, o.taskId ?? null, planVersion, current.revisionId, v.state, JSON.stringify(done), JSON.stringify(tasks.filter((t) => !done.includes(t))), JSON.stringify(open), JSON.stringify(artifacts), JSON.stringify(files), JSON.stringify(omitted), omitted.length ? 0 : 1, nowIso());
    });
    return this.get(id)!;
  }
  get(checkpointId: string): ExecutionCheckpoint | null {
    const r = this.rows("SELECT * FROM ai_execution_checkpoints WHERE id = ?", checkpointId)[0];
    if (!r) return null;
    const json = <T>(k: string) => JSON.parse(String(r[k])) as T;
    return {
      id: String(r.id), executionId: String(r.run_id), sequence: Number(r.sequence), taskId: r.task_id as string | null, planVersion: r.plan_version as number | null, revisionId: String(r.revision_id), state: r.state as State,
      completedTasks: json("completed_json"), pendingTasks: json("pending_json"), openFindings: json("findings_json"), artifactReferences: json("artifacts_json"), files: json("files_json"), omitted: json("omitted_json"), restorable: !!r.restorable, createdAt: String(r.created_at),
    };
  }
  list(executionId: string): ExecutionCheckpoint[] {
    return this.rows("SELECT id FROM ai_execution_checkpoints WHERE run_id = ? ORDER BY sequence", executionId).map((r) => this.get(String(r.id))!);
  }

  /** Writes a checkpoint into EMPTY folders. It never writes over anything. */
  materialize(checkpointId: string, workspace: string, protectedDir?: string) {
    const cp = this.get(checkpointId);
    if (!cp?.restorable) throw new Error("That checkpoint cannot be restored completely.");
    const roots = { false: realpathSync(workspace), true: protectedDir ? realpathSync(protectedDir) : null };
    for (const dir of Object.values(roots)) if (dir && readdirSync(dir).length) throw new Error("The destination must be empty.");
    // Links last, so that nothing is ever written through one.
    for (const [key, f] of Object.entries(cp.files).sort((a, b) => Number(a[1].link) - Number(b[1].link))) {
      const root = roots[`${f.protected}`];
      if (!root) throw new Error("The checkpoint has protected tests and no folder was given for them.");
      const path = f.protected ? key.slice("protected:".length) : key;
      const full = resolve(root, path);
      if (!inside(root, full) || full === root) throw new Error(`Unsafe path in checkpoint: ${path}`);
      const data = Buffer.from(this.c.store.db.prepare("SELECT data FROM ai_blobs WHERE hash = ?").get(f.hash)!.data as Uint8Array);
      if (sha(data) !== f.hash) throw new Error("The stored content is damaged.");
      mkdirSync(dirname(full), { recursive: true });
      if (!inside(root, realpathSync(dirname(full)))) throw new Error(`Unsafe path in checkpoint: ${path}`);
      if (f.link) {
        const target = data.toString();
        if (isAbsolute(target) || !inside(root, resolve(dirname(full), target))) throw new Error(`Unsafe link in checkpoint: ${path}`);
        symlinkSync(target, full);
      } else {
        writeFileSync(full, data, { flag: "wx" });
        if (f.executable) chmodSync(full, 0o755);
      }
    }
  }

  /**
   * A new execution that starts from a checkpoint, in its own folder and with its own budget. The parent is only read.
   * Test results, reviews, QA and approvals are not copied: the child has to earn its own.
   */
  fork(o: { executionId: string; checkpointId: string; name: string; reason: string; createdBy: string; instructions?: string; workspaceId: string; workspacePath: string; protectedDir?: string }): ExecutionBranch {
    person(o.createdBy);
    if ((o.instructions ?? o.reason).length > MAX_INSTRUCTIONS) throw new Error(`Instructions are limited to ${MAX_INSTRUCTIONS} characters.`);
    if (!o.name.trim() || !o.reason.trim()) throw new Error("A branch needs a name and a reason.");
    const cp = this.get(o.checkpointId);
    if (!cp || cp.executionId !== o.executionId) throw new Error("The checkpoint is not of that execution.");
    const parent = this.c.store.getRun(o.executionId)!;
    const from = realpathSync(parent.workspacePath);
    const to = realpathSync(o.workspacePath);
    if (inside(from, to) || inside(to, from)) throw new Error("A branch needs a folder of its own, outside the original.");
    this.materialize(cp.id, to, o.protectedDir);
    const original = this.c.ledger.revision(cp.executionId, cp.revisionId)!;
    const copy = snapshot(to, "fork");
    if (copy.sourceHash !== original.sourceHash || copy.testHash !== original.testHash || copy.configurationHash !== original.configurationHash) throw new Error("The restored copy does not match the checkpoint.");
    return this.c.store.tx(() => {
      const contract = this.c.contract(o.executionId);
      // A branch never keeps more text than the execution it comes from.
      const retention = new Retention(this.c.store);
      const policy = retention.policy(parent.workspaceId);
      if (policy.mode !== "FULL_REDACTED" && retention.policy(o.workspaceId).mode === "FULL_REDACTED") retention.set(o.workspaceId, policy);
      const child = this.c.create({ workspaceId: o.workspaceId, workspacePath: to, prompt: this.c.requirement(o.executionId), model: parent.model, budget: contract.budget, smoke: contract.smoke, provider: (JSON.parse(parent.paramsJson) as { provider?: string }).provider });
      this.c.ledger.recordRevision(child, original);
      for (const f of cp.openFindings) {
        const found = this.c.ledger.revision(cp.executionId, f.foundAtRevision);
        if (found) this.c.ledger.recordRevision(child, found);
        const id = randomUUID();
        this.c.store.run("INSERT INTO ai_findings (id, run_id, fingerprint, source, severity, blocking, criterion, message, file, line, found_revision, status, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,'DETECTED',?,?)",
          id, child, f.fingerprint, f.source, f.severity, f.blocking ? 1 : 0, f.criterion, f.message, f.file, f.line, f.foundAtRevision, nowIso(), nowIso());
        const b = f.binding;
        if (b) this.c.store.run("INSERT INTO ai_finding_tests (finding_id, suite_id, suite_identity, test_case_id, failed_result_id, failed_revision) VALUES (?,?,?,?,?,?)", id, b.suiteId, b.suiteIdentity, b.testCaseId, b.failedResultId, b.failedRevision);
      }
      this.c.ledger.recordRevision(child, original);
      const id = randomUUID();
      this.c.store.run("INSERT INTO ai_branches (id, run_id, parent_run_id, parent_checkpoint_id, fork_revision, name, reason, created_by, created_at) VALUES (?,?,?,?,?,?,?,?,?)",
        id, child, o.executionId, cp.id, cp.revisionId, clean(o.name, 200), clean(o.reason), o.createdBy, nowIso());
      this.record({ executionId: child, checkpointId: cp.id, taskId: cp.taskId, action: "FORK", instructions: o.instructions ?? o.reason, createdBy: o.createdBy, scope: "BRANCH", phase: null });
      return this.branch(child)!;
    });
  }
  branch(executionId: string): ExecutionBranch | null {
    const r = this.rows("SELECT * FROM ai_branches WHERE run_id = ?", executionId)[0];
    return r ? { id: String(r.id), executionId, parentExecutionId: String(r.parent_run_id), parentCheckpointId: String(r.parent_checkpoint_id), forkRevisionId: String(r.fork_revision), name: String(r.name), reason: String(r.reason), createdBy: String(r.created_by), createdAt: String(r.created_at) } : null;
  }

  private record(i: Omit<HumanIntervention, "id" | "createdAt">): HumanIntervention {
    const id = randomUUID();
    const mode = new Retention(this.c.store).policy(this.c.store.getRun(i.executionId)!.workspaceId).mode;
    const kept = mode === "FULL_REDACTED" || !i.instructions ? clean(i.instructions, MAX_INSTRUCTIONS) : `[instruction not kept: ${mode}]`;
    if (mode !== "FULL_REDACTED" && i.instructions) this.c.store.vault.set(`int:${id}`, i.instructions);
    const full = { ...i, id, instructions: kept, createdAt: nowIso() };
    this.c.store.run("INSERT INTO ai_interventions (id, run_id, checkpoint_id, task_id, action, instructions, created_by, created_at, scope, phase) VALUES (?,?,?,?,?,?,?,?,?,?)",
      full.id, full.executionId, full.checkpointId, full.taskId, full.action, full.instructions, full.createdBy, full.createdAt, full.scope, full.phase);
    return full;
  }
  interventions(executionId: string): HumanIntervention[] {
    return this.rows("SELECT * FROM ai_interventions WHERE run_id = ? ORDER BY rowid", executionId).map((r) => ({ id: String(r.id), executionId, checkpointId: r.checkpoint_id as string | null, taskId: r.task_id as string | null, action: r.action as Action, instructions: String(r.instructions), createdBy: String(r.created_by), createdAt: String(r.created_at), scope: (r.scope ?? "REMAINING_EXECUTION") as Scope, phase: (r.phase ?? null) as State | null }));
  }

  /**
   * One human decision: applied and recorded in the same transaction. RETRY, REPLAN and REJECT need a stopped execution
   * and void the evidence gathered so far.
   */
  intervene(i: { executionId: string; action: Exclude<Action, "FORK">; createdBy: string; instructions?: string; checkpointId?: string; taskId?: string; criterion?: string; findingId?: string; current?: Revision; scope?: Scope }): HumanIntervention {
    person(i.createdBy);
    const v = this.c.view(i.executionId);
    const text = i.instructions?.trim() ?? "";
    if (text.length > MAX_INSTRUCTIONS) throw new Error(`Instructions are limited to ${MAX_INSTRUCTIONS} characters.`);
    if (FINAL.includes(v.state)) throw new Error("A finished execution can only be forked.");
    if (!ACTIONS.includes(i.action) || (i.action as Action) === "FORK") throw new Error("Unknown action.");
    if (i.checkpointId) {
      const cp = this.get(i.checkpointId);
      if (!cp || !this.lineage(i.executionId).includes(cp.executionId)) throw new Error("The checkpoint belongs to an unrelated execution.");
    }
    if (i.taskId && !this.c.plan(i.executionId)?.tasks.some((t) => t.id === i.taskId)) throw new Error("Unknown task.");
    if (["RETRY", "REPLAN", "REJECT", "OVERRIDE", "APPROVE"].includes(i.action) && !text) throw new Error("Say why.");
    const scope: Scope = i.scope ?? (i.taskId ? "CURRENT_TASK" : "REMAINING_EXECUTION");
    if (!SCOPES.includes(scope)) throw new Error("Unknown scope.");
    if (scope === "CURRENT_TASK" && !i.taskId) throw new Error("Name the task the instruction is about.");
    const phase = v.state === "PAUSED" || v.state === "BLOCKED" ? v.resumeTo : v.state;
    return this.c.store.tx(() => {
      if (i.action === "PAUSE") this.c.pause(i.executionId, "user");
      else if (i.action === "RESUME") {
        if (!i.current) throw new Error("Resuming needs the current revision.");
        this.c.resume(i.executionId, i.current);
      } else if (i.action === "APPROVE") this.c.approve(i.executionId, i.criterion!, { kind: "human", reason: text });
      else if (i.action === "OVERRIDE") {
        if (this.c.findings.get(i.findingId!)?.executionId !== i.executionId) throw new Error("Name a finding of this execution.");
        this.c.findings.dismiss(i.findingId!, "ACCEPTED", { kind: "human", reason: text });
      } else {
        if (v.state !== "PAUSED" && v.state !== "BLOCKED") throw new Error("Pause the execution first.");
        this.c.store.run("UPDATE ai_runs SET evidence_epoch = evidence_epoch + 1, retest = 1 WHERE id = ?", i.executionId);
        if (i.action === "REPLAN" && v.resumeTo !== "CREATED") this.c.store.run("UPDATE ai_runs SET resume_to = 'PLANNING' WHERE id = ?", i.executionId);
      }
      return this.record({ executionId: i.executionId, checkpointId: i.checkpointId ?? null, taskId: i.taskId ?? null, action: i.action, instructions: text, createdBy: i.createdBy, scope, phase });
    });
  }
}
