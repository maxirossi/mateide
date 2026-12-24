import type { AttentionKind, AttentionStatus } from "../shared";
import { t } from "../i18n/index.ts";

// Decision Center contracts (FL-07).
//
// Two kinds of state, never mixed:
//   A. OBSERVED: what the transcripts show (an `Attention`). Read from the observation service, never persisted here, never modified.
//   B. PERSONAL: what the developer does with a decision (priority, investigating, snooze, draft, archive). Persisted by the main
//      process in Mate's own store, outside the observed repository.
// A decision shown on screen (`Decision`) is the merge of both. The merge is derived on every render, so an organisational action
// (postponing, archiving) can never change what Claude is waiting for, and a restart or a resync can never lose a personal field.

export type Priority = "urgent" | "high" | "normal" | "low";
export const PRIORITIES: Priority[] = ["urgent", "high", "normal", "low"];
export const PRIORITY_LABEL: Record<Priority, string> = { get urgent() { return t("Urgente"); }, get high() { return t("Alta"); }, get normal() { return t("Normal"); }, get low() { return t("Baja"); } };
export const PRIORITY_RANK: Record<Priority, number> = { urgent: 0, high: 1, normal: 2, low: 3 };

/** Derived working state. It is a presentation of independent properties, not a stored enum: that is what avoids invalid combinations. */
export type WorkStatus = "pending" | "investigating" | "snoozed" | "draft" | "archived";
export const WORK_LABEL: Record<WorkStatus, string> = { get pending() { return t("Pendiente"); }, get investigating() { return t("Investigando"); }, get snoozed() { return t("Pospuesta"); }, get draft() { return t("Borrador preparado"); }, get archived() { return t("Archivada"); } };

export interface DecisionOption { label: string; description?: string }
export interface DecisionQuestion { text: string; header?: string; multiSelect: boolean; options: DecisionOption[] }

/**
 * The minimum copied from an observed decision when the person starts managing it, so it can still be read if the transcript is pruned.
 * It holds the question and its alternatives as the agent asked them (secrets redacted) and identifiers. NEVER the transcript, never
 * what the person answered in the terminal.
 */
export interface ObservedCopy {
  sessionKey: string;
  attentionId: string;
  agentId: string;
  agentLabel: string;
  kind: AttentionKind;
  confidence: "confirmed" | "inferred" | "unknown";
  eventAt: number;
  /** Why it was detected (evidence, in words). */
  source: string;
  questions: DecisionQuestion[];
  /** Closing text for a possible (inferred) question. */
  excerpt: string;
  alternatives: string[];
  branch?: string;
  worktree?: string;
  sessionTitle?: string;
}

export interface ManualContent {
  title: string;
  question: string;
  options: DecisionOption[];
  workspace?: string;
  sessionKey?: string;
}

export interface Snooze {
  /** Absolute time (ms since epoch); null = postponed with no date. */
  until: number | null;
  /** The reminder for this expiry was already issued (by whichever window claimed it first). */
  fired: boolean;
}

/** What is persisted per decision the person manages. */
export interface PersonalRecord {
  id: string;
  origin: "observed" | "manual";
  /** Bumped on every change of this record. */
  rev: number;
  priority: Priority;
  investigating: boolean;
  snooze: Snooze | null;
  archived: boolean;
  /** Manual decisions only: the person closed it. */
  doneAt: number | null;
  draft: { text: string; updatedAt: number } | null;
  /** Monotonic: guards concurrent edits of the draft without blocking edits of the other fields. */
  draftRev: number;
  /** Last observed status seen for a managed observed decision (so it can still be shown if the transcript disappears). */
  lastSeen: { status: AttentionStatus; at: number } | null;
  createdAt: number;
  updatedAt: number;
  observed?: ObservedCopy;
  manual?: ManualContent;
}

export const SCHEMA_VERSION = 1;
export interface StoreFile {
  schemaVersion: number;
  repoRoot: string;
  /** Bumped on every committed change of the file. */
  rev: number;
  updatedAt: number;
  records: PersonalRecord[];
  /** Records that could not be validated, kept untouched instead of deleted. */
  quarantine?: unknown[];
}

export const LIMITS = { records: 2000, draftChars: 50_000, questionChars: 4000, optionChars: 300, descChars: 1000, options: 8, questions: 4, quarantine: 50, titleChars: 200 };

// ---------------- operations (what a window may ask the store to do) ----------------

export type Patch =
  | { type: "priority"; value: Priority }
  | { type: "investigating"; value: boolean }
  /** until: an absolute time, null = no date. `clear` removes the postponement. */
  | { type: "snooze"; until: number | null }
  | { type: "unsnooze" }
  | { type: "archive"; value: boolean }
  | { type: "draft"; text: string; baseDraftRev: number }
  | { type: "seen"; status: AttentionStatus; at: number }
  | { type: "done"; value: boolean }
  | { type: "manual"; content: ManualContent };

export type Op =
  | { type: "patch"; id: string; patch: Patch; /** Needed the first time an observed decision is managed. */ seed?: ObservedCopy }
  | { type: "create-manual"; id: string; manual: ManualContent; priority?: Priority }
  | { type: "delete"; id: string }
  | { type: "claim"; items: { id: string; until: number }[] }
  | { type: "purge" };

export type OpError = "readonly" | "invalid" | "missing" | "conflict" | "limit" | "io";
export type OpResult =
  | { ok: true; rev: number; record?: PersonalRecord; changed: boolean; claimed?: string[] }
  | { ok: false; code: OpError; message: string; current?: PersonalRecord };

export interface RepoView {
  root: string;
  rev: number;
  records: PersonalRecord[];
  /** The file was written by a newer Mate: shown but never modified. */
  readOnly: boolean;
  /** The file existed but could not be read: it was kept aside and the list starts empty. */
  problem: string | null;
}

export interface DecisionsChange { root: string; rev: number; base: number; upserts: PersonalRecord[]; removed: string[] }
