#!/usr/bin/env node
// MateIDE hook for Claude Code (installed in .claude/hooks/): keeps the state of each /mate-start loop in
// .mateide/native/state.sqlite, keeps every run's plan, events and result apart (.mateide/runs/<run-id>/), stops new
// delegations and messages to the run's agents when the quota runs out or a pause was asked for, and refuses to run a loop with
// variables that would bill something other than the subscription. It never calls a model and never changes settings.
// Every Agent and SendMessage call is kept apart in `operations`; message text is never stored.
import { execFileSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { classifySend, isControl, labelOf, notificationOf, parseRelations, pauseBlockers } from "./mate-state.mjs";

export const MATEIDE_PROTOCOL = 2;
const GATED = /^(Agent|Task|SendMessage)$/;

export const CREDENTIAL_ENV = /^(ANTHROPIC_(API_KEY|AUTH_TOKEN|[A-Z_]*BASE_URL|PROFILE|FEDERATION_[A-Z_]+|ORGANIZATION_ID|CONFIG_DIR|CUSTOM_HEADERS|FOUNDRY_[A-Z_]+)|CLAUDE_CODE_(USE_(BEDROCK|VERTEX|FOUNDRY|ANTHROPIC_AWS|GATEWAY|MANTLE)|SKIP_[A-Z_]+_AUTH|OAUTH_[A-Z_]+|API_KEY_[A-Z_]+)|AWS_BEARER_TOKEN_BEDROCK)$/;

let input = "";
for await (const chunk of process.stdin) input += chunk;
const event = JSON.parse(input || "{}");
const root = process.env.CLAUDE_PROJECT_DIR || event.cwd || process.cwd();
const name = event.hook_event_name;
const command = /^\s*\/(mate-start|mate-resume)\b\s*([\s\S]*)$/.exec(event.prompt ?? "");

if (name === "UserPromptSubmit" && command) {
  const found = Object.keys(process.env).filter((k) => CREDENTIAL_ENV.test(k) && process.env[k]);
  if (found.length) {
    process.stderr.write(`MateIDE (subscription-only): not started. Unset ${found.join(", ")} and open Claude Code again.\n`);
    process.exit(2);
  }
}

const dir = join(root, ".mateide", "native");
if (!command && !existsSync(join(dir, "state.sqlite")) && !existsSync(join(dir, "plan.md"))) process.exit(0); // no loop in this project
mkdirSync(dir, { recursive: true });
if (!existsSync(join(dir, ".gitignore"))) writeFileSync(join(dir, ".gitignore"), "*\n");
const { DatabaseSync } = await import("node:sqlite");
const db = new DatabaseSync(join(dir, "state.sqlite"));
// Anything that fails from here on is logged; a call that could not be checked against the pause is not let through.
const fail = (error) => {
  try {
    appendFileSync(join(dir, "hook-errors.log"), `${JSON.stringify({ at: new Date().toISOString(), event: name, tool: event.tool_name ?? null, error: String(error?.code ?? error?.message ?? error).slice(0, 200) })}\n`);
  } catch {
    /* nowhere to write */
  }
  if (name === "PreToolUse" && GATED.test(event.tool_name ?? "")) process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: "MateIDE could not check whether this run is paused (see .mateide/native/hook-errors.log). Try again." } }));
  process.exit(0);
};
process.on("uncaughtException", fail);
db.exec(`PRAGMA busy_timeout = 5000;
  CREATE TABLE IF NOT EXISTS runs (id INTEGER PRIMARY KEY, session_id TEXT, requirement TEXT NOT NULL, status TEXT NOT NULL,
    reason TEXT, last_agent TEXT, plan TEXT, started_at TEXT NOT NULL, updated_at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS delegations (id TEXT PRIMARY KEY, run_id INTEGER NOT NULL, agent TEXT NOT NULL, task TEXT NOT NULL,
    status TEXT NOT NULL, result TEXT, started_at TEXT NOT NULL, ended_at TEXT);`);

