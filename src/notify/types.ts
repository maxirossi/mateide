// Notification contract (FL-06). Deliberately small and free of sensitive content: identities and counts, plus one optional short
// `preview` that is only ever shown when the person turned previews on. No absolute paths, no stack traces, no transcript text.

export type NotificationKind =
  | "decision" | "decision-reminder" | "possible-question" | "error" | "run-finished"
  | "context-high" | "info-session" | "info-agent" | "info-resolved";
export type NotificationPriority = "high" | "medium" | "low";

export const KINDS: NotificationKind[] = ["decision", "decision-reminder", "possible-question", "error", "run-finished", "context-high", "info-session", "info-agent", "info-resolved"];

export const PRIORITY: Record<NotificationKind, NotificationPriority> = {
  decision: "high", "decision-reminder": "medium", error: "high", "possible-question": "medium", "run-finished": "medium",
  "context-high": "medium",
  "info-session": "low", "info-agent": "low", "info-resolved": "low",
};

export interface NotificationEvent {
  /** Stable identity of the transition (see events.ts). The same transition always has the same id. */
  id: string;
  kind: NotificationKind;
  priority: NotificationPriority;
  /** The opened project (its root). Only used as an identity and to compare; never shown. */
  repo: string;
  worktreeId?: string;
  sessionKey?: string;
  agentId?: string;
  attentionId?: string;
  /** Decision Center identity (src/decisions/identity.ts), for reminders of a postponed decision. */
  decisionId?: string;
  eventAt: number;
  confidence?: "confirmed" | "inferred";
  /** Display-safe hints, already reduced: agent label, number of alternatives. */
  agentLabel?: string;
  alternatives?: number;
  /** Prompt size (tokens) of a session whose context is getting long, for context-high. */
  contextTokens?: number;
  /** Short scrubbed excerpt for the optional preview. Absent for errors. */
  preview?: string;
}

/** What a click on a notification should show. */
export type NavTarget =
  | { section: "mission"; attention: string }
  | { section: "mission"; session: string }
  | { section: "live"; session: string; agent: string | null }
  | { section: "decisions"; decision: string };
