import type { Attention } from "../shared";

// The one place that says which decision an observed request IS. Used by the Decision Center, Mission Control and the notifications, so
// the same question is never two different things. The text of the question is never part of the identity: two agents may ask the same
// thing and mean different decisions. What makes it the same decision across a restart, a resync or a parent replaying a sub-agent's
// question is where it was written: project, session, and the tool call (or message) that carried it.

type Origin = Pick<Attention, "toolUseId" | "messageId" | "id">;

/** The origin of a request: its tool call, else its message, else Attention's own stable id. */
export const questionOrigin = (a: Origin): string => a.toolUseId ?? a.messageId ?? a.id;

/** Kind class that goes into the identity: confirmed questions and inferred ones never share an id. */
const classOf = (a: Pick<Attention, "kind">): string => (a.kind === "structured-question" ? "q" : a.kind === "possible-question" ? "p" : a.kind);

export const decisionId = (root: string, a: Pick<Attention, "kind" | "sessionKey"> & Origin): string => `dec|${root}|${a.sessionKey}|${classOf(a)}|${questionOrigin(a)}`;

export const MANUAL_PREFIX = "manual|";
export const newManualId = (uuid: string): string => `${MANUAL_PREFIX}${uuid}`;
export const isManualId = (id: string): boolean => id.startsWith(MANUAL_PREFIX);
