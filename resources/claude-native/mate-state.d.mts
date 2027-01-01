export type Admission = "PENDING" | "LAUNCHED" | "RESUMED" | "QUEUED" | "REJECTED" | "DENIED" | "UNKNOWN";
export type Blocker = "agent_running" | "call_pending" | "agent_reactivated" | "message_unresolved" | "turn_open";
export function classifySend(response: unknown, isError?: boolean): { admission: Admission; agentId: string | null };
export function notificationOf(line: unknown): { taskId: string; toolUseId: string | null; status: string | null; at: string | null } | null;
export function pauseBlockers(db: { prepare(sql: string): { get(...args: never[]): unknown } } | import("node:sqlite").DatabaseSync, run: Record<string, unknown>): Blocker[];