// Columns added after the first version of this database.
db.exec(`CREATE TABLE IF NOT EXISTS events (seq INTEGER PRIMARY KEY AUTOINCREMENT, run_key TEXT NOT NULL, at TEXT NOT NULL, type TEXT NOT NULL,
    agent TEXT, task TEXT, detail TEXT, dedup TEXT UNIQUE);
  CREATE TABLE IF NOT EXISTS run_sessions (run_key TEXT NOT NULL, session_id TEXT NOT NULL, kind TEXT NOT NULL, at TEXT NOT NULL, PRIMARY KEY (run_key, session_id));
  CREATE TABLE IF NOT EXISTS plan_versions (run_key TEXT NOT NULL, version INTEGER NOT NULL, content TEXT NOT NULL, author TEXT NOT NULL, changes TEXT,
    at TEXT NOT NULL, PRIMARY KEY (run_key, version));
  CREATE TABLE IF NOT EXISTS operations (session_id TEXT NOT NULL, tool_use_id TEXT NOT NULL, run_id INTEGER NOT NULL, tool TEXT NOT NULL,
    caller TEXT, delegation_id TEXT, recipient TEXT, recipient_kind TEXT, admission TEXT NOT NULL, activity TEXT NOT NULL DEFAULT 'none',
    requested_at TEXT, answered_at TEXT, stopped_at TEXT, notified_at TEXT, ended_at TEXT, end_source TEXT, outcome TEXT,
    PRIMARY KEY (session_id, tool_use_id));
  CREATE TABLE IF NOT EXISTS decisions (id TEXT PRIMARY KEY, v INTEGER NOT NULL, run_id INTEGER NOT NULL, session_id TEXT NOT NULL, actor TEXT NOT NULL,
    kind TEXT NOT NULL, object TEXT NOT NULL, result TEXT, reason TEXT, finding TEXT, at TEXT NOT NULL, origin TEXT NOT NULL);`);
for (const column of ["runs ADD COLUMN waiting TEXT", "runs ADD COLUMN run_key TEXT", "delegations ADD COLUMN agent_id TEXT", "runs ADD COLUMN isolated INTEGER",
  "delegations ADD COLUMN agent_name TEXT", "runs ADD COLUMN protocol INTEGER", "runs ADD COLUMN pause_requested_at TEXT", "runs ADD COLUMN paused_at TEXT", "runs ADD COLUMN pid INTEGER", "runs ADD COLUMN pid_start TEXT", "runs ADD COLUMN branch TEXT"]) {
  try {
    db.exec(`ALTER TABLE ${column}`);
  } catch {
    /* already there */
  }
}

const now = new Date().toISOString();
const clip = (v, n) => String(typeof v === "string" ? v : v === undefined ? "" : JSON.stringify(v)).slice(0, n);
const session = String(event.session_id ?? "");
const runDir = (key) => join(root, ".mateide", "runs", key);
const planPath = (key) => `.mateide/runs/${key}/plan.md`;
/** A run only ever reads its own plan: another session in the same folder has another one. */
const plan = (run) => {
  try {
    return run.run_key ? readFileSync(join(runDir(run.run_key), "plan.md"), "utf8").slice(0, 20_000) : null;
  } catch {
    return null;
  }
};
const record = (key, type, fields = {}) => {
  if (!key) return;
  db.prepare("INSERT OR IGNORE INTO events (run_key, at, type, agent, task, detail, dedup) VALUES (?,?,?,?,?,?,?)")
    .run(key, now, type, fields.agent ?? null, fields.task ?? null, fields.detail ?? null, fields.id ? `${type}:${fields.id}` : null);
};
/** A new version every time the run's plan file differs from the last one seen. */
const version = (run) => {
  const text = plan(run);
  if (text === null) return 0;
  const last = db.prepare("SELECT version, content FROM plan_versions WHERE run_key = ? ORDER BY version DESC LIMIT 1").get(run.run_key);
  if (last?.content === text) return last.version;
  const next = (last?.version ?? 0) + 1;
  db.prepare("INSERT OR IGNORE INTO plan_versions (run_key, version, content, author, at) VALUES (?,?,?,'orchestrator',?)").run(run.run_key, next, text, now);
  return next;
};
const set = (run, fields) => {
  const all = { ...fields, protocol: MATEIDE_PROTOCOL, plan: plan(run) ?? run.plan, updated_at: now };
  db.prepare(`UPDATE runs SET ${Object.keys(all).map((k) => `${k} = ?`).join(", ")} WHERE id = ?`).run(...Object.values(all), run.id);
  version(run);
};
const mine = () => db.prepare("SELECT * FROM runs WHERE session_id = ? AND status != 'cancelled' ORDER BY id DESC LIMIT 1").get(session);
const open = () => db.prepare("SELECT * FROM runs WHERE status NOT IN ('finished', 'cancelled') ORDER BY id DESC LIMIT 10").all();
const link = (key, kind) => db.prepare("INSERT OR REPLACE INTO run_sessions (run_key, session_id, kind, at) VALUES (?,?,?,?)").run(key, session, kind, now);
const running = (run) => db.prepare("SELECT 1 FROM delegations WHERE run_id = ? AND status = 'running'").get(run.id);

