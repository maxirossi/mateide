// ai.sqlite: history, permissions and usage of autonomous runs. Separate from the notes database, so removing the
// feature is deleting one file. Timestamps are UTC ISO strings.
import { randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, copyFileSync, renameSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { NOT_KEPT, recordAgentVersion, REMOVED, sha256 } from "./content.ts";
import { assertRunTransition, assertTaskTransition } from "./machine.ts";
import { ACTIVE_RUN_STATUSES, type AgentProfile, type EventType, type ProviderId, type RunEvent, type RunInfo, type RunStatus, type RunSummary, type TaskStatus, type TaskView, type UsageTotals } from "./types.ts";

export const SCHEMA_VERSION = 11;
export const nowIso = () => new Date().toISOString();
const ACTIVE = ACTIVE_RUN_STATUSES.map((s) => `'${s}'`).join(",");

export const MIGRATIONS: string[] = [
  `
  CREATE TABLE ai_runs (id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, workspace_path TEXT NOT NULL, prompt TEXT NOT NULL, model TEXT NOT NULL,
    params_json TEXT NOT NULL, status TEXT NOT NULL, reason TEXT, created_at TEXT NOT NULL, ended_at TEXT, active_ms INTEGER NOT NULL DEFAULT 0, summary_json TEXT);
  CREATE UNIQUE INDEX ai_runs_one_active ON ai_runs (workspace_id) WHERE status IN (${ACTIVE});
  CREATE TABLE ai_tasks (id TEXT PRIMARY KEY, run_id TEXT NOT NULL REFERENCES ai_runs(id) ON DELETE CASCADE, task_key TEXT NOT NULL, position INTEGER NOT NULL,
    title TEXT NOT NULL, description TEXT NOT NULL, depends_json TEXT NOT NULL, criteria_json TEXT NOT NULL, files_json TEXT NOT NULL,
    status TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, qa_sha TEXT, UNIQUE (run_id, task_key));
  CREATE TABLE ai_task_attempts (id TEXT PRIMARY KEY, task_id TEXT NOT NULL REFERENCES ai_tasks(id) ON DELETE CASCADE, n INTEGER NOT NULL, status TEXT NOT NULL,
    patch_hash TEXT, error_signature TEXT, evidence_json TEXT, feedback TEXT, started_at TEXT NOT NULL, ended_at TEXT);
  CREATE TABLE ai_agent_profiles (id TEXT PRIMARY KEY, definition_json TEXT NOT NULL, updated_at TEXT NOT NULL);
  CREATE TABLE ai_messages (id TEXT PRIMARY KEY, run_id TEXT NOT NULL REFERENCES ai_runs(id) ON DELETE CASCADE, task_id TEXT, agent_id TEXT NOT NULL,
    kind TEXT NOT NULL, content TEXT NOT NULL, created_at TEXT NOT NULL);
  CREATE TABLE ai_tool_executions (id TEXT PRIMARY KEY, run_id TEXT NOT NULL REFERENCES ai_runs(id) ON DELETE CASCADE, task_id TEXT, attempt_id TEXT,
    agent_id TEXT NOT NULL, tool TEXT NOT NULL, args_json TEXT NOT NULL, status TEXT NOT NULL, result_json TEXT, started_at TEXT NOT NULL, ended_at TEXT);
  CREATE TABLE ai_permissions (id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, agent_id TEXT NOT NULL, capability TEXT NOT NULL, resource_scope TEXT NOT NULL,
    decision TEXT NOT NULL CHECK (decision IN ('allow','deny')), persistence_scope TEXT NOT NULL CHECK (persistence_scope IN ('once','run','workspace')),
    run_id TEXT, created_at TEXT NOT NULL, expires_at TEXT, revoked_at TEXT, consumed_at TEXT);
  CREATE INDEX ai_permissions_lookup ON ai_permissions (workspace_id, agent_id, capability);
  CREATE TABLE ai_permission_events (id TEXT PRIMARY KEY, permission_id TEXT, run_id TEXT, workspace_id TEXT NOT NULL, agent_id TEXT NOT NULL,
    capability TEXT NOT NULL, event TEXT NOT NULL, detail TEXT NOT NULL, at TEXT NOT NULL);
  CREATE TABLE ai_usage (request_id TEXT PRIMARY KEY, run_id TEXT NOT NULL REFERENCES ai_runs(id) ON DELETE CASCADE, task_id TEXT, agent_id TEXT NOT NULL,
    model TEXT NOT NULL, workspace_id TEXT NOT NULL, status TEXT NOT NULL, at TEXT NOT NULL,
    input_tokens INTEGER, output_tokens INTEGER, estimated_input INTEGER NOT NULL, estimated_output INTEGER NOT NULL,
    prompt_eval_ms INTEGER, eval_ms INTEGER, load_ms INTEGER, total_ms INTEGER, ttft_ms INTEGER);
  CREATE TABLE ai_run_events (seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE, run_id TEXT NOT NULL REFERENCES ai_runs(id) ON DELETE CASCADE,
    type TEXT NOT NULL, task_id TEXT, agent_id TEXT, attempt_id TEXT, at TEXT NOT NULL, data_json TEXT NOT NULL);
  CREATE TABLE ai_artifacts (run_id TEXT NOT NULL REFERENCES ai_runs(id) ON DELETE CASCADE, task_id TEXT, path TEXT NOT NULL, sha256 TEXT NOT NULL,
    bytes INTEGER NOT NULL, updated_at TEXT NOT NULL, PRIMARY KEY (run_id, path));
  `,
  `
  CREATE TABLE ai_contracts (run_id TEXT PRIMARY KEY REFERENCES ai_runs(id) ON DELETE CASCADE, contract_json TEXT NOT NULL, created_at TEXT NOT NULL);
  CREATE TRIGGER ai_contracts_immutable BEFORE UPDATE ON ai_contracts BEGIN SELECT RAISE(ABORT, 'the requirement contract is immutable'); END;
  CREATE TABLE ai_progress (seq INTEGER PRIMARY KEY AUTOINCREMENT, run_id TEXT NOT NULL REFERENCES ai_runs(id) ON DELETE CASCADE, at TEXT NOT NULL, data_json TEXT NOT NULL);
  `,
  `
  CREATE TABLE ai_memory (id INTEGER PRIMARY KEY AUTOINCREMENT, run_id TEXT NOT NULL REFERENCES ai_runs(id) ON DELETE CASCADE, workspace_id TEXT NOT NULL,
    fingerprint TEXT NOT NULL, category TEXT NOT NULL, context TEXT NOT NULL, agent_id TEXT NOT NULL, strategy TEXT NOT NULL, outcome TEXT NOT NULL,
    resolved INTEGER NOT NULL, change_sha TEXT, attempt INTEGER NOT NULL, requirements_json TEXT NOT NULL, evidence TEXT NOT NULL, at TEXT NOT NULL);
  CREATE INDEX ai_memory_lookup ON ai_memory (workspace_id, fingerprint);
  CREATE TABLE ai_checkpoints (seq INTEGER PRIMARY KEY AUTOINCREMENT, run_id TEXT NOT NULL REFERENCES ai_runs(id) ON DELETE CASCADE, at TEXT NOT NULL,
    reason TEXT NOT NULL, score_json TEXT NOT NULL, files_json TEXT NOT NULL);
  `,
  `
  ALTER TABLE ai_usage ADD COLUMN provider TEXT NOT NULL DEFAULT 'ollama';
  ALTER TABLE ai_usage ADD COLUMN cache_read_tokens INTEGER;
  ALTER TABLE ai_usage ADD COLUMN cache_creation_tokens INTEGER;
  ALTER TABLE ai_usage ADD COLUMN cost_usd REAL;
  ALTER TABLE ai_usage ADD COLUMN turns INTEGER;
  ALTER TABLE ai_usage ADD COLUMN session_id TEXT;
  ALTER TABLE ai_usage ADD COLUMN tool_count INTEGER;
  `,
  `
  ALTER TABLE ai_runs ADD COLUMN base_revision TEXT;
  ALTER TABLE ai_runs ADD COLUMN head_revision TEXT;
  ALTER TABLE ai_runs ADD COLUMN resume_to TEXT;
  ALTER TABLE ai_runs ADD COLUMN resets_at TEXT;
  CREATE TABLE ai_revisions (run_id TEXT NOT NULL REFERENCES ai_runs(id) ON DELETE CASCADE, id TEXT NOT NULL, source_hash TEXT NOT NULL, test_hash TEXT NOT NULL,
    configuration_hash TEXT NOT NULL, policy_hash TEXT NOT NULL, entries_json TEXT NOT NULL, created_at TEXT NOT NULL, PRIMARY KEY (run_id, id));
  CREATE TABLE ai_invocations (id TEXT PRIMARY KEY, run_id TEXT NOT NULL REFERENCES ai_runs(id) ON DELETE CASCADE, task_id TEXT REFERENCES ai_tasks(id) ON DELETE CASCADE,
    agent_id TEXT NOT NULL, role TEXT NOT NULL, provider TEXT NOT NULL, model TEXT NOT NULL, session_id TEXT, attempt INTEGER NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('PENDING','RUNNING','COMPLETED','FAILED','CANCELLED','RATE_LIMITED','UNKNOWN')),
    input_revision TEXT NOT NULL, output_revision TEXT, started_at TEXT NOT NULL, ended_at TEXT, reconciled_at TEXT, usage_json TEXT, error TEXT, declared_json TEXT,
    FOREIGN KEY (run_id, input_revision) REFERENCES ai_revisions(run_id, id), FOREIGN KEY (run_id, output_revision) REFERENCES ai_revisions(run_id, id));
  CREATE INDEX ai_invocations_run ON ai_invocations (run_id, status);
  CREATE TABLE ai_test_results (id TEXT PRIMARY KEY, run_id TEXT NOT NULL REFERENCES ai_runs(id) ON DELETE CASCADE, revision_id TEXT NOT NULL, runner TEXT NOT NULL,
    command_json TEXT NOT NULL, exit_code INTEGER, total INTEGER NOT NULL, passed INTEGER NOT NULL, failed INTEGER NOT NULL, errors INTEGER NOT NULL, skipped INTEGER NOT NULL,
    timed_out INTEGER NOT NULL, created_at TEXT NOT NULL, FOREIGN KEY (run_id, revision_id) REFERENCES ai_revisions(run_id, id));
  CREATE INDEX ai_test_results_revision ON ai_test_results (run_id, revision_id);
  CREATE TABLE ai_review_results (id TEXT PRIMARY KEY, run_id TEXT NOT NULL REFERENCES ai_runs(id) ON DELETE CASCADE, invocation_id TEXT NOT NULL REFERENCES ai_invocations(id) ON DELETE CASCADE,
    revision_id TEXT NOT NULL, approved INTEGER NOT NULL, declared_json TEXT NOT NULL, created_at TEXT NOT NULL, FOREIGN KEY (run_id, revision_id) REFERENCES ai_revisions(run_id, id));
  CREATE INDEX ai_review_results_revision ON ai_review_results (run_id, revision_id);
  CREATE TABLE ai_qa_results (id TEXT PRIMARY KEY, run_id TEXT NOT NULL REFERENCES ai_runs(id) ON DELETE CASCADE, invocation_id TEXT NOT NULL REFERENCES ai_invocations(id) ON DELETE CASCADE,
    revision_id TEXT NOT NULL, declared_json TEXT NOT NULL, created_at TEXT NOT NULL, FOREIGN KEY (run_id, revision_id) REFERENCES ai_revisions(run_id, id));
  CREATE INDEX ai_qa_results_revision ON ai_qa_results (run_id, revision_id);
  CREATE TABLE ai_findings (id TEXT PRIMARY KEY, run_id TEXT NOT NULL REFERENCES ai_runs(id) ON DELETE CASCADE, fingerprint TEXT NOT NULL, source TEXT NOT NULL,
    severity TEXT NOT NULL CHECK (severity IN ('critical','high','medium','low','info')), blocking INTEGER NOT NULL, criterion TEXT, message TEXT NOT NULL, file TEXT, line INTEGER,
    found_revision TEXT NOT NULL, assigned_to TEXT, status TEXT NOT NULL CHECK (status IN ('DETECTED','INVESTIGATING','CORRECTED','VERIFIED','UNRESOLVED','FALSE_POSITIVE','ACCEPTED')),
    created_at TEXT NOT NULL, updated_at TEXT NOT NULL, resolution TEXT, evidence_json TEXT, reappearances INTEGER NOT NULL DEFAULT 0,
    UNIQUE (run_id, fingerprint), FOREIGN KEY (run_id, found_revision) REFERENCES ai_revisions(run_id, id));
  CREATE TABLE ai_finding_history (seq INTEGER PRIMARY KEY AUTOINCREMENT, finding_id TEXT NOT NULL REFERENCES ai_findings(id) ON DELETE CASCADE,
    from_status TEXT, to_status TEXT NOT NULL, actor TEXT NOT NULL, reason TEXT, revision_id TEXT, at TEXT NOT NULL);
  CREATE INDEX ai_finding_history_finding ON ai_finding_history (finding_id);
  CREATE TABLE ai_gate_results (id TEXT PRIMARY KEY, run_id TEXT NOT NULL REFERENCES ai_runs(id) ON DELETE CASCADE, revision_id TEXT NOT NULL, gate TEXT NOT NULL,
    passed INTEGER NOT NULL, evidence_json TEXT NOT NULL, evaluated_at TEXT NOT NULL, FOREIGN KEY (run_id, revision_id) REFERENCES ai_revisions(run_id, id));
  CREATE INDEX ai_gate_results_revision ON ai_gate_results (run_id, revision_id);
  `,
  `
  ALTER TABLE ai_runs ADD COLUMN state TEXT;
  ALTER TABLE ai_runs ADD COLUMN state_reason TEXT;
  ALTER TABLE ai_test_results ADD COLUMN suite_id TEXT;
  ALTER TABLE ai_test_results ADD COLUMN level TEXT;
  ALTER TABLE ai_test_results ADD COLUMN outcome TEXT;
  ALTER TABLE ai_test_results ADD COLUMN mandatory INTEGER;
  ALTER TABLE ai_test_results ADD COLUMN detail TEXT;
  CREATE TABLE ai_plans (run_id TEXT NOT NULL REFERENCES ai_runs(id) ON DELETE CASCADE, version INTEGER NOT NULL, plan_json TEXT NOT NULL, created_at TEXT NOT NULL, PRIMARY KEY (run_id, version));
  CREATE TABLE ai_approvals (run_id TEXT NOT NULL REFERENCES ai_runs(id) ON DELETE CASCADE, revision_id TEXT NOT NULL, criterion TEXT NOT NULL, reason TEXT NOT NULL, at TEXT NOT NULL,
    FOREIGN KEY (run_id, revision_id) REFERENCES ai_revisions(run_id, id));
  `,
  `
  ALTER TABLE ai_runs ADD COLUMN evidence_epoch INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE ai_runs ADD COLUMN retest INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE ai_runs ADD COLUMN last_seen_ms INTEGER;
  ALTER TABLE ai_test_results ADD COLUMN identity TEXT;
  ALTER TABLE ai_test_results ADD COLUMN cases_json TEXT;
  ALTER TABLE ai_test_results ADD COLUMN demonstrated TEXT;
  ALTER TABLE ai_test_results ADD COLUMN epoch INTEGER NOT NULL DEFAULT 0;
  CREATE TRIGGER ai_test_results_epoch AFTER INSERT ON ai_test_results BEGIN UPDATE ai_test_results SET epoch = (SELECT evidence_epoch FROM ai_runs WHERE id = NEW.run_id) WHERE rowid = NEW.rowid; END;
  ALTER TABLE ai_review_results ADD COLUMN epoch INTEGER NOT NULL DEFAULT 0;
  CREATE TRIGGER ai_review_results_epoch AFTER INSERT ON ai_review_results BEGIN UPDATE ai_review_results SET epoch = (SELECT evidence_epoch FROM ai_runs WHERE id = NEW.run_id) WHERE rowid = NEW.rowid; END;
  ALTER TABLE ai_qa_results ADD COLUMN epoch INTEGER NOT NULL DEFAULT 0;
  CREATE TRIGGER ai_qa_results_epoch AFTER INSERT ON ai_qa_results BEGIN UPDATE ai_qa_results SET epoch = (SELECT evidence_epoch FROM ai_runs WHERE id = NEW.run_id) WHERE rowid = NEW.rowid; END;
  ALTER TABLE ai_gate_results ADD COLUMN epoch INTEGER NOT NULL DEFAULT 0;
  CREATE TRIGGER ai_gate_results_epoch AFTER INSERT ON ai_gate_results BEGIN UPDATE ai_gate_results SET epoch = (SELECT evidence_epoch FROM ai_runs WHERE id = NEW.run_id) WHERE rowid = NEW.rowid; END;
  ALTER TABLE ai_approvals ADD COLUMN epoch INTEGER NOT NULL DEFAULT 0;
  CREATE TRIGGER ai_approvals_epoch AFTER INSERT ON ai_approvals BEGIN UPDATE ai_approvals SET epoch = (SELECT evidence_epoch FROM ai_runs WHERE id = NEW.run_id) WHERE rowid = NEW.rowid; END;
  CREATE TABLE ai_intervals (id INTEGER PRIMARY KEY AUTOINCREMENT, run_id TEXT NOT NULL REFERENCES ai_runs(id) ON DELETE CASCADE,
    kind TEXT NOT NULL CHECK (kind IN ('active','paused','blocked','provider','testing')), ref TEXT, started_ms INTEGER NOT NULL, ended_ms INTEGER);
  CREATE INDEX ai_intervals_run ON ai_intervals(run_id, ended_ms);
  CREATE TABLE ai_finding_tests (id INTEGER PRIMARY KEY AUTOINCREMENT, finding_id TEXT NOT NULL REFERENCES ai_findings(id) ON DELETE CASCADE,
    suite_id TEXT NOT NULL, suite_identity TEXT, test_case_id TEXT, failed_result_id TEXT NOT NULL, failed_revision TEXT NOT NULL, passed_result_id TEXT, passed_revision TEXT);
  CREATE INDEX ai_finding_tests_finding ON ai_finding_tests(finding_id);
  CREATE TABLE ai_blobs (hash TEXT PRIMARY KEY, data BLOB NOT NULL);
  CREATE TABLE ai_execution_checkpoints (id TEXT PRIMARY KEY, run_id TEXT NOT NULL REFERENCES ai_runs(id) ON DELETE CASCADE, sequence INTEGER NOT NULL,
    task_id TEXT, plan_version INTEGER, revision_id TEXT NOT NULL, state TEXT NOT NULL, completed_json TEXT NOT NULL, pending_json TEXT NOT NULL,
    findings_json TEXT NOT NULL, artifacts_json TEXT NOT NULL, files_json TEXT NOT NULL, omitted_json TEXT NOT NULL, restorable INTEGER NOT NULL, created_at TEXT NOT NULL,
    UNIQUE (run_id, sequence), FOREIGN KEY (run_id, revision_id) REFERENCES ai_revisions(run_id, id));
  CREATE TABLE ai_branches (id TEXT PRIMARY KEY, run_id TEXT NOT NULL UNIQUE REFERENCES ai_runs(id) ON DELETE CASCADE, parent_run_id TEXT NOT NULL REFERENCES ai_runs(id),
    parent_checkpoint_id TEXT NOT NULL REFERENCES ai_execution_checkpoints(id), fork_revision TEXT NOT NULL, name TEXT NOT NULL, reason TEXT NOT NULL, created_by TEXT NOT NULL, created_at TEXT NOT NULL);
  CREATE TABLE ai_interventions (id TEXT PRIMARY KEY, run_id TEXT NOT NULL REFERENCES ai_runs(id) ON DELETE CASCADE, checkpoint_id TEXT REFERENCES ai_execution_checkpoints(id),
    task_id TEXT, action TEXT NOT NULL CHECK (action IN ('PAUSE','RESUME','RETRY','OVERRIDE','FORK','REPLAN','REJECT','APPROVE')), instructions TEXT NOT NULL, created_by TEXT NOT NULL, created_at TEXT NOT NULL);
  `,
  `
  CREATE TABLE ai_contents (hash TEXT PRIMARY KEY, stored_hash TEXT NOT NULL REFERENCES ai_blobs(hash), redacted INTEGER NOT NULL, bytes INTEGER NOT NULL, created_at TEXT NOT NULL);
  CREATE TABLE ai_agent_versions (agent_id TEXT NOT NULL, version INTEGER NOT NULL, definition_hash TEXT NOT NULL REFERENCES ai_contents(hash), created_at TEXT NOT NULL, PRIMARY KEY (agent_id, version));
  CREATE TABLE ai_invocation_snapshots (invocation_id TEXT PRIMARY KEY REFERENCES ai_invocations(id) ON DELETE CASCADE, run_id TEXT NOT NULL REFERENCES ai_runs(id) ON DELETE CASCADE,
    branch_id TEXT REFERENCES ai_branches(id), checkpoint_id TEXT REFERENCES ai_execution_checkpoints(id), task_id TEXT,
    agent_id TEXT NOT NULL, agent_version INTEGER NOT NULL, agent_definition_hash TEXT NOT NULL REFERENCES ai_contents(hash),
    prompt_template_hash TEXT REFERENCES ai_contents(hash), effective_prompt_hash TEXT NOT NULL REFERENCES ai_contents(hash), system_prompt_hash TEXT REFERENCES ai_contents(hash),
    context_manifest_hash TEXT NOT NULL REFERENCES ai_contents(hash), provider TEXT NOT NULL, model TEXT NOT NULL, model_version TEXT, generation_parameters_json TEXT,
    tools_hash TEXT REFERENCES ai_contents(hash), permissions_hash TEXT REFERENCES ai_contents(hash), provider_config_hash TEXT REFERENCES ai_contents(hash),
    validation_policy_hash TEXT REFERENCES ai_contents(hash), shared_contract_hash TEXT REFERENCES ai_contents(hash), input_revision TEXT NOT NULL, phase TEXT, started_ms INTEGER NOT NULL, created_at TEXT NOT NULL,
    output_revision TEXT, response_hash TEXT REFERENCES ai_contents(hash), usage_json TEXT, duration_ms INTEGER, outcome TEXT);
  CREATE INDEX ai_invocation_snapshots_agent ON ai_invocation_snapshots (agent_id, agent_version);
  CREATE TRIGGER ai_invocation_snapshots_update BEFORE UPDATE ON ai_invocation_snapshots WHEN OLD.outcome IS NOT NULL OR NEW.invocation_id IS NOT OLD.invocation_id OR NEW.run_id IS NOT OLD.run_id OR NEW.branch_id IS NOT OLD.branch_id OR NEW.checkpoint_id IS NOT OLD.checkpoint_id OR NEW.task_id IS NOT OLD.task_id OR NEW.agent_id IS NOT OLD.agent_id OR NEW.agent_version IS NOT OLD.agent_version OR NEW.agent_definition_hash IS NOT OLD.agent_definition_hash OR NEW.prompt_template_hash IS NOT OLD.prompt_template_hash OR NEW.effective_prompt_hash IS NOT OLD.effective_prompt_hash OR NEW.system_prompt_hash IS NOT OLD.system_prompt_hash OR NEW.context_manifest_hash IS NOT OLD.context_manifest_hash OR NEW.provider IS NOT OLD.provider OR NEW.model IS NOT OLD.model OR NEW.generation_parameters_json IS NOT OLD.generation_parameters_json OR NEW.tools_hash IS NOT OLD.tools_hash OR NEW.permissions_hash IS NOT OLD.permissions_hash OR NEW.provider_config_hash IS NOT OLD.provider_config_hash OR NEW.validation_policy_hash IS NOT OLD.validation_policy_hash OR NEW.shared_contract_hash IS NOT OLD.shared_contract_hash OR NEW.input_revision IS NOT OLD.input_revision OR NEW.phase IS NOT OLD.phase OR NEW.started_ms IS NOT OLD.started_ms OR NEW.created_at IS NOT OLD.created_at
    BEGIN SELECT RAISE(ABORT, 'an invocation snapshot is immutable'); END;
  CREATE TABLE ai_invocation_interventions (invocation_id TEXT NOT NULL REFERENCES ai_invocations(id) ON DELETE CASCADE, intervention_id TEXT NOT NULL REFERENCES ai_interventions(id), PRIMARY KEY (invocation_id, intervention_id));
  CREATE TABLE ai_decisions (id TEXT PRIMARY KEY, run_id TEXT NOT NULL REFERENCES ai_runs(id) ON DELETE CASCADE, branch_id TEXT REFERENCES ai_branches(id),
    checkpoint_id TEXT REFERENCES ai_execution_checkpoints(id), task_id TEXT, invocation_id TEXT REFERENCES ai_invocations(id), agent_id TEXT,
    category TEXT NOT NULL CHECK (category IN ('ARCHITECTURE','TECHNOLOGY','DATABASE','API_CONTRACT','SECURITY','TESTING','IMPLEMENTATION','DEPENDENCY','OTHER')),
    title TEXT NOT NULL, decision TEXT NOT NULL, rationale TEXT NOT NULL, alternatives_json TEXT NOT NULL, consequences TEXT NOT NULL, files_json TEXT NOT NULL, tasks_json TEXT NOT NULL,
    supersedes_id TEXT REFERENCES ai_decisions(id), created_at TEXT NOT NULL);
  CREATE TABLE ai_decision_events (seq INTEGER PRIMARY KEY AUTOINCREMENT, decision_id TEXT NOT NULL REFERENCES ai_decisions(id) ON DELETE CASCADE, run_id TEXT NOT NULL REFERENCES ai_runs(id) ON DELETE CASCADE,
    status TEXT NOT NULL CHECK (status IN ('PROPOSED','AUTO_APPROVED','HUMAN_APPROVED','REJECTED')), actor TEXT NOT NULL, reason TEXT, at TEXT NOT NULL);
  ALTER TABLE ai_interventions ADD COLUMN scope TEXT;
  ALTER TABLE ai_interventions ADD COLUMN phase TEXT;
  ALTER TABLE ai_execution_checkpoints ADD COLUMN seen_invocations TEXT;
  ALTER TABLE ai_execution_checkpoints ADD COLUMN seen_interventions TEXT;
  ALTER TABLE ai_execution_checkpoints ADD COLUMN decision_mark INTEGER;
  CREATE TRIGGER ai_execution_checkpoints_marks AFTER INSERT ON ai_execution_checkpoints BEGIN UPDATE ai_execution_checkpoints SET
    seen_invocations = (SELECT json_group_array(id) FROM ai_invocations WHERE run_id = NEW.run_id),
    seen_interventions = (SELECT json_group_array(id) FROM ai_interventions WHERE run_id = NEW.run_id),
    decision_mark = (SELECT COALESCE(MAX(seq), 0) FROM ai_decision_events) WHERE id = NEW.id; END;
  CREATE TRIGGER ai_blobs_update BEFORE UPDATE ON ai_blobs BEGIN SELECT RAISE(ABORT, 'ai_blobs is immutable'); END;
  CREATE TRIGGER ai_blobs_delete BEFORE DELETE ON ai_blobs BEGIN SELECT RAISE(ABORT, 'ai_blobs is immutable'); END;
  CREATE TRIGGER ai_contents_update BEFORE UPDATE ON ai_contents BEGIN SELECT RAISE(ABORT, 'ai_contents is immutable'); END;
  CREATE TRIGGER ai_contents_delete BEFORE DELETE ON ai_contents BEGIN SELECT RAISE(ABORT, 'ai_contents is immutable'); END;
  CREATE TRIGGER ai_agent_versions_update BEFORE UPDATE ON ai_agent_versions BEGIN SELECT RAISE(ABORT, 'ai_agent_versions is immutable'); END;
  CREATE TRIGGER ai_decisions_update BEFORE UPDATE ON ai_decisions BEGIN SELECT RAISE(ABORT, 'ai_decisions is immutable'); END;
  CREATE TRIGGER ai_decision_events_update BEFORE UPDATE ON ai_decision_events BEGIN SELECT RAISE(ABORT, 'ai_decision_events is immutable'); END;
  `,
  `
  ALTER TABLE ai_invocations ADD COLUMN request_key TEXT;
  ALTER TABLE ai_invocations ADD COLUMN plan_task_id TEXT;
  CREATE UNIQUE INDEX ai_invocations_request ON ai_invocations (run_id, request_key) WHERE request_key IS NOT NULL;
  CREATE TABLE ai_invocation_results (invocation_id TEXT PRIMARY KEY REFERENCES ai_invocations(id) ON DELETE CASCADE, run_id TEXT NOT NULL REFERENCES ai_runs(id) ON DELETE CASCADE, result_json TEXT NOT NULL, created_at TEXT NOT NULL);
  CREATE TABLE ai_retention (workspace_id TEXT PRIMARY KEY, mode TEXT NOT NULL CHECK (mode IN ('FULL_REDACTED','HASH_ONLY','DISABLED')), max_age_days INTEGER, updated_at TEXT NOT NULL);
  CREATE TABLE ai_validation_contracts (seq INTEGER PRIMARY KEY AUTOINCREMENT, run_id TEXT NOT NULL REFERENCES ai_runs(id) ON DELETE CASCADE, source TEXT NOT NULL CHECK (source IN ('planner','person')),
    levels_json TEXT NOT NULL, author TEXT NOT NULL, reason TEXT, at TEXT NOT NULL);
  CREATE TRIGGER ai_validation_contracts_update BEFORE UPDATE ON ai_validation_contracts BEGIN SELECT RAISE(ABORT, 'ai_validation_contracts is immutable'); END;
  CREATE TABLE ai_snapshot_refs (invocation_id TEXT NOT NULL REFERENCES ai_invocations(id) ON DELETE CASCADE, hash TEXT NOT NULL REFERENCES ai_contents(hash), PRIMARY KEY (invocation_id, hash));
  INSERT OR IGNORE INTO ai_snapshot_refs SELECT s.invocation_id, j.value FROM ai_invocation_snapshots s JOIN ai_contents c ON c.hash = s.context_manifest_hash JOIN ai_blobs b ON b.hash = c.stored_hash, json_each(CAST(b.data AS TEXT), '$.instructions') j
    WHERE json_valid(CAST(b.data AS TEXT));
  ALTER TABLE ai_invocation_snapshots ADD COLUMN retention TEXT;
  DROP TRIGGER ai_invocation_snapshots_update;
  CREATE TRIGGER ai_invocation_snapshots_update BEFORE UPDATE ON ai_invocation_snapshots WHEN OLD.outcome IS NOT NULL OR NEW.invocation_id IS NOT OLD.invocation_id OR NEW.run_id IS NOT OLD.run_id OR NEW.branch_id IS NOT OLD.branch_id OR NEW.checkpoint_id IS NOT OLD.checkpoint_id OR NEW.task_id IS NOT OLD.task_id OR NEW.agent_id IS NOT OLD.agent_id OR NEW.agent_version IS NOT OLD.agent_version OR NEW.agent_definition_hash IS NOT OLD.agent_definition_hash OR NEW.prompt_template_hash IS NOT OLD.prompt_template_hash OR NEW.effective_prompt_hash IS NOT OLD.effective_prompt_hash OR NEW.system_prompt_hash IS NOT OLD.system_prompt_hash OR NEW.context_manifest_hash IS NOT OLD.context_manifest_hash OR NEW.provider IS NOT OLD.provider OR NEW.model IS NOT OLD.model OR NEW.generation_parameters_json IS NOT OLD.generation_parameters_json OR NEW.tools_hash IS NOT OLD.tools_hash OR NEW.permissions_hash IS NOT OLD.permissions_hash OR NEW.provider_config_hash IS NOT OLD.provider_config_hash OR NEW.validation_policy_hash IS NOT OLD.validation_policy_hash OR NEW.shared_contract_hash IS NOT OLD.shared_contract_hash OR NEW.input_revision IS NOT OLD.input_revision OR NEW.phase IS NOT OLD.phase OR NEW.started_ms IS NOT OLD.started_ms OR NEW.created_at IS NOT OLD.created_at OR NEW.retention IS NOT OLD.retention
    BEGIN SELECT RAISE(ABORT, 'an invocation snapshot is immutable'); END;
  DROP TRIGGER ai_contents_update;
  DROP TRIGGER ai_contents_delete;
  DROP TRIGGER ai_blobs_delete;
  CREATE TRIGGER ai_contents_update BEFORE UPDATE ON ai_contents
    WHEN NOT (NEW.hash IS OLD.hash AND NEW.bytes IS OLD.bytes AND NEW.created_at IS OLD.created_at AND NEW.stored_hash IS NOT OLD.stored_hash AND (NEW.stored_hash = '${sha256(REMOVED)}' OR OLD.stored_hash IN ('${sha256(NOT_KEPT)}', '${sha256(REMOVED)}')))
    BEGIN SELECT RAISE(ABORT, 'ai_contents is immutable'); END;
  CREATE TRIGGER ai_blobs_delete BEFORE DELETE ON ai_blobs WHEN EXISTS (SELECT 1 FROM ai_execution_checkpoints c, json_each(c.files_json) f WHERE json_extract(f.value, '$.hash') = OLD.hash)
    BEGIN SELECT RAISE(ABORT, 'ai_blobs is immutable while a checkpoint uses it'); END;
  `,
  // 10: the workflow loop, and a requirement that follows the project's retention.
  `
  ALTER TABLE ai_runs ADD COLUMN requirement_hash TEXT;
  ALTER TABLE ai_runs ADD COLUMN validation_json TEXT;
  CREATE TABLE ai_workflows (
    run_id TEXT PRIMARY KEY REFERENCES ai_runs(id) ON DELETE CASCADE,
    config_json TEXT NOT NULL,
    owner TEXT,
    lease_until INTEGER,
    request TEXT,
    request_now INTEGER NOT NULL DEFAULT 0
  );
  CREATE TABLE ai_workflow_steps (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    run_id TEXT NOT NULL REFERENCES ai_runs(id) ON DELETE CASCADE,
    kind TEXT NOT NULL,
    key TEXT,
    revision_id TEXT,
    invocation_id TEXT,
    data_json TEXT NOT NULL,
    at TEXT NOT NULL
  );
  CREATE INDEX idx_ai_workflow_steps ON ai_workflow_steps(run_id, kind, key);
  `,
  // 11: sealed evidence and resource locks. Evidence has no foreign key on purpose: deleting an execution never
  // deletes what proves what it did; that takes an explicit purge, which is itself recorded.
  `
  CREATE TABLE ai_evidence (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    id TEXT NOT NULL UNIQUE,
    run_id TEXT NOT NULL,
    record_json TEXT NOT NULL,
    prev_hash TEXT NOT NULL,
    entry_hash TEXT NOT NULL UNIQUE
  );
  CREATE INDEX idx_ai_evidence_run ON ai_evidence(run_id);
  CREATE TRIGGER ai_evidence_update BEFORE UPDATE ON ai_evidence BEGIN SELECT RAISE(ABORT, 'evidence is append-only'); END;
  CREATE TRIGGER ai_evidence_delete BEFORE DELETE ON ai_evidence BEGIN SELECT RAISE(ABORT, 'evidence is append-only'); END;
  CREATE TABLE ai_resource_locks (
    kind TEXT NOT NULL,
    name TEXT NOT NULL,
    owner TEXT NOT NULL,
    mode TEXT NOT NULL CHECK (mode IN ('read','write','exclusive')),
    fence INTEGER NOT NULL,
    lease_until INTEGER NOT NULL,
    PRIMARY KEY (kind, name, owner)
  );
  CREATE TABLE ai_resource_fence (id INTEGER PRIMARY KEY AUTOINCREMENT, owner TEXT NOT NULL);
  `,
];

export interface RunRow extends RunInfo { workspaceId: string; paramsJson: string; activeMs: number }
export interface TaskRow extends TaskView { qaSha: string | null }
export interface AttemptRow { id: string; n: number; status: string; patchHash: string | null; errorSignature: string | null; feedback: string | null }
export interface UsageRecord {
  requestId: string; runId: string; taskId: string | null; agentId: string; model: string; workspaceId: string; status: "ok" | "failed" | "cancelled";
  inputTokens: number | null; outputTokens: number | null; estimatedInput: number; estimatedOutput: number;
  promptEvalMs: number | null; evalMs: number | null; loadMs: number | null; totalMs: number | null; ttftMs: number | null;
  provider?: string; cacheReadTokens?: number | null; cacheCreationTokens?: number | null; reportedCostUsd?: number | null; turns?: number | null; sessionId?: string | null; toolCalls?: number;
}

export interface MemoryEntry {
  runId: string; workspaceId: string; fingerprint: string; category: string; context: string; agentId: string; strategy: string; outcome: string;
  resolved: boolean; changeSha: string | null; attempt: number; requirements: string[]; evidence: string;
}
export interface Checkpoint { at: string; reason: string; score: number[]; files: Record<string, string> }

type Row = Record<string, SQLInputValue>;
const s = (v: SQLInputValue) => (v === null || v === undefined ? null : String(v));

export class Store {
  db: DatabaseSync;
  /** Texts a project does not keep, only for as long as this process lives. */
  vault = new Map<string, string>();
  constructor(path: string) {
    if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
    this.db = new DatabaseSync(path);
    this.db.exec("PRAGMA foreign_keys = ON; PRAGMA journal_mode = WAL; PRAGMA secure_delete = ON; PRAGMA busy_timeout = 5000;");
    this.migrate(path);
    if (path !== ":memory:") chmodSync(path, 0o600);
  }

  private migrate(path: string) {
    const current = Number((this.db.prepare("PRAGMA user_version").get() as Row).user_version);
    if (current > SCHEMA_VERSION) throw new Error("ai.sqlite was written by a newer version of MateIDE.");
    if (current > 0 && current < SCHEMA_VERSION && existsSync(path)) {
      // What is still only in the write-ahead log belongs in the copy too.
      this.db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
      const backup = `${path}.pre-migration`;
      // An earlier upgrade may have stopped half way: its copy is the older original and is never written over.
      if (existsSync(backup)) {
        const copy = new DatabaseSync(backup, { readOnly: true });
        const of = Number((copy.prepare("PRAGMA user_version").get() as Row).user_version);
        copy.close();
        if (of !== current) renameSync(backup, `${backup}-v${of}`);
      }
      copyFileSync(path, backup);
    }
    for (let v = current; v < SCHEMA_VERSION; v++) {
      this.tx(() => {
        this.db.exec(MIGRATIONS[v]);
        this.db.exec(`PRAGMA user_version = ${v + 1}`);
      });
    }
  }

  private depth = 0;
  /** Operations compose: an inner transaction is a savepoint of the outer one. */
  tx<T>(fn: () => T): T {
    const nested = this.depth > 0;
    const name = `t${this.depth}`;
    this.db.exec(nested ? `SAVEPOINT ${name}` : "BEGIN IMMEDIATE");
    this.depth++;
    try {
      const out = fn();
      this.db.exec(nested ? `RELEASE ${name}` : "COMMIT");
      return out;
    } catch (e) {
      this.db.exec(nested ? `ROLLBACK TO ${name}; RELEASE ${name}` : "ROLLBACK");
      throw e;
    } finally {
      this.depth--;
    }
  }

  private all(sql: string, ...p: SQLInputValue[]): Row[] {
    return this.db.prepare(sql).all(...p) as Row[];
  }
  private one(sql: string, ...p: SQLInputValue[]): Row | undefined {
    return this.db.prepare(sql).get(...p) as Row | undefined;
  }
  run(sql: string, ...p: SQLInputValue[]): number {
    return Number(this.db.prepare(sql).run(...p).changes);
  }

  saveProfiles(profiles: readonly AgentProfile[]) {
    // The profiles table holds the latest definition; every distinct one is also kept as a version.
    this.tx(() => {
      for (const p of profiles) recordAgentVersion(this.db, p.id, p);
    });
    for (const p of profiles) this.run("INSERT INTO ai_agent_profiles (id, definition_json, updated_at) VALUES (?,?,?) ON CONFLICT(id) DO UPDATE SET definition_json = excluded.definition_json, updated_at = excluded.updated_at", p.id, JSON.stringify(p), nowIso());
  }

  // ---- runs

  createRun(r: { id: string; workspaceId: string; workspacePath: string; prompt: string; model: string; paramsJson: string }) {
    this.run("INSERT INTO ai_runs (id, workspace_id, workspace_path, prompt, model, params_json, status, created_at) VALUES (?,?,?,?,?,?,'created',?)", r.id, r.workspaceId, r.workspacePath, r.prompt, r.model, r.paramsJson, nowIso());
  }
  private toRun(r: Row): RunRow {
    return {
      id: String(r.id), workspaceId: String(r.workspace_id), workspacePath: String(r.workspace_path), prompt: String(r.prompt), model: String(r.model), paramsJson: String(r.params_json), provider: (JSON.parse(String(r.params_json)) as { provider?: ProviderId }).provider ?? "ollama",
      status: String(r.status) as RunStatus, reason: s(r.reason), createdAt: String(r.created_at), endedAt: s(r.ended_at), activeMs: Number(r.active_ms),
      summary: r.summary_json ? (JSON.parse(String(r.summary_json)) as RunSummary) : null,
    };
  }
  getRun(id: string): RunRow | null {
    const r = this.one("SELECT * FROM ai_runs WHERE id = ?", id);
    return r ? this.toRun(r) : null;
  }
  listRuns(limit = 50): RunRow[] {
    return this.all("SELECT * FROM ai_runs ORDER BY created_at DESC LIMIT ?", limit).map((r) => this.toRun(r));
  }
  activeRuns(): RunRow[] {
    return this.all(`SELECT * FROM ai_runs WHERE status IN (${ACTIVE})`).map((r) => this.toRun(r));
  }
  /** Executions with a state of their own belong to ExecutionController, not to the engine's loop. */
  hasState(id: string): boolean {
    return !!this.one("SELECT 1 FROM ai_runs WHERE id = ? AND state IS NOT NULL", id);
  }
  setRunStatus(id: string, to: RunStatus, reason: string | null = null) {
    this.tx(() => {
      const from = this.getRun(id)!.status;
      assertRunTransition(from, to);
      const ended = ["completed", "failed", "blocked", "cancelled"].includes(to) ? nowIso() : null;
      this.run("UPDATE ai_runs SET status = ?, reason = ?, ended_at = ? WHERE id = ?", to, reason, ended, id);
    });
  }
  saveRunProgress(id: string, activeMs: number, summary: RunSummary | null) {
    this.run("UPDATE ai_runs SET active_ms = ?, summary_json = COALESCE(?, summary_json) WHERE id = ?", Math.round(activeMs), summary ? JSON.stringify(summary) : null, id);
  }

  // ---- requirement contract and progress

  /** Written once per run; a second write fails. */
  saveContract(runId: string, contract: unknown) {
    this.run("INSERT INTO ai_contracts (run_id, contract_json, created_at) VALUES (?,?,?)", runId, JSON.stringify(contract), nowIso());
  }
  contract<T>(runId: string): T | null {
    const r = this.one("SELECT contract_json FROM ai_contracts WHERE run_id = ?", runId);
    return r ? (JSON.parse(String(r.contract_json)) as T) : null;
  }
  addProgress(runId: string, data: unknown) {
    this.run("INSERT INTO ai_progress (run_id, at, data_json) VALUES (?,?,?)", runId, nowIso(), JSON.stringify(data));
  }
  progress<T>(runId: string): T[] {
    return this.all("SELECT data_json FROM ai_progress WHERE run_id = ? ORDER BY seq", runId).map((r) => JSON.parse(String(r.data_json)) as T);
  }

  // ---- error memory and checkpoints (per project folder; nothing crosses folders)

  remember(m: MemoryEntry) {
    this.run("INSERT INTO ai_memory (run_id, workspace_id, fingerprint, category, context, agent_id, strategy, outcome, resolved, change_sha, attempt, requirements_json, evidence, at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
      m.runId, m.workspaceId, m.fingerprint, m.category, m.context.slice(0, 600), m.agentId, m.strategy, m.outcome, m.resolved ? 1 : 0, m.changeSha, m.attempt, JSON.stringify(m.requirements), m.evidence.slice(0, 600), nowIso());
  }
  recall(workspaceId: string, fingerprint: string): MemoryEntry[] {
    return this.all("SELECT * FROM ai_memory WHERE workspace_id = ? AND fingerprint = ? ORDER BY id", workspaceId, fingerprint).map((r) => ({
      runId: String(r.run_id), workspaceId: String(r.workspace_id), fingerprint: String(r.fingerprint), category: String(r.category), context: String(r.context), agentId: String(r.agent_id),
      strategy: String(r.strategy), outcome: String(r.outcome), resolved: !!Number(r.resolved), changeSha: s(r.change_sha), attempt: Number(r.attempt), requirements: JSON.parse(String(r.requirements_json)) as string[], evidence: String(r.evidence),
    }));
  }
  saveCheckpoint(runId: string, reason: string, score: number[], files: Record<string, string>) {
    this.run("INSERT INTO ai_checkpoints (run_id, at, reason, score_json, files_json) VALUES (?,?,?,?,?)", runId, nowIso(), reason, JSON.stringify(score), JSON.stringify(files));
  }
  checkpoints(runId: string): Checkpoint[] {
    return this.all("SELECT * FROM ai_checkpoints WHERE run_id = ? ORDER BY seq", runId).map((r) => ({ at: String(r.at), reason: String(r.reason), score: JSON.parse(String(r.score_json)) as number[], files: JSON.parse(String(r.files_json)) as Record<string, string> }));
  }

  // ---- tasks and attempts

  addTasks(runId: string, tasks: { key: string; title: string; description: string; dependsOn: string[]; acceptanceCriteria: string[]; expectedFiles: string[] }[]) {
    this.tx(() => {
      const base = Number(this.one("SELECT COUNT(*) AS n FROM ai_tasks WHERE run_id = ?", runId)!.n);
      tasks.forEach((t, i) =>
        this.run("INSERT INTO ai_tasks (id, run_id, task_key, position, title, description, depends_json, criteria_json, files_json, status) VALUES (?,?,?,?,?,?,?,?,?,'pending')",
          randomUUID(), runId, t.key, base + i, t.title, t.description, JSON.stringify(t.dependsOn), JSON.stringify(t.acceptanceCriteria), JSON.stringify(t.expectedFiles)),
      );
    });
  }
  tasks(runId: string): TaskRow[] {
    return this.all("SELECT * FROM ai_tasks WHERE run_id = ? ORDER BY position", runId).map((r) => ({
      id: String(r.id), key: String(r.task_key), title: String(r.title), description: String(r.description),
      dependsOn: JSON.parse(String(r.depends_json)) as string[], acceptanceCriteria: JSON.parse(String(r.criteria_json)) as string[], expectedFiles: JSON.parse(String(r.files_json)) as string[],
      status: String(r.status) as TaskStatus, attempts: Number(r.attempts), qaSha: s(r.qa_sha),
    }));
  }
  setTaskStatus(taskId: string, to: TaskStatus) {
    this.tx(() => {
      const from = String(this.one("SELECT status FROM ai_tasks WHERE id = ?", taskId)!.status) as TaskStatus;
      assertTaskTransition(from, to);
      this.run("UPDATE ai_tasks SET status = ? WHERE id = ?", to, taskId);
    });
  }
  setQaSha(taskId: string, sha: string | null) {
    this.run("UPDATE ai_tasks SET qa_sha = ? WHERE id = ?", sha, taskId);
  }
  startAttempt(taskId: string): { id: string; n: number } {
    return this.tx(() => {
      this.run("UPDATE ai_tasks SET attempts = attempts + 1 WHERE id = ?", taskId);
      const n = Number(this.one("SELECT attempts FROM ai_tasks WHERE id = ?", taskId)!.attempts);
      const id = randomUUID();
      this.run("INSERT INTO ai_task_attempts (id, task_id, n, status, started_at) VALUES (?,?,?,'running',?)", id, taskId, n, nowIso());
      return { id, n };
    });
  }
  endAttempt(id: string, status: "passed" | "failed", d: { patchHash?: string; errorSignature?: string; evidence?: unknown; feedback?: string } = {}) {
    this.run("UPDATE ai_task_attempts SET status = ?, patch_hash = ?, error_signature = ?, evidence_json = ?, feedback = ?, ended_at = ? WHERE id = ?",
      status, d.patchHash ?? null, d.errorSignature ?? null, d.evidence ? JSON.stringify(d.evidence) : null, d.feedback ?? null, nowIso(), id);
  }
  attempts(taskId: string): AttemptRow[] {
    return this.all("SELECT * FROM ai_task_attempts WHERE task_id = ? ORDER BY n, started_at", taskId).map((r) => ({ id: String(r.id), n: Number(r.n), status: String(r.status), patchHash: s(r.patch_hash), errorSignature: s(r.error_signature), feedback: s(r.feedback) }));
  }

  // ---- recovery after the application stopped midway

  recover(only?: string[]): string[] {
    const wanted = (id: string) => !only || only.includes(id);
    const stale = this.activeRuns().map((r) => r.id).filter(wanted).filter((id) => !this.one("SELECT 1 FROM ai_runs WHERE id = ? AND state IS NOT NULL", id));
    // Nothing is running when this is called: an invocation still open has an outcome nobody saw.
    for (const r of this.all("SELECT id, run_id FROM ai_invocations WHERE status IN ('PENDING','RUNNING')")) if (wanted(String(r.run_id))) this.run("UPDATE ai_invocations SET status = 'UNKNOWN', ended_at = ? WHERE id = ?", nowIso(), String(r.id));
    for (const id of stale) {
      this.tx(() => {
        this.run("UPDATE ai_runs SET status = 'interrupted' WHERE id = ?", id);
        // Outcome unknown: kept for inspection, never replayed.
        this.run("UPDATE ai_tool_executions SET status = 'unknown', ended_at = ? WHERE run_id = ? AND status = 'started'", nowIso(), id);
        this.run("UPDATE ai_permissions SET revoked_at = ? WHERE run_id = ? AND persistence_scope != 'workspace' AND revoked_at IS NULL", nowIso(), id);
      });
    }
    return stale;
  }
  /** The only state change outside the machine: unfinished tasks of an interrupted run go back to the queue, without charging the lost attempt. */
  requeueInterrupted(runId: string) {
    this.tx(() => {
      const open = "('assigned','running','waiting_permission','awaiting_qa','retrying')";
      this.run(`UPDATE ai_task_attempts SET status = 'failed', ended_at = ? WHERE status = 'running' AND task_id IN (SELECT id FROM ai_tasks WHERE run_id = ?)`, nowIso(), runId);
      this.run(`UPDATE ai_tasks SET status = 'pending', attempts = MAX(attempts - 1, 0) WHERE run_id = ? AND status IN ${open}`, runId);
      this.run("UPDATE ai_tasks SET status = 'pending' WHERE run_id = ? AND status = 'ready'", runId);
    });
  }

  // ---- messages, tools, artifacts, events

  addMessage(runId: string, taskId: string | null, agentId: string, kind: string, content: string) {
    this.run("INSERT INTO ai_messages (id, run_id, task_id, agent_id, kind, content, created_at) VALUES (?,?,?,?,?,?,?)", randomUUID(), runId, taskId, agentId, kind, content.slice(0, 2000), nowIso());
  }
  startTool(t: { runId: string; taskId: string | null; attemptId: string | null; agentId: string; tool: string; args: unknown }): string {
    const id = randomUUID();
    this.run("INSERT INTO ai_tool_executions (id, run_id, task_id, attempt_id, agent_id, tool, args_json, status, started_at) VALUES (?,?,?,?,?,?,?,'started',?)", id, t.runId, t.taskId, t.attemptId, t.agentId, t.tool, JSON.stringify(t.args), nowIso());
    return id;
  }
  endTool(id: string, status: "ok" | "failed" | "denied", result: unknown) {
    this.run("UPDATE ai_tool_executions SET status = ?, result_json = ?, ended_at = ? WHERE id = ?", status, JSON.stringify(result).slice(0, 4000), nowIso(), id);
  }
  toolCount(runId: string): number {
    return Number(this.one("SELECT COUNT(*) AS n FROM ai_tool_executions WHERE run_id = ?", runId)!.n);
  }
  saveArtifact(runId: string, taskId: string | null, path: string, sha: string, bytes: number) {
    this.run("INSERT INTO ai_artifacts (run_id, task_id, path, sha256, bytes, updated_at) VALUES (?,?,?,?,?,?) ON CONFLICT(run_id, path) DO UPDATE SET task_id = excluded.task_id, sha256 = excluded.sha256, bytes = excluded.bytes, updated_at = excluded.updated_at", runId, taskId, path, sha, bytes, nowIso());
  }
  /** Files any run has written in a workspace. */
  workspaceArtifacts(wsId: string): string[] {
    return this.all("SELECT DISTINCT a.path FROM ai_artifacts a JOIN ai_runs r ON r.id = a.run_id WHERE r.workspace_id = ?", wsId).map((r) => String(r.path));
  }
  artifacts(runId: string): string[] {
    return this.all("SELECT path FROM ai_artifacts WHERE run_id = ? ORDER BY path", runId).map((r) => String(r.path));
  }
  addEvent(e: { type: EventType; runId: string; taskId: string | null; agentId: string | null; attemptId: string | null; data: RunEvent["data"] }): RunEvent {
    const eventId = randomUUID();
    const timestamp = nowIso();
    const res = this.db.prepare("INSERT INTO ai_run_events (id, run_id, type, task_id, agent_id, attempt_id, at, data_json) VALUES (?,?,?,?,?,?,?,?)").run(eventId, e.runId, e.type, e.taskId, e.agentId, e.attemptId, timestamp, JSON.stringify(e.data));
    return { ...e, eventId, seq: Number(res.lastInsertRowid), timestamp };
  }
  events(runId: string, limit = 500): RunEvent[] {
    return this.all("SELECT * FROM (SELECT * FROM ai_run_events WHERE run_id = ? ORDER BY seq DESC LIMIT ?) ORDER BY seq", runId, limit).map((r) => ({
      eventId: String(r.id), seq: Number(r.seq), type: String(r.type) as EventType, runId: String(r.run_id), taskId: s(r.task_id), agentId: s(r.agent_id), attemptId: s(r.attempt_id), timestamp: String(r.at), data: JSON.parse(String(r.data_json)) as RunEvent["data"],
    }));
  }

  // ---- usage

  /** One row per model request; recording the same request again changes nothing. */
  addUsage(u: UsageRecord) {
    this.run("INSERT OR IGNORE INTO ai_usage (request_id, run_id, task_id, agent_id, model, workspace_id, status, at, input_tokens, output_tokens, estimated_input, estimated_output, prompt_eval_ms, eval_ms, load_ms, total_ms, ttft_ms, provider, cache_read_tokens, cache_creation_tokens, cost_usd, turns, session_id, tool_count) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
      u.requestId, u.runId, u.taskId, u.agentId, u.model, u.workspaceId, u.status, nowIso(), u.inputTokens, u.outputTokens, u.estimatedInput, u.estimatedOutput, u.promptEvalMs, u.evalMs, u.loadMs, u.totalMs, u.ttftMs,
      u.provider ?? "ollama", u.cacheReadTokens ?? null, u.cacheCreationTokens ?? null, u.reportedCostUsd ?? null, u.turns ?? null, u.sessionId ?? null, u.toolCalls ?? null);
  }
  usage(runId: string, groupBy?: "agent_id" | "task_id" | "model" | "workspace_id"): Record<string, UsageTotals> {
    const key = groupBy ?? "run_id";
    const rows = this.all(`SELECT ${key} AS k, COUNT(*) AS requests,
      SUM(COALESCE(input_tokens, estimated_input)) AS input, SUM(COALESCE(output_tokens, estimated_output)) AS output,
      SUM(CASE WHEN input_tokens IS NULL THEN estimated_input ELSE 0 END + CASE WHEN output_tokens IS NULL THEN estimated_output ELSE 0 END) AS estimated,
      SUM(eval_ms) AS eval_ms, SUM(CASE WHEN eval_ms > 0 THEN output_tokens END) AS timed_output, SUM(total_ms) AS total_ms,
      SUM(cache_read_tokens) AS cache_read, SUM(cache_creation_tokens) AS cache_creation, SUM(cost_usd) AS cost, SUM(turns) AS turns, SUM(tool_count) AS tools
      FROM ai_usage WHERE run_id = ? GROUP BY k`, runId);
    return Object.fromEntries(rows.map((r) => {
      const input = Number(r.input);
      const output = Number(r.output);
      const evalMs = Number(r.eval_ms ?? 0);
      return [String(r.k ?? ""), { requests: Number(r.requests), inputTokens: input, outputTokens: output, totalTokens: input + output, estimatedTokens: Number(r.estimated), cacheReadTokens: Number(r.cache_read ?? 0), cacheCreationTokens: Number(r.cache_creation ?? 0), reportedCostUsd: r.cost === null ? null : Number(r.cost), turns: Number(r.turns ?? 0), toolCalls: Number(r.tools ?? 0), evalMs, totalMs: Number(r.total_ms ?? 0), tokensPerSecond: evalMs > 0 && r.timed_output ? Math.round((Number(r.timed_output) / evalMs) * 10000) / 10 : null }];
    }));
  }
  totals(runId: string): UsageTotals {
    return this.usage(runId)[runId] ?? { requests: 0, inputTokens: 0, outputTokens: 0, totalTokens: 0, estimatedTokens: 0, evalMs: 0, totalMs: 0, tokensPerSecond: null };
  }

  close() {
    this.db.close();
  }
}
