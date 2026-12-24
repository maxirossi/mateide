import { scrub } from "../notify/events";
import type { NotificationEvent } from "../notify/types";
import type { Decision } from "./model";
import type { PersonalRecord } from "./types";

// Reminders for postponed decisions (FL-07). They go through the notification engine of FL-06 (preferences, Concentración, No molestar,
// grouping, one channel), and this module only decides WHEN something is due and WHAT event to hand over. It has no timer of its own:
// the hook arms one bounded timer for the earliest expiry. The first window to CLAIM an expiry in the store wins (an atomic operation in
// the main process), which is what prevents duplicates between windows and across restarts.

export const MAX_TIMER_MS = 12 * 3_600_000;
export const reminderId = (root: string, decisionId: string, until: number): string => `decision-reminder|${root}|${decisionId}|${until}`;

const live = (r: PersonalRecord): r is PersonalRecord & { snooze: { until: number; fired: boolean } } => !r.archived && !!r.snooze && !r.snooze.fired && r.snooze.until !== null;

/** Postponements whose time has come and nobody has claimed yet. */
export function dueItems(records: readonly PersonalRecord[], now: number): { id: string; until: number }[] {
  const out: { id: string; until: number }[] = [];
  for (const r of records) if (live(r) && r.snooze.until <= now) out.push({ id: r.id, until: r.snooze.until });
  return out;
}

/** Earliest future expiry, or null. */
export function nextDue(records: readonly PersonalRecord[], now: number): number | null {
  let best: number | null = null;
  for (const r of records) if (live(r) && r.snooze.until > now && (best === null || r.snooze.until < best)) best = r.snooze.until;
  return best;
}

/** Delay for the single timer: bounded, so a date far away re-arms instead of overflowing setTimeout. */
export const delayFor = (next: number, now: number): number => Math.min(MAX_TIMER_MS, Math.max(0, next - now));

/**
 * The notification events for the expiries this window just CLAIMED. Only decisions that still wait for the person produce one: a
 * question answered elsewhere in the meantime cancels its reminder (the postponement is simply over, nothing is announced).
 * When several come back at once (e.g. after the app was closed) they are low priority, so the engine groups them into ONE notice
 * instead of a burst of history.
 */
export function reminderEvents(root: string, claimed: { id: string; until: number }[], decisions: readonly Decision[]): NotificationEvent[] {
  const byId = new Map(decisions.map((d) => [d.id, d]));
  const live = claimed.map((c) => ({ c, d: byId.get(c.id) })).filter((x): x is { c: { id: string; until: number }; d: Decision } => !!x.d && x.d.open && !x.d.archived);
  const many = live.length > 1;
  return live.map(({ c, d }) => ({
    id: reminderId(root, d.id, c.until), kind: "decision-reminder", priority: many ? "low" : "medium", repo: root, sessionKey: d.sessionKey ?? undefined, agentId: d.agentId ?? undefined, attentionId: d.attentionId ?? undefined, decisionId: d.id,
    eventAt: c.until, confidence: d.confidence === "inferred" || d.confidence === "unknown" ? "inferred" : "confirmed", agentLabel: d.agentLabel === "—" ? undefined : d.agentLabel, alternatives: d.optionCount || undefined, preview: scrub(d.title),
  }));
}