/** result.json of a run that ended without one. Written once: what is already there is never replaced. */
const close = (run, status, why) => {
  if (!run.run_key) return;
  const text = plan(run) ?? "";
  const criteria = text.split("\n").filter((l) => /^\s*(?:[-*]\s*)?\**AC\d+\b/.test(l));
  mkdirSync(runDir(run.run_key), { recursive: true });
  try {
    writeFileSync(join(runDir(run.run_key), "result.json"), `${JSON.stringify({
      runId: run.run_key, project: basename(root), status, closedBy: "mateide", requirementsTotal: criteria.length,
      requirementsPassed: criteria.filter((l) => /✓|✅/.test(l)).length, testsExecuted: 0, testsPassed: 0, corrections: 0,
      agentsUsed: db.prepare("SELECT DISTINCT agent FROM delegations WHERE run_id = ?").all(run.id).map((r) => r.agent),
      startedAt: run.started_at, finishedAt: now, summary: why, pendingIssues: [why],
    }, null, 2)}\n`, { flag: "wx" });
  } catch {
    /* the run already has its result */
  }
};

/** The Claude Code process above this hook, so MateIDE can tell later whether it is still alive (Linux only). */
const claudeProcess = () => {
  let pid = process.ppid;
  for (let i = 0; i < 6 && pid > 1; i++) {
    try {
      const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
      const after = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
      const comm = stat.slice(stat.indexOf("(") + 1, stat.lastIndexOf(")"));
      const argv = readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0");
      if (comm === "claude" || /(^|[\\/])claude$/.test(argv[0]) || /claude-code[\\/]cli/.test(argv[1] ?? "")) return { pid, pid_start: after[19] };
      pid = Number(after[1]);
    } catch {
      break;
    }
  }
  return { pid: null, pid_start: null };
};
const branch = () => {
  try {
    return execFileSync("git", ["rev-parse", "--abbrev-ref", "HEAD"], { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 2000 }).trim();
  } catch {
    return null;
  }
};

// The folder of a run, and the lines that tell Claude where its plan and result go (this hook's output joins the context).
const announce = (key, extra = "") => {
  mkdirSync(runDir(key), { recursive: true });
  const ignore = join(root, ".mateide", "runs", ".gitignore");
  if (!existsSync(ignore)) writeFileSync(ignore, "*\n");
  process.stdout.write(`MateIDE run id: ${key}. The plan of this run is ${planPath(key)} (never another file). When the loop ends, write its result to .mateide/runs/${key}/result.json.${extra}\n`);
};
const newKey = () => `${now.replace(/\D/g, "").slice(0, 17)}-${session.replace(/\W/g, "").slice(0, 8) || "run"}`;
const start = (requirement, key, isolated) => {
  const { pid, pid_start } = claudeAbove;
  db.prepare("INSERT INTO runs (session_id, requirement, status, run_key, isolated, pid, pid_start, branch, started_at, updated_at, protocol) VALUES (?,?,'running',?,?,?,?,?,?,?,?)")
    .run(session, requirement, key, isolated, pid, pid_start, currentBranch, now, now, MATEIDE_PROTOCOL);
  link(key, "start");
  record(key, "run.started", { id: key });
};

// ---- calls, activations and what closes them

const closeOperations = (where, args, source, outcome = null) =>
  db.prepare(`UPDATE operations SET ended_at = COALESCE(ended_at, ?), end_source = COALESCE(end_source, ?), outcome = COALESCE(outcome, ?),
    activity = CASE activity WHEN 'open' THEN 'ended' ELSE activity END, admission = CASE admission WHEN 'PENDING' THEN 'UNKNOWN' ELSE admission END
    WHERE ${where} AND (activity = 'open' OR admission = 'PENDING' OR (tool = 'SendMessage' AND admission IN ('QUEUED','UNKNOWN') AND ended_at IS NULL))`).run(now, source, outcome, ...args);

/** The launch of a delegation ended. The first result stays: a later stop or message never rewrites it. */
const finishDelegation = (run, id, result) => {
  const row = db.prepare("SELECT * FROM delegations WHERE id = ? AND status = 'running'").get(id);
  if (!row) return;
  db.prepare("UPDATE delegations SET status = 'done', result = ?, ended_at = ? WHERE id = ?").run(result, now, id);
  record(run.run_key, "delegation.finished", { agent: row.agent, task: /^\s*(T\d+)\b/.exec(row.task ?? "")?.[1] ?? null, detail: row.task, id });
};

