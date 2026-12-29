// Who may touch what. Locks are cooperative: they coordinate everything that goes through the engine and are not an
// operating system boundary. A request is granted whole or not at all and nobody waits holding locks: no deadlocks.
import { normalize } from "node:path";
import { rows } from "../lineage.ts";
import type { Store } from "../store.ts";

/** "path" covers files, directories, worktrees and test outputs: a folder overlaps what is inside it. */
export type ResourceKind = "path" | "port" | "process" | "compose" | "container" | "network" | "volume" | "database" | "testenv";
export type LockMode = "read" | "write" | "exclusive";
export interface Want { kind: ResourceKind; name: string; mode: LockMode }
export interface Conflict { kind: ResourceKind; name: string; heldBy: string; mode: LockMode }
export type Grant = { ok: true; fence: number; recovered: string[] } | { ok: false; conflicts: Conflict[] };

const norm = (w: { kind: ResourceKind; name: string }) => (w.kind === "path" ? normalize(w.name).replace(/\/+$/, "") || "/" : w.name);
const overlaps = (kind: ResourceKind, a: string, b: string) => a === b || (kind === "path" && (a.startsWith(`${b}/`) || b.startsWith(`${a}/`)));

export class ResourceManager {
  private store: Store;
  private clock: () => number;
  constructor(store: Store, clock: () => number = Date.now) {
    this.store = store;
    this.clock = clock;
  }

  acquire(owner: string, wants: Want[], leaseMs: number): Grant {
    return this.store.tx((): Grant => {
      const now = this.clock();
      const recovered = [...new Set(rows(this.store, "SELECT owner FROM ai_resource_locks WHERE lease_until < ?", now).map((r) => String(r.owner)))];
      this.store.run("DELETE FROM ai_resource_locks WHERE lease_until < ?", now);
      const held = rows(this.store, "SELECT kind, name, owner, mode FROM ai_resource_locks WHERE owner != ?", owner);
      const conflicts = wants.flatMap((w) => held.filter((h) => h.kind === w.kind && overlaps(w.kind, norm(w), String(h.name)) && !(w.mode === "read" && h.mode === "read"))
        .map((h) => ({ kind: w.kind, name: norm(w), heldBy: String(h.owner), mode: h.mode as LockMode })));
      if (conflicts.length) return { ok: false, conflicts };
      this.store.run("INSERT INTO ai_resource_fence (owner) VALUES (?)", owner);
      const fence = Number(rows(this.store, "SELECT last_insert_rowid() AS n")[0].n);
      for (const w of wants) {
        this.store.run("INSERT INTO ai_resource_locks (kind, name, owner, mode, fence, lease_until) VALUES (?,?,?,?,?,?) ON CONFLICT(kind, name, owner) DO UPDATE SET mode = excluded.mode, fence = excluded.fence, lease_until = excluded.lease_until",
          w.kind, norm(w), owner, w.mode, fence, now + leaseMs);
      }
      return { ok: true, fence, recovered };
    });
  }
  /** false when something this owner held has expired: it must stop using it. */
  heartbeat(owner: string, fence: number, leaseMs: number): boolean {
    const now = this.clock();
    return this.store.run("UPDATE ai_resource_locks SET lease_until = ? WHERE owner = ? AND fence = ? AND lease_until >= ?", now + leaseMs, owner, fence, now) > 0;
  }
  /** The fencing check, to make right before an effect: an expired or replaced holder is refused. */
  holds(owner: string, fence: number): boolean {
    return rows(this.store, "SELECT 1 FROM ai_resource_locks WHERE owner = ? AND fence = ? AND lease_until >= ? LIMIT 1", owner, fence, this.clock()).length > 0;
  }
  /** Stopping or rebuilding something is only for its exclusive owner. */
  mayControl(owner: string, kind: ResourceKind, name: string): boolean {
    return rows(this.store, "SELECT 1 FROM ai_resource_locks WHERE owner = ? AND kind = ? AND name = ? AND mode = 'exclusive' AND lease_until >= ?", owner, kind, norm({ kind, name }), this.clock()).length > 0;
  }
  release(owner: string, fence?: number) {
    if (fence === undefined) this.store.run("DELETE FROM ai_resource_locks WHERE owner = ?", owner);
    else this.store.run("DELETE FROM ai_resource_locks WHERE owner = ? AND fence = ?", owner, fence);
  }
}
