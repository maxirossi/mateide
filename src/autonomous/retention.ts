// How long prompts are kept, per project, and how they are removed. A content shared with anything that stays is never
// touched. Requirements, instructions, decisions and findings are the work's own record and are not prompts.
import { existsSync, rmSync } from "node:fs";
import { join } from "node:path";
import { DISABLED_HASH, removedBlob } from "./content.ts";
import { rows } from "./lineage.ts";
import type { RetentionMode } from "./provenance.ts";
import { nowIso, type Store } from "./store.ts";

export const RETENTION_MODES: readonly RetentionMode[] = ["FULL_REDACTED", "HASH_ONLY", "DISABLED"];
export interface RetentionPolicy { mode: RetentionMode; maxAgeDays: number | null }

/** Columns of a snapshot whose text follows the policy. */
const TEXT = ["prompt_template_hash", "effective_prompt_hash", "system_prompt_hash", "validation_policy_hash", "shared_contract_hash", "response_hash"];
const OTHER = ["agent_definition_hash", "context_manifest_hash", "tools_hash", "permissions_hash", "provider_config_hash"];
const USES = [...TEXT, ...OTHER].map((c) => `SELECT ${c} AS hash, invocation_id FROM ai_invocation_snapshots`).join(" UNION ") + " UNION SELECT hash, invocation_id FROM ai_snapshot_refs";

export class Retention {
  store: Store;
  constructor(store: Store) {
    this.store = store;
  }

  policy(workspaceId: string): RetentionPolicy {
    const r = rows(this.store, "SELECT mode, max_age_days FROM ai_retention WHERE workspace_id = ?", workspaceId)[0];
    return r ? { mode: r.mode as RetentionMode, maxAgeDays: r.max_age_days as number | null } : { mode: "FULL_REDACTED", maxAgeDays: null };
  }
  set(workspaceId: string, p: RetentionPolicy) {
    if (!RETENTION_MODES.includes(p.mode) || (p.maxAgeDays !== null && !(Number.isInteger(p.maxAgeDays) && p.maxAgeDays >= 0))) throw new Error("Invalid retention policy.");
    this.store.run("INSERT INTO ai_retention (workspace_id, mode, max_age_days, updated_at) VALUES (?,?,?,?) ON CONFLICT(workspace_id) DO UPDATE SET mode = excluded.mode, max_age_days = excluded.max_age_days, updated_at = excluded.updated_at",
      workspaceId, p.mode, p.maxAgeDays, nowIso());
  }

  /** Removes the text of the prompts older than the project's limit. Hashes and records stay. */
  expire(workspaceId: string, now = new Date()): number {
    const { maxAgeDays } = this.policy(workspaceId);
    if (maxAgeDays === null) return 0;
    const cutoff = new Date(now.getTime() - maxAgeDays * 86_400_000).toISOString();
    return this.remove("SELECT s.invocation_id FROM ai_invocation_snapshots s JOIN ai_runs r ON r.id = s.run_id WHERE r.workspace_id = ? AND s.outcome IS NOT NULL AND s.created_at <= ?", workspaceId, cutoff);
  }
  /** Removes the text of one execution's prompts, keeping its history. */
  forget(executionId: string): number {
    return this.remove("SELECT invocation_id FROM ai_invocation_snapshots WHERE run_id = ?", executionId);
  }

  private remove(selection: string, ...p: string[]): number {
    const removed = this.store.tx(() => {
      // A content goes only when every record that uses it as text is in the selection.
      const targets = rows(this.store, `WITH chosen AS (${selection}), uses AS (${USES}),
        text_uses AS (${TEXT.map((c) => `SELECT ${c} AS hash FROM ai_invocation_snapshots WHERE invocation_id IN (SELECT * FROM chosen)`).join(" UNION ")} UNION SELECT hash FROM ai_snapshot_refs WHERE invocation_id IN (SELECT * FROM chosen))
        SELECT c.hash FROM ai_contents c WHERE c.hash != '${DISABLED_HASH}' AND c.hash IN (SELECT hash FROM text_uses)
          AND NOT EXISTS (SELECT 1 FROM uses u WHERE u.hash = c.hash AND u.invocation_id NOT IN (SELECT * FROM chosen))
          AND c.hash NOT IN (SELECT definition_hash FROM ai_agent_versions)`, ...p).map((r) => String(r.hash));
      const placeholder = removedBlob(this.store.db);
      let n = 0;
      for (const hash of targets) n += this.store.run("UPDATE ai_contents SET stored_hash = ?, redacted = 0 WHERE hash = ? AND stored_hash != ?", placeholder, hash, placeholder);
      // What the provider answered and what was read from it goes with the prompt.
      this.store.run(`DELETE FROM ai_invocation_results WHERE invocation_id IN (${selection})`, ...p);
      this.store.run(`UPDATE ai_invocations SET declared_json = NULL WHERE id IN (${selection})`, ...p);
      this.purge();
      return n;
    });
    this.flush();
    return removed;
  }

  /** Deletes contents nothing refers to any more. */
  purge() {
    this.store.tx(() => {
      this.store.run(`DELETE FROM ai_contents WHERE hash NOT IN (SELECT hash FROM (${USES}) WHERE hash IS NOT NULL) AND hash NOT IN (SELECT definition_hash FROM ai_agent_versions)`);
      this.store.run(`DELETE FROM ai_blobs WHERE hash NOT IN (SELECT stored_hash FROM ai_contents)
        AND hash NOT IN (SELECT json_extract(f.value, '$.hash') FROM ai_execution_checkpoints c, json_each(c.files_json) f)`);
    });
  }
  /** Deleted bytes are overwritten (secure_delete); this also empties the write-ahead log. */
  private flush() {
    this.store.db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  }

  /** Removes an execution and what only it used. One with branches stays: they are built on it. */
  deleteExecution(executionId: string, stagingRoot?: string) {
    if (rows(this.store, "SELECT 1 FROM ai_branches WHERE parent_run_id = ?", executionId).length) throw new Error("Other executions branch from this one; delete them first.");
    const run = rows(this.store, "SELECT status, state FROM ai_runs WHERE id = ?", executionId)[0];
    if (!run) throw new Error("Unknown execution.");
    if (rows(this.store, "SELECT 1 FROM ai_invocations WHERE run_id = ? AND status IN ('PENDING','RUNNING')", executionId).length) throw new Error("An invocation is still open.");
    this.store.tx(() => {
      this.store.run("DELETE FROM ai_runs WHERE id = ?", executionId);
      this.purge();
    });
    this.flush();
    if (stagingRoot && /^[0-9a-f-]{36}$/.test(executionId) && existsSync(join(stagingRoot, executionId))) rmSync(join(stagingRoot, executionId), { recursive: true, force: true });
  }
}