/** Lines of this session's transcript that settle a call: real task notifications and failed or answered tool results. */
const readTranscript = () => {
  const unsettled = db.prepare("SELECT 1 FROM operations WHERE session_id = ? AND (admission = 'PENDING' OR activity = 'open' OR notified_at IS NULL) LIMIT 1").get(session);
  const found = { notices: [], results: new Map() };
  if (!unsettled || !event.transcript_path) return found;
  let text = "";
  try {
    text = readFileSync(event.transcript_path, "utf8");
  } catch {
    return found;
  }
  for (const line of text.split("\n")) {
    if (!line.includes("<task-notification>") && !line.includes("tool_result")) continue;
    let o;
    try {
      o = JSON.parse(line);
    } catch {
      continue;
    }
    const notice = notificationOf(o);
    if (notice) found.notices.push(notice);
    else if (o.type === "user" && Array.isArray(o.message?.content)) {
      for (const b of o.message.content) if (b?.type === "tool_result") found.results.set(String(b.tool_use_id), { isError: b.is_error === true, content: b.content, answer: o.toolUseResult });
    }
  }
  return found;
};

/** What the transcript adds: calls no PostToolUse reported, and the end of each activation by its own id. */
const applyTranscript = (run, { notices, results }) => {
  for (const op of db.prepare("SELECT * FROM operations WHERE session_id = ? AND admission = 'PENDING'").all(session)) {
    const r = results.get(op.tool_use_id);
    if (!r) continue;
    const answer = op.tool === "SendMessage" ? classifySend(r.isError ? r.content : (r.answer ?? r.content), r.isError) : r.isError ? classifySend(r.content, true) : null;
    if (!answer) continue;
    db.prepare("UPDATE operations SET admission = ?, answered_at = ?, activity = ? WHERE session_id = ? AND tool_use_id = ?")
      .run(answer.admission, now, answer.admission === "RESUMED" ? "open" : "none", session, op.tool_use_id);
    if (r.isError && op.tool !== "SendMessage") db.prepare("UPDATE delegations SET status = 'interrupted', ended_at = ? WHERE id = ? AND status = 'running'").run(now, op.tool_use_id);
  }
  for (const n of notices) {
    // Both ids must match what the hook itself recorded: the notification alone creates nothing.
    const op = n.toolUseId && db.prepare("SELECT * FROM operations WHERE session_id = ? AND tool_use_id = ? AND recipient = ?").get(session, n.toolUseId, n.taskId);
    if (!op || op.notified_at) continue;
    const at = n.at ?? now;
    db.prepare(`UPDATE operations SET notified_at = ?, outcome = ?, ended_at = COALESCE(ended_at, ?), end_source = COALESCE(end_source, 'notification'),
      activity = CASE activity WHEN 'open' THEN 'ended' ELSE activity END WHERE session_id = ? AND tool_use_id = ?`).run(at, n.status, at, session, n.toolUseId);
    if (op.tool !== "SendMessage") finishDelegation(run, op.tool_use_id, null);
  }
};

/** The main turn ended and Claude Code says which tasks still run in the background: everyone else is at rest. */
const settleIdle = (run, running) => {
  for (const op of db.prepare("SELECT * FROM operations WHERE session_id = ? AND ended_at IS NULL").all(session)) {
    // A message for an unknown one of the run's agents rests only when none of them is running.
    const anyAgent = () => db.prepare("SELECT agent_id FROM delegations WHERE run_id = ? AND agent_id IS NOT NULL").all(run.id).some((d) => running.has(d.agent_id));
    const resting = op.admission === "PENDING" ? !running.has(op.caller) && !(op.recipient && running.has(op.recipient))
      : op.recipient ? !running.has(op.recipient) : op.tool === "SendMessage" && op.recipient_kind === "subagent" && !anyAgent();
    if (!resting) continue;
    closeOperations("session_id = ? AND tool_use_id = ?", [session, op.tool_use_id], "receiver_idle");
    if (op.tool !== "SendMessage") {
      if (op.admission === "PENDING") db.prepare("UPDATE delegations SET status = 'interrupted', ended_at = ? WHERE id = ? AND status = 'running'").run(now, op.tool_use_id);
      else finishDelegation(run, op.tool_use_id, null);
    }
  }
};

/** What cannot be read back from the calls themselves: a policy answer and its reason, a tag, a declaration. First one wins. */
const decide = (run, kind, id, { object, result = null, reason = null, finding = null, actor = "coordinator", origin = "hook" }) =>
  db.prepare("INSERT OR IGNORE INTO decisions (id, v, run_id, session_id, actor, kind, object, result, reason, finding, at, origin) VALUES (?,1,?,?,?,?,?,?,?,?,?,?)")
    .run(`${kind}:${id}`, run.id, session, actor, kind, object, result, reason, finding, now, origin);

