// Rules shared by the MateIDE hook (installed next to it) and by the app's readers, so there is a single version of:
// what a SendMessage answer means, which transcript lines are real task notifications, and what keeps a pause from
// being confirmed. It reads records only; it never calls a model and never keeps message text.

const textOf = (c) => (typeof c === "string" ? c : Array.isArray(c) ? c.map((b) => (b?.type === "text" ? String(b.text ?? "") : "")).join("\n") : "");
const tag = (body, name) => new RegExp(`<${name}>([\\s\\S]*?)</${name}>`).exec(body)?.[1]?.trim() ?? null;

/**
 * What came back from a SendMessage. A success alone proves neither a reactivation nor a queue: each needs its own
 * evidence, and without it the answer is UNKNOWN.
 */
export function classifySend(response, isError = false) {
  const body = textOf(response?.content ?? response);
  if (isError) return { admission: /hook|denied|permission|doesn't want to proceed|rejected|blocked|rule/i.test(body || String(response ?? "")) ? "DENIED" : "REJECTED", agentId: null };
  let r = response;
  if (!r || typeof r !== "object" || Array.isArray(r)) {
    try {
      r = JSON.parse(body);
    } catch {
      return { admission: "UNKNOWN", agentId: null };
    }
  }
  const agentId = String(r.resumedAgentId ?? r.revivedAgentId ?? "") || null;
  if (r.success === false) return { admission: "REJECTED", agentId: null };
  if (agentId) return { admission: "RESUMED", agentId };
  if (r.success === true && /\bqueued\b/i.test(String(r.message ?? ""))) return { admission: "QUEUED", agentId: null };
  return { admission: "UNKNOWN", agentId: null };
}

/**
 * The task notification a transcript line carries, or null. Only lines Claude Code itself marked as notifications
 * count: the same tags typed by a person are recorded with origin "human" and close nothing.
 */
export function notificationOf(line) {
  let body = null;
  if (line?.type === "user" && line.origin?.kind === "task-notification") body = textOf(line.message?.content);
  else if (line?.type === "attachment" && line.attachment?.type === "queued_command" && line.attachment.commandMode === "task-notification") body = String(line.attachment.prompt ?? "");
  if (!body || !body.includes("<task-notification>")) return null;
  const taskId = tag(body, "task-id");
  if (!taskId) return null;
  return { taskId, toolUseId: tag(body, "tool-use-id"), status: tag(body, "status"), at: line.timestamp ?? null };
}

const TURN = "('run.started','run.resumed','turn.started','turn.ended','delegation.started','activation.observed')";

/**
 * Why a run cannot be called paused yet; empty when it can. `turn_open` means Claude has not closed its turn.
 * The database must have the operations table (a hook of protocol 2 created it).
 */
export function pauseBlockers(db, run) {
  const one = (sql, ...args) => !!db.prepare(sql).get(...args);
  const out = [];
  // A launch still open is an agent at work; only an open message is a reactivation.
  if (one("SELECT 1 FROM delegations WHERE run_id = ? AND status = 'running'", Number(run.id)) || one("SELECT 1 FROM operations WHERE run_id = ? AND activity = 'open' AND tool != 'SendMessage'", Number(run.id))) out.push("agent_running");
  if (one("SELECT 1 FROM operations WHERE run_id = ? AND admission = 'PENDING'", Number(run.id))) out.push("call_pending");
  if (one("SELECT 1 FROM operations WHERE run_id = ? AND activity = 'open' AND tool = 'SendMessage'", Number(run.id))) out.push("agent_reactivated");
  if (one("SELECT 1 FROM operations WHERE run_id = ? AND tool = 'SendMessage' AND admission IN ('QUEUED','UNKNOWN') AND recipient_kind = 'subagent' AND ended_at IS NULL", Number(run.id))) out.push("message_unresolved");
  const last = db.prepare(`SELECT type FROM events WHERE run_key = ? AND type IN ${TURN} ORDER BY seq DESC LIMIT 1`).get(String(run.run_key));
  if (last?.type !== "turn.ended") out.push("turn_open");
  return out;
}

// ---- declarations: what the orchestrator says about its own calls. They describe; they never allow, pause or accept.

/** Control messages recognised by their type. The SendMessage of Claude Code 2.1.358 takes only text, so none of these is verified there. */
const CONTROL = new Set(["shutdown_request", "shutdown_response"]);
export const isControl = (message) => !!message && typeof message === "object" && CONTROL.has(message.type);

const LABEL = /^[A-Za-z][\w-]{0,15}$/;
/** The `[mate:C2]` tag of a call, taken from its description or summary. Nothing else of that text is kept here. */
export const labelOf = (text) => /\[mate:([A-Za-z][\w-]{0,15})\]/.exec(String(text ?? ""))?.[1] ?? null;

export const RELATIONS_LIMIT = 64_000;
/** The valid records of a relations.jsonl. A line that does not fit the contract is counted and dropped whole. */
export function parseRelations(text) {
  const records = [];
  let rejected = 0;
  for (const line of String(text).slice(0, RELATIONS_LIMIT).split("\n").slice(0, 200)) {
    if (!line.trim()) continue;
    let r;
    try {
      r = JSON.parse(line);
    } catch {
      rejected++;
      continue;
    }
    const call = r?.type === "finding" ? r.source : r?.call;
    const result = r?.type === "verification" ? r.result : null;
    const id = (v) => typeof v === "string" && LABEL.test(v);
    const ok = r?.v === 1 && ["finding", "correction", "verification"].includes(r.type) && id(r.type === "finding" ? r.id : r.finding) && id(call)
      && (r.type !== "verification" || result === "passed" || result === "failed");
    if (ok) records.push({ type: r.type, finding: String(r.type === "finding" ? r.id : r.finding), call: String(call), result });
    else rejected++;
  }
  return { records, rejected };
}
