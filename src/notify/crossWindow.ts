// Two windows can observe the same project; each runs its own engine (its own centre and badges, which stay independent), but a SYSTEM
// notification is shared by the whole desktop. The main process remembers recent notification keys so the second window's identical
// notification is not shown again. The key is built from the notification's stable identity (project, kind, id of the first event it
// covers, how many it covers), so two projects never collide and a different grouping of the same event is not swallowed. The
// synthetic "Probar notificación" has no key and is never deduplicated.

export const NATIVE_DEDUPE_MS = 2 * 60_000;
export const NATIVE_DEDUPE_MAX = 200;

export const nativeKey = (d: { repo: string; kind: string; id: string; count: number }): string => (d.id ? `${d.repo}\u0000${d.kind}\u0000${d.id}\u0000${d.count}` : "");

export class NativeDedupe {
  private seen = new Map<string, number>();
  constructor(private ttl = NATIVE_DEDUPE_MS, private max = NATIVE_DEDUPE_MAX) {}
  get size(): number { return this.seen.size; }
  /** True when this key was already shown recently (by any window). Otherwise remembers it and returns false. */
  isDuplicate(key: string, now: number): boolean {
    if (!key) return false;
    const at = this.seen.get(key);
    if (at !== undefined && now - at < this.ttl) return true;
    this.seen.delete(key);
    this.seen.set(key, now);
    if (this.seen.size > this.max) for (const [k, t] of this.seen) { if (now - t >= this.ttl || this.seen.size > this.max) this.seen.delete(k); else break; }
    return false;
  }
}