/** The orchestrator's declarations, from the file it writes in the run's folder. */
const readRelations = (run) => {
  // A run from before run folders has no file to read.
  if (!run.run_key) return;
  let text = "";
  try {
    text = readFileSync(join(runDir(run.run_key), "relations.jsonl"), "utf8");
  } catch {
    return;
  }
  for (const r of parseRelations(text).records) {
    decide(run, r.type, `${run.run_key}:${r.finding}:${r.call}${r.result ? `:${r.result}` : ""}`, { object: r.call, result: r.result, finding: r.finding, origin: "declared" });
  }
};

/**
 * Who a message is for: an agent of this run, another place, everyone, or something that cannot be told. An exact id wins
 * over any alias. An alias counts only if one agent launched by this session has it; otherwise the message is still for an
 * agent of the run (the pause holds it) but for none in particular.
 */
const recipientOf = (run, input) => {
  const to = String(input.to ?? input.recipient ?? "");
  const exact = to ? db.prepare("SELECT id FROM delegations WHERE run_id = ? AND agent_id = ?").all(run.id, to) : [];
  if (exact.length) return { kind: "subagent", id: to, delegation: exact.length === 1 ? exact[0].id : null };
  // An agent this run saw working, even if its launch failed and no PostToolUse named it.
  if (to && db.prepare("SELECT 1 FROM events WHERE run_key = ? AND type IN ('activation.observed','receiver.stopped') AND detail = ?").get(run.run_key, to)) return { kind: "subagent", id: to, delegation: null };
  const named = to ? db.prepare("SELECT d.id, d.agent_id, o.session_id FROM delegations d LEFT JOIN operations o ON o.tool_use_id = d.id AND o.run_id = d.run_id WHERE d.run_id = ? AND d.agent_name = ?").all(run.id, to) : [];
  if (named.length) {
    const here = named.filter((r) => r.session_id === session);
    return here.length === 1 ? { kind: "subagent", id: here[0].agent_id, delegation: here[0].id } : { kind: "subagent", id: null, delegation: null };
  }
  if (to === "*") return { kind: "broadcast", id: null, delegation: null };
  return { kind: to === "main" || /^(uds|bridge|session):/.test(to) ? "other" : "ambiguous", id: null, delegation: null };
};

const blocked = (run) =>
  run.status === "paused_usage_limit" ? "PAUSED_USAGE_LIMIT: no new delegations or messages to agents. Run /mate-resume after the quota renews."
    : run.status === "paused" || run.pause_requested_at ? `PAUSE requested in MateIDE: no new delegations or messages to agents. Stop now and end your turn; the person continues with /mate-resume ${run.run_key}.`
      : null;

