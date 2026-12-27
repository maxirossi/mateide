// Default deny. Only this module creates grants, and only from a decision a person took in the UI. The audit trail
// lives in its own table and is never read to authorize anything.
import { randomUUID } from "node:crypto";
import { nowIso, type Store } from "./store.ts";
import type { PermissionChoice, PermissionRecord, PermissionRequest } from "./types.ts";

const ONCE_TTL_MS = 5 * 60_000;

export interface PermissionKey { workspaceId: string; agentId: string; capability: string; resourceScope: string; runId: string }

export class PermissionManager {
  store: Store;
  constructor(store: Store) {
    this.store = store;
  }

  private audit(key: PermissionKey, event: string, permissionId: string | null, detail = "") {
    this.store.run("INSERT INTO ai_permission_events (id, permission_id, run_id, workspace_id, agent_id, capability, event, detail, at) VALUES (?,?,?,?,?,?,?,?,?)",
      randomUUID(), permissionId, key.runId, key.workspaceId, key.agentId, key.capability, event, detail.slice(0, 500), nowIso());
  }

  private live(key: PermissionKey): PermissionRecord[] {
    const rows = this.store.db.prepare(
      "SELECT * FROM ai_permissions WHERE workspace_id = ? AND agent_id = ? AND capability = ? AND resource_scope = ? AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > ?) AND (persistence_scope = 'workspace' OR run_id = ?)",
    ).all(key.workspaceId, key.agentId, key.capability, key.resourceScope, nowIso(), key.runId) as Record<string, string | null>[];
    return rows.map(toRecord);
  }

  /** "allow" uses a standing grant; "deny" means do not even ask; "ask" requires the person. */
  check(key: PermissionKey): "allow" | "deny" | "ask" {
    const records = this.live(key);
    // A denial wins over any grant, and a "deny once" is remembered for the rest of the run so it is not asked again.
    const deny = records.find((r) => r.decision === "deny");
    if (deny) {
      this.audit(key, "refused", deny.id);
      return "deny";
    }
    const allow = records.find((r) => r.decision === "allow" && r.persistenceScope !== "once");
    if (allow) {
      this.audit(key, "used", allow.id);
      return "allow";
    }
    return "ask";
  }

  /** Records the decision and returns whether this one operation may proceed. An "allow once" is consumed right here. */
  decide(key: PermissionKey, choice: PermissionChoice): boolean {
    const decision = choice.startsWith("allow") ? "allow" : "deny";
    const scope = choice.endsWith("_once") ? "once" : choice.endsWith("_run") ? "run" : "workspace";
    const id = randomUUID();
    return this.store.tx(() => {
      this.store.run("INSERT INTO ai_permissions (id, workspace_id, agent_id, capability, resource_scope, decision, persistence_scope, run_id, created_at, expires_at) VALUES (?,?,?,?,?,?,?,?,?,?)",
        id, key.workspaceId, key.agentId, key.capability, key.resourceScope, decision, scope, scope === "workspace" ? null : key.runId, nowIso(),
        choice === "allow_once" ? new Date(Date.now() + ONCE_TTL_MS).toISOString() : null);
      this.audit(key, decision === "allow" ? "granted" : "denied", id, choice);
      if (choice !== "allow_once") return decision === "allow";
      return this.consume(id);
    });
  }

  /** Atomic: the second caller changes no row and is refused. */
  consume(id: string): boolean {
    return this.store.run("UPDATE ai_permissions SET consumed_at = ?, revoked_at = ? WHERE id = ? AND consumed_at IS NULL AND revoked_at IS NULL", nowIso(), nowIso(), id) === 1;
  }

  list(workspaceId?: string): PermissionRecord[] {
    const rows = this.store.db.prepare(`SELECT * FROM ai_permissions ${workspaceId ? "WHERE workspace_id = ?" : ""} ORDER BY created_at DESC LIMIT 200`).all(...(workspaceId ? [workspaceId] : [])) as Record<string, string | null>[];
    return rows.map(toRecord);
  }

  revoke(id: string): boolean {
    const r = this.store.db.prepare("SELECT * FROM ai_permissions WHERE id = ?").get(id) as Record<string, string | null> | undefined;
    if (!r || this.store.run("UPDATE ai_permissions SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL", nowIso(), id) !== 1) return false;
    const rec = toRecord(r);
    this.audit({ workspaceId: rec.workspaceId, agentId: rec.agentId, capability: rec.capability, resourceScope: rec.resourceScope, runId: rec.runId ?? "" }, "revoked", id);
    return true;
  }

  /** Grants and denials limited to a run end with it. */
  endRun(runId: string) {
    this.store.run("UPDATE ai_permissions SET revoked_at = ? WHERE run_id = ? AND persistence_scope != 'workspace' AND revoked_at IS NULL", nowIso(), runId);
  }
}

function toRecord(r: Record<string, string | null>): PermissionRecord {
  return {
    id: r.id!, workspaceId: r.workspace_id!, agentId: r.agent_id!, capability: r.capability as PermissionRecord["capability"], resourceScope: r.resource_scope!,
    decision: r.decision as "allow" | "deny", persistenceScope: r.persistence_scope as PermissionRecord["persistenceScope"], runId: r.run_id,
    createdAt: r.created_at!, expiresAt: r.expires_at, revokedAt: r.revoked_at, consumedAt: r.consumed_at,
  };
}

export type { PermissionRequest };