// One transaction per event: looking up the run, checking the pause and reserving the call cannot be split by another hook.
const transcript = name === "Stop" || name === "UserPromptSubmit" ? readTranscript() : { notices: [], results: new Map() };
const claudeAbove = claudeProcess();
const currentBranch = branch();
let reply = "";
db.exec("BEGIN IMMEDIATE");
if (name === "UserPromptSubmit" && command?.[1] === "mate-start") {
  // A new start replaces whatever this session had open: it must not stay "running" forever.
  for (const old of db.prepare("SELECT * FROM runs WHERE session_id = ? AND status IN ('running', 'paused')").all(session)) {
    db.prepare("UPDATE delegations SET status = 'cancelled', ended_at = ? WHERE status = 'running' AND run_id = ?").run(now, old.id);
    db.prepare("UPDATE runs SET status = 'cancelled', reason = 'replaced by a new /mate-start', updated_at = ? WHERE id = ?").run(now, old.id);
    closeOperations("run_id = ?", [old.id], "replaced");
    record(old.run_key, "run.cancelled", { id: old.run_key });
    close(old, "partial", "Replaced by a new /mate-start in the same session.");
  }
  const key = newKey();
  start(clip(command[2].trim(), 4000), key, 1);
  announce(key);
} else if (name === "UserPromptSubmit" && command?.[1] === "mate-resume") {
  const wanted = command[2].trim().split(/\s+/)[0];
  const candidates = open();
  const run = wanted ? candidates.find((r) => r.run_key === wanted) : candidates.length === 1 ? candidates[0] : undefined;
  if (!run && (wanted || candidates.length > 1)) {
    db.exec("ROLLBACK");
    process.stderr.write(`MateIDE: ${wanted ? `there is no open run "${wanted}"` : "several runs are open in this folder"}. Use /mate-resume <run-id>:\n${candidates.map((r) => `  ${r.run_key ?? "(no id)"}  ${clip(r.requirement, 70)}`).join("\n")}\n`);
    db.close();
    process.exit(2);
  }
  if (run) {
    const key = run.run_key || newKey();
    if (!run.run_key) db.prepare("UPDATE runs SET run_key = ? WHERE id = ?").run(key, run.id);
    run.run_key = key;
    let extra = "";
    mkdirSync(runDir(key), { recursive: true });
    if (!run.isolated && plan(run) === null && run.plan) {
      writeFileSync(join(runDir(key), "plan.md"), run.plan);
      extra = " This run is older than per-run plans: its plan copy may belong to another session, so check with the person that it matches the requirement before working.";
    }
    // A result MateIDE wrote on interruption gives way to the one this session will write.
    try {
      const file = join(runDir(key), "result.json");
      if (JSON.parse(readFileSync(file, "utf8")).closedBy === "mateide") unlinkSync(file);
    } catch {
      /* none */
    }
    // What another session left unsettled cannot end any more once its process is gone. Nothing is ever sent again.
    if (run.session_id !== session && run.pid !== claudeAbove.pid) {
      let alive = false;
      try {
        const stat = readFileSync(`/proc/${run.pid}/stat`, "utf8");
        alive = stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19] === run.pid_start;
      } catch {
        /* gone */
      }
      if (!alive) closeOperations("run_id = ?", [run.id], "superseded");
    }
    set(run, { session_id: session, status: "running", reason: null, waiting: null, pause_requested_at: null, paused_at: null, ...claudeAbove });
    link(key, "resume");
    record(key, "run.resumed", { id: `${session}:${now}` });
    announce(key, `${version(run) ? ` Resume from plan version ${version(run)}.` : ""}${extra}`);
  }
} else {
  let run = mine();
  // The prompt did not reach this hook as typed: the delegation is recorded, but nothing says which plan it follows.
  if (!run && name === "PreToolUse" && /^(Agent|Task)$/.test(event.tool_name ?? "Agent") && /^mate-/.test(event.tool_input?.subagent_type ?? "")) {
    const key = newKey();
    start("", key, 0);
    announce(key);
    run = mine();
  }
  const tool = event.tool_input ?? {};
  const delegation = String(event.tool_use_id ?? "");
  const calls = String(event.tool_name ?? "Agent");
  const op = () => db.prepare("SELECT * FROM operations WHERE session_id = ? AND tool_use_id = ?").get(session, delegation);
  const task = (d) => /^\s*(T\d+)\b/.exec(d ?? "")?.[1] ?? null;
  const prompt = String(event.prompt_id ?? now);
  const caller = event.agent_id ? `agent:${event.agent_id}` : "coordinator";
  const pause = () => {
    set(run, { status: "paused", paused_at: now, waiting: null });
    record(run.run_key, "run.paused", { id: run.pause_requested_at });
  };
  const deny = (why) => {
    reply = JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: why } });
  };
  /** A row for this call, whether it is first heard of before it runs or after. */
  const reserve = (admission) => {
    const to = calls === "SendMessage" ? recipientOf(run, tool) : { kind: "subagent", id: null, delegation };
    db.prepare("INSERT OR IGNORE INTO operations (session_id, tool_use_id, run_id, tool, caller, delegation_id, recipient, recipient_kind, admission, requested_at) VALUES (?,?,?,?,?,?,?,?,?,?)")
      .run(session, delegation, run.id, calls, event.agent_id ? String(event.agent_id) : null, to.delegation, to.id, to.kind, admission, now);
    const label = labelOf(calls === "SendMessage" ? tool.summary : tool.description);
    if (label) decide(run, "label", `${session}:${delegation}`, { object: delegation, result: label, actor: caller, origin: "declared" });
    return to;
  };
  const launch = () => db.prepare("INSERT OR IGNORE INTO delegations (id, run_id, agent, task, status, started_at, agent_name) VALUES (?,?,?,?,'running',?,?)")
    .run(delegation, run.id, clip(tool.subagent_type, 80), clip(tool.description, 200), now, tool.name ? clip(tool.name, 80) : null);

  if (!run) {
    /* a session with no loop leaves nothing */
  } else if (name === "Notification") {
    const kind = String(event.notification_type ?? "");
    const waiting = kind === "permission_prompt" || kind === "elicitation_dialog" ? "permission" : kind === "idle_prompt" ? "input" : null;
    if (waiting) {
      set(run, { waiting });
      record(run.run_key, "run.waiting", { detail: waiting, id: `${waiting}:${now.slice(0, 16)}` });
    }
  } else if (name === "UserPromptSubmit") {
    set(run, { waiting: null });
    record(run.run_key, "turn.started", { id: `${session}:${prompt}` });
    // The prompt is text anyone can type: it settles nothing. The transcript says whether a notification was real.
    applyTranscript(run, transcript);
  } else if (name === "SubagentStart") {
    const agent = String(event.agent_id ?? "");
    // Claude Code's own helpers have an empty type and are nobody's work.
    if (agent && event.agent_type !== "") {
      const before = db.prepare("SELECT COUNT(*) AS n FROM events").get().n;
      record(run.run_key, "activation.observed", { detail: agent, id: `${session}:${agent}:${prompt}` });
      // An agent working again after a confirmed pause: the screen must not keep saying it is paused.
      if (run.status === "paused" && db.prepare("SELECT COUNT(*) AS n FROM events").get().n > before) set(run, { status: "running", paused_at: null, pause_requested_at: run.pause_requested_at ?? now });
    }
  } else if (name === "SubagentStop") {
    const agent = String(event.agent_id ?? "");
    if (event.agent_type !== "") record(run.run_key, "receiver.stopped", { detail: agent, id: `${session}:${agent}:${prompt}` });
    // Only a delegation still on its launch can be told apart; a stop after a message is not attributed to any of them.
    const row = db.prepare("SELECT * FROM delegations WHERE run_id = ? AND agent_id = ? AND status = 'running'").get(run.id, agent);
    if (row) {
      db.prepare("UPDATE operations SET stopped_at = COALESCE(stopped_at, ?), ended_at = COALESCE(ended_at, ?), end_source = COALESCE(end_source, 'subagent_stop'), activity = 'ended' WHERE session_id = ? AND tool_use_id = ?").run(now, now, session, row.id);
      finishDelegation(run, row.id, clip(event.last_assistant_message, 2000));
    }
    set(run, {});
  } else if (name === "PreToolUse" && GATED.test(calls)) {
    const seen = op();
    // The same call heard twice keeps its first answer.
    if (seen) {
      if (seen.admission === "DENIED") deny(blocked(run) ?? "Denied by MateIDE.");
    } else {
      const to = calls === "SendMessage" ? recipientOf(run, tool) : null;
      // Control messages (structured, like a shutdown request) and other destinations are not work for this run.
      const exempt = !to ? null : to.kind === "other" ? "external_recipient" : to.kind === "ambiguous" ? "unidentified_recipient" : isControl(tool.message) ? "control_message" : null;
      const stopped = blocked(run);
      const why = exempt ? null : stopped;
      reserve(why ? "DENIED" : "PENDING");
      // Recorded here, with the state that decided it: a later reader never has to guess the reason.
      if (stopped) {
        const reason = why ? (run.status === "paused_usage_limit" ? "usage_limit" : run.status === "paused" ? "paused" : "pause_requested") : exempt;
        decide(run, "policy", `${session}:${delegation}`, { object: delegation, result: why ? "denied" : "allowed", reason, actor: "hook" });
      }
      if (why) {
        deny(why);
        record(run.run_key, calls === "SendMessage" ? "message.denied" : "delegation.denied", { agent: clip(tool.subagent_type, 80) || null, task: task(tool.description), detail: calls === "SendMessage" ? null : clip(tool.description, 200), id: `${session}:${delegation}` });
      } else if (calls === "SendMessage") {
        record(run.run_key, "message.requested", { id: `${session}:${delegation}` });
      } else {
        launch();
        record(run.run_key, "delegation.started", { agent: clip(tool.subagent_type, 80), task: task(tool.description), detail: clip(tool.description, 200), id: delegation });
        set(run, { last_agent: clip(tool.subagent_type, 80), waiting: null });
      }
    }
  } else if ((name === "PostToolUse" || name === "PostToolUseFailure") && GATED.test(calls)) {
    const answer = event.tool_response ?? {};
    const failed = name === "PostToolUseFailure";
    // It ran, whatever was decided before: what happened is recorded.
    reserve("PENDING");
    if (calls === "SendMessage") {
      const { admission, agentId } = failed ? { admission: "REJECTED", agentId: null } : classifySend(answer);
      const known = agentId && db.prepare("SELECT id FROM delegations WHERE run_id = ? AND agent_id = ?").get(run.id, agentId);
      const previous = op();
      if (previous.admission === "PENDING" || previous.admission === "DENIED" || (previous.admission === "UNKNOWN" && admission !== "UNKNOWN")) {
        db.prepare(`UPDATE operations SET admission = ?, answered_at = ?, activity = ?, recipient = COALESCE(?, recipient), delegation_id = COALESCE(?, delegation_id),
          recipient_kind = CASE WHEN ? IS NULL THEN recipient_kind ELSE 'subagent' END WHERE session_id = ? AND tool_use_id = ?`)
          .run(admission, now, admission === "RESUMED" ? "open" : "none", agentId, known?.id ?? null, known?.id ?? null, session, delegation);
        record(run.run_key, `message.${admission.toLowerCase()}`, { id: `${session}:${delegation}` });
      }
    } else if (failed) {
      db.prepare("UPDATE operations SET admission = 'REJECTED', answered_at = ? WHERE session_id = ? AND tool_use_id = ?").run(now, session, delegation);
      db.prepare("UPDATE delegations SET status = 'interrupted', ended_at = ? WHERE id = ? AND status = 'running'").run(now, delegation);
    } else {
      launch();
      // A background launch answers at once: that agent ends at its SubagentStop, not here.
      const background = answer.status === "async_launched";
      const agent = answer.agentId ? clip(answer.agentId, 80) : null;
      db.prepare("UPDATE delegations SET agent_id = COALESCE(agent_id, ?) WHERE id = ?").run(agent, delegation);
      db.prepare(`UPDATE operations SET admission = 'LAUNCHED', answered_at = ?, recipient = COALESCE(recipient, ?), activity = CASE WHEN ended_at IS NULL THEN ? ELSE 'ended' END
        WHERE session_id = ? AND tool_use_id = ?`).run(now, agent, background ? "open" : "ended", session, delegation);
      // Its stop may have been heard first.
      const stopped = agent && db.prepare("SELECT at FROM events WHERE run_key = ? AND type = 'receiver.stopped' AND detail = ? LIMIT 1").get(run.run_key, agent);
      if (!background || stopped) {
        db.prepare("UPDATE operations SET ended_at = COALESCE(ended_at, ?), end_source = COALESCE(end_source, ?), activity = 'ended' WHERE session_id = ? AND tool_use_id = ?")
          .run(stopped?.at ?? now, background ? "subagent_stop" : "tool_result", session, delegation);
        finishDelegation(run, delegation, background ? null : clip(answer, 2000));
      }
    }
    set(run, { waiting: null });
    readRelations(run);
  } else if (name === "StopFailure") {
    readRelations(run);
    const why = clip(event.error ?? event.matcher ?? "api_error", 80);
    const quota = /rate_limit|billing/.test(why);
    if (quota) set(run, { status: "paused_usage_limit", reason: clip(event.error_details ?? event.last_assistant_message ?? why, 400) });
    else set(run, { status: "interrupted", reason: why });
    db.prepare("UPDATE delegations SET status = 'interrupted', ended_at = ? WHERE run_id = ? AND status = 'running'").run(now, run.id);
    closeOperations("run_id = ?", [run.id], "stop_failure");
    record(run.run_key, quota ? "run.usage_limit" : "run.interrupted", { detail: why, id: `${session}:${prompt}` });
    if (!quota) close(run, "partial", `Interrupted: ${why}.`);
  } else if (name === "Stop") {
    applyTranscript(run, transcript);
    readRelations(run);
    if (Array.isArray(event.background_tasks)) settleIdle(run, new Set(event.background_tasks.map((t) => String(t.id ?? t.task_id ?? t.agent_id ?? ""))));
    const text = plan(run);
    // Work still in the background means the turn ended, not the loop.
    const waiting = pauseBlockers(db, run).filter((b) => b !== "turn_open");
    const busy = (Array.isArray(event.background_tasks) && event.background_tasks.length > 0) || !!running(run) || waiting.includes("agent_reactivated");
    const done = !busy && !!text && /^\s*- \[x\]/im.test(text) && !/^\s*- \[ \]/m.test(text);
    if (!busy) record(run.run_key, "turn.ended", { id: `${session}:${prompt}` });
    if (run.status !== "running") set(run, {});
    else if (done) {
      set(run, { status: "finished", pause_requested_at: null });
      record(run.run_key, "run.finished", { id: run.run_key });
      // The orchestrator writes result.json before ending; if it did not, the run is still closed, and says so.
      close(run, "partial", "The orchestrator ended without writing result.json.");
    } else if (run.pause_requested_at && !busy && !waiting.length) pause();
    else set(run, {});
  } else if (name === "SessionEnd") {
    // The process is ending: nothing it started goes on.
    readRelations(run);
    const open = run.status === "running" && (running(run) || pauseBlockers(db, run).some((b) => b !== "turn_open"));
    closeOperations("session_id = ?", [session], "session_end");
    if (run.status === "running") {
      if (run.pause_requested_at && !open) pause();
      else {
        db.prepare("UPDATE delegations SET status = 'interrupted', ended_at = ? WHERE run_id = ? AND status = 'running'").run(now, run.id);
        set(run, { status: "interrupted", reason: "session ended" });
        record(run.run_key, "run.interrupted", { detail: "session ended", id: `${session}:${prompt}` });
        close(run, "partial", "Interrupted: the Claude Code session ended.");
      }
    }
  }
}
db.exec("COMMIT");
if (reply) process.stdout.write(reply);
db.close();
